// Pure DI handlers for Phase 2 /api/harness shadow endpoints.
// User endpoints require verified G-account SEP-10 JWT; runner endpoints require
// the dedicated HARNESS_RUNNER_INGEST_SECRET bearer (separate from AGENT_INDEX_INGEST_SECRET).
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { ARENA_GATE_VERSION, ARENA_VERSION } from '../../src/strategy/arena.js'
import {
  SOROBAN_ACTIVE_VAULT_ADDRESS,
  SOROBAN_BLEND_POOL_ADDRESS,
} from '../../src/stellar/config.js'
import { readChain, referencePrice, oracleDivergenceBps, fetchNews, createFetchChainReader } from './observationSources.js'
import {
  assessmentCasesFromPrivate,
  parsedMeasurementRow,
  resolveBaselineDescriptor,
  validatedStoredVerdict,
} from './handler.js'

const DIGEST_RE = /^[0-9a-f]{64}$/
const MODES = new Set(['rules-only', 'with-model'])
const SUB_STATUSES = new Set(['active', 'paused', 'stopped'])
const SHADOW_STATUSES = new Set([
  'OBSERVING',
  'PROPOSED',
  'VALIDATED',
  'SHADOW_RECORDED',
  'HELD',
  'FAILED',
])
const ACTIONS = new Set(['act', 'hold', 'exit_all'])
const TICK_KINDS = new Set(['entry', 'exit'])
const NOT_FOUND = Object.freeze({ error: 'Not found' })
const MAX_INGEST_ITEMS = 100
const DEFAULT_RUNS_LIMIT = 25
const MAX_RUNS_LIMIT = 100
const UNSIGNED_DIGITS_RE = /^[0-9]+$/
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER)
const DEFAULT_OBSERVATION_NETWORK = 'stellar-testnet'

function failClosedNews() {
  return {
    status: 'unknown',
    riskType: 'unknown',
    severity: 'unknown',
    turbulence: 'unknown',
    signals: ['news-unavailable'],
  }
}

export function floorDivBigInt(numerator, denominator) {
  if (typeof numerator !== 'bigint' || typeof denominator !== 'bigint') {
    throw new TypeError('floorDivBigInt expects BigInt arguments')
  }
  if (denominator === 0n) {
    throw new RangeError('floorDivBigInt division by zero')
  }
  const quotient = numerator / denominator
  const remainder = numerator % denominator
  if (remainder !== 0n && remainder > 0n !== denominator > 0n) {
    return quotient - 1n
  }
  return quotient
}

function parseStrictUnsignedBigInt(raw) {
  if (typeof raw === 'string') {
    if (!UNSIGNED_DIGITS_RE.test(raw)) return null
    return BigInt(raw)
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return BigInt(raw)
  }
  return null
}

function parseSafeNonNegativeInt(raw) {
  const value = parseStrictUnsignedBigInt(raw)
  if (value === null || value < 0n || value > MAX_SAFE_BIGINT) return null
  return Number(value)
}

function isValidDecimals(raw) {
  return Number.isSafeInteger(raw) && raw >= 0
}

export function computePpsChangeBps(latestRow, prevRow) {
  if (!latestRow || !prevRow) return null
  if (!isValidDecimals(latestRow.pps_decimals) || !isValidDecimals(prevRow.pps_decimals)) {
    return null
  }
  if (latestRow.pps_decimals !== prevRow.pps_decimals) return null
  const latestPps = parseStrictUnsignedBigInt(latestRow.pps_units)
  const prevPps = parseStrictUnsignedBigInt(prevRow.pps_units)
  if (latestPps === null || prevPps === null || prevPps <= 0n) return null
  const bps = floorDivBigInt((latestPps - prevPps) * 10_000n, prevPps)
  if (bps < MIN_SAFE_BIGINT || bps > MAX_SAFE_BIGINT) return null
  return Number(bps)
}

function validOwner(owner) {
  return typeof owner === 'string' && owner.startsWith('G') && owner.length > 1
}

function isIsoString(value) {
  if (typeof value !== 'string' || !value.trim()) return false
  const ms = Date.parse(value)
  return Number.isFinite(ms)
}

function parseJsonSafe(value) {
  if (typeof value !== 'string') return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

export function extractBearerToken(headers = {}) {
  const raw = headers?.authorization ?? headers?.Authorization ?? ''
  if (typeof raw !== 'string') return null
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return match ? match[1].trim() : null
}

export function constantTimeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8')
  const bufB = Buffer.from(String(b ?? ''), 'utf8')
  if (bufA.length !== bufB.length) {
    timingSafeEqual(bufA, bufA)
    return false
  }
  return timingSafeEqual(bufA, bufB)
}

export function runnerAuthGate({ secret, providedSecret }) {
  if (!secret || typeof secret !== 'string' || !secret.trim()) {
    return { status: 503, body: { error: 'Harness runner ingest is not configured' } }
  }
  if (!providedSecret || !constantTimeEqual(providedSecret, secret)) {
    return { status: 401, body: { error: 'Unauthorized' } }
  }
  return null
}

function formatSubscription(row, extra = {}) {
  if (!row) return null
  return {
    id: row.id,
    owner: row.owner,
    playbook_digest: row.playbook_digest,
    mode: row.mode,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...extra,
  }
}

function formatRun(row, arenaSummary = null) {
  if (!row) return null
  return {
    run_id: row.run_id,
    subscription_id: row.subscription_id,
    owner: row.owner,
    playbook_digest: row.playbook_digest,
    mode: row.mode,
    tick_key: row.tick_key,
    tick_kind: row.tick_kind,
    is_shadow: 1,
    status: row.status,
    action: row.action ?? null,
    amount_units: row.amount_units ?? null,
    reason_code: row.reason_code ?? null,
    decision_digest: row.decision_digest ?? null,
    cost_tokens: row.cost_tokens ?? 0,
    model_id: row.model_id,
    arena_ref_id: row.arena_ref_id ?? arenaSummary?.arena_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(arenaSummary
      ? {
          arena_comparison: {
            arena_id: arenaSummary.arena_id,
            arena_version: arenaSummary.arena_version,
            gate_version: arenaSummary.gate_version ?? null,
            eligible: arenaSummary.eligible === 1,
            reason_code: arenaSummary.reason_code ?? null,
            cost_tokens: arenaSummary.cost_tokens ?? 0,
          },
        }
      : {}),
  }
}

function formatRunEvent(row) {
  return {
    run_id: row.run_id,
    seq: row.seq,
    status: row.status,
    evidence_summary: parseJsonSafe(row.evidence_summary_json),
    proposal: parseJsonSafe(row.proposal_json),
    kernel_decision: parseJsonSafe(row.kernel_decision_json),
    decision_digest: row.decision_digest ?? null,
    reason_code: row.reason_code ?? null,
    cost_tokens: row.cost_tokens ?? 0,
    created_at: row.created_at,
  }
}

async function verifyPlaybookEligibleForShadow({ store, owner, digest, mode }) {
  const approved = await store.isPlaybookApprovedForMode({ owner, digest, mode })
  if (approved) return null

  const latestVerdict = await store.getLatestVerdictForPlaybook({
    owner,
    digest,
    mode,
    arenaVersion: ARENA_VERSION,
    gateVersion: ARENA_GATE_VERSION,
  })
  if (!latestVerdict) {
    return {
      status: 409,
      body: { error: 'Playbook must be eligible or approved before enabling shadow mode' },
    }
  }
  const measurementRow = await store.getMeasurementById({
    owner,
    arenaId: latestVerdict.arena_id,
  })
  const parsed = parsedMeasurementRow(measurementRow)
  if (!parsed) {
    return {
      status: 409,
      body: {
        error: 'Playbook verdict is stale or invalid; re-prove before enabling shadow mode',
        reason_code: 'needs_recomparison',
      },
    }
  }
  const descriptor = await resolveBaselineDescriptor({
    store,
    owner,
    mode: measurementRow.mode,
    modelId: measurementRow.model_id,
    candidateDigest: measurementRow.playbook_digest,
    casesDigest: measurementRow.cases_digest,
    cases: assessmentCasesFromPrivate(parsed.privateMeasurement),
  })
  if (latestVerdict.comparator_ref !== descriptor.comparatorRef) {
    return {
      status: 409,
      body: {
        error:
          'Playbook verdict is stale against the active baseline; re-prove before enabling shadow mode',
        reason_code: 'needs_recomparison',
      },
    }
  }
  if (latestVerdict.eligible !== 1) {
    return {
      status: 409,
      body: { error: 'Playbook must be eligible or approved before enabling shadow mode' },
    }
  }
  const storedVerdictRow = await store.getVerdictByKey({
    arenaId: measurementRow.arena_id,
    comparatorRef: descriptor.comparatorRef,
    gateVersion: ARENA_GATE_VERSION,
  })
  const validVerdict = storedVerdictRow
    ? validatedStoredVerdict(storedVerdictRow, {
        measurement: parsed.measurement,
        privateMeasurement: parsed.privateMeasurement,
        descriptor,
      })
    : null
  if (!validVerdict || validVerdict.eligible !== true) {
    return {
      status: 409,
      body: {
        error: 'Playbook verdict is stale or not eligible; re-prove before enabling shadow mode',
        reason_code: 'needs_recomparison',
      },
    }
  }
  return null
}

export async function handleCreateShadowSubscription({ owner, body, store, now = Date.now() }) {
  if (!validOwner(owner))
    return { status: 403, body: { error: 'Account type is not supported yet' } }
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, body: { error: 'Invalid subscription body' } }
  }
  const keys = Object.keys(body)
  if (keys.some((k) => k !== 'digest' && k !== 'mode')) {
    return { status: 400, body: { error: 'Subscription body accepts only digest and mode' } }
  }
  const digest = typeof body.digest === 'string' ? body.digest : ''
  const mode = typeof body.mode === 'string' ? body.mode : ''
  if (!DIGEST_RE.test(digest)) return { status: 400, body: { error: 'Invalid playbook digest' } }
  if (!MODES.has(mode)) return { status: 400, body: { error: 'Invalid mode' } }

  try {
    const version = await store.getPlaybookVersion({ owner, digest })
    if (!version) return { status: 404, body: NOT_FOUND }
    const gateError = await verifyPlaybookEligibleForShadow({ store, owner, digest, mode })
    if (gateError) return gateError
    const id = `ssub-${randomBytes(16).toString('hex')}`
    const nowIso = new Date(now).toISOString()
    const saved = await store.createOrActivateShadowSubscription({
      id,
      owner,
      playbookDigest: digest,
      mode,
      nowIso,
    })
    return {
      status: saved.created ? 201 : 200,
      body: {
        subscription: formatSubscription(saved.subscription),
        created: saved.created,
        shadow_mode: true,
      },
    }
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
}

export async function handleUpdateShadowSubscription({ owner, id, body, store, now = Date.now() }) {
  if (!validOwner(owner))
    return { status: 403, body: { error: 'Account type is not supported yet' } }
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }
  if (typeof id !== 'string' || !id.trim()) return { status: 404, body: NOT_FOUND }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, body: { error: 'Invalid subscription update body' } }
  }
  const keys = Object.keys(body)
  if (keys.length !== 1 || keys[0] !== 'status') {
    return { status: 400, body: { error: 'Update body accepts only status' } }
  }
  const status = typeof body.status === 'string' ? body.status : ''
  if (!SUB_STATUSES.has(status)) {
    return { status: 400, body: { error: 'Status must be active, paused, or stopped' } }
  }
  try {
    // Verify existence and ownership BEFORE checking eligibility/freshness so
    // non-owners always receive the identical generic 404 without leaking IDs.
    const existing = await store.getShadowSubscriptionByIdForOwner({ owner, id })
    if (!existing) return { status: 404, body: NOT_FOUND }
    if (status === 'active') {
      const gateError = await verifyPlaybookEligibleForShadow({
        store,
        owner,
        digest: existing.playbook_digest,
        mode: existing.mode,
      })
      if (gateError) return gateError
    }
    const updated = await store.updateShadowSubscriptionStatus({
      owner,
      id,
      status,
      nowIso: new Date(now).toISOString(),
    })
    if (!updated) return { status: 404, body: NOT_FOUND }
    return { status: 200, body: { subscription: formatSubscription(updated) } }
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
}

export async function handleListShadowSubscriptions({ owner, store }) {
  if (!validOwner(owner))
    return { status: 403, body: { error: 'Account type is not supported yet' } }
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }
  try {
    const rows = await store.listShadowSubscriptionsByOwner({ owner })
    const subscriptions = []
    for (const row of rows) {
      const arena = await store.getLatestArenaSummaryForPlaybook({
        owner,
        digest: row.playbook_digest,
        mode: row.mode,
      })
      subscriptions.push(
        formatSubscription(row, {
          arena_comparison: arena
            ? {
                arena_id: arena.arena_id,
                arena_version: arena.arena_version,
                gate_version: arena.gate_version ?? null,
                eligible: arena.eligible === 1,
                reason_code: arena.reason_code ?? null,
                cost_tokens: arena.cost_tokens ?? 0,
              }
            : null,
        })
      )
    }
    return { status: 200, body: { subscriptions, shadow_mode: true } }
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
}

export async function handleListShadowRuns({ owner, query = {}, store }) {
  if (!validOwner(owner))
    return { status: 403, body: { error: 'Account type is not supported yet' } }
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }
  const rawLimit = query.limit !== undefined ? Number(query.limit) : DEFAULT_RUNS_LIMIT
  const rawOffset = query.offset !== undefined ? Number(query.offset) : 0
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_RUNS_LIMIT) {
    return { status: 400, body: { error: `limit must be between 1 and ${MAX_RUNS_LIMIT}` } }
  }
  if (!Number.isSafeInteger(rawOffset) || rawOffset < 0) {
    return { status: 400, body: { error: 'offset must be a non-negative integer' } }
  }
  const subscriptionId =
    typeof query.subscription_id === 'string' && query.subscription_id.trim()
      ? query.subscription_id.trim()
      : null
  const digest =
    typeof query.digest === 'string' && query.digest.trim() ? query.digest.trim() : null
  if (digest && !DIGEST_RE.test(digest)) {
    return { status: 400, body: { error: 'Invalid digest filter' } }
  }

  try {
    const rows = await store.listShadowRunsForOwner({
      owner,
      subscriptionId,
      digest,
      limit: rawLimit,
      offset: rawOffset,
    })
    const arenaCache = new Map()
    const runs = []
    for (const row of rows) {
      const key = `${row.playbook_digest}|${row.mode}`
      if (!arenaCache.has(key)) {
        const arena = await store.getLatestArenaSummaryForPlaybook({
          owner,
          digest: row.playbook_digest,
          mode: row.mode,
        })
        arenaCache.set(key, arena)
      }
      runs.push(formatRun(row, arenaCache.get(key)))
    }
    return {
      status: 200,
      body: {
        runs,
        limit: rawLimit,
        offset: rawOffset,
        shadow_mode: true,
      },
    }
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
}

export async function handleReadShadowRun({ owner, runId, store }) {
  if (!validOwner(owner))
    return { status: 403, body: { error: 'Account type is not supported yet' } }
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }
  if (typeof runId !== 'string' || !runId.trim()) return { status: 404, body: NOT_FOUND }
  try {
    const row = await store.getShadowRunByIdForOwner({ owner, runId })
    if (!row) return { status: 404, body: NOT_FOUND }
    const eventRows = await store.listShadowRunEventsForOwner({ owner, runId })
    const arena = await store.getLatestArenaSummaryForPlaybook({
      owner,
      digest: row.playbook_digest,
      mode: row.mode,
    })
    return {
      status: 200,
      body: {
        run: {
          ...formatRun(row, arena),
          evidence_summary: parseJsonSafe(row.evidence_summary_json),
          proposal: parseJsonSafe(row.proposal_json),
          kernel_decision: parseJsonSafe(row.kernel_decision_json),
        },
        events: eventRows.map(formatRunEvent),
        shadow_mode: true,
      },
    }
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
}

export async function handleRunnerListSubscriptions({ secret, providedSecret, store }) {
  const gate = runnerAuthGate({ secret, providedSecret })
  if (gate) return gate
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }
  try {
    const rows = await store.listActiveShadowSubscriptionsForRunner()
    const subscriptions = []
    for (const row of rows) {
      const playbook = parseJsonSafe(row.playbook_json)
      if (!playbook || typeof playbook !== 'object' || Array.isArray(playbook)) continue
      const arena = await store.getLatestArenaSummaryForPlaybook({
        owner: row.owner,
        digest: row.playbook_digest,
        mode: row.mode,
      })
      subscriptions.push({
        id: row.id,
        owner: row.owner,
        playbook_digest: row.playbook_digest,
        compiler_version: row.compiler_version,
        mode: row.mode,
        status: row.status,
        playbook,
        arena_ref_id: arena?.arena_id ?? null,
        created_at: row.created_at,
        updated_at: row.updated_at,
      })
    }
    return { status: 200, body: { subscriptions } }
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
}

function validateIngestItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return 'Invalid ingest item'
  }
  const { run, event } = item
  if (!run || typeof run !== 'object' || Array.isArray(run)) return 'Missing run payload'
  if (!event || typeof event !== 'object' || Array.isArray(event)) return 'Missing event payload'
  if (run.is_shadow !== 1) return 'Only shadow runs (is_shadow = 1) are accepted'
  if (typeof run.status !== 'string' || !SHADOW_STATUSES.has(run.status)) {
    return 'Forbidden or invalid shadow run status'
  }
  if (typeof event.status !== 'string' || !SHADOW_STATUSES.has(event.status)) {
    return 'Forbidden or invalid shadow event status'
  }
  if (typeof run.run_id !== 'string' || !run.run_id.trim()) return 'Invalid run_id'
  if (typeof run.subscription_id !== 'string' || !run.subscription_id.trim()) {
    return 'Invalid subscription_id'
  }
  if (!validOwner(run.owner) || event.owner !== run.owner) return 'Invalid run owner'
  if (typeof run.playbook_digest !== 'string' || !DIGEST_RE.test(run.playbook_digest)) {
    return 'Invalid playbook_digest'
  }
  if (!MODES.has(run.mode)) return 'Invalid mode'
  if (typeof run.tick_key !== 'string' || !run.tick_key.trim()) return 'Invalid tick_key'
  if (!TICK_KINDS.has(run.tick_kind)) return 'Invalid tick_kind'
  if (run.action !== null && run.action !== undefined && !ACTIONS.has(run.action)) {
    return 'Invalid action'
  }
  if (
    run.amount_units !== null &&
    run.amount_units !== undefined &&
    (!Number.isSafeInteger(run.amount_units) || run.amount_units < 0)
  ) {
    return 'Invalid amount_units'
  }
  if (
    run.decision_digest !== null &&
    run.decision_digest !== undefined &&
    (typeof run.decision_digest !== 'string' || !DIGEST_RE.test(run.decision_digest))
  ) {
    return 'Invalid decision_digest'
  }
  if (
    event.decision_digest !== null &&
    event.decision_digest !== undefined &&
    (typeof event.decision_digest !== 'string' || !DIGEST_RE.test(event.decision_digest))
  ) {
    return 'Invalid event decision_digest'
  }
  if (!Number.isSafeInteger(run.cost_tokens ?? 0) || (run.cost_tokens ?? 0) < 0) {
    return 'Invalid cost_tokens'
  }
  if (!Number.isSafeInteger(event.cost_tokens ?? 0) || (event.cost_tokens ?? 0) < 0) {
    return 'Invalid event cost_tokens'
  }
  if (typeof run.model_id !== 'string' || !run.model_id.trim()) return 'Invalid model_id'
  if (event.run_id !== run.run_id) return 'Event run_id mismatch'
  if (!Number.isSafeInteger(event.seq) || event.seq < 1) return 'Invalid event seq'
  if (
    !isIsoString(run.created_at) ||
    !isIsoString(run.updated_at) ||
    !isIsoString(event.created_at)
  ) {
    return 'Invalid timestamp'
  }
  return null
}

export async function handleRunnerIngest({ secret, providedSecret, body, store }) {
  const gate = runnerAuthGate({ secret, providedSecret })
  if (gate) return gate
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.items)) {
    return { status: 400, body: { error: 'Ingest body must contain items array' } }
  }
  if (body.items.length === 0) {
    return { status: 200, body: { ok: true, accepted: 0, duplicates: 0 } }
  }
  if (body.items.length > MAX_INGEST_ITEMS) {
    return { status: 400, body: { error: `Batch exceeds ${MAX_INGEST_ITEMS} items` } }
  }
  for (const item of body.items) {
    const err = validateIngestItem(item)
    if (err) return { status: 400, body: { error: err } }
  }

  let accepted = 0
  let duplicates = 0
  try {
    // Pre-validate the entire batch (subscriptions, owner/digest/mode match,
    // DB tick_key uniqueness, and intra-batch tick_key conflicts) before writing
    // any row so a bad trailing item leaves zero partial commits.
    const subCache = new Map()
    const batchTickOwners = new Map()
    for (const item of body.items) {
      const { run } = item
      if (!subCache.has(run.subscription_id)) {
        subCache.set(
          run.subscription_id,
          await store.getShadowSubscriptionById(run.subscription_id)
        )
      }
      const sub = subCache.get(run.subscription_id)
      if (
        !sub ||
        sub.owner !== run.owner ||
        sub.playbook_digest !== run.playbook_digest ||
        sub.mode !== run.mode
      ) {
        return { status: 400, body: { error: 'Run does not match registered subscription' } }
      }
      const tickMapKey = `${run.subscription_id}|${run.tick_key}`
      if (batchTickOwners.has(tickMapKey) && batchTickOwners.get(tickMapKey) !== run.run_id) {
        return { status: 409, body: { error: 'Duplicate tick_key for subscription' } }
      }
      batchTickOwners.set(tickMapKey, run.run_id)
      const existingTick = await store.getShadowRunByTick({
        subscriptionId: run.subscription_id,
        tickKey: run.tick_key,
      })
      if (existingTick && existingTick.run_id !== run.run_id) {
        return { status: 409, body: { error: 'Duplicate tick_key for subscription' } }
      }
    }

    for (const item of body.items) {
      const { run, event } = item
      const result = await store.ingestShadowRunEvent({ run, event })
      if (result.eventInserted || result.runChanged) accepted += 1
      else duplicates += 1
    }
    return { status: 200, body: { ok: true, accepted, duplicates } }
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
}

export async function handleRunnerObservation({
  secret, providedSecret, store, network = DEFAULT_OBSERVATION_NETWORK,
  pool = SOROBAN_BLEND_POOL_ADDRESS, vault = SOROBAN_ACTIVE_VAULT_ADDRESS,
  now = Date.now(), chainReader, fetchImpl = fetch, cache, tavilyApiKey, rpcUrl, oracleAddress, transportFactory,
}) {
  const gate = runnerAuthGate({ secret, providedSecret })
  if (gate) return gate
  if (!store || typeof store.getLatestPoolSnapshots !== 'function') return { status: 503, body: { error: 'Harness store unavailable' } }
  const observedAt = new Date(now).toISOString()
  const deadline = now + 2200
  try {
    const rows = await store.getLatestPoolSnapshots({ network, pool, vault, limit: 2 })
    const latest = Array.isArray(rows) && rows.length ? rows[0] : null
    const prev = Array.isArray(rows) && rows.length > 1 ? rows[1] : null
    let live = null
    try { live = await readChain({ chainReader: chainReader || (rpcUrl ? createFetchChainReader({ rpcUrl, pool, vault, oracleAddress, fetchImpl, transportFactory }) : null), network, pool, vault }) } catch { live = null }
    const ageOf = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 1000)) : null }
    const snapshotAge = ageOf(latest?.observed_at)
    const rawUtilization = live?.utilizationBps ?? (Number.isSafeInteger(latest?.utilization_bps) ? latest.utilization_bps : null)
    const utilization = Number.isInteger(rawUtilization) && rawUtilization >= 0 && rawUtilization <= 10000 ? rawUtilization : null
    const source = live ? 'live' : 'snapshot'
    const effectiveObserved = live ? observedAt : (latest?.observed_at || null)
    const evidenceAgeSeconds = live ? 0 : snapshotAge
    if (live) {
      const oracleValue = Number(live.oraclePrice?.value ?? live.oraclePrice)
      const oracleAt = Date.parse(live.oraclePrice?.timestamp || live.oraclePrice?.updatedAt || '')
      const oracleAge = Number.isFinite(oracleAt) ? (now - oracleAt) / 1000 : Infinity
      const valid = Number.isInteger(live.utilizationBps) && live.utilizationBps >= 0 && live.utilizationBps <= 10000 && Number.isFinite(oracleValue) && oracleValue > 0 && Number.isInteger(live.oracleDecimals) && live.oracleDecimals >= 0 && Number.isFinite(oracleAt) && oracleAge <= 600 && oracleAge >= -60 && Number.isFinite(Number(live.pps)) && Number.isFinite(Number(live.poolBalance)) && live.reserve && typeof live.reserve === 'object' && Object.keys(live.reserve).length > 0
      if (!valid) live = null
    }
    if (live) {
      const ov = Number(live.oraclePrice?.value ?? live.oraclePrice)
      const ot = Date.parse(live.oraclePrice?.timestamp || '')
      const age = Number.isFinite(ot) ? (now - ot) / 1000 : Infinity
      if (!(Number.isInteger(live.utilizationBps) && live.utilizationBps >= 0 && live.utilizationBps <= 10000 && ov > 0 && Number.isInteger(live.oracleDecimals) && live.oracleDecimals >= 0 && age <= 600 && age >= -60 && Number.isFinite(Number(live.pps)) && Number.isFinite(Number(live.poolBalance)) && live.reserve && typeof live.reserve === 'object' && Object.keys(live.reserve).length > 0)) live = null
    }
    const sourceFinal = live ? 'live' : 'snapshot'
    const ref = live?.oraclePrice ? await referencePrice({ fetchImpl, cache, now, deadline }) : { value: null, reason: 'oracle-unavailable' }
    const oracle = live?.oraclePrice == null ? null : Number(live.oraclePrice?.value ?? live.oraclePrice)
    const divergence = oracleDivergenceBps(oracle, ref.value)
    const newsResult = await fetchNews({ fetchImpl, cache, apiKey: tavilyApiKey, now, deadline })
    const valid = utilization !== null && effectiveObserved !== null
    const snapshotMs = Date.parse(latest?.observed_at || '')
    const futureInvalid = !live && Number.isFinite(snapshotMs) && snapshotMs - now > 60_000
    const stale = !live && (futureInvalid || evidenceAgeSeconds === null || evidenceAgeSeconds > 900)
    const newsRisk = newsResult.news?.status === 'known' && newsResult.news.severity === 'high'
    const action = !valid || stale ? 'evidence_stale' : utilization >= 9500 || (divergence !== null && divergence >= 2500) ? 'exit_all' : newsRisk ? 'hold' : 'act'
    const status = stale ? 'HELD' : newsRisk ? 'HELD' : 'SHADOW_RECORDED'
    return { status: 200, body: { rpcAvailable: Boolean(live), evidenceAvailable: valid && !stale, source: sourceFinal, observedAt: effectiveObserved, evidenceAgeSeconds, utilizationBps: utilization, ppsChangeBps: live ? null : computePpsChangeBps(latest, prev), poolLiquidityUnits: live?.poolBalance ?? parseSafeNonNegativeInt(latest?.free_balance_units), oracleDivergenceBps: divergence, oracleReason: ref.reason, news: newsResult.news, newsReason: newsResult.reason || (newsResult.news?.status === 'unknown' ? 'news-unavailable' : null), action, status } }
  } catch { return { status: 503, body: { error: 'Harness store unavailable' } } }
}

