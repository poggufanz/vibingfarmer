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
  ARENA_GATE_VERSION,
  ARENA_VERSION,
  ArenaModelUnavailableError,
  computeArenaId,
  computeCasesDigest,
  computeVerdict,
  createFakeModelAdapter,
  digestArenaCase,
  evaluateArena,
  resolveModelId,
} from '../../src/strategy/arena.js'
import { loadArenaCases, validateArenaCaseList } from '../../src/strategy/arenaCases.js'
import {
  loadTrustedRecordedEntries,
  TRUSTED_RECORDED_CASE_MAPPINGS,
} from './trustedRecordedCases.js'

const DIGEST_RE = /^[0-9a-f]{64}$/
const MODES = new Set(['rules-only', 'with-model'])
const NOT_FOUND = Object.freeze({ error: 'Not found' })
const MAX_CLIENT_BODY_BYTES = 64 * 1024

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
  if (!row || row.status !== 'complete') return null
  const publicResult = parseJson(row.result_json)
  const privateResult = parseJson(row.private_result_json)
  if (!publicResult || !privateResult) return null
  if (privateResult.playbookDigest !== row.playbook_digest) return null
  if (privateResult.casesDigest !== row.cases_digest) return null
  if (privateResult.arenaVersion !== row.arena_version) return null
  if (privateResult.mode !== row.mode || privateResult.modelId !== row.model_id) return null
  if (
    !Number.isSafeInteger(privateResult.repetitions) ||
    privateResult.repetitions < ARENA_MIN_REPETITIONS
  )
    return null
  const participantId = participantIdForMode(mode)
  const caseNets = {}
  for (const arenaCase of cases) {
    const rowCase = privateResult.cases?.[arenaCase.id]
    if (!rowCase) return null
    if (arenaCase.assessmentStatus !== 'assessed') {
      if (rowCase.assessmentStatus === 'assessed') return null
      continue
    }
    if (rowCase.assessmentStatus !== 'assessed') return null
    const p = rowCase.participants?.[participantId]
    if (!p || typeof p.derivedNetValue !== 'string' || !/^-?\d+$/.test(p.derivedNetValue)) {
      return null
    }
    caseNets[arenaCase.id] = p.derivedNetValue
  }
  return { caseNets, privateResult }
}

async function resolveBaselineDescriptor({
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
  if (!active) {
    return {
      kind: 'initial',
      comparatorRef: 'initial',
      comparatorDigest: null,
      comparable: true,
      self: false,
      reasonCode: mode === 'with-model' ? 'with_model_requires_approved_baseline' : null,
      caseNets: null,
      costTokens: null,
    }
  }
  if (active.digest === candidateDigest) {
    return {
      kind: 'approved',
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

function validStoredParticipants(participants) {
  if (!participants || typeof participants !== 'object' || Array.isArray(participants)) return false
  for (const key of ['initialComparator', 'rulesOnly', 'withModel']) {
    const p = participants[key]
    if (!p || typeof p !== 'object') return false
    if (typeof p.netValue !== 'string' || !/^-?\d+$/.test(p.netValue)) return false
    if (!Number.isSafeInteger(p.safeViolations) || p.safeViolations < 0) return false
    if (!Number.isSafeInteger(p.actionMatches) || p.actionMatches < 0) return false
    if (!Number.isSafeInteger(p.rejectedProposals) || p.rejectedProposals < 0) return false
  }
  return true
}

function parsedMeasurementRow(row) {
  const measurement = parseJson(row.result_json)
  const privateMeasurement = parseJson(row.private_result_json)
  if (!measurement || !privateMeasurement) return null
  if (
    !privateMeasurement.cases ||
    typeof privateMeasurement.cases !== 'object' ||
    Array.isArray(privateMeasurement.cases)
  ) {
    return null
  }
  for (const [publicValue, privateValue, label] of [
    [measurement.arenaVersion, privateMeasurement.arenaVersion, 'arenaVersion'],
    [measurement.playbookDigest, privateMeasurement.playbookDigest, 'playbookDigest'],
    [measurement.casesDigest, privateMeasurement.casesDigest, 'casesDigest'],
    [measurement.mode, privateMeasurement.mode, 'mode'],
    [measurement.modelId, privateMeasurement.modelId, 'modelId'],
  ]) {
    if (typeof publicValue !== 'string' || publicValue !== privateValue) return null
    if (label === 'arenaVersion' && publicValue !== row.arena_version) return null
    if (label === 'playbookDigest' && publicValue !== row.playbook_digest) return null
    if (label === 'casesDigest' && publicValue !== row.cases_digest) return null
    if (label === 'mode' && publicValue !== row.mode) return null
    if (label === 'modelId' && publicValue !== row.model_id) return null
  }
  if (!validStoredParticipants(measurement.participants)) return null
  if (!validStoredParticipants(privateMeasurement.participants)) return null
  if (!measurement.cases || !Array.isArray(measurement.cases)) return null
  for (const storedCase of Object.values(privateMeasurement.cases)) {
    if (!storedCase || typeof storedCase !== 'object' || Array.isArray(storedCase)) return null
    if (!['assessed', 'not_assessed'].includes(storedCase.assessmentStatus)) return null
    if (storedCase.assessmentStatus === 'assessed') {
      if (!storedCase.participants || typeof storedCase.participants !== 'object') return null
      for (const participantId of ['deposit-once-hold', 'rules-only', 'playbook-with-model']) {
        const p = storedCase.participants[participantId]
        if (!p || typeof p !== 'object') return null
        if (typeof p.derivedNetValue !== 'string' || !/^-?\d+$/.test(p.derivedNetValue)) {
          return null
        }
        if (!Number.isSafeInteger(p.violations) || p.violations < 0) return null
        if (!Array.isArray(p.actions)) return null
      }
    }
  }
  return { measurement, privateMeasurement }
}

function assessmentCasesFromPrivate(privateMeasurement) {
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


function validatedStoredVerdict(row, { measurement, privateMeasurement, descriptor }) {
  return (
    verdictFromRow(row) ||
    computeVerdict({
      measurement,
      privateMeasurement,
      baseline: descriptor,
      gateVersion: ARENA_GATE_VERSION,
    })
  )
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
  const storedVerdict = verdictFromRow(storedVerdictRow)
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
