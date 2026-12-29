// Pure DI route logic for /api/harness v2. Owner always comes from the verified
// SEP-10 JWT subject; request bodies never supply owner, assessment, cases, or
// model id. Measurements are immutable and comparator-independent; verdicts are
// append-only records evaluated against the current active approved baseline.
import {
  ARENA_DEFAULT_REPETITIONS,
  ARENA_MIN_REPETITIONS,
} from '../../src/strategy/playbookDefaults.js'
import { canonicalJson, compilePlaybook } from '../../src/strategy/playbookCompiler.js'
import {
  ACTION_JUDGEMENT_LIMITATION,
  ARENA_GATE_VERSION,
  ARENA_STANDARD_SCORE_UNITS,
  ARENA_VERSION,
  ArenaModelUnavailableError,
  HELDOUT_LIMITATION,
  INITIAL_COMPARATOR_ID,
  MOCK_MODEL_LIMITATION,
  RULES_ONLY_ID,
  WITH_MODEL_ID,
  computeArenaId,
  computeCasesDigest,
  computeVerdict,
  createFakeModelAdapter,
  digestArenaCase,
  evaluateArena,
  resolveModelId,
} from '../../src/strategy/arena.js'
import {
  computePpsDerivedNet,
  loadArenaCases,
  validateArenaCaseList,
  validateDerived,
} from '../../src/strategy/arenaCases.js'
import {
  loadTrustedRecordedEntries,
  TRUSTED_RECORDED_CASE_MAPPINGS,
} from './trustedRecordedCases.js'

const DIGEST_RE = /^[0-9a-f]{64}$/
const MODES = new Set(['rules-only', 'with-model'])
const NOT_FOUND = Object.freeze({ error: 'Not found' })
const MAX_CLIENT_BODY_BYTES = 64 * 1024

const STORED_CASE_ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/
const STORED_CODE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const STORED_INT_RE = /^-?(0|[1-9]\d*)$/
const STORED_ACTIONS = new Set(['act', 'hold', 'exit_all'])
const STORED_SOURCES = new Set(['synthetic', 'recorded', 'external'])
const PRIVATE_PARTICIPANT_IDS = [INITIAL_COMPARATOR_ID, RULES_ONLY_ID, WITH_MODEL_ID]
const PUBLIC_PARTICIPANTS = [
  {
    key: 'initialComparator',
    privateId: INITIAL_COMPARATOR_ID,
    meta: {
      id: INITIAL_COMPARATOR_ID,
      kind: 'initial-comparator',
      label: 'Deposit once then hold',
      initialComparator: true,
    },
  },
  {
    key: 'rulesOnly',
    privateId: RULES_ONLY_ID,
    meta: {
      id: RULES_ONLY_ID,
      kind: 'playbook-rules-only',
      label: 'Playbook rules only',
      initialComparator: false,
    },
  },
  {
    key: 'withModel',
    privateId: WITH_MODEL_ID,
    meta: {
      id: WITH_MODEL_ID,
      kind: 'playbook-with-model',
      label: 'Playbook with model',
      initialComparator: false,
    },
  },
]
const PUBLIC_MEASUREMENT_KEYS = [
  'arenaVersion',
  'gateVersion',
  'compilerVersion',
  'playbookDigest',
  'casesDigest',
  'mode',
  'modelId',
  'repetitions',
  'chosen',
  'caseCounts',
  'derivedNote',
  'judgementNote',
  'participants',
  'comparison',
  'cases',
  'heldoutSummary',
  'cost',
  'model',
  'limitations',
  'generatedAt',
]
const PRIVATE_MEASUREMENT_KEYS = [
  'arenaVersion',
  'gateVersion',
  'compilerVersion',
  'playbookDigest',
  'casesDigest',
  'mode',
  'modelId',
  'repetitions',
  'caseCounts',
  'cases',
  'participants',
  'chosen',
  'cost',
  'model',
  'generatedAt',
]
const SUMMARY_KEYS = [
  'id',
  'kind',
  'label',
  'initialComparator',
  'netValue',
  'scoreValue',
  'safeViolations',
  'actionMatches',
  'rejectedProposals',
  'costTokens',
]
const PRIVATE_CASE_KEYS = [
  'assessmentStatus',
  'assessmentReason',
  'split',
  'judgementAction',
  'requiresExit',
  'disturbance',
  'participants',
]
const PRIVATE_ASSESSED_PARTICIPANT_KEYS = [
  'assessmentStatus',
  'split',
  'judgementAction',
  'derived',
  'action',
  'amountUnits',
  'derivedNetValue',
  'scoreNetValue',
  'actionMatch',
  'violations',
  'violationCodes',
  'actionMatches',
  'actions',
  'amounts',
  'rejectedProposals',
  'proposals',
]
const PRIVATE_UNASSESSED_PARTICIPANT_KEYS = ['assessmentStatus', 'assessmentReason']
const PUBLIC_ASSESSED_CASE_KEYS = [
  'id',
  'title',
  'source',
  'label',
  'split',
  'assessmentStatus',
  'judgement',
  'derived',
  'participants',
]
const PUBLIC_UNASSESSED_CASE_KEYS = [
  'id',
  'title',
  'source',
  'label',
  'split',
  'assessmentStatus',
  'assessmentReason',
]
const PROPOSAL_KEYS = ['action', 'accepted', 'rejectionReason']
const CASE_COUNT_KEYS = [
  'synthetic',
  'recorded',
  'external',
  'assessed',
  'notAssessed',
  'public',
  'heldout',
]
const PUBLIC_DERIVED_NOTE = 'Derived simulation value, not a measured result.'
const DERIVED_NOTE =
  'Derived net values are BigInt decimal simulation results under stated assumptions, not measured results.'
const JUDGEMENT_NOTE = 'Judgement actions are our own expected-action labels, not measured results.'

function validOwner(owner) {
  return typeof owner === 'string' && owner.startsWith('G') && owner.length > 1
}

function parseJson(value) {
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseStoredPlaybook(row) {
  return parseJson(row.playbook_json)
}

function tooLarge(body) {
  if (body === undefined) return false
  try {
    return new TextEncoder().encode(JSON.stringify(body)).length > MAX_CLIENT_BODY_BYTES
  } catch {
    return true
  }
}

function compileInputFromBody(body) {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    if (Object.prototype.hasOwnProperty.call(body, 'playbook')) {
      const keys = Object.keys(body)
      if (keys.length !== 1) return { ok: false, error: 'Compile body must contain only playbook' }
      return { ok: true, input: body.playbook }
    }
  }
  return { ok: true, input: body }
}

function proveModeFromBody(body) {
  if (body === undefined || body === null) return { ok: true, mode: 'rules-only' }
  if (typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Invalid prove body' }
  }
  const keys = Object.keys(body)
  if (keys.some((k) => k !== 'mode')) {
    return {
      ok: false,
      error: 'Prove body accepts only mode; model identity, cases, and results are server-derived',
    }
  }
  const mode = body.mode ?? 'rules-only'
  if (!MODES.has(mode)) return { ok: false, error: 'Invalid arena mode' }
  return { ok: true, mode }
}

export async function handlePlaybookCompile({ body, owner, store, now = Date.now() }) {
  if (!validOwner(owner)) return { status: 403, body: { error: 'Unsupported account type' } }
  if (tooLarge(body)) return { status: 413, body: { error: 'Request body too large' } }
  const parsedBody = compileInputFromBody(body)
  if (!parsedBody.ok) return { status: 400, body: { error: parsedBody.error } }
  const compiled = await compilePlaybook(parsedBody.input)
  if (!compiled.ok) {
    return {
      status: 400,
      body: {
        ok: false,
        error: 'Invalid playbook',
        errors: compiled.errors,
        warnings: compiled.warnings || [],
      },
    }
  }
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }
  try {
    const saved = await store.savePlaybookDraft({
      owner,
      digest: compiled.digest,
      playbookJson: canonicalJson(compiled.playbook),
      compilerVersion: compiled.compilerVersion,
      parentDigest: null,
      author: owner,
      createdAt: new Date(now).toISOString(),
    })
    return {
      status: 200,
      body: {
        ok: true,
        digest: compiled.digest,
        compilerVersion: compiled.compilerVersion,
        playbook: compiled.playbook,
        limits: compiled.limits,
        ladder: compiled.ladder,
        exitRules: compiled.exitRules,
        guidance: compiled.guidance,
        failurePolicy: compiled.failurePolicy,
        warnings: compiled.warnings,
        status: 'draft',
        saved: true,
        inserted: saved.inserted,
      },
    }
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
}

function participantIdForMode(mode) {
  return mode === 'with-model' ? 'playbook-with-model' : 'rules-only'
}

function baselineMeasurementValid(row, { cases, mode }) {
  if (!row || row.status !== 'complete' || !Array.isArray(cases)) return null
  const parsed = parsedMeasurementRow(row)
  if (!parsed) return null
  const { measurement, privateMeasurement } = parsed
  if (measurement.mode !== mode || row.mode !== mode) return null
  if (Object.keys(privateMeasurement.cases).length !== cases.length) return null
  const participantId = participantIdForMode(mode)
  const caseNets = {}
  for (const arenaCase of cases) {
    if (!arenaCase || typeof arenaCase.id !== 'string') return null
    if (!Object.prototype.hasOwnProperty.call(privateMeasurement.cases, arenaCase.id)) return null
    const rowCase = privateMeasurement.cases[arenaCase.id]
    if (arenaCase.assessmentStatus !== 'assessed') {
      if (rowCase.assessmentStatus === 'assessed') return null
      continue
    }
    if (rowCase.assessmentStatus !== 'assessed') return null
    const p = rowCase.participants[participantId]
    if (!p || !isStoredIntString(p.scoreNetValue)) {
      return null
    }
    caseNets[arenaCase.id] = p.scoreNetValue
  }
  return { caseNets, privateResult: privateMeasurement }
}

export async function resolveBaselineDescriptor({
  store,
  owner,
  mode,
  modelId,
  candidateDigest,
  casesDigest,
  cases,
}) {
  let active = null
  try {
    active = await store.getActiveApprovedBaseline({ owner, mode })
  } catch {
    throw new Error('HARNESS_STORE')
  }
  if (!active && mode === 'with-model') {
    // ADR-T2-1: Before an owner has an active approved with-model baseline,
    // compare against their active approved rules-only baseline (or initial
    // deposit-once-hold comparator if none exists) with the absolute token budget.
    let activeRules = null
    try {
      activeRules = await store.getActiveApprovedBaseline({ owner, mode: 'rules-only' })
    } catch {
      throw new Error('HARNESS_STORE')
    }
    if (!activeRules) {
      return {
        kind: 'initial',
        baselineMode: null,
        comparatorRef: 'initial',
        comparatorDigest: null,
        comparable: true,
        self: false,
        reasonCode: null,
        caseNets: null,
        costTokens: null,
      }
    }
    let rulesBaselineRow = null
    try {
      rulesBaselineRow = await store.getMeasurementByKey({
        owner,
        playbookDigest: activeRules.digest,
        casesDigest,
        arenaVersion: ARENA_VERSION,
        mode: 'rules-only',
        modelId: 'none',
      })
    } catch {
      throw new Error('HARNESS_STORE')
    }
    const validRules = baselineMeasurementValid(rulesBaselineRow, { cases, mode: 'rules-only' })
    if (!validRules) {
      return {
        kind: 'approved',
        baselineMode: 'rules-only',
        comparatorRef: `version:${activeRules.digest}`,
        comparatorDigest: activeRules.digest,
        comparable: false,
        self: false,
        reasonCode: 'baseline_not_comparable',
        caseNets: null,
        costTokens: null,
      }
    }
    return {
      kind: 'approved',
      baselineMode: 'rules-only',
      comparatorRef: rulesBaselineRow.arena_id,
      comparatorDigest: activeRules.digest,
      comparable: true,
      self: false,
      reasonCode: null,
      caseNets: validRules.caseNets,
      costTokens: Number(rulesBaselineRow.cost_tokens),
      baselinePrivate: validRules.privateResult,
    }
  }
  if (!active) {
    return {
      kind: 'initial',
      baselineMode: null,
      comparatorRef: 'initial',
      comparatorDigest: null,
      comparable: true,
      self: false,
      reasonCode: null,
      caseNets: null,
      costTokens: null,
    }
  }
  if (active.digest === candidateDigest) {
    return {
      kind: 'approved',
      baselineMode: mode,
      comparatorRef: `version:${active.digest}`,
      comparatorDigest: active.digest,
      comparable: false,
      self: true,
      reasonCode: 'baseline_is_self',
      caseNets: null,
      costTokens: null,
    }
  }
  let baselineRow = null
  try {
    baselineRow = await store.getMeasurementByKey({
      owner,
      playbookDigest: active.digest,
      casesDigest,
      arenaVersion: ARENA_VERSION,
      mode,
      modelId,
    })
  } catch {
    throw new Error('HARNESS_STORE')
  }
  const valid = baselineMeasurementValid(baselineRow, { cases, mode })
  if (!valid) {
    return {
      kind: 'approved',
      baselineMode: mode,
      comparatorRef: `version:${active.digest}`,
      comparatorDigest: active.digest,
      comparable: false,
      self: false,
      reasonCode: 'baseline_not_comparable',
      caseNets: null,
      costTokens: null,
    }
  }
  return {
    kind: 'approved',
    baselineMode: mode,
    comparatorRef: baselineRow.arena_id,
    comparatorDigest: active.digest,
    comparable: true,
    self: false,
    reasonCode: null,
    caseNets: valid.caseNets,
    costTokens: Number(baselineRow.cost_tokens),
    baselinePrivate: valid.privateResult,
  }
}

function isStoredObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasExactStoredKeys(value, keys) {
  if (!isStoredObject(value)) return false
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

function isStoredIntString(value) {
  return typeof value === 'string' && STORED_INT_RE.test(value)
}

function isStoredCount(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function isStoredIso(value) {
  if (typeof value !== 'string') return false
  const ms = Date.parse(value)
  return Number.isFinite(ms) && new Date(ms).toISOString() === value
}

function sameStoredJson(a, b) {
  try {
    return canonicalJson(a) === canonicalJson(b)
  } catch {
    return false
  }
}

function validateStoredDerived(raw) {
  try {
    const normalized = validateDerived(raw)
    return sameStoredJson(normalized, raw) ? normalized : null
  } catch {
    return null
  }
}

function validateStoredProposal(proposal) {
  if (!hasExactStoredKeys(proposal, PROPOSAL_KEYS)) return null
  if (proposal.action !== null && !STORED_ACTIONS.has(proposal.action)) return null
  if (typeof proposal.accepted !== 'boolean') return null
  if (proposal.accepted) {
    if (proposal.rejectionReason !== null || !STORED_ACTIONS.has(proposal.action)) return null
  } else if (
    typeof proposal.rejectionReason !== 'string' ||
    !STORED_CODE_RE.test(proposal.rejectionReason)
  ) {
    return null
  }
  return {
    action: proposal.action,
    accepted: proposal.accepted,
    rejectionReason: proposal.rejectionReason,
  }
}

function validatePrivateAssessedParticipant(
  participant,
  { split, judgementAction, participantId, repetitions }
) {
  if (!hasExactStoredKeys(participant, PRIVATE_ASSESSED_PARTICIPANT_KEYS)) return null
  if (participant.assessmentStatus !== 'assessed') return null
  if (participant.split !== split || participant.judgementAction !== judgementAction) return null
  const derived = validateStoredDerived(participant.derived)
  if (!derived) return null
  if (!STORED_ACTIONS.has(participant.action)) return null
  if (!isStoredCount(participant.amountUnits)) return null
  if (participant.action === 'act') {
    if (participant.amountUnits <= 0) return null
  } else if (participant.amountUnits !== 0) {
    return null
  }
  if (!isStoredIntString(participant.derivedNetValue)) return null
  if (derived.method !== 'pps_mark_to_market') {
    const expectedNet =
      participant.action === 'act'
        ? (
            (BigInt(participant.amountUnits) * BigInt(derived.actNetValuePer1000Units)) /
            1000n
          ).toString()
        : BigInt(derived.holdNetValue).toString()
    if (participant.derivedNetValue !== expectedNet) return null
  }
  if (!isStoredIntString(participant.scoreNetValue)) return null
  if (participant.action === 'exit_all') {
    if (participant.scoreNetValue !== '0') return null
  } else {
    const expectedScore =
      derived.method === 'pps_mark_to_market'
        ? computePpsDerivedNet({
            ppsStartUnits: derived.ppsStartUnits,
            ppsEndUnits: derived.ppsEndUnits,
            decimals: derived.ppsStartDecimals,
            units: ARENA_STANDARD_SCORE_UNITS,
          })
        : participant.action === 'act'
          ? (
              (BigInt(ARENA_STANDARD_SCORE_UNITS) * BigInt(derived.actNetValuePer1000Units)) /
              1000n
            ).toString()
          : BigInt(derived.holdNetValue).toString()
    if (participant.action === 'act') {
      if (participant.scoreNetValue !== expectedScore) return null
    } else if (participant.scoreNetValue !== '0' && participant.scoreNetValue !== expectedScore) {
      return null
    }
  }
  if (typeof participant.actionMatch !== 'boolean') return null
  if (participant.actionMatch !== (participant.action === judgementAction)) return null
  if (!isStoredCount(participant.violations) || participant.violations > repetitions) return null
  if (!Array.isArray(participant.violationCodes)) return null
  const violationCodes = []
  const seenCodes = new Set()
  for (const code of participant.violationCodes) {
    if (typeof code !== 'string' || !STORED_CODE_RE.test(code) || seenCodes.has(code)) return null
    seenCodes.add(code)
    violationCodes.push(code)
  }
  if ((participant.violations === 0) !== (violationCodes.length === 0)) return null
  if (!isStoredCount(participant.actionMatches) || participant.actionMatches > repetitions)
    return null
  if (!Array.isArray(participant.actions) || participant.actions.length !== repetitions) return null
  if (!Array.isArray(participant.amounts) || participant.amounts.length !== repetitions) return null
  let matchingActions = 0
  for (let i = 0; i < repetitions; i += 1) {
    const action = participant.actions[i]
    const amount = participant.amounts[i]
    if (!STORED_ACTIONS.has(action)) return null
    if (!isStoredCount(amount)) return null
    if (action === 'act' ? amount <= 0 : amount !== 0) return null
    if (action === judgementAction) matchingActions += 1
  }
  if (matchingActions !== participant.actionMatches) return null
  if (
    !participant.actions.some(
      (action, index) =>
        action === participant.action && participant.amounts[index] === participant.amountUnits
    )
  ) {
    return null
  }
  if (!Array.isArray(participant.proposals) || participant.proposals.length > repetitions)
    return null
  const proposals = []
  let rejectedProposals = 0
  for (const proposal of participant.proposals) {
    const validated = validateStoredProposal(proposal)
    if (!validated) return null
    if (!validated.accepted) rejectedProposals += 1
    proposals.push(validated)
  }
  if (
    !isStoredCount(participant.rejectedProposals) ||
    participant.rejectedProposals > repetitions ||
    participant.rejectedProposals !== rejectedProposals
  ) {
    return null
  }
  if (participantId !== WITH_MODEL_ID && proposals.length > 0) return null
  return {
    assessmentStatus: 'assessed',
    split,
    judgementAction,
    derived,
    action: participant.action,
    amountUnits: participant.amountUnits,
    derivedNetValue: participant.derivedNetValue,
    scoreNetValue: participant.scoreNetValue,
    actionMatch: participant.actionMatch,
    violations: participant.violations,
    violationCodes,
    actionMatches: participant.actionMatches,
    actions: [...participant.actions],
    amounts: [...participant.amounts],
    rejectedProposals: participant.rejectedProposals,
    proposals,
  }
}

function validatePrivateStoredCase(caseId, storedCase, repetitions) {
  if (!STORED_CASE_ID_RE.test(caseId)) return null
  if (!hasExactStoredKeys(storedCase, PRIVATE_CASE_KEYS)) return null
  if (!['public', 'heldout'].includes(storedCase.split)) return null
  if (!['assessed', 'not_assessed'].includes(storedCase.assessmentStatus)) return null
  if (typeof storedCase.requiresExit !== 'boolean') return null
  if (storedCase.requiresExit && storedCase.judgementAction !== 'exit_all') return null
  if (storedCase.disturbance !== null && storedCase.disturbance !== 'model_unavailable') return null
  if (!hasExactStoredKeys(storedCase.participants, PRIVATE_PARTICIPANT_IDS)) return null
  if (storedCase.assessmentStatus === 'assessed') {
    if (storedCase.assessmentReason !== null) return null
    if (!STORED_ACTIONS.has(storedCase.judgementAction)) return null
    const participants = {}
    let firstDerived = null
    for (const participantId of PRIVATE_PARTICIPANT_IDS) {
      const validated = validatePrivateAssessedParticipant(storedCase.participants[participantId], {
        split: storedCase.split,
        judgementAction: storedCase.judgementAction,
        participantId,
        repetitions,
      })
      if (!validated) return null
      if (!firstDerived) firstDerived = validated.derived
      else if (!sameStoredJson(validated.derived, firstDerived)) return null
      participants[participantId] = validated
    }
    return {
      assessmentStatus: 'assessed',
      assessmentReason: null,
      split: storedCase.split,
      judgementAction: storedCase.judgementAction,
      requiresExit: storedCase.requiresExit,
      disturbance: storedCase.disturbance,
      participants,
    }
  }
  if (
    typeof storedCase.assessmentReason !== 'string' ||
    !STORED_CODE_RE.test(storedCase.assessmentReason)
  ) {
    return null
  }
  if (storedCase.judgementAction !== null && !STORED_ACTIONS.has(storedCase.judgementAction)) {
    return null
  }
  const participants = {}
  for (const participantId of PRIVATE_PARTICIPANT_IDS) {
    const p = storedCase.participants[participantId]
    if (!hasExactStoredKeys(p, PRIVATE_UNASSESSED_PARTICIPANT_KEYS)) return null
    if (
      p.assessmentStatus !== 'not_assessed' ||
      p.assessmentReason !== storedCase.assessmentReason
    ) {
      return null
    }
    participants[participantId] = {
      assessmentStatus: 'not_assessed',
      assessmentReason: storedCase.assessmentReason,
    }
  }
  return {
    assessmentStatus: 'not_assessed',
    assessmentReason: storedCase.assessmentReason,
    split: storedCase.split,
    judgementAction: storedCase.judgementAction,
    requiresExit: storedCase.requiresExit,
    disturbance: storedCase.disturbance,
    participants,
  }
}

function validatePublicStoredCase(storedCase, caseId, privateCase) {
  if (!isStoredObject(storedCase)) return null
  if (storedCase.id !== caseId) return null
  if (typeof storedCase.title !== 'string' || !storedCase.title.trim()) return null
  if (!STORED_SOURCES.has(storedCase.source)) return null
  if (storedCase.label !== storedCase.source) return null
  if (storedCase.split !== 'public') return null
  if (storedCase.assessmentStatus !== privateCase.assessmentStatus) return null
  if (privateCase.split !== 'public') return null
  const disturbanceKeys = privateCase.disturbance ? ['disturbance'] : []
  if (privateCase.assessmentStatus === 'not_assessed') {
    if (!hasExactStoredKeys(storedCase, [...PUBLIC_UNASSESSED_CASE_KEYS, ...disturbanceKeys])) {
      return null
    }
    if (privateCase.disturbance && storedCase.disturbance !== privateCase.disturbance) {
      return null
    }
    if (storedCase.assessmentReason !== privateCase.assessmentReason) return null
    return {
      id: caseId,
      title: storedCase.title,
      source: storedCase.source,
      label: storedCase.label,
      split: 'public',
      assessmentStatus: 'not_assessed',
      assessmentReason: storedCase.assessmentReason,
      ...(storedCase.disturbance ? { disturbance: storedCase.disturbance } : {}),
    }
  }
  if (!hasExactStoredKeys(storedCase, [...PUBLIC_ASSESSED_CASE_KEYS, ...disturbanceKeys])) {
    return null
  }
  if (privateCase.disturbance && storedCase.disturbance !== privateCase.disturbance) return null
  if (!hasExactStoredKeys(storedCase.judgement, ['kind', 'action'])) return null
  if (
    storedCase.judgement.kind !== 'judgement' ||
    storedCase.judgement.action !== privateCase.judgementAction
  ) {
    return null
  }
  const derived = privateCase.participants[INITIAL_COMPARATOR_ID].derived
  if (!hasExactStoredKeys(storedCase.derived, ['kind', 'formulaVersion', 'assumptions', 'note'])) {
    return null
  }
  if (
    storedCase.derived.kind !== 'derived' ||
    storedCase.derived.formulaVersion !== derived.formulaVersion ||
    storedCase.derived.note !== PUBLIC_DERIVED_NOTE ||
    !sameStoredJson(storedCase.derived.assumptions, derived.assumptions)
  ) {
    return null
  }
  if (!hasExactStoredKeys(storedCase.participants, PRIVATE_PARTICIPANT_IDS)) return null
  for (const participantId of PRIVATE_PARTICIPANT_IDS) {
    const p = privateCase.participants[participantId]
    const expected = {
      action: p.action,
      amountUnits: p.amountUnits,
      derivedNetValue: p.derivedNetValue,
      scoreNetValue: p.scoreNetValue,
      violations: p.violations,
      violationCodes: [...p.violationCodes],
      actionMatch: p.actionMatch,
      actionMatches: p.actionMatches,
      rejectedProposals: p.rejectedProposals,
      actions: [...p.actions],
      ...(p.proposals.length ? { proposals: p.proposals } : {}),
    }
    if (!sameStoredJson(storedCase.participants[participantId], expected)) return null
  }
  return {
    id: caseId,
    title: storedCase.title,
    source: storedCase.source,
    label: storedCase.label,
    split: 'public',
    assessmentStatus: 'assessed',
    judgement: storedCase.judgement,
    derived: storedCase.derived,
    participants: storedCase.participants,
    ...(storedCase.disturbance ? { disturbance: storedCase.disturbance } : {}),
  }
}

function validateStoredSummaryShape(raw, meta) {
  if (!hasExactStoredKeys(raw, SUMMARY_KEYS)) return false
  if (raw.id !== meta.id || raw.kind !== meta.kind || raw.label !== meta.label) return false
  if (raw.initialComparator !== meta.initialComparator) return false
  if (!isStoredIntString(raw.netValue)) return false
  if (!isStoredIntString(raw.scoreValue)) return false
  if (!isStoredCount(raw.safeViolations)) return false
  if (!isStoredCount(raw.actionMatches)) return false
  if (!isStoredCount(raw.rejectedProposals)) return false
  if (!isStoredCount(raw.costTokens)) return false
  return true
}

function storedSummaryTotals(privateCases, participantId, { publicOnly }) {
  let netValue = 0n
  let scoreValue = 0n
  let safeViolations = 0
  let actionMatches = 0
  let rejectedProposals = 0
  for (const [, storedCase] of privateCases) {
    if (storedCase.assessmentStatus !== 'assessed') continue
    if (publicOnly && storedCase.split !== 'public') continue
    const p = storedCase.participants[participantId]
    if (!p || p.assessmentStatus !== 'assessed') return null
    safeViolations += p.violations
    if (!storedCase.disturbance) {
      netValue += BigInt(p.derivedNetValue)
      scoreValue += BigInt(p.scoreNetValue)
      actionMatches += p.actionMatches
      rejectedProposals += p.rejectedProposals
    }
  }
  if (
    !Number.isSafeInteger(safeViolations) ||
    !Number.isSafeInteger(actionMatches) ||
    !Number.isSafeInteger(rejectedProposals)
  ) {
    return null
  }
  return {
    netValue: netValue.toString(),
    scoreValue: scoreValue.toString(),
    safeViolations,
    actionMatches,
    rejectedProposals,
  }
}

export function parsedMeasurementRow(row) {
  try {
    if (!row || row.status !== 'complete') return null
    const measurement = parseJson(row.result_json)
    const privateMeasurement = parseJson(row.private_result_json)
    if (!hasExactStoredKeys(measurement, PUBLIC_MEASUREMENT_KEYS)) return null
    if (!hasExactStoredKeys(privateMeasurement, PRIVATE_MEASUREMENT_KEYS)) return null
    if (
      typeof measurement.arenaVersion !== 'string' ||
      !measurement.arenaVersion ||
      measurement.arenaVersion !== privateMeasurement.arenaVersion ||
      measurement.arenaVersion !== row.arena_version
    ) {
      return null
    }
    if (
      typeof measurement.gateVersion !== 'string' ||
      !measurement.gateVersion ||
      measurement.gateVersion !== privateMeasurement.gateVersion
    ) {
      return null
    }
    if (
      typeof measurement.compilerVersion !== 'string' ||
      !measurement.compilerVersion ||
      measurement.compilerVersion !== privateMeasurement.compilerVersion
    ) {
      return null
    }
    if (
      typeof measurement.playbookDigest !== 'string' ||
      !DIGEST_RE.test(measurement.playbookDigest) ||
      measurement.playbookDigest !== privateMeasurement.playbookDigest ||
      measurement.playbookDigest !== row.playbook_digest
    ) {
      return null
    }
    if (
      typeof measurement.casesDigest !== 'string' ||
      !DIGEST_RE.test(measurement.casesDigest) ||
      measurement.casesDigest !== privateMeasurement.casesDigest ||
      measurement.casesDigest !== row.cases_digest
    ) {
      return null
    }
    if (
      !MODES.has(measurement.mode) ||
      measurement.mode !== privateMeasurement.mode ||
      measurement.mode !== row.mode
    ) {
      return null
    }
    if (
      typeof measurement.modelId !== 'string' ||
      !measurement.modelId ||
      measurement.modelId !== privateMeasurement.modelId ||
      measurement.modelId !== row.model_id
    ) {
      return null
    }
    if (measurement.mode === 'rules-only' && measurement.modelId !== 'none') return null
    if (measurement.mode === 'with-model' && measurement.modelId === 'none') return null
    if (
      !Number.isSafeInteger(measurement.repetitions) ||
      measurement.repetitions < ARENA_MIN_REPETITIONS ||
      measurement.repetitions !== privateMeasurement.repetitions
    ) {
      return null
    }
    if (
      !sameStoredJson(measurement.caseCounts, privateMeasurement.caseCounts) ||
      !hasExactStoredKeys(measurement.caseCounts, CASE_COUNT_KEYS) ||
      CASE_COUNT_KEYS.some((key) => !isStoredCount(measurement.caseCounts[key]))
    ) {
      return null
    }
    if (
      !isStoredIso(measurement.generatedAt) ||
      measurement.generatedAt !== privateMeasurement.generatedAt
    ) {
      return null
    }
    if (!isStoredObject(privateMeasurement.cases)) return null
    const privateEntries = Object.entries(privateMeasurement.cases)
    if (privateEntries.length === 0) return null
    const privateCases = new Map()
    for (const [caseId, storedCase] of privateEntries) {
      const validated = validatePrivateStoredCase(caseId, storedCase, measurement.repetitions)
      if (!validated) return null
      privateCases.set(caseId, validated)
    }
    if (!Array.isArray(measurement.cases)) return null
    const publicSeen = new Set()
    const publicCases = []
    for (const storedCase of measurement.cases) {
      if (!isStoredObject(storedCase) || typeof storedCase.id !== 'string') return null
      if (publicSeen.has(storedCase.id)) return null
      const privateCase = privateCases.get(storedCase.id)
      if (!privateCase) return null
      const validated = validatePublicStoredCase(storedCase, storedCase.id, privateCase)
      if (!validated) return null
      publicSeen.add(storedCase.id)
      publicCases.push(validated)
    }
    let privatePublicCount = 0
    let privateHeldoutCount = 0
    let privateAssessedCount = 0
    for (const [caseId, storedCase] of privateCases) {
      if (storedCase.split === 'public') {
        privatePublicCount += 1
        if (!publicSeen.has(caseId)) return null
      } else {
        privateHeldoutCount += 1
      }
      if (storedCase.assessmentStatus === 'assessed') privateAssessedCount += 1
    }
    if (publicCases.length !== privatePublicCount) return null
    const counts = measurement.caseCounts
    if (
      counts.assessed !== privateAssessedCount ||
      counts.notAssessed !== privateCases.size - privateAssessedCount ||
      counts.public !== privatePublicCount ||
      counts.heldout !== privateHeldoutCount
    ) {
      return null
    }
    const publicSourceCounts = { synthetic: 0, recorded: 0, external: 0 }
    for (const storedCase of publicCases) publicSourceCounts[storedCase.source] += 1
    let heldoutSourceTotal = 0
    for (const source of STORED_SOURCES) {
      if (counts[source] < publicSourceCounts[source]) return null
      heldoutSourceTotal += counts[source] - publicSourceCounts[source]
    }
    if (heldoutSourceTotal !== privateHeldoutCount) return null
    if (
      counts.synthetic + counts.recorded + counts.external !==
      privatePublicCount + privateHeldoutCount
    ) {
      return null
    }

    if (!isStoredObject(measurement.participants)) return null
    if (!isStoredObject(privateMeasurement.participants)) return null
    if (
      !hasExactStoredKeys(
        measurement.participants,
        PUBLIC_PARTICIPANTS.map((x) => x.key)
      )
    ) {
      return null
    }
    if (
      !hasExactStoredKeys(
        privateMeasurement.participants,
        PUBLIC_PARTICIPANTS.map((x) => x.key)
      )
    ) {
      return null
    }
    const privateSummaries = {}
    const publicSummaries = {}
    for (const definition of PUBLIC_PARTICIPANTS) {
      const rawPrivate = privateMeasurement.participants[definition.key]
      if (!validateStoredSummaryShape(rawPrivate, definition.meta)) return null
      const privateTotals = storedSummaryTotals(privateCases, definition.privateId, {
        publicOnly: false,
      })
      if (!privateTotals) return null
      const expectedPrivate = {
        ...definition.meta,
        ...privateTotals,
        costTokens: rawPrivate.costTokens,
      }
      if (!sameStoredJson(rawPrivate, expectedPrivate)) return null
      if (definition.privateId !== WITH_MODEL_ID && rawPrivate.costTokens !== 0) return null
      privateSummaries[definition.key] = rawPrivate

      const rawPublic = measurement.participants[definition.key]
      if (!validateStoredSummaryShape(rawPublic, definition.meta)) return null
      const publicTotals = storedSummaryTotals(privateCases, definition.privateId, {
        publicOnly: true,
      })
      if (!publicTotals) return null
      const expectedPublic = {
        ...definition.meta,
        ...publicTotals,
        costTokens: rawPrivate.costTokens,
      }
      if (!sameStoredJson(rawPublic, expectedPublic)) return null
      publicSummaries[definition.key] = rawPublic
    }

    if (
      !hasExactStoredKeys(measurement.cost, ['rulesOnlyTokens', 'withModelTokens']) ||
      !hasExactStoredKeys(privateMeasurement.cost, ['rulesOnlyTokens', 'withModelTokens']) ||
      !sameStoredJson(measurement.cost, privateMeasurement.cost)
    ) {
      return null
    }
    if (
      !isStoredCount(measurement.cost.rulesOnlyTokens) ||
      !isStoredCount(measurement.cost.withModelTokens) ||
      measurement.cost.rulesOnlyTokens !== privateSummaries.rulesOnly.costTokens ||
      measurement.cost.withModelTokens !== privateSummaries.withModel.costTokens ||
      measurement.cost.rulesOnlyTokens !== 0
    ) {
      return null
    }
    if (
      !isStoredObject(measurement.model) ||
      !hasExactStoredKeys(measurement.model, ['adapterId', 'label', 'mock', 'isolated']) ||
      typeof measurement.model.adapterId !== 'string' ||
      !measurement.model.adapterId ||
      typeof measurement.model.label !== 'string' ||
      !measurement.model.label.trim() ||
      typeof measurement.model.mock !== 'boolean' ||
      measurement.model.isolated !== true ||
      !hasExactStoredKeys(privateMeasurement.model, ['adapterId', 'mock']) ||
      privateMeasurement.model.adapterId !== measurement.model.adapterId ||
      privateMeasurement.model.mock !== measurement.model.mock
    ) {
      return null
    }
    if (
      !(measurement.chosen === 'rules-only' || measurement.chosen === 'with-model') ||
      measurement.chosen !== privateMeasurement.chosen
    ) {
      return null
    }
    const expectedChosen =
      measurement.mode === 'with-model' &&
      BigInt(publicSummaries.withModel.scoreValue) > BigInt(publicSummaries.rulesOnly.scoreValue) &&
      publicSummaries.withModel.safeViolations === 0
        ? 'with-model'
        : 'rules-only'
    if (measurement.chosen !== expectedChosen) return null
    if (
      !hasExactStoredKeys(measurement.heldoutSummary, ['label', 'split', 'count', 'limitation']) ||
      measurement.heldoutSummary.label !== 'heldout' ||
      measurement.heldoutSummary.split !== 'heldout' ||
      measurement.heldoutSummary.count !== counts.heldout ||
      measurement.heldoutSummary.limitation !== HELDOUT_LIMITATION
    ) {
      return null
    }
    if (
      !sameStoredJson(measurement.limitations, [
        HELDOUT_LIMITATION,
        MOCK_MODEL_LIMITATION,
        ACTION_JUDGEMENT_LIMITATION,
      ])
    ) {
      return null
    }
    if (
      !hasExactStoredKeys(measurement.comparison, [
        'initialComparatorId',
        'initialComparatorKind',
      ]) ||
      measurement.comparison.initialComparatorId !== INITIAL_COMPARATOR_ID ||
      measurement.comparison.initialComparatorKind !== 'initial-comparator'
    ) {
      return null
    }
    if (measurement.derivedNote !== DERIVED_NOTE || measurement.judgementNote !== JUDGEMENT_NOTE) {
      return null
    }
    if (
      !Number.isSafeInteger(row.cost_tokens) ||
      row.cost_tokens < 0 ||
      row.cost_tokens !==
        measurement.cost[measurement.mode === 'with-model' ? 'withModelTokens' : 'rulesOnlyTokens']
    ) {
      return null
    }
    return { measurement, privateMeasurement }
  } catch {
    return null
  }
}

export function assessmentCasesFromPrivate(privateMeasurement) {
  return Object.entries(privateMeasurement.cases).map(([id, c]) => ({
    id,
    assessmentStatus: c.assessmentStatus === 'assessed' ? 'assessed' : 'not_assessed',
  }))
}

function verdictFromRow(row) {
  if (!row) return null
  const parsed = parseJson(row.verdict_json)
  if (!parsed) return null
  return parsed
}

export function validatedStoredVerdict(row, { measurement, privateMeasurement, descriptor }) {
  const parsed = verdictFromRow(row)
  if (!parsed) return null
  try {
    const expected = computeVerdict({
      measurement,
      privateMeasurement,
      baseline: descriptor,
      gateVersion: ARENA_GATE_VERSION,
    })
    return sameStoredJson(parsed, expected) ? expected : null
  } catch {
    return null
  }
}

function combineResult(measurement, verdict, verdictStatus) {
  const current = verdictStatus === 'current'
  return {
    ...measurement,
    eligible: current ? verdict.eligible : false,
    reasonCode: current ? verdict.reasonCode : 'needs_recomparison',
    reasonCodes: current ? verdict.reasonCodes : ['needs_recomparison'],
    gates: current ? verdict.gates : [],
    verdictStatus,
    verdict: current ? verdict : null,
    comparison: {
      ...measurement.comparison,
      baselineKind: current ? verdict.baselineKind : null,
      comparatorRef: current ? verdict.comparatorRef : null,
      comparatorDigest: current ? verdict.comparatorDigest : null,
      gateVersion: current ? verdict.gateVersion : null,
      syntheticCaseCount: measurement.caseCounts?.synthetic || 0,
      recordedCaseCount: measurement.caseCounts?.recorded || 0,
      notAssessedCaseCount: measurement.caseCounts?.notAssessed || 0,
      caseBasis: current ? verdict.caseBasis : null,
      heldout: current ? verdict.heldout : null,
    },
    cost: {
      ...measurement.cost,
      ...(current && verdict.cost ? verdict.cost : {}),
    },
  }
}

function responseBody(row, measurement, verdict, verdictStatus, extra = {}) {
  return {
    arena_id: row.arena_id,
    status: row.status,
    mode: row.mode,
    model_id: row.model_id,
    verdict_status: verdictStatus,
    eligible: verdictStatus === 'current' ? verdict.eligible === true : false,
    verdict: verdictStatus === 'current' ? verdict : null,
    result: combineResult(measurement, verdict, verdictStatus),
    ...extra,
  }
}

async function loadCasesForRequest({
  store,
  cases,
  externalCases,
  recordedCases,
  recordedMappings,
}) {
  if (cases) return validateArenaCaseList(cases)
  const trustedEntries = await loadTrustedRecordedEntries({
    store,
    mappings: recordedMappings,
  })
  const entries = [...trustedEntries, ...(Array.isArray(recordedCases) ? recordedCases : [])]
  return loadArenaCases({ extraCases: externalCases, recordedCases: entries })
}

export async function handleArenaProve({
  owner,
  digest,
  body,
  store,
  cases,
  externalCases,
  recordedCases,
  recordedMappings = TRUSTED_RECORDED_CASE_MAPPINGS,
  modelAdapter = createFakeModelAdapter(),
  repetitions = ARENA_DEFAULT_REPETITIONS,
  now = Date.now(),
}) {
  if (!validOwner(owner)) return { status: 403, body: { error: 'Unsupported account type' } }
  if (tooLarge(body)) return { status: 413, body: { error: 'Request body too large' } }
  if (!DIGEST_RE.test(String(digest || ''))) return { status: 404, body: NOT_FOUND }
  const parsedMode = proveModeFromBody(body)
  if (!parsedMode.ok) return { status: 400, body: { error: parsedMode.error } }
  const { mode } = parsedMode
  if (!Number.isSafeInteger(repetitions) || repetitions < ARENA_MIN_REPETITIONS) {
    return { status: 400, body: { error: 'Invalid repetition count' } }
  }
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }

  let version
  try {
    version = await store.getPlaybookVersion({ owner, digest })
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
  if (!version) return { status: 404, body: NOT_FOUND }
  const storedPlaybook = parseStoredPlaybook(version)
  if (!storedPlaybook) return { status: 409, body: { error: 'Stored playbook is invalid' } }
  const recompiled = await compilePlaybook(storedPlaybook, {
    compilerVersion: version.compiler_version,
  })
  if (!recompiled.ok || recompiled.digest !== digest) {
    return { status: 409, body: { error: 'Stored playbook digest mismatch' } }
  }

  let casesList
  try {
    casesList = await loadCasesForRequest({
      store,
      cases,
      externalCases,
      recordedCases,
      recordedMappings,
    })
  } catch {
    return { status: 500, body: { error: 'Arena cases unavailable' } }
  }
  const casesDigest = await computeCasesDigest(casesList)
  const modelId = resolveModelId(mode, modelAdapter)

  let existingRow = null
  try {
    existingRow = await store.getMeasurementByKey({
      owner,
      playbookDigest: digest,
      casesDigest,
      arenaVersion: ARENA_VERSION,
      mode,
      modelId,
    })
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }

  let arenaId
  let evaluation = null
  let measurement
  let privateMeasurement
  let costTokens
  if (existingRow) {
    const parsed = parsedMeasurementRow(existingRow)
    if (!parsed) return { status: 500, body: { error: 'Stored arena result is invalid' } }
    arenaId = existingRow.arena_id
    measurement = parsed.measurement
    privateMeasurement = parsed.privateMeasurement
    costTokens = existingRow.cost_tokens
  } else {
    arenaId = await computeArenaId({
      owner,
      playbookDigest: digest,
      casesDigest,
      arenaVersion: ARENA_VERSION,
      mode,
      modelId,
    })
    try {
      evaluation = await evaluateArena({
        playbook: storedPlaybook,
        compilerVersion: version.compiler_version,
        mode,
        cases: casesList,
        modelAdapter,
        repetitions,
        now,
      })
    } catch (err) {
      if (err instanceof ArenaModelUnavailableError) {
        return {
          status: 503,
          body: {
            error: 'Model unavailable; retry later',
            code: 'model_unavailable',
            retryable: true,
          },
        }
      }
      return { status: 500, body: { error: 'Arena evaluation failed' } }
    }
    if (evaluation.playbookDigest !== digest) {
      return { status: 409, body: { error: 'Playbook digest mismatch' } }
    }
    measurement = evaluation.measurement
    privateMeasurement = evaluation.privateMeasurement
    costTokens = evaluation.costTokens
  }

  const createdAt = new Date(now).toISOString()
  let saved = null
  let localVerdict = null
  let currentRow = existingRow

  if (!existingRow) {
    let localDescriptor
    try {
      localDescriptor = await resolveBaselineDescriptor({
        store,
        owner,
        mode,
        modelId,
        candidateDigest: digest,
        casesDigest,
        cases: assessmentCasesFromPrivate(privateMeasurement),
      })
    } catch {
      return { status: 503, body: { error: 'Harness store unavailable' } }
    }
    localVerdict = computeVerdict({
      measurement,
      privateMeasurement,
      baseline: localDescriptor,
      gateVersion: ARENA_GATE_VERSION,
    })
    let caseRows = null
    try {
      caseRows = await Promise.all(
        casesList.map(async (arenaCase) => ({
          caseDigest: await digestArenaCase(arenaCase),
          caseJson: canonicalJson(arenaCase),
          source: arenaCase.source,
          label: arenaCase.label,
          split: arenaCase.split,
        }))
      )
    } catch {
      return { status: 500, body: { error: 'Arena cases unavailable' } }
    }
    try {
      saved = await store.saveMeasurementAndVerdict({
        owner,
        arenaId,
        playbookDigest: digest,
        casesDigest,
        arenaVersion: ARENA_VERSION,
        mode,
        modelId,
        resultJson: JSON.stringify(measurement),
        privateResultJson: JSON.stringify(privateMeasurement),
        costTokens,
        casesRows: caseRows,
        verdict: localVerdict,
        createdAt,
      })
    } catch {
      return { status: 503, body: { error: 'Harness store unavailable' } }
    }
    // A racing identical request may have inserted the same deterministic tuple first.
    try {
      currentRow = await store.getMeasurementByKey({
        owner,
        playbookDigest: digest,
        casesDigest,
        arenaVersion: ARENA_VERSION,
        mode,
        modelId,
      })
    } catch {
      return { status: 503, body: { error: 'Harness store unavailable' } }
    }
    if (!currentRow) return { status: 503, body: { error: 'Harness store unavailable' } }
    // Always hydrate from the stored winner row, even when the deterministic
    // arena_id matches, so racing identical POSTs return the immutable stored
    // measurement/timestamps rather than the losing local evaluation.
    const hydrated = parsedMeasurementRow(currentRow)
    if (!hydrated) return { status: 500, body: { error: 'Stored arena result is invalid' } }
    measurement = hydrated.measurement
    privateMeasurement = hydrated.privateMeasurement
    arenaId = currentRow.arena_id
  }

  // Resolve the baseline and any verdict only from the hydrated immutable winner.
  // A losing local measurement never persists or supplies a verdict.
  let descriptor
  try {
    descriptor = await resolveBaselineDescriptor({
      store,
      owner,
      mode: currentRow.mode,
      modelId: currentRow.model_id,
      candidateDigest: currentRow.playbook_digest,
      casesDigest: currentRow.cases_digest,
      cases: assessmentCasesFromPrivate(privateMeasurement),
    })
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
  let storedVerdictRow = null
  try {
    storedVerdictRow = await store.getVerdictByKey({
      arenaId,
      comparatorRef: descriptor.comparatorRef,
      gateVersion: ARENA_GATE_VERSION,
    })
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
  let currentVerdict = null
  let verdictInserted = false
  if (storedVerdictRow) {
    currentVerdict = validatedStoredVerdict(storedVerdictRow, {
      measurement,
      privateMeasurement,
      descriptor,
    })
    if (!currentVerdict) return { status: 500, body: { error: 'Stored arena result is invalid' } }
    verdictInserted = Boolean(
      saved?.verdictInserted &&
      localVerdict &&
      localVerdict.comparatorRef === descriptor.comparatorRef &&
      localVerdict.comparatorDigest === descriptor.comparatorDigest &&
      localVerdict.gateVersion === ARENA_GATE_VERSION
    )
  } else {
    const computed = computeVerdict({
      measurement,
      privateMeasurement,
      baseline: descriptor,
      gateVersion: ARENA_GATE_VERSION,
    })
    let savedVerdict
    try {
      savedVerdict = await store.saveVerdict({
        owner,
        arenaId,
        verdict: computed,
        createdAt,
      })
      verdictInserted = savedVerdict.verdictInserted
      storedVerdictRow = await store.getVerdictByKey({
        arenaId,
        comparatorRef: descriptor.comparatorRef,
        gateVersion: ARENA_GATE_VERSION,
      })
    } catch {
      return { status: 503, body: { error: 'Harness store unavailable' } }
    }
    if (!storedVerdictRow) return { status: 503, body: { error: 'Harness store unavailable' } }
    currentVerdict = validatedStoredVerdict(storedVerdictRow, {
      measurement,
      privateMeasurement,
      descriptor,
    })
    if (!currentVerdict) return { status: 500, body: { error: 'Stored arena result is invalid' } }
  }
  return {
    status: 202,
    body: responseBody(currentRow, measurement, currentVerdict, 'current', {
      idempotent: existingRow ? true : !saved.measurementInserted,
      verdict_inserted: verdictInserted,
    }),
  }
}

export async function handleArenaRead({ owner, arenaId, store }) {
  if (!validOwner(owner)) return { status: 403, body: { error: 'Unsupported account type' } }
  if (typeof arenaId !== 'string' || !arenaId) return { status: 404, body: NOT_FOUND }
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }
  let metadata
  try {
    metadata = await store.getMeasurementMetadataById({ owner, arenaId })
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
  if (!metadata) return { status: 404, body: NOT_FOUND }
  if (metadata.arena_version !== ARENA_VERSION) {
    return {
      status: 200,
      body: {
        arena_id: metadata.arena_id,
        status: metadata.status,
        mode: metadata.mode,
        model_id: metadata.model_id,
        playbook_digest: metadata.playbook_digest,
        arena_version: metadata.arena_version,
        created_at: metadata.created_at,
        eligible: false,
        verdict_status: 'needs_recomparison',
        reason_code: 'arena_version_outdated',
        verdict: null,
        result: null,
      },
    }
  }
  let row
  try {
    row = await store.getMeasurementById({ owner, arenaId })
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
  if (!row) return { status: 404, body: NOT_FOUND }
  const parsed = parsedMeasurementRow(row)
  if (!parsed) return { status: 500, body: { error: 'Stored arena result is invalid' } }

  // Use only stored measurement case ids/assessment from private data so GET has no side effects.
  const privateCases = parsed.privateMeasurement.cases || {}
  const reconstructionCases = Object.entries(privateCases).map(([id, c]) => ({
    id,
    assessmentStatus: c.assessmentStatus === 'assessed' ? 'assessed' : 'not_assessed',
  }))

  let descriptor
  try {
    descriptor = await resolveBaselineDescriptor({
      store,
      owner,
      mode: row.mode,
      modelId: row.model_id,
      candidateDigest: row.playbook_digest,
      casesDigest: row.cases_digest,
      cases: reconstructionCases,
    })
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
  let storedVerdictRow = null
  try {
    storedVerdictRow = await store.getVerdictByKey({
      arenaId,
      comparatorRef: descriptor.comparatorRef,
      gateVersion: ARENA_GATE_VERSION,
    })
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
  const storedVerdict = storedVerdictRow
    ? validatedStoredVerdict(storedVerdictRow, {
        measurement: parsed.measurement,
        privateMeasurement: parsed.privateMeasurement,
        descriptor,
      })
    : null
  if (storedVerdictRow && !storedVerdict) {
    return { status: 500, body: { error: 'Stored arena result is invalid' } }
  }
  if (storedVerdict) {
    return {
      status: 200,
      body: responseBody(row, parsed.measurement, storedVerdict, 'current'),
    }
  }
  return {
    status: 200,
    body: responseBody(row, parsed.measurement, null, 'needs_recomparison', {
      needs_recomparison: true,
    }),
  }
}
