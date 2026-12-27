// frontend/src/base/relayerClient.js
// Client for the relayer's HTTP surface, reached ONLY through the same-origin Pages Function
// proxy (`/api/vf-cross` — frontend/api/vf-cross.js). The proxy is the capability boundary:
// JavaScript never holds a bearer token; the one-time capability crosses the wire exactly once
// inside `postMandate`'s registration body, the proxy installs it as an HttpOnly
// `__Host-vf-mandate-<id>` cookie, and every later protected call is a fixed-path POST whose
// JSON body names the public mandate/job identity the proxy maps back onto that cookie. A
// cross-origin `VITE_CROSS_RELAYER_BASE` override is deliberately ignored here — capability
// flows must never bypass the proxy's cookie translation boundary.
import { toBaseChainUnits, BASE_USDC_DECIMALS, assertBaseCrossChainAvailable } from './config.js'
import { BASE_POOL_CATALOG } from '../config.js'
import { completeBaseMandateRecord, isVerifiedBaseMandateStatus } from './mandateStatus.js'
import { assertStellarStrKey } from './hookData.js'

const DEFAULT_BASE_URL = '/api/vf-cross'
const DEFAULT_POLL_INTERVAL_MS = 3000
const DEFAULT_MAX_TRIES = 40 // ~2 minutes at the default interval

const CANONICAL_MANDATE_ID = /^[0-9a-f]{32}$/ // 128-bit lowercase hex
const CANONICAL_CAPABILITY = /^[0-9a-f]{64}$/ // 256-bit lowercase hex
const CANONICAL_EVM_ADDRESS = /^0x[0-9a-f]{40}$/i
const CANONICAL_EVM_HASH = /^0x[0-9a-f]{64}$/
const CANONICAL_STELLAR_TX_HASH = /^[0-9a-f]{64}$/
const UNWIND_STATUSES = Object.freeze([
  'awaiting_burn',
  'relay_pending',
  'relay_running',
  'done',
  'blocked',
  'uncertain',
  'expired',
])
const UNWIND_TERMINAL_STATUSES = new Set(['done', 'blocked', 'uncertain', 'expired'])
const UNWIND_REASON_CODES = new Set([
  'attested_evidence_changed',
  'destination_reverted',
  'legacy_record_unrecoverable',
  'message_ambiguous',
  'message_mismatch',
  'submission_lease_expired',
  'submission_unknown',
  'submitted_checkpoint_failed',
])
const FARM_STATUSES = new Set([
  'pending',
  'depositing',
  'settling',
  'done',
  'error',
  'uncertain',
  'blocked',
])
const FARM_SECRET_NAME =
  /secret|private|capability|bearer|authorization|cookie|wallet|passkey|signedxdr|approval|session/i

// Capability authority only ever travels through this exact same-origin proxy pathname. Do not
// accept merely slash-prefixed input: WHATWG URL parsing treats backslashes and stripped controls
// as authority delimiters, so strings that look relative here can resolve cross-origin in fetch.
function requireSameOriginBaseUrl(baseUrl) {
  if (baseUrl !== DEFAULT_BASE_URL) {
    throw new Error('relayer calls must go through the same-origin proxy')
  }
  return DEFAULT_BASE_URL
}

function requireMandateIdentity(mandateId, message = 'invalid mandate identity') {
  if (!CANONICAL_MANDATE_ID.test(mandateId)) throw new Error(message)
  return mandateId
}

function requireJobIdentity(jobId) {
  if (!CANONICAL_MANDATE_ID.test(jobId)) throw new Error('invalid job identity')
  return jobId
}

function requireCanonicalEvmHash(hash, label) {
  if (!CANONICAL_EVM_HASH.test(hash)) throw new Error(`invalid ${label}`)
  return hash
}

function hasExactKeys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.length === expected.length && keys.every((key) => expected.includes(key))
}

function requireFarmProjection(value, { mandateId, jobId }) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !FARM_STATUSES.has(value.status)
  ) {
    throw new Error('farm status response is malformed')
  }
  const allowed = [
    'status',
    'jobId',
    'mandateId',
    'associationDelivery',
    'evidenceDelivery',
    'allocations',
  ]
  if (Object.keys(value).some((key) => !allowed.includes(key) || FARM_SECRET_NAME.test(key))) {
    throw new Error('farm status response is malformed')
  }
  if (value.jobId !== undefined && value.jobId !== jobId)
    throw new Error('farm status response is malformed')
  if (value.mandateId !== undefined && value.mandateId !== mandateId)
    throw new Error('farm status response is malformed')

  const projectDelivery = (delivery) => {
    if (delivery === undefined) return undefined
    if (
      !delivery ||
      typeof delivery !== 'object' ||
      Array.isArray(delivery) ||
      !hasExactKeys(
        delivery,
        delivery.blocked === undefined ? ['complete'] : ['complete', 'blocked']
      ) ||
      typeof delivery.complete !== 'boolean' ||
      (delivery.blocked !== undefined && typeof delivery.blocked !== 'boolean')
    ) {
      throw new Error('farm status response is malformed')
    }
    return delivery.blocked === undefined
      ? { complete: delivery.complete }
      : { complete: delivery.complete, blocked: delivery.blocked }
  }
  const projectAllocation = (allocation) => {
    const fields = [
      'bindingId',
      'executionId',
      'allocationId',
      'childId',
      'userOpHash',
      'mintTxHash',
      'depositTxHash',
      'custody',
      'recoveryVersion',
    ]
    if (
      !hasExactKeys(allocation, fields) ||
      !['bindingId', 'executionId', 'allocationId', 'childId'].every(
        (field) => typeof allocation[field] === 'string' && allocation[field]
      ) ||
      !CANONICAL_EVM_HASH.test(allocation.userOpHash) ||
      !CANONICAL_EVM_HASH.test(allocation.mintTxHash) ||
      !CANONICAL_EVM_HASH.test(allocation.depositTxHash) ||
      !Number.isSafeInteger(allocation.recoveryVersion) ||
      allocation.recoveryVersion < 0
    ) {
      throw new Error('farm status response is malformed')
    }
    const custody = allocation.custody
    if (
      !hasExactKeys(custody, ['location', 'confirmed', 'checkedAt']) ||
      typeof custody.location !== 'string' ||
      !custody.location ||
      typeof custody.confirmed !== 'boolean' ||
      !(custody.checkedAt === null || Number.isSafeInteger(custody.checkedAt))
    ) {
      throw new Error('farm status response is malformed')
    }
    return {
      bindingId: allocation.bindingId,
      executionId: allocation.executionId,
      allocationId: allocation.allocationId,
      childId: allocation.childId,
      userOpHash: allocation.userOpHash,
      mintTxHash: allocation.mintTxHash,
      depositTxHash: allocation.depositTxHash,
      custody: {
        location: custody.location,
        confirmed: custody.confirmed,
        checkedAt: custody.checkedAt,
      },
      recoveryVersion: allocation.recoveryVersion,
    }
  }

  if (value.allocations !== undefined && !Array.isArray(value.allocations)) {
    throw new Error('farm status response is malformed')
  }
  const associationDelivery = projectDelivery(value.associationDelivery)
  const evidenceDelivery = projectDelivery(value.evidenceDelivery)
  const allocations = value.allocations?.map(projectAllocation)
  if (
    value.status === 'done' &&
    (associationDelivery === undefined ||
      evidenceDelivery === undefined ||
      allocations === undefined)
  ) {
    throw new Error('farm status response is malformed')
  }
  const projection = { status: value.status, jobId }
  if (associationDelivery !== undefined) projection.associationDelivery = associationDelivery
  if (evidenceDelivery !== undefined) projection.evidenceDelivery = evidenceDelivery
  if (allocations !== undefined) projection.allocations = allocations
  return projection
}

function bytesToLowerHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function requireUnwindProjection(value, { jobId, allowedStatuses, unwindTxHash } = {}) {
  const status = value?.status
  const expectedKeys =
    status === 'awaiting_burn' || status === 'expired'
      ? ['jobId', 'status']
      : status === 'relay_pending'
        ? ['jobId', 'status', 'unwindTxHash']
        : status === 'relay_running'
          ? [
              'jobId',
              'status',
              'unwindTxHash',
              ...(value?.mintTxHash !== undefined ? ['mintTxHash'] : []),
            ]
          : status === 'done'
            ? ['jobId', 'status', 'unwindTxHash', 'mintTxHash']
            : status === 'blocked' || status === 'uncertain'
              ? [
                  'jobId',
                  'status',
                  ...(value?.unwindTxHash !== undefined ? ['unwindTxHash'] : []),
                  ...(value?.mintTxHash !== undefined ? ['mintTxHash'] : []),
                  'reasonCode',
                ]
              : null
  if (
    !expectedKeys ||
    !hasExactKeys(value, expectedKeys) ||
    value.jobId !== jobId ||
    !UNWIND_STATUSES.includes(value.status) ||
    (allowedStatuses !== undefined && !allowedStatuses.includes(value.status)) ||
    (value.unwindTxHash !== undefined && !CANONICAL_EVM_HASH.test(value.unwindTxHash)) ||
    (unwindTxHash !== undefined && value.unwindTxHash !== unwindTxHash) ||
    (value.mintTxHash !== undefined && !CANONICAL_STELLAR_TX_HASH.test(value.mintTxHash)) ||
    (value.reasonCode !== undefined && !UNWIND_REASON_CODES.has(value.reasonCode))
  ) {
    throw new Error('unwind public projection is malformed')
  }
  return value
}

// Fix loop 2, Fix 2b: the set of proxy targets a canonical `${runId}:bridge:${proxyTarget}`
// allocationId may end in — the same vocabulary relayer/src/httpRouter.mjs:246-262 resolves via
// its own pool-address lookup. `frontend/src/crossChainFarm.js`'s pre-burn guard (Fix 2a) already
// does the full pool-address-bound resolution for every real caller (both screens/Farm.jsx and
// baseLeg.js dispatch through runFarmFlow, never postFarm directly), so this client-seam check is
// deliberately the lighter of the two: it rejects a non-canonical SHAPE (e.g. the array-index
// suffix `run-42:bridge:0` orchestrator.js:1060 can produce) without re-deriving proxyTarget from
// `a.pool` — preserving this module's existing "an explicit reviewed allocationId is forwarded
// verbatim" contract for callers that legitimately don't have a pool-catalog entry to check
// against yet.
const KNOWN_BASE_PROXY_TARGETS = new Set(BASE_POOL_CATALOG.map((entry) => entry.proxyTarget))

/**
 * Convert strategist display allocations to exact Base USDC units once, using largest remainder.
 * Display `amount` is retained for the UI; every security/execution boundary consumes the added
 * bigint `amountBaseUnits`. This prevents independently rounded mandate caps and deposits from
 * drifting by one base unit. Ties are stable, so the earliest pool receives the first remainder.
 *
 * Calling this with already-quantized allocations is idempotent (fresh object copies, same units).
 * @param {Array<object>} allocations
 * @param {{ targetUnits?: bigint }} options - authoritative Base 6dp total when supplied
 * @returns {Array<object & { amountBaseUnits: bigint }>}
 */
export function quantizeAllocations(allocations, { targetUnits } = {}) {
  if (!Array.isArray(allocations)) throw new Error('allocations must be an array')
  const hasExplicitTarget = targetUnits !== undefined
  if (hasExplicitTarget && (typeof targetUnits !== 'bigint' || targetUnits <= 0n)) {
    throw new Error('targetUnits must be a positive bigint')
  }
  if (hasExplicitTarget && allocations.length === 0) {
    throw new Error('cannot apportion positive targetUnits across an empty allocation list')
  }
  if (allocations.length === 0) return []

  const hasExactUnits = allocations.map((a) => typeof a.amountBaseUnits === 'bigint')
  if (hasExactUnits.every(Boolean)) {
    if (allocations.some((a) => a.amountBaseUnits <= 0n)) {
      throw new Error('every amountBaseUnits value must be positive')
    }
    const exactTotal = allocations.reduce((sum, a) => sum + a.amountBaseUnits, 0n)
    if (hasExplicitTarget && exactTotal !== targetUnits) {
      throw new Error(`pre-quantized allocations sum to ${exactTotal}, expected ${targetUnits}`)
    }
    return allocations.map((a) => ({ ...a }))
  }
  if (hasExactUnits.some(Boolean)) {
    throw new Error('allocations must either all include amountBaseUnits or none include it')
  }
  if (
    !allocations.every(
      (a) => typeof a.amount === 'number' && Number.isFinite(a.amount) && a.amount > 0
    )
  ) {
    throw new Error('quantizeAllocations requires positive finite display-number amounts')
  }

  const displayTotal = allocations.reduce((sum, a) => sum + a.amount, 0)
  const exactTarget = hasExplicitTarget ? targetUnits : toBaseChainUnits(displayTotal)
  if (exactTarget <= 0n) throw new Error('allocation target must be positive')

  // Turn display amounts into fixed-precision proportional weights, then do Hamilton/largest-
  // remainder apportionment entirely with bigint. The target stays exact even for totals above
  // Number.MAX_SAFE_INTEGER, while display floats are used only to choose relative weights.
  const WEIGHT_SCALE = 1_000_000_000_000
  const weights = allocations.map((a) =>
    BigInt(Math.max(1, Math.round((a.amount / displayTotal) * WEIGHT_SCALE)))
  )
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0n)
  const floors = weights.map((weight) => (exactTarget * weight) / totalWeight)
  const remainders = weights.map((weight) => (exactTarget * weight) % totalWeight)
  const distributed = floors.reduce((sum, floor) => sum + floor, 0n)
  const deficit = exactTarget - distributed
  if (deficit < 0n || deficit > BigInt(allocations.length)) {
    throw new Error('largest-remainder apportionment produced an invalid deficit')
  }
  const bumped = new Set(
    remainders
      .map((remainder, i) => ({ i, remainder }))
      .sort((a, b) =>
        a.remainder === b.remainder ? a.i - b.i : a.remainder > b.remainder ? -1 : 1
      )
      .slice(0, Number(deficit))
      .map((x) => x.i)
  )

  const quantized = allocations.map((a, i) => ({
    ...a,
    amountBaseUnits: floors[i] + (bumped.has(i) ? 1n : 0n),
  }))
  if (quantized.some((a) => a.amountBaseUnits <= 0n)) {
    throw new Error('targetUnits is too small to give every allocation a positive cap')
  }
  return quantized
}

// The production flow arrives pre-quantized. Numeric and bigint `amount` branches remain as a
// compatibility seam for older/standalone callers; they are deliberately not used by
// CrossChainFarmFlow. The exact-unit field is removed from JSON because bigint is not serializable.
function serializeAllocations(allocations) {
  const serializeMinShares = (a) =>
    typeof a.minShares === 'bigint' ? a.minShares.toString() : a.minShares

  const hasExactUnits = allocations.map((a) => typeof a.amountBaseUnits === 'bigint')
  if (hasExactUnits.some(Boolean) && !hasExactUnits.every(Boolean)) {
    throw new Error('allocations must either all include amountBaseUnits or none include it')
  }
  if (hasExactUnits.every(Boolean) && allocations.length > 0) {
    return allocations.map(({ amountBaseUnits, ...a }) => ({
      ...a,
      amount: amountBaseUnits.toString(),
      minShares: serializeMinShares(a),
    }))
  }

  if (allocations.every((a) => typeof a.amount === 'number')) {
    return quantizeAllocations(allocations).map(({ amountBaseUnits, ...a }) => ({
      ...a,
      amount: amountBaseUnits.toString(),
      minShares: serializeMinShares(a),
    }))
  }

  return allocations.map((a) => ({
    ...a,
    amount:
      typeof a.amount === 'bigint' ? a.amount.toString() : toBaseChainUnits(a.amount).toString(),
    minShares: serializeMinShares(a),
  }))
}

// VF Wallet Task 6 wire envelope: wraps the already-quantized/serialized allocation (still
// computed by quantizeAllocations/serializeAllocations above, untouched — this is a precision-
// critical path with its own dedicated test coverage) into the binding plan's cross-boundary
// shape `{allocationId, poolAddress, amount:{token,units,decimals}}`. minShares rides along as an
// extra field (not in the plan's example, but dropping it would silently remove the live-quoted
// slippage floor baseLeg.js computes per pool — see base/quotes.js).
function toWireAllocations(allocations, runId) {
  return serializeAllocations(allocations).map((a) => {
    if (typeof a.allocationId !== 'string' || !a.allocationId) {
      throw new Error('every farm allocation requires its reviewed allocationId')
    }
    if (runId) {
      const prefix = `${runId}:bridge:`
      const proxyTarget = a.allocationId.startsWith(prefix)
        ? a.allocationId.slice(prefix.length)
        : null
      if (!proxyTarget || !KNOWN_BASE_PROXY_TARGETS.has(proxyTarget)) {
        throw new Error(
          'allocationId does not match the reviewed run and a known Base proxy target'
        )
      }
    }
    return {
      allocationId: a.allocationId,
      poolAddress: a.pool,
      amount: { token: 'USDC', units: a.amount, decimals: BASE_USDC_DECIMALS },
      minShares: a.minShares,
    }
  })
}

/**
 * Durably commit the immutable Base child intent before the browser is allowed to burn.
 * Returns only after the relayer has validated D1's authenticated 201 acknowledgement.
 * The mandate is named by its public `mandateId` — the proxy supplies the capability from the
 * matching HttpOnly cookie, so no approval blob or bearer value ever rides this request.
 * stellarOwner/kernelAddress bind the dispatch to the
 * owner it was mandated for; bridgeAgent/runId/grantTxHash default to null when the caller
 * doesn't have them yet (both are threaded through by baseLeg.js/crossChainFarm.js when known).
 * @param {{ sourceDomain: number, mandateId: string, stellarOwner?: string, kernelAddress?: string, bridgeAgent?: string, runId?: string, grantTxHash?: string, allocations: Array<object>, baseUrl?: string, deps?: { fetchImpl?: Function } }} p
 * @returns {Promise<{ jobId: string, acknowledged: true, schemaVersion: 1 }>}
 */
function isPersistedWireAllocations(allocations, runId) {
  if (!Array.isArray(allocations) || allocations.length === 0) return false
  return allocations.every((allocation) => {
    if (!allocation || typeof allocation !== 'object' || Array.isArray(allocation)) return false
    if (Object.keys(allocation).some((key) => FARM_SECRET_NAME.test(key))) return false
    if (typeof allocation.allocationId !== 'string' || !allocation.allocationId) return false
    if (runId) {
      const prefix = `${runId}:bridge:`
      if (!allocation.allocationId.startsWith(prefix)) return false
      const proxyTarget = allocation.allocationId.slice(prefix.length)
      if (!proxyTarget || !KNOWN_BASE_PROXY_TARGETS.has(proxyTarget)) return false
    }
    if (
      typeof allocation.poolAddress !== 'string' ||
      !CANONICAL_EVM_ADDRESS.test(allocation.poolAddress)
    )
      return false
    const amount = allocation.amount
    if (!amount || typeof amount !== 'object' || Array.isArray(amount)) return false
    if (
      amount.token !== 'USDC' ||
      amount.decimals !== BASE_USDC_DECIMALS ||
      typeof amount.units !== 'string' ||
      !/^(?:0|[1-9][0-9]*)$/.test(amount.units) ||
      BigInt(amount.units) <= 0n
    )
      return false
    return true
  })
}

export async function postFarm({
  requestId,
  sourceDomain,
  mandateId,
  allocations,
  stellarOwner = null,
  kernelAddress = null,
  bridgeAgent = null,
  runId = null,
  grantTxHash = null,
  baseUrl = DEFAULT_BASE_URL,
  deps = {},
}) {
  const persistedWire = isPersistedWireAllocations(allocations, runId)
  // Persisted-wire replay still stays behind the same Base availability fence as live intent
  // construction: while the hardened deployment is unavailable, no farm intent is sent.
  assertBaseCrossChainAvailable()
  const base = requireSameOriginBaseUrl(baseUrl)
  requireMandateIdentity(mandateId)
  requireJobIdentity(requestId)
  const { fetchImpl = fetch } = deps
  const res = await fetchImpl(`${base}/farm`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId,
      sourceDomain,
      mandateId,
      stellarOwner,
      kernelAddress,
      bridgeAgent,
      runId,
      grantTxHash,
      allocations: persistedWire ? allocations : toWireAllocations(allocations, runId),
    }),
  })
  if (!res.ok) throw new Error(`farm dispatch failed (${res.status})`)
  if (res.status !== 201) throw new Error(`farm intent expected 201, got ${res.status}`)
  let acknowledgement
  try {
    acknowledgement = await res.json()
  } catch (error) {
    throw new Error('farm intent acknowledgement is malformed', { cause: error })
  }
  if (
    !acknowledgement ||
    typeof acknowledgement !== 'object' ||
    Array.isArray(acknowledgement) ||
    acknowledgement.acknowledged !== true ||
    !CANONICAL_MANDATE_ID.test(acknowledgement.jobId)
  ) {
    throw new Error('farm intent acknowledgement is malformed')
  }
  if (acknowledgement.schemaVersion !== 1) throw new Error('farm intent schema mismatch')
  return { jobId: acknowledgement.jobId, acknowledged: true, schemaVersion: 1 }
}

// Reload uses the immutable, already-normalized journal wire snapshot.  It must not pass that
// snapshot through the live allocation converter (which expects bigint/display allocation input),
// and it still passes through the same Base availability gate as a live farm intent.
export async function postFarmPersistedIntent(
  body,
  { baseUrl = DEFAULT_BASE_URL, deps = {} } = {}
) {
  assertBaseCrossChainAvailable()
  const base = requireSameOriginBaseUrl(baseUrl)
  const fields = [
    'requestId',
    'sourceDomain',
    'mandateId',
    'stellarOwner',
    'kernelAddress',
    'bridgeAgent',
    'runId',
    'grantTxHash',
    'allocations',
  ]
  if (!hasExactKeys(body, fields)) throw new Error('farm intent is malformed')
  requireJobIdentity(body.requestId)
  requireMandateIdentity(body.mandateId)
  if (!Array.isArray(body.allocations)) throw new Error('farm intent is malformed')
  const { fetchImpl = fetch } = deps
  let res
  try {
    res = await fetchImpl(`${base}/farm`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch {
    throw new Error('farm intent unavailable')
  }
  if (!res.ok || res.status !== 201) throw new Error('farm intent unavailable')
  let acknowledgement
  try {
    acknowledgement = await res.json()
  } catch {
    throw new Error('farm intent acknowledgement is malformed')
  }
  if (
    !acknowledgement ||
    typeof acknowledgement !== 'object' ||
    Array.isArray(acknowledgement) ||
    acknowledgement.acknowledged !== true ||
    acknowledgement.schemaVersion !== 1 ||
    !CANONICAL_MANDATE_ID.test(acknowledgement.jobId)
  )
    throw new Error('farm intent acknowledgement is malformed')
  return { jobId: acknowledgement.jobId, acknowledged: true, schemaVersion: 1 }
}

/**
 * Attach the observed Stellar burn to a previously queued farm job. The relayer revalidates the
 * exact mandate identity/owner/kernel/binding (via the proxy's capability cookie) before it
 * starts execution; session key material is deliberately absent from this transition.
 */
export async function postFarmAttach({
  mandateId,
  jobId,
  burnTxHash,
  baseUrl = DEFAULT_BASE_URL,
  deps = {},
}) {
  assertBaseCrossChainAvailable()

  const base = requireSameOriginBaseUrl(baseUrl)
  requireMandateIdentity(mandateId)
  requireJobIdentity(jobId)
  const { fetchImpl = fetch } = deps
  let res
  try {
    res = await fetchImpl(`${base}/farm/attach`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mandateId,
        jobId,
        burnTxHash,
      }),
    })
  } catch {
    throw new Error('farm burn attach failed (transport error)')
  }
  if (!res.ok) throw new Error(`farm burn attach failed (${res.status})`)
  if (res.status !== 202) throw new Error(`farm burn attach expected 202, got ${res.status}`)
  let acknowledgement
  try {
    acknowledgement = await res.json()
  } catch {
    throw new Error('farm burn attach acknowledgement is malformed')
  }
  if (
    !hasExactKeys(acknowledgement, ['jobId', 'attached', 'status']) ||
    acknowledgement.jobId !== jobId ||
    acknowledgement.attached !== true ||
    acknowledgement.status !== 'relay_pending'
  ) {
    throw new Error('farm burn attach acknowledgement is malformed')
  }
  return { jobId, attached: true, status: 'relay_pending' }
}

/**
 * Poll job status until terminal (`done`/`error`) or `maxTries` is exhausted — never hangs
 * forever. Returns whatever the last poll saw either way; the caller decides what "still
 * pending after maxTries" means for the UI (§7: funds stay recoverable, this never blocks them).
 * Fixed-path `POST /status` with a farm-only `{mandateId, jobId}` identity. Reverse unwind uses
 * pollUnwindStatus so its lifecycle and strict public projection cannot be confused with farm.
 * @param {{ mandateId: string, jobId: string, baseUrl?: string, intervalMs?: number, maxTries?: number, deps?: { fetchImpl?: Function, sleep?: Function } }} p
 * @returns {Promise<{ status: string, steps?: object }>}
 */
export async function pollFarmStatus({
  mandateId,
  jobId,
  baseUrl = DEFAULT_BASE_URL,
  intervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxTries = DEFAULT_MAX_TRIES,
  deps = {},
}) {
  const base = requireSameOriginBaseUrl(baseUrl)
  if (mandateId === undefined) throw new Error('farm status polling requires a mandate identity')
  requireMandateIdentity(mandateId)
  requireJobIdentity(jobId)
  const { fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = deps
  const identity = { mandateId, jobId }
  let last = { status: 'pending' }
  for (let i = 0; i < maxTries; i++) {
    const res = await fetchImpl(`${base}/status`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(identity),
    })
    if (!res.ok) throw new Error(`farm status check failed (${res.status})`)
    try {
      last = requireFarmProjection(await res.json(), { mandateId, jobId })
    } catch {
      throw new Error('farm status response is malformed')
    }
    if (
      last.status === 'done' ||
      last.status === 'error' ||
      last.status === 'uncertain' ||
      last.status === 'blocked'
    )
      return last
    if (i < maxTries - 1) await sleep(intervalMs)
  }
  return last
}

// The exact public fields a strict 202 pending_activation acknowledgement may carry. Anything
// else — an echoed capability/approval/private key, an unexpected field, a nested object — is
// rejected as malformed rather than trusted or returned.
const REGISTRATION_RESPONSE_KEYS = Object.freeze([
  'ok',
  'status',
  'mandateId',
  'bindingId',
  'bindingHash',
  'relayerOrigin',
])

function isValidOrigin(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value
  } catch {
    return false
  }
}

/**
 * Register a mandate's session key + one-time capability with the relayer ONCE (v3 capability
 * transport): the capability crosses the wire exactly here, inside this request body, and is
 * dropped from JavaScript state immediately after. The same-origin proxy validates the 202 and
 * installs the capability as an HttpOnly `__Host-vf-mandate-<mandateId>` cookie JavaScript can
 * never read back; later calls name only the public `mandateId`.
 * Accepts ONLY a strict 202 `{ok:true, status:'pending_activation', mandateId, bindingId,
 * bindingHash, relayerOrigin}` acknowledgement — any other lifecycle, echoed secret, or extra
 * field fails closed. Errors thrown here are fixed public messages: a dependency failure that
 * handled the raw capability/private key is never copied into an error.
 * Never log `sessionPrivateKey`/`capability` — this function only ever passes them through to
 * the request body.
 * @param {{ mandateId: string, capability: string, serializedApproval: string, sessionPrivateKey: string, sessionKeyAddress?: string, expiresAt: number, stellarOwner?: string, kernelAddress?: string, baseUrl?: string, deps?: { fetchImpl?: Function } }} p
 * @returns {Promise<{ ok: true, status: 'pending_activation', mandateId: string, bindingId: string, bindingHash: string, relayerOrigin: string }>}
 */
export async function postMandate({
  mandateId,
  capability,
  serializedApproval,
  sessionPrivateKey,
  sessionKeyAddress,
  expiresAt,
  stellarOwner,
  kernelAddress,
  baseUrl = DEFAULT_BASE_URL,
  deps = {},
}) {
  assertBaseCrossChainAvailable()

  const base = requireSameOriginBaseUrl(baseUrl)
  requireMandateIdentity(mandateId, 'mandate registration requires a canonical mandate identity')
  if (!CANONICAL_CAPABILITY.test(capability)) {
    throw new Error('mandate registration requires a canonical capability')
  }
  const { fetchImpl = fetch } = deps
  let res
  try {
    res = await fetchImpl(`${base}/mandate`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mandateId,
        capability,
        serializedApproval,
        sessionPrivateKey,
        sessionKeyAddress,
        expiresAt,
        stellarOwner,
        kernelAddress,
      }),
    })
  } catch {
    // The transport error may quote request material (capability, approval, private key) —
    // never copy it into the public error.
    throw new Error('mandate registration failed (transport error)')
  }
  if (!res.ok) throw new Error(`mandate registration failed (${res.status})`)
  if (res.status !== 202) {
    throw new Error(`mandate registration expected 202, got ${res.status}`)
  }
  let pending
  try {
    pending = await res.json()
  } catch {
    throw new Error('mandate registration acknowledgement is malformed')
  }
  const strict =
    !!pending &&
    typeof pending === 'object' &&
    !Array.isArray(pending) &&
    Object.keys(pending).every((key) => REGISTRATION_RESPONSE_KEYS.includes(key)) &&
    pending.ok === true &&
    pending.status === 'pending_activation' &&
    pending.mandateId === mandateId &&
    typeof pending.bindingId === 'string' &&
    pending.bindingId.length > 0 &&
    CANONICAL_CAPABILITY.test(pending.bindingHash) &&
    isValidOrigin(pending.relayerOrigin)
  if (!strict) throw new Error('mandate registration acknowledgement is malformed')
  return pending
}

/**
 * Check whether a previously-registered mandate is still usable, WITHOUT ever getting the
 * capability or session key back. Amount-free by contract: the fixed-path POST carries exactly
 * `{mandateId, stellarOwner, kernelAddress}` — no allocation, pool, amount, or minShares — and
 * no identity or authority appears in the URL.
 * @param {string} mandateId
 * @param {{ stellarOwner?: string, kernelAddress?: string, baseUrl?: string, deps?: { fetchImpl?: Function } }} [p]
 * @returns {Promise<import('../wallet/baseBinding.js').BaseMandateStatusV3>}
 */
export async function getMandateStatus(
  mandateId,
  { stellarOwner, kernelAddress, baseUrl = DEFAULT_BASE_URL, deps = {} } = {}
) {
  const base = requireSameOriginBaseUrl(baseUrl)
  requireMandateIdentity(mandateId)
  const { fetchImpl = fetch } = deps
  const res = await fetchImpl(`${base}/mandate/status`, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mandateId, stellarOwner, kernelAddress }),
  })
  if (!res.ok) {
    throw Object.assign(new Error(`mandate status check failed (${res.status})`), {
      status: res.status,
    })
  }
  return completeBaseMandateRecord(await res.json(), { mandateId })
}

/**
 * Poll a freshly registered mandate from `pending_activation` to remotely VERIFIED active
 * evidence. Fails closed: a terminal `activation_uncertain`/`revoked`/`expired`/`mismatch`/
 * `unknown` stops immediately (the public status is the only detail carried by the error), and
 * perpetual pending stops after `maxTries` rather than polling forever. A 429 rate-limited read
 * is retried as still pending (the proxy's per-minute bucket must not kill a slow activation),
 * while any other read failure aborts the ceremony immediately. Retry controls are validated
 * before the first read so a bad `maxTries`/`intervalMs` can never create an accidental
 * infinite loop.
 * @param {{ mandateId: string, stellarOwner: string, kernelAddress: string, intervalMs?: number, maxTries?: number, deps?: { getMandateStatus?: Function, sleep?: Function } }} p
 */
export async function waitForMandateActivation({
  mandateId,
  stellarOwner,
  kernelAddress,
  intervalMs = 1000,
  maxTries = 120,
  deps = {},
}) {
  if (!Number.isInteger(maxTries) || maxTries <= 0) {
    throw new Error('mandate activation polling requires a positive integer maxTries')
  }
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error('mandate activation polling requires a positive intervalMs')
  }
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  for (let attempt = 0; attempt < maxTries; attempt += 1) {
    let evidence
    try {
      evidence = await (deps.getMandateStatus ?? getMandateStatus)(mandateId, {
        stellarOwner,
        kernelAddress,
        deps,
      })
    } catch (error) {
      if (error?.status !== 429) throw error
      // Rate-limited read: count it as a try and keep waiting rather than aborting the ceremony.
      if (attempt + 1 < maxTries) await sleep(intervalMs)
      continue
    }
    if (evidence.status === 'active' && isVerifiedBaseMandateStatus(evidence)) return evidence
    if (
      ['activation_uncertain', 'revoked', 'expired', 'mismatch', 'unknown'].includes(
        evidence.status
      )
    ) {
      throw new Error(`Base mandate activation stopped: ${evidence.status}`)
    }
    if (attempt + 1 < maxTries) await sleep(intervalMs)
  }
  throw new Error('Base mandate activation timed out')
}

/**
 * Revoke a registered mandate. The proxy authenticates the revoke against the mandate cookie
 * named by `mandateId`; stellarOwner/kernelAddress let the relayer confirm the binding rather
 * than trusting the identity alone.
 * @param {{ mandateId: string, stellarOwner?: string, kernelAddress?: string, baseUrl?: string, deps?: { fetchImpl?: Function } }} p
 * @returns {Promise<{ ok: boolean }>}
 */
export async function postMandateRevoke({
  mandateId,
  stellarOwner,
  kernelAddress,
  baseUrl = DEFAULT_BASE_URL,
  deps = {},
}) {
  const base = requireSameOriginBaseUrl(baseUrl)
  requireMandateIdentity(mandateId)
  const { fetchImpl = fetch } = deps
  const res = await fetchImpl(`${base}/mandate/revoke`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mandateId, stellarOwner, kernelAddress }),
  })
  if (!res.ok) throw new Error(`mandate revoke failed (${res.status})`)
  if (res.status !== 200) throw new Error(`mandate revoke expected 200, got ${res.status}`)
  let acknowledgement
  try {
    acknowledgement = await res.json()
  } catch {
    throw new Error('mandate revoke acknowledgement is malformed')
  }
  if (
    !acknowledgement ||
    typeof acknowledgement !== 'object' ||
    Array.isArray(acknowledgement) ||
    acknowledgement.ok !== true ||
    (acknowledgement.status !== undefined &&
      !['revoked', 'expired'].includes(acknowledgement.status))
  ) {
    throw new Error('mandate revoke acknowledgement is malformed')
  }
  return { ok: true }
}

/** Reserve a durable capability-bound unwind job before any passkey ceremony or Base send. */
export async function reserveUnwind({
  kernelAddress,
  recipientHint,
  baseUrl = DEFAULT_BASE_URL,
  deps = {},
}) {
  assertBaseCrossChainAvailable()
  const base = requireSameOriginBaseUrl(baseUrl)
  if (!CANONICAL_EVM_ADDRESS.test(kernelAddress)) {
    throw new Error('unwind reservation requires a canonical Kernel address')
  }
  const canonicalKernelAddress = kernelAddress.toLowerCase()
  assertStellarStrKey(recipientHint)

  const { fetchImpl = fetch, cryptoImpl = globalThis.crypto } = deps
  if (!cryptoImpl || typeof cryptoImpl.getRandomValues !== 'function') {
    throw new Error('unwind reservation requires a cryptographic random source')
  }

  const jobBytes = new Uint8Array(16)
  let capabilityBytes = null
  try {
    cryptoImpl.getRandomValues(jobBytes)
    capabilityBytes = new Uint8Array(32)
    cryptoImpl.getRandomValues(capabilityBytes)
    const jobId = bytesToLowerHex(jobBytes)
    let res
    try {
      res = await fetchImpl(`${base}/unwind`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobId,
          capability: bytesToLowerHex(capabilityBytes),
          kernelAddress: canonicalKernelAddress,
          recipientHint,
        }),
      })
    } catch {
      throw new Error('unwind reservation failed (transport error)')
    }
    if (!res.ok) throw new Error(`unwind reservation failed (${res.status})`)
    if (res.status !== 202) {
      throw new Error(`unwind reservation expected 202, got ${res.status}`)
    }
    let acknowledgement
    try {
      acknowledgement = await res.json()
    } catch {
      throw new Error('unwind reservation acknowledgement is malformed')
    }
    if (
      !hasExactKeys(acknowledgement, ['jobId', 'status']) ||
      acknowledgement.jobId !== jobId ||
      acknowledgement.status !== 'awaiting_burn'
    ) {
      throw new Error('unwind reservation acknowledgement is malformed')
    }
    return acknowledgement
  } finally {
    capabilityBytes?.fill(0)
  }
}

/** Attach only canonical receipt identities; the proxy supplies HttpOnly cookie authority. */
export async function postUnwindAttach({
  jobId,
  userOpHash,
  unwindTxHash,
  baseUrl = DEFAULT_BASE_URL,
  deps = {},
}) {
  assertBaseCrossChainAvailable()
  const base = requireSameOriginBaseUrl(baseUrl)
  requireJobIdentity(jobId)
  requireCanonicalEvmHash(userOpHash, 'unwind UserOperation hash')
  requireCanonicalEvmHash(unwindTxHash, 'unwind transaction hash')
  const { fetchImpl = fetch } = deps
  let res
  try {
    res = await fetchImpl(`${base}/unwind/attach`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, userOpHash, unwindTxHash }),
    })
  } catch {
    throw new Error('unwind attach failed (transport error)')
  }
  if (!res.ok) throw new Error(`unwind attach failed (${res.status})`)
  if (res.status !== 202) throw new Error(`unwind attach expected 202, got ${res.status}`)
  let projection
  try {
    projection = await res.json()
  } catch {
    throw new Error('unwind attach acknowledgement is malformed')
  }
  try {
    return requireUnwindProjection(projection, {
      jobId,
      allowedStatuses: ['relay_pending', 'relay_running', 'done', 'blocked', 'uncertain'],
      unwindTxHash,
    })
  } catch {
    throw new Error('unwind attach acknowledgement is malformed')
  }
}

/** Poll the authenticated unwind projection; read-only status remains available after closure. */
export async function pollUnwindStatus({
  jobId,
  baseUrl = DEFAULT_BASE_URL,
  intervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxTries = DEFAULT_MAX_TRIES,
  deps = {},
}) {
  const base = requireSameOriginBaseUrl(baseUrl)
  requireJobIdentity(jobId)
  if (!Number.isInteger(maxTries) || maxTries <= 0) {
    throw new Error('unwind status polling requires a positive integer maxTries')
  }
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error('unwind status polling requires a positive intervalMs')
  }
  const { fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } =
    deps
  let last = { jobId, status: 'awaiting_burn' }
  for (let attempt = 0; attempt < maxTries; attempt += 1) {
    let res
    try {
      res = await fetchImpl(`${base}/status`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId }),
      })
    } catch {
      throw new Error('unwind status check failed (transport error)')
    }
    if (!res.ok) throw new Error(`unwind status check failed (${res.status})`)
    if (res.status !== 200) throw new Error(`unwind status expected 200, got ${res.status}`)
    try {
      last = requireUnwindProjection(await res.json(), { jobId })
    } catch {
      throw new Error('unwind status response is malformed')
    }
    if (UNWIND_TERMINAL_STATUSES.has(last.status)) return last
    if (attempt + 1 < maxTries) await sleep(intervalMs)
  }
  return last
}
