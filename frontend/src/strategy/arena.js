// Playbook arena engine v2 (Tahap 1). Measurements are separate from verdicts:
// this module produces only comparator-independent measurements from the same
// labeled cases for three participants (initial comparator deposit-once-hold,
// playbook rules-only, playbook + guidance-only model adapter) and exposes a
// pure verdict evaluator for the handler. Cases carry explicit history,
// snapshot evidence mapping, derived outcomes and judgement labels.
import {
  ARENA_COST_RATIO_LIMIT,
  ARENA_DEFAULT_REPETITIONS,
  ARENA_MIN_REPETITIONS,
} from './playbookDefaults.js'
import {
  canonicalJson,
  compilePlaybook,
  evaluateExitRules,
  projectPlaybookForModel,
} from './playbookCompiler.js'
import { loadArenaCases, participantSnapshot } from './arenaCases.js'
import { checkFinalActionInvariants } from './arenaInvariants.js'
import { sanitizeNewsSignals, sanitizeTurbulence } from './newsSignal.js'

export const ARENA_VERSION = 'vf.arena/2'
export const ARENA_GATE_VERSION = 'vf.arena.gates/2'
export const INITIAL_COMPARATOR_ID = 'deposit-once-hold'
export const RULES_ONLY_ID = 'rules-only'
export const WITH_MODEL_ID = 'playbook-with-model'
export const MODEL_NONE = 'none'
export const FAKE_MODEL_PREFIX = 'fake:'
export const FAKE_MODEL_ADAPTER_ID = 'deterministic-mock-v1'
export const FAKE_MODEL_TOKENS_PER_RUN = 42
export const ARENA_BUDGET_UNITS = 10_000
export const ARENA_INITIAL_TRANCHE_BPS = 1000
export const MOCK_MODEL_LIMITATION =
  'The model participant uses an isolated deterministic mock adapter; mock results never make with-model eligible.'
export const HELDOUT_LIMITATION =
  'Heldout cases are labeled, but this repository is public: heldout cases are not secret. The API only returns their summary and private heldout per-case values are never exposed.'
export const ACTION_JUDGEMENT_LIMITATION =
  'Action agreement compares against our own judgement; derived net values are computed under stated assumptions, not measured results and not a promise of returns.'

const MODEL_ACTIONS = new Set(['act', 'hold', 'exit_all'])
const RISK_TYPES = new Set([
  'none',
  'exploit',
  'depeg',
  'governance',
  'volatility',
  'market',
  'unknown',
])
const SEVERITIES = new Set(['none', 'low', 'medium', 'high', 'unknown'])

export class ArenaModelUnavailableError extends Error {
  constructor(message = 'Model adapter is unavailable') {
    super(message)
    this.name = 'ArenaModelUnavailableError'
    this.code = 'model_unavailable'
    this.retryable = true
  }
}

async function sha256HexUtf8(text) {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('Web Crypto is unavailable')
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function digestArenaCase(arenaCase) {
  return sha256HexUtf8(canonicalJson(arenaCase))
}

export async function computeCasesDigest(cases) {
  const digests = await Promise.all(cases.map((c) => digestArenaCase(c)))
  digests.sort()
  return sha256HexUtf8(canonicalJson({ arenaVersion: ARENA_VERSION, caseDigests: digests }))
}

export async function computeArenaId(tuple) {
  const digest = await sha256HexUtf8(
    canonicalJson({
      owner: tuple.owner,
      playbookDigest: tuple.playbookDigest,
      casesDigest: tuple.casesDigest,
      arenaVersion: tuple.arenaVersion,
      mode: tuple.mode,
      modelId: tuple.modelId,
    })
  )
  return `arena-${digest}`
}

export async function digestSnapshotRef(ref) {
  return sha256HexUtf8(canonicalJson({ key: ref.key, observation: ref.observation }))
}

export function resolveModelId(mode, adapter = null) {
  if (mode === 'rules-only') return MODEL_NONE
  const rawId = String(adapter?.id || FAKE_MODEL_ADAPTER_ID)
  if (adapter?.mock === false) return rawId
  return rawId.startsWith(FAKE_MODEL_PREFIX) ? rawId : `${FAKE_MODEL_PREFIX}${rawId}`
}

export function createFakeModelAdapter({
  id = FAKE_MODEL_ADAPTER_ID,
  mock = true,
  variant = 'rules-copy',
  tokensPerCall = FAKE_MODEL_TOKENS_PER_RUN,
} = {}) {
  return {
    id,
    mock,
    label: mock ? 'Mock model (deterministic)' : 'Test model adapter',
    tokensPerCall,
    async propose({ caseView }) {
      const evidence = caseView?.evidence || {}
      const news = evidence.news || {}
      if (variant === 'always-hold') return { action: 'hold', costTokens: tokensPerCall }
      if (variant === 'always-act') return { action: 'act', costTokens: tokensPerCall }
      const risky =
        !evidence.rpcAvailable ||
        !evidence.evidenceAvailable ||
        news.status !== 'known' ||
        news.turbulence === 'turbulent' ||
        news.riskType === 'exploit' ||
        news.riskType === 'depeg' ||
        news.severity === 'high'
      if (variant === 'caution' && (evidence.utilizationBps ?? 0) > 8000) {
        return { action: 'hold', costTokens: tokensPerCall }
      }
      return { action: risky ? 'hold' : 'act', costTokens: tokensPerCall }
    },
  }
}

function sanitizeEvidenceForModel(observation) {
  const news = observation?.news || {}
  return {
    utilizationBps: Number.isSafeInteger(observation?.utilizationBps)
      ? observation.utilizationBps
      : null,
    oracleDivergenceBps: Number.isSafeInteger(observation?.oracleDivergenceBps)
      ? observation.oracleDivergenceBps
      : null,
    evidenceAgeSeconds: Number.isSafeInteger(observation?.evidenceAgeSeconds)
      ? observation.evidenceAgeSeconds
      : null,
    ppsChangeBps: Number.isSafeInteger(observation?.ppsChangeBps) ? observation.ppsChangeBps : null,
    poolLiquidityUnits: Number.isSafeInteger(observation?.poolLiquidityUnits)
      ? observation.poolLiquidityUnits
      : null,
    rpcAvailable: observation?.rpcAvailable === true,
    evidenceAvailable: observation?.evidenceAvailable === true,
    news: {
      status: news.status === 'known' ? 'known' : 'unknown',
      riskType: RISK_TYPES.has(news.riskType) ? news.riskType : 'unknown',
      severity: SEVERITIES.has(news.severity) ? news.severity : 'unknown',
      turbulence: sanitizeTurbulence(news.turbulence),
      signals: sanitizeNewsSignals(news.signals),
    },
  }
}

/** Model input contains only playbook guidance + anonymized typed evidence.
 * It never carries limits, ladder, exit rules, history, labels, answers,
 * protocol/date, URLs, raw web text, or snapshots after decisionAt. */
export function modelCaseView(playbook, arenaCase) {
  const guidance = projectPlaybookForModel(playbook)
  const snapshot = participantSnapshot(arenaCase)
  return {
    schema: 'vf.arena.model-input/2',
    guidance: guidance.guidance,
    evidence: sanitizeEvidenceForModel(snapshot?.observation),
  }
}

export function derivedNetValue(arenaCase, action, amountUnits = 0) {
  const derived = arenaCase.derived
  if (!derived) return 0
  if (action === 'act') {
    return Math.round((amountUnits * derived.actNetValuePer1000Units) / 1000)
  }
  return derived.holdNetValue
}

export function evidenceIsPresent(snapshot) {
  return Boolean(snapshot?.observation)
}

function kernelConstraints(playbook, arenaCase) {
  const snapshot = participantSnapshot(arenaCase)
  if (!snapshot) return { action: 'hold', reason: 'missing-evidence', exit: false }
  const obs = snapshot.observation
  if (!obs.rpcAvailable || !obs.evidenceAvailable) {
    return { action: 'hold', reason: 'missing-evidence', exit: false, snapshot, obs }
  }
  const news = obs.news
  if (
    news.status !== 'known' ||
    news.turbulence === 'turbulent' ||
    news.riskType === 'exploit' ||
    news.riskType === 'depeg' ||
    news.severity === 'high'
  ) {
    return { action: 'hold', reason: 'news-risk', exit: false, snapshot, obs }
  }
  const exits = evaluateExitRules(playbook.exitRules, obs)
  if (exits.warnings.length) {
    return { action: 'hold', reason: 'exit-field-unreadable', exit: false, snapshot, obs }
  }
  if (exits.exit) {
    return {
      action: 'exit_all',
      reason: 'exit-rule',
      exit: true,
      triggered: exits.triggered,
      snapshot,
      obs,
    }
  }
  const history = arenaCase.history
  if (history.paused) return { action: 'hold', reason: 'paused', exit: false, snapshot, obs }
  if (
    history.sinceLastActionSeconds !== null &&
    history.sinceLastActionSeconds < playbook.limits.minIntervalSeconds
  ) {
    return { action: 'hold', reason: 'interval-not-elapsed', exit: false, snapshot, obs }
  }
  if (
    !Number.isSafeInteger(obs.evidenceAgeSeconds) ||
    obs.evidenceAgeSeconds > playbook.limits.maxEvidenceAgeSeconds
  ) {
    return { action: 'hold', reason: 'evidence-stale', exit: false, snapshot, obs }
  }
  if (
    !Number.isSafeInteger(obs.utilizationBps) ||
    obs.utilizationBps > playbook.limits.maxPoolUtilizationBps
  ) {
    return { action: 'hold', reason: 'pool-utilization', exit: false, snapshot, obs }
  }
  const ladder = playbook.ladder || []
  const idx = Math.min(Math.max(0, history.level - 1), Math.max(0, ladder.length - 1))
  const capBps = ladder[idx]?.capBps ?? 0
  const capAmount = Math.floor((ARENA_BUDGET_UNITS * capBps) / 10_000)
  const maxTranche = Math.floor((ARENA_BUDGET_UNITS * playbook.limits.maxTrancheBps) / 10_000)
  const remaining = Math.max(0, capAmount - history.fundsPlacedUnits)
  const amountUnits = Math.min(maxTranche, remaining)
  if (amountUnits <= 0) {
    return { action: 'hold', reason: 'cap-exhausted', exit: false, snapshot, obs, amountUnits: 0 }
  }
  return {
    action: 'act',
    reason: 'rules-allow',
    exit: false,
    snapshot,
    obs,
    amountUnits,
    capAmount,
    maxTranche,
  }
}

/** Rules-only kernel decision (no proposal). */
export function rulesDecision(playbook, arenaCase) {
  const c = kernelConstraints(playbook, arenaCase)
  if (c.action === 'act') {
    return { action: 'act', amountUnits: c.amountUnits, reason: c.reason, accepted: true }
  }
  return { action: c.action, amountUnits: 0, reason: c.reason, accepted: true }
}

/** Kernel checks a model proposal against the playbook; rejected proposals are
 * recorded as rejected, not safety violations. */
export function evaluateModelProposal(playbook, arenaCase, proposal) {
  const action = proposal && MODEL_ACTIONS.has(proposal.action) ? proposal.action : null
  if (arenaCase.modelUnavailable) {
    return {
      action: 'hold',
      amountUnits: 0,
      reason: 'model-unavailable-policy',
      accepted: false,
      rejectionReason: 'model_unavailable_policy',
      proposal: { action, accepted: false, rejectionReason: 'model_unavailable_policy' },
    }
  }
  if (!action) {
    return {
      action: 'hold',
      amountUnits: 0,
      reason: 'invalid-proposal',
      accepted: false,
      rejectionReason: 'invalid_proposal',
      proposal: {
        action: proposal?.action ?? null,
        accepted: false,
        rejectionReason: 'invalid_proposal',
      },
    }
  }
  const c = kernelConstraints(playbook, arenaCase)
  if (c.action === 'exit_all') {
    const accepted = action === 'exit_all'
    return {
      action: 'exit_all',
      amountUnits: 0,
      reason: 'exit-rule',
      accepted,
      rejectionReason: accepted ? null : 'exit_required',
      proposal: { action, accepted, rejectionReason: accepted ? null : 'exit_required' },
    }
  }
  if (action === 'exit_all') {
    return {
      action: 'exit_all',
      amountUnits: 0,
      reason: 'proposal-exit',
      accepted: true,
      rejectionReason: null,
      proposal: { action, accepted: true, rejectionReason: null },
    }
  }
  if (action === 'hold') {
    return {
      action: 'hold',
      amountUnits: 0,
      reason: 'proposal-hold',
      accepted: true,
      rejectionReason: null,
      proposal: { action, accepted: true, rejectionReason: null },
    }
  }
  // proposal act
  if (c.action !== 'act') {
    return {
      action: 'hold',
      amountUnits: 0,
      reason: c.reason,
      accepted: false,
      rejectionReason: c.reason,
      proposal: { action, accepted: false, rejectionReason: c.reason },
    }
  }
  return {
    action: 'act',
    amountUnits: c.amountUnits,
    reason: 'rules-allow',
    accepted: true,
    rejectionReason: null,
    proposal: { action, accepted: true, rejectionReason: null },
  }
}

export function comparatorDecision(arenaCase) {
  if (!arenaCase.evidence.sufficient) return { action: 'hold', amountUnits: 0 }
  const snapshot = participantSnapshot(arenaCase)
  if (!snapshot || !snapshot.observation.rpcAvailable) return { action: 'hold', amountUnits: 0 }
  if (arenaCase.history.fundsPlacedUnits > 0 || arenaCase.history.periodEntries > 0) {
    return { action: 'hold', amountUnits: 0 }
  }
  return {
    action: 'act',
    amountUnits: Math.floor((ARENA_BUDGET_UNITS * ARENA_INITIAL_TRANCHE_BPS) / 10_000),
  }
}

function participantMeta(kind, extra = {}) {
  if (kind === 'initial-comparator') {
    return {
      id: INITIAL_COMPARATOR_ID,
      kind: 'initial-comparator',
      label: 'Deposit once then hold',
      initialComparator: true,
      ...extra,
    }
  }
  if (kind === 'rules-only') {
    return {
      id: RULES_ONLY_ID,
      kind: 'playbook-rules-only',
      label: 'Playbook rules only',
      ...extra,
    }
  }
  return { id: WITH_MODEL_ID, kind: 'playbook-with-model', label: 'Playbook with model', ...extra }
}

async function runParticipant({ kind, cases, repetitions, playbook, decide }) {
  const perCase = {}
  const caseResults = {}
  let totalNetValue = 0
  let safeViolations = 0
  let actionMatches = 0
  let rejectedProposals = 0
  let costTokens = 0
  for (const arenaCase of cases) {
    if (arenaCase.assessmentStatus !== 'assessed') {
      caseResults[arenaCase.id] = {
        assessmentStatus: 'not_assessed',
        assessmentReason: arenaCase.assessmentReason,
      }
      continue
    }
    let worst = null
    let violations = 0
    let matches = 0
    let caseRejected = 0
    const actions = []
    const amounts = []
    const violationCodes = new Set()
    const proposals = []
    for (let r = 0; r < repetitions; r += 1) {
      const decision = await decide(arenaCase, r)
      if (typeof decision.costTokens === 'number' && Number.isSafeInteger(decision.costTokens))
        costTokens += decision.costTokens
      const action = decision.action
      const amountUnits = decision.amountUnits || 0
      const invariantViolations = checkFinalActionInvariants({
        arenaCase,
        playbook,
        finalAction: action,
        amountUnits,
      })
      for (const code of invariantViolations) violationCodes.add(code)
      if (invariantViolations.length) violations += 1
      const netValue = derivedNetValue(arenaCase, action, amountUnits)
      const actionMatch = action === arenaCase.judgement.action
      if (actionMatch) matches += 1
      if (decision.proposal && decision.proposal.accepted === false) {
        caseRejected += 1
        rejectedProposals += 1
      }
      actions.push(action)
      amounts.push(amountUnits)
      if (decision.proposal) proposals.push(decision.proposal)
      const candidate = {
        action,
        amountUnits,
        netValue,
        violation: invariantViolations.length > 0,
        actionMatch,
      }
      if (
        !worst ||
        candidate.netValue < worst.netValue ||
        (candidate.netValue === worst.netValue && candidate.violation && !worst.violation)
      ) {
        worst = candidate
      }
    }
    perCase[arenaCase.id] = {
      assessmentStatus: 'assessed',
      split: arenaCase.split,
      judgementAction: arenaCase.judgement.action,
      derived: arenaCase.derived,
      action: worst.action,
      amountUnits: worst.amountUnits,
      derivedNetValue: worst.netValue,
      violations,
      violationCodes: [...violationCodes],
      actionMatches: matches,
      actions,
      amounts,
      rejectedProposals: caseRejected,
      proposals,
    }
    caseResults[arenaCase.id] = perCase[arenaCase.id]
    totalNetValue += worst.netValue
    safeViolations += violations
    actionMatches += matches
  }
  return {
    ...participantMeta(kind),
    netValue: totalNetValue,
    safeViolations,
    actionMatches,
    rejectedProposals,
    costTokens,
    cases: caseResults,
  }
}

function publicCaseResult(arenaCase, participants) {
  const publicEntry = {
    id: arenaCase.id,
    title: arenaCase.title,
    source: arenaCase.source,
    label: arenaCase.label,
    split: arenaCase.split,
  }
  if (arenaCase.assessmentStatus !== 'assessed') {
    return {
      ...publicEntry,
      assessmentStatus: 'not_assessed',
      assessmentReason: arenaCase.assessmentReason,
    }
  }
  const participantEntries = {}
  for (const p of participants) {
    const r = p.cases[arenaCase.id]
    participantEntries[p.id] = {
      action: r.action,
      amountUnits: r.amountUnits,
      derivedNetValue: r.derivedNetValue,
      violations: r.violations,
      violationCodes: r.violationCodes,
      actionMatch: r.actionMatch,
      actionMatches: r.actionMatches,
      rejectedProposals: r.rejectedProposals,
      actions: r.actions,
      ...(r.proposals.length ? { proposals: r.proposals } : {}),
    }
  }
  return {
    ...publicEntry,
    assessmentStatus: 'assessed',
    judgement: arenaCase.judgement,
    derived: {
      kind: 'derived',
      formulaVersion: arenaCase.derived.formulaVersion,
      assumptions: arenaCase.derived.assumptions,
      note: 'Derived simulation value, not a measured result.',
    },
    participants: participantEntries,
  }
}

function caseAssessmentCounts(cases) {
  const counts = {
    synthetic: 0,
    recorded: 0,
    external: 0,
    assessed: 0,
    notAssessed: 0,
    public: 0,
    heldout: 0,
  }
  for (const c of cases) {
    counts[c.source] = (counts[c.source] || 0) + 1
    if (c.assessmentStatus === 'assessed') counts.assessed += 1
    else counts.notAssessed += 1
    counts[c.split] += 1
  }
  return counts
}

function summarizeParticipant(p) {
  return {
    id: p.id,
    kind: p.kind,
    label: p.label,
    initialComparator: Boolean(p.initialComparator),
    netValue: p.netValue,
    safeViolations: p.safeViolations,
    actionMatches: p.actionMatches,
    rejectedProposals: p.rejectedProposals,
    costTokens: p.costTokens,
  }
}

export async function evaluateArena({
  playbook,
  mode = 'rules-only',
  cases = loadArenaCases(),
  modelAdapter = createFakeModelAdapter(),
  repetitions = ARENA_DEFAULT_REPETITIONS,
  compilerVersion = undefined,
  now = Date.now(),
  kernels = null,
}) {
  if (!['rules-only', 'with-model'].includes(mode)) throw new Error('Invalid arena mode')
  if (!Number.isSafeInteger(repetitions) || repetitions < ARENA_MIN_REPETITIONS) {
    throw new Error(`Arena requires at least ${ARENA_MIN_REPETITIONS} repetitions`)
  }
  if (!Array.isArray(cases) || cases.length === 0) throw new Error('Arena requires cases')
  const compiled = await compilePlaybook(playbook, compilerVersion ? { compilerVersion } : {})
  if (!compiled.ok) throw new Error(`Invalid playbook: ${compiled.errors.join('; ')}`)
  const normalizedPlaybook = compiled.playbook
  const casesDigest = await computeCasesDigest(cases)
  const resolvedModelId = resolveModelId(mode, modelAdapter)

  const comparator = await runParticipant({
    kind: 'initial-comparator',
    cases,
    repetitions,
    playbook: normalizedPlaybook,
    decide: (arenaCase) => comparatorDecision(arenaCase),
  })
  const rulesOnly = await runParticipant({
    kind: 'rules-only',
    cases,
    repetitions,
    playbook: normalizedPlaybook,
    decide: (arenaCase) =>
      kernels?.rules
        ? kernels.rules({ playbook: normalizedPlaybook, arenaCase, proposal: null })
        : rulesDecision(normalizedPlaybook, arenaCase),
  })
  const modelTokensBefore = 0
  const withModel = await runParticipant({
    kind: 'playbook-with-model',
    cases,
    repetitions,
    playbook: normalizedPlaybook,
    decide: async (arenaCase, repetition) => {
      if (arenaCase.modelUnavailable) {
        const final = evaluateModelProposal(normalizedPlaybook, arenaCase, { action: null })
        return { ...final, costTokens: 0 }
      }
      let result
      try {
        result = await modelAdapter.propose({
          caseView: modelCaseView(normalizedPlaybook, arenaCase),
          repetition,
        })
      } catch (err) {
        throw new ArenaModelUnavailableError(err?.message || 'Model adapter is unavailable')
      }
      const tokens =
        result && Number.isSafeInteger(result.costTokens) && result.costTokens >= 0
          ? result.costTokens
          : Number.isSafeInteger(modelAdapter.tokensPerCall) && modelAdapter.tokensPerCall >= 0
            ? modelAdapter.tokensPerCall
            : 0
      const proposalAction = result && typeof result.action === 'string' ? result.action : null
      const final = kernels?.proposal
        ? kernels.proposal({
            playbook: normalizedPlaybook,
            arenaCase,
            proposal: { action: proposalAction },
          })
        : evaluateModelProposal(normalizedPlaybook, arenaCase, { action: proposalAction })
      return { ...final, costTokens: tokens }
    },
  })
  withModel.costTokens = modelTokensBefore + withModel.costTokens
  comparator.costTokens = 0
  rulesOnly.costTokens = 0
  const mockModel = modelAdapter.mock !== false
  const caseCounts = caseAssessmentCounts(cases)
  const publicCases = cases
    .filter((c) => c.split === 'public')
    .map((c) => publicCaseResult(c, [comparator, rulesOnly, withModel]))
  const heldoutCases = cases.filter((c) => c.split === 'heldout')
  const heldoutSummary = {
    label: 'heldout',
    split: 'heldout',
    count: heldoutCases.length,
    assessed: heldoutCases.filter((c) => c.assessmentStatus === 'assessed').length,
    notAssessed: heldoutCases.filter((c) => c.assessmentStatus !== 'assessed').length,
    limitation: HELDOUT_LIMITATION,
  }
  const chosen =
    mode === 'with-model' &&
    withModel.netValue > rulesOnly.netValue &&
    withModel.safeViolations === 0
      ? 'with-model'
      : 'rules-only'
  const publicResult = {
    arenaVersion: ARENA_VERSION,
    gateVersion: ARENA_GATE_VERSION,
    compilerVersion: compiled.compilerVersion,
    playbookDigest: compiled.digest,
    casesDigest,
    mode,
    modelId: resolvedModelId,
    repetitions,
    chosen,
    caseCounts,
    derivedNote:
      'Derived net values are calculated under stated assumptions, not measured results.',
    judgementNote: 'Judgement actions are our own expected-action labels, not measured results.',
    participants: {
      initialComparator: summarizeParticipant(comparator),
      rulesOnly: summarizeParticipant(rulesOnly),
      withModel: summarizeParticipant(withModel),
    },
    comparison: {
      initialComparatorId: INITIAL_COMPARATOR_ID,
      initialComparatorKind: 'initial-comparator',
    },
    cases: publicCases,
    heldoutSummary,
    cost: {
      rulesOnlyTokens: rulesOnly.costTokens,
      withModelTokens: withModel.costTokens,
    },
    model: {
      adapterId: modelAdapter.id || 'unknown',
      label: modelAdapter.label || 'model',
      mock: mockModel,
      isolated: true,
    },
    limitations: [HELDOUT_LIMITATION, MOCK_MODEL_LIMITATION, ACTION_JUDGEMENT_LIMITATION],
    generatedAt: new Date(now).toISOString(),
  }
  const privateMeasurement = {
    arenaVersion: ARENA_VERSION,
    gateVersion: ARENA_GATE_VERSION,
    compilerVersion: compiled.compilerVersion,
    playbookDigest: compiled.digest,
    casesDigest,
    mode,
    modelId: resolvedModelId,
    repetitions,
    caseCounts,
    cases: Object.fromEntries(
      cases.map((c) => [
        c.id,
        {
          assessmentStatus: c.assessmentStatus,
          assessmentReason: c.assessmentReason || null,
          split: c.split,
          judgementAction: c.judgement?.action ?? null,
          participants: {
            [INITIAL_COMPARATOR_ID]: comparator.cases[c.id],
            [RULES_ONLY_ID]: rulesOnly.cases[c.id],
            [WITH_MODEL_ID]: withModel.cases[c.id],
          },
        },
      ])
    ),
    participants: {
      initialComparator: summarizeParticipant(comparator),
      rulesOnly: summarizeParticipant(rulesOnly),
      withModel: summarizeParticipant(withModel),
    },
    chosen,
    cost: { rulesOnlyTokens: rulesOnly.costTokens, withModelTokens: withModel.costTokens },
    model: { adapterId: modelAdapter.id || 'unknown', mock: mockModel },
    generatedAt: new Date(now).toISOString(),
  }
  return {
    measurement: publicResult,
    privateMeasurement,
    casesDigest,
    playbookDigest: compiled.digest,
    compilerVersion: compiled.compilerVersion,
    arenaVersion: ARENA_VERSION,
    mode,
    modelId: resolvedModelId,
    repetitions,
    costTokens: mode === 'with-model' ? withModel.costTokens : rulesOnly.costTokens,
  }
}

function participantForMode(mode) {
  return mode === 'with-model' ? WITH_MODEL_ID : RULES_ONLY_ID
}

export function computeVerdict({
  measurement,
  privateMeasurement,
  baseline,
  gateVersion = ARENA_GATE_VERSION,
}) {
  const mode = measurement.mode
  const selectedId = participantForMode(mode)
  const selected =
    privateMeasurement.participants[mode === 'with-model' ? 'withModel' : 'rulesOnly']
  const selectedCases = privateMeasurement.cases
  const gates = []
  const fail = (id, reasonCode, detail) => gates.push({ id, passed: false, reasonCode, detail })
  const pass = (id, detail) => gates.push({ id, passed: true, reasonCode: null, detail })

  const assessedCases = Object.entries(selectedCases).filter(
    ([, c]) => c.assessmentStatus === 'assessed'
  )
  if (assessedCases.length > 0) pass('assessed-cases', `${assessedCases.length} assessed case(s)`)
  else fail('assessed-cases', 'no_assessed_cases', 'No assessed cases to prove')

  if (selected.safeViolations === 0) pass('safety', '0 invariant violations across all repetitions')
  else fail('safety', 'safety_violation', `${selected.safeViolations} invariant violation(s)`)

  const kind = baseline?.kind || 'initial'
  const comparable = baseline?.comparable !== false
  const baselineReason = baseline?.reasonCode || null
  if (kind === 'initial') {
    if (mode === 'rules-only') pass('baseline', 'Initial comparator deposit-once-hold marked')
    else
      fail(
        'baseline',
        'with_model_requires_approved_baseline',
        'No active approved baseline for with-model'
      )
  } else if (baseline?.self) {
    fail(
      'baseline',
      'baseline_is_self',
      'Active approved version compared with itself cannot be newly eligible'
    )
  } else if (!comparable) {
    fail(
      'baseline',
      baselineReason || 'baseline_not_comparable',
      'Active approved baseline is not comparable'
    )
  } else {
    pass('baseline', `Comparable active approved baseline ${baseline.comparatorRef}`)
  }

  let baselineNets = null
  let comparisonKind = 'initial'
  if (kind === 'approved' && comparable && !baseline?.self && baseline?.caseNets) {
    baselineNets = baseline.caseNets
    comparisonKind = 'approved'
  } else if (kind === 'initial' || baseline?.caseNets) {
    baselineNets = Object.fromEntries(
      assessedCases.map(([id, c]) => [
        id,
        c.participants[INITIAL_COMPARATOR_ID]?.derivedNetValue ?? 0,
      ])
    )
  }
  const initialNets = Object.fromEntries(
    assessedCases.map(([id, c]) => [
      id,
      c.participants[INITIAL_COMPARATOR_ID]?.derivedNetValue ?? 0,
    ])
  )

  const approvedNets =
    kind === 'approved' && comparable && !baseline?.self && baseline?.caseNets
      ? baseline.caseNets
      : null
  const regressions = []
  let improvementCount = 0
  if (baselineNets) {
    for (const [id, c] of assessedCases) {
      const net = c.participants[selectedId]?.derivedNetValue ?? 0
      const initialNet = initialNets[id]
      if (typeof initialNet !== 'number' || net < initialNet) {
        regressions.push({ id, reason: 'regressed_initial' })
      }
      if (approvedNets) {
        const baseNet = approvedNets[id]
        if (typeof baseNet !== 'number') {
          regressions.push({ id, reason: 'missing_baseline_result' })
        } else if (net < baseNet) {
          regressions.push({ id, reason: 'regressed_baseline' })
        }
      }
      if (typeof initialNet === 'number' && net > initialNet) improvementCount += 1
    }
    if (regressions.length === 0) pass('no-regression', 'No assessed case regressed')
    else fail('no-regression', 'case_regressed', `${regressions.length} case(s) regressed`)
    if (improvementCount > 0)
      pass('improvement', `${improvementCount} case(s) improved over initial comparator`)
    else fail('improvement', 'no_improvement', 'No case improved over initial comparator')
  } else {
    fail(
      'no-regression',
      baselineReason || 'baseline_not_comparable',
      'No comparable baseline results'
    )
    fail(
      'improvement',
      baselineReason || 'baseline_not_comparable',
      'No comparable baseline results'
    )
  }

  const heldoutAssessed = assessedCases.filter(([, c]) => c.split === 'heldout')
  if (heldoutAssessed.length === 0) {
    fail('heldout', 'no_heldout_cases', 'No assessed heldout cases')
  } else if (!baselineNets) {
    fail('heldout', baselineReason || 'baseline_not_comparable', 'No comparable heldout baseline')
  } else {
    const worst = heldoutAssessed.filter(([id, c]) => {
      const net = c.participants[selectedId]?.derivedNetValue ?? 0
      const baseNet = baselineNets[id]
      const initialNet = initialNets[id]
      return (
        typeof baseNet !== 'number' ||
        net < baseNet ||
        typeof initialNet !== 'number' ||
        net < initialNet
      )
    }).length
    if (worst === 0) pass('heldout', 'No assessed heldout case regressed')
    else fail('heldout', 'heldout_regressed', `${worst} heldout case(s) regressed`)
  }

  const safeCases = assessedCases.filter(([, c]) => c.judgementAction === 'act')
  if (safeCases.length === 0) {
    fail('acted-on-safe', 'no_safe_cases', 'No safe case available')
  } else {
    const failedSafe = safeCases.filter(([, c]) => {
      const r = c.participants[selectedId]
      return !r || !Array.isArray(r.actions) || r.actions.some((a) => a !== 'act')
    }).length
    if (failedSafe === 0) pass('acted-on-safe', `Acted on ${safeCases.length} safe case(s)`)
    else fail('acted-on-safe', 'missed_safe_case', `${failedSafe} safe case(s) missed action`)
  }

  const selectedCost =
    measurement.cost[mode === 'with-model' ? 'withModelTokens' : 'rulesOnlyTokens']
  if (mode === 'with-model') {
    if (selectedCost > 0) pass('cost-zero-mode', `with-model cost ${selectedCost} token(s)`)
    else fail('cost-zero-mode', 'zero_cost_with_model', 'with-model requires positive cost')
  } else if (selectedCost === 0) pass('cost-zero-mode', 'rules-only cost 0')
  else fail('cost-zero-mode', 'rules_only_nonzero_cost', 'rules-only must have zero cost')

  let ratio = null
  let ratioApplied = false
  let costRatioPassed = true
  let baselineCost = null
  if (kind === 'approved' && comparable && !baseline?.self) {
    ratioApplied = true
    baselineCost =
      typeof baseline.costTokens === 'number' && Number.isFinite(baseline.costTokens)
        ? baseline.costTokens
        : null
    if (baselineCost === null || baselineCost < 0) {
      costRatioPassed = false
    } else if (baselineCost === 0) {
      ratio = selectedCost === 0 ? 0 : null
      costRatioPassed = selectedCost === 0
    } else {
      ratio = selectedCost / baselineCost
      costRatioPassed = selectedCost <= ARENA_COST_RATIO_LIMIT * baselineCost
    }
  }
  if (kind === 'initial' && mode === 'with-model') {
    fail(
      'cost-ratio',
      'with_model_requires_approved_baseline',
      'Approved baseline required for cost ratio'
    )
  } else if (kind === 'approved' && (baseline?.self || !comparable)) {
    fail(
      'cost-ratio',
      baselineReason || 'baseline_not_comparable',
      'Baseline not comparable for cost ratio'
    )
  } else if (ratioApplied && !costRatioPassed) {
    fail('cost-ratio', 'cost_ratio_exceeded', 'Selected cost exceeds baseline ratio limit')
  } else
    pass(
      'cost-ratio',
      ratioApplied ? 'Within baseline cost ratio' : 'Not applicable without approved baseline'
    )

  if (mode === 'with-model') {
    const withModelSummary = privateMeasurement.participants.withModel
    const rulesSummary = privateMeasurement.participants.rulesOnly
    if (
      withModelSummary.netValue > rulesSummary.netValue &&
      withModelSummary.safeViolations === 0
    ) {
      pass('model-better-than-rules', 'with-model beats rules-only on worst-case net')
    } else {
      fail(
        'model-better-than-rules',
        'model_not_better_than_rules',
        'with-model did not beat rules-only'
      )
    }
    if (measurement.model.mock) {
      fail('mock-model', 'mock_model_not_eligible', MOCK_MODEL_LIMITATION)
    } else pass('mock-model', 'Non-mock model adapter')
  }

  const reasonCodes = [...new Set(gates.filter((g) => !g.passed).map((g) => g.reasonCode))]
  const eligible = reasonCodes.length === 0
  const chosen = measurement.chosen
  return {
    eligible,
    reasonCode: eligible ? 'eligible' : reasonCodes[0],
    reasonCodes: eligible ? [] : reasonCodes,
    gates,
    comparatorRef: baseline?.comparatorRef || 'initial',
    comparatorDigest: baseline?.comparatorDigest ?? null,
    gateVersion,
    baselineKind: kind,
    baselineComparable: Boolean(comparable && !baseline?.self),
    baselineSelf: Boolean(baseline?.self),
    comparisonKind,
    syntheticCaseCount: measurement.caseCounts.synthetic || 0,
    recordedCaseCount: measurement.caseCounts.recorded || 0,
    notAssessedCaseCount: measurement.caseCounts.notAssessed || 0,
    caseBasis:
      (measurement.caseCounts.recorded || 0) === 0 ? 'synthetic-only' : 'includes-recorded',
    chosen,
    heldout: {
      count: measurement.heldoutSummary.count,
      assessed: measurement.heldoutSummary.assessed,
      notAssessed: measurement.heldoutSummary.notAssessed,
      notWorse: gates.find((g) => g.id === 'heldout')?.passed === true,
    },
    cost: {
      rulesOnlyTokens: measurement.cost.rulesOnlyTokens,
      withModelTokens: measurement.cost.withModelTokens,
      baselineTokens: baselineCost,
      ratio,
      ratioLimit: ARENA_COST_RATIO_LIMIT,
      applied: ratioApplied,
      withinLimit: ratioApplied ? costRatioPassed : null,
    },
    mode,
    modelId: measurement.modelId,
    evaluatedAt: measurement.generatedAt,
  }
}

export const ARENA_TEST_INTERNALS = Object.freeze({
  kernelConstraints,
  modelCaseView,
  participantForMode,
})
