// frontend/src/strategy/allocationReceipt.js
//
// Pure, client-side producer for AllocationReceiptV2 -- the durable, monotonic, phase/attempt-
// journaled execution receipt whose schema and enforcement already exist server-side:
//   - api/agent-index/migrations/0005_execution_receipts.sql (DDL; CHECK constraints :26-28;
//     monotonic-version trigger `execution_receipts_monotonic_update` :49-64)
//   - api/agent-index/models.js (`toExecutionReceiptRow` :180-224, `toPhaseAttemptRow` :227-238,
//     vocabulary `RECEIPT_PHASES`/`RECEIPT_PHASE_STATUSES`/`RECEIPT_CUSTODY_LOCATIONS` :27-37)
// This module deliberately does NOT import that server code -- a pure producer with no network/DB
// dependency should not reach into api/ at runtime. The vocabulary below is copied verbatim from
// models.js and pinned against drift by allocationReceipt.test.js, which imports and runs the
// REAL `toExecutionReceiptRow`/`toPhaseAttemptRow` against this module's actual output (the
// "cross-layer check" the task brief requires, not a hand-written expectation of this test's own).
//
// No network, no chain reads, no imports from orchestrator.js/worker.js.
//
// The DB trigger, precisely (fix round 1 correction -- the trigger constrains exactly four
// things, no more, no less; `custody_location` itself is bound only by the CHECK vocabulary, not
// by this trigger, and the trigger is BEFORE UPDATE only, so it says nothing about INSERT):
//   1. `NEW.version <> OLD.version + 1`                                        -> ABORT
//   2. any `OLD.<phase>_status = 'confirmed' AND NEW.<phase>_status <> 'confirmed'` -> ABORT
//   3. `OLD.custody_confirmed = 1 AND NEW.custody_confirmed <> 1`               -> ABORT
//   4. `OLD.custody_confirmed = 1 AND OLD.custody_units IS NOT NULL
//         AND NEW.custody_units IS NULL`                                       -> ABORT
// This module mirrors clauses #2-#4 locally, before a malformed mutation is ever built. Clause #1
// (`NEW.version <> OLD.version + 1`) is NOT mirrored here and is not this module's concern: this
// module's `version: 2` field is the receipt FORMAT (models.js:183 -> the `receipt_format` column,
// DDL :7) -- a different column entirely from the monotonic ROW version (DDL :39) that the
// persistence layer tracks as `expectedVersion` (executionReceipts.js's
// `applyAuthenticatedReceiptMutation`). This module produces receipts; it has no row-version
// concept and does not apply optimistic-concurrency updates -- that is the transport/persistence
// layer's job (Chunk B/store.js), not this pure producer's.
//   - `appendPhase` refuses (throws) to downgrade a `confirmed` phase to anything else (#2).
//   - `confirmCustody` never un-confirms a confirmed custody (#3) and never drops a confirmed
//     custody's amount once it is non-null (#4) -- both throw.
//   - `confirmCustody` never replaces a confirmed custody with a WEAKER confirmed location either
//     (funds do not move backward through owner -> stellar-agent -> stellar-vault -> cctp-transit
//     -> base-kernel -> base-vault) -- this is this module's own addition, consistent with the
//     trigger's spirit though not literally clause #3, since a same-rank-or-forward move is the
//     only physically possible one once evidence is trusted (see the CUSTODY LADDER paragraph
//     below for why that is actually true, not merely asserted).
//
// AMBIGUOUS EVIDENCE MUST NOT THROW (fix round 1, Finding 1). Per the trigger's clause #3, custody
// can never un-confirm -- so an ambiguous/inconclusive read (a stale NOT_FOUND, an RPC gap,
// mismatched evidence) must never be treated as "downgrade to unknown," because that IS an
// un-confirm. Instead `confirmCustody` KEEPS the last proven location unchanged and records the
// ambiguity in `custody.reason` only: a confirmed custody fact never becomes unproven, you only
// ever learn more. `unknown`/`confirmed:false`/`amount:null` is therefore reachable only at
// INSERT time, via `createAllocationReceipt`'s optional `initialCustody` param, for a receipt
// reconstructed for an execution whose pre-movement position was never actually observed -- never
// as an UPDATE outcome of `confirmCustody` on a receipt that already has proven custody.
//
// CUSTODY LADDER (fix round 2 ruling). Every location past `owner` must be claimed on genuine
// proof, never on mere transport/request acceptance -- `stellar-agent` is the one exception with
// its own brief-specified rule (an exact successful pull; transaction success alone, because a
// pull's own completion IS the movement). Every location past that -- `stellar-vault`,
// `cctp-transit`, `base-kernel`, `base-vault` -- requires a matching confirming event beyond
// transaction success (a share/deposit event, a burn event, a mint event, a landing-pool event,
// respectively): a CCTP burn transaction succeeding is transport acceptance, exactly the thing
// this task exists to stop being mistaken for custody. This is WHY the rank guard above is safe
// rather than a trap: once every location is claimable only on genuine proof, a backward move is
// never actually reachable -- insufficient evidence for a forward claim falls to the ambiguous
// path instead, which preserves the last proven location and never attempts the claim at all.
// Before this ruling, `cctp-transit` (rank 3) was confirmable on `txSuccess` alone, so a later
// genuine `stellar-vault` (rank 2) claim -- reachable, since a bridge agent's funds can validly
// still be at the vault when a cctp-transit read fires first -- would incorrectly throw.
//
// Not pure in the strict sense: `appendPhase`'s `attemptId`/`observedAt` defaults
// (`crypto.randomUUID()`/`Date.now()`) are wall-clock/entropy-derived. Callers that need
// determinism (tests, replay) must pass both explicitly.

const RECEIPT_PHASES = ['pull', 'stellar_deposit', 'cctp_burn', 'cctp_mint', 'base_deposit']
const RECEIPT_PHASE_STATUSES = ['not_started', 'submitted', 'confirmed', 'failed', 'unknown']
const RECEIPT_CUSTODY_LOCATIONS = [
  'owner',
  'stellar-agent',
  'stellar-vault',
  'cctp-transit',
  'base-kernel',
  'base-vault',
  'unknown',
]
const ATTEMPT_KINDS = ['phase', 'revoked-scope-reconciliation']

// Custody rank mirrors the real owner -> stellar-agent -> stellar-vault -> cctp-transit ->
// base-kernel -> base-vault progression funds actually move through (the same order
// RECEIPT_CUSTODY_LOCATIONS is declared in, server-side). 'unknown' is intentionally excluded --
// an unconfirmed/ambiguous custody read is always weaker than any confirmed location.
const CUSTODY_RANK = new Map(
  RECEIPT_CUSTODY_LOCATIONS.filter((location) => location !== 'unknown').map((location, index) => [
    location,
    index,
  ])
)

function requireString(value, field) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${field} must be a non-empty string`)
  }
  return value
}

function optionalString(value, field = 'value') {
  return value == null ? null : requireString(value, field)
}

// One level of copy is enough to stop a caller's later in-place edit of an object it handed us
// from silently rewriting a journaled "never removed" attempt or the receipt's own intent -- see
// "Also fix" round 1 review note. Not a deep clone (deliberately -- see the module header: this
// module does the minimum the review asked for, not speculative generality).
function shallowCopy(value) {
  if (value == null || typeof value !== 'object') return value
  return Array.isArray(value) ? [...value] : { ...value }
}

// Mirrors models.js's `requireAmount` (api/agent-index/models.js:162-179) so a malformed amount is
// rejected here, locally, rather than only at the server boundary. `units` is compared against
// /^\d+$/ as a STRING and returned as the same string -- it is never routed through Number(),
// which silently loses precision above Number.MAX_SAFE_INTEGER (2^53-1).
function assertAmount(amount, field) {
  if (amount == null) return null
  if (typeof amount !== 'object' || Array.isArray(amount)) {
    throw new Error(`${field} must be an object or null`)
  }
  const token = requireString(amount.token, `${field}.token`)
  if (typeof amount.units !== 'string' || !/^\d+$/.test(amount.units)) {
    throw new Error(`${field}.units must be an exact non-negative integer string`)
  }
  if (!Number.isInteger(amount.decimals) || amount.decimals < 0) {
    throw new Error(`${field}.decimals must be a non-negative integer`)
  }
  return { token, units: amount.units, decimals: amount.decimals }
}

function requireIntent(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('intent must be an object')
  }
  return shallowCopy(value)
}

function initialPhases() {
  return Object.fromEntries(RECEIPT_PHASES.map((phase) => [phase, 'not_started']))
}

function requireReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') throw new Error('receipt must be an object')
  if (!receipt.phases || typeof receipt.phases !== 'object') {
    throw new Error('receipt.phases must be an object')
  }
  if (!receipt.custody || typeof receipt.custody !== 'object') {
    throw new Error('receipt.custody must be an object')
  }
  if (!Array.isArray(receipt.attempts)) {
    throw new Error('receipt.attempts must be an array')
  }
  return receipt
}

// `initialCustody` is either omitted (the ordinary case: owner/confirmed, the axiomatic
// pre-movement state, no evidence needed) or `{location:'unknown', reason?}` -- the ONE
// INSERT-time-only escape hatch for a receipt reconstructed for an execution whose pre-movement
// position was never actually observed (fix round 1, Finding 1 / controller ruling point 3). No
// other initial location is accepted: any other location would need evidence `confirmCustody`
// exists to evaluate, not a construction-time assertion.
function initialCustodyState(initialCustody, amount) {
  if (initialCustody == null) {
    return {
      location: 'owner',
      confirmed: true,
      amount: assertAmount(amount, 'amount'),
      reason: null,
    }
  }
  if (initialCustody.location !== 'unknown') {
    throw new Error(
      'createAllocationReceipt: initialCustody only supports "unknown" (a reconstructed ' +
        'execution whose pre-movement position was never observed) -- omit it entirely for the ' +
        'default owner/confirmed pre-movement state'
    )
  }
  return {
    location: 'unknown',
    confirmed: false,
    amount: null,
    reason: optionalString(initialCustody.reason, 'initialCustody.reason'),
  }
}

/**
 * Build a fresh AllocationReceiptV2. By default it opens in its pre-movement state: every phase
 * `not_started`, custody confirmed at `owner` -- no evidence needed, since it is definitionally
 * true the owner holds funds nobody has touched yet. Pass `initialCustody:{location:'unknown',
 * reason}` instead ONLY for a receipt reconstructed for an execution whose pre-movement position
 * was never actually observed -- that is the one case `unknown`/`confirmed:false` is reachable at
 * all (see module header). Matches the record shape `toExecutionReceiptRow` accepts
 * (api/agent-index/models.js:181-224) plus a local `attempts` journal that `appendPhase` grows.
 * Attempts are posted to the server one at a time (`applyAuthenticatedReceiptMutation`'s write
 * body is `{expectedVersion, receipt, attempt}`, a single attempt per write,
 * api/agent-index/executionReceipts.js:194-267) -- this array is this module's own local
 * bookkeeping of that history, not itself part of the wire body.
 * @param {{networkId:string, executionId:string, allocationId:string, owner:string, runId:string,
 *   parentAllocationId?:string|null, childId?:string|null, worker:string, agent:string,
 *   intent:object, amount?:{token:string,units:string,decimals:number}|null,
 *   initialCustody?:{location:'unknown', reason?:string}}} p
 * @returns {object} AllocationReceiptV2
 */
export function createAllocationReceipt({
  networkId,
  executionId,
  allocationId,
  owner,
  runId,
  parentAllocationId = null,
  childId = null,
  worker,
  agent,
  intent,
  amount = null,
  initialCustody = null,
} = {}) {
  return {
    version: 2,
    networkId: requireString(networkId, 'networkId'),
    executionId: requireString(executionId, 'executionId'),
    allocationId: requireString(allocationId, 'allocationId'),
    owner: requireString(owner, 'owner'),
    runId: requireString(runId, 'runId'),
    parentAllocationId: optionalString(parentAllocationId, 'parentAllocationId'),
    childId: optionalString(childId, 'childId'),
    worker: requireString(worker, 'worker'),
    agent: requireString(agent, 'agent'),
    intent: requireIntent(intent),
    phases: initialPhases(),
    custody: initialCustodyState(initialCustody, amount),
    attempts: [],
  }
}

function assertPhaseNotDowngraded(currentStatus, nextStatus, phase) {
  if (currentStatus === 'confirmed' && nextStatus !== 'confirmed') {
    throw new Error(
      `appendPhase: refusing to downgrade confirmed phase "${phase}" to "${nextStatus}" -- ` +
        'confirmed evidence is never removed'
    )
  }
}

/**
 * Append ONE phase attempt and return a new receipt with that attempt journaled and
 * `phases[phase]` set to the attempt's status. Pull and deposit are always separate calls with
 * separate `attemptId`s and separate evidence -- never collapse two phases into one attempt (the
 * exact defect this module exists to remove; see map-task6-refreshed.md section 3, where a single
 * `res.txHash` silently absorbs both the pull's and the deposit's outcome today). Throws rather
 * than silently drops an attempt that would downgrade an already-`confirmed` phase -- see the
 * module header for why throwing, not ignoring, is the deliberate choice here. `evidence` is
 * shallow-copied at journal time -- a caller mutating a TOP-LEVEL `evidence` property afterward
 * cannot rewrite history it already handed us, but `shallowCopy` (its own comment) is one level
 * only, so mutating a NESTED object/array inside `evidence` still can (pinned, not fixed, by a
 * dedicated test -- deepening the copy was judged speculative generality this task doesn't need).
 * @param {object} receipt AllocationReceiptV2
 * @param {{attemptId?:string, kind?:'phase'|'revoked-scope-reconciliation', phase:string,
 *   status:string, evidence?:object, observedAt?:number}} attempt
 * @returns {object} a NEW receipt; `receipt` is never mutated
 */
export function appendPhase(receipt, attempt) {
  requireReceipt(receipt)
  const {
    attemptId = crypto.randomUUID(),
    kind = 'phase',
    phase,
    status,
    evidence = {},
    observedAt = Date.now(),
  } = attempt || {}

  if (!RECEIPT_PHASES.includes(phase)) throw new Error(`appendPhase: unknown phase "${phase}"`)
  if (!RECEIPT_PHASE_STATUSES.includes(status)) {
    throw new Error(`appendPhase: unknown phase status "${status}"`)
  }
  if (!ATTEMPT_KINDS.includes(kind)) throw new Error(`appendPhase: unknown attempt kind "${kind}"`)
  if (!Number.isInteger(observedAt)) throw new Error('appendPhase: observedAt must be an integer')

  assertPhaseNotDowngraded(receipt.phases[phase], status, phase)

  const record = {
    attemptId: requireString(attemptId, 'attemptId'),
    kind,
    phase,
    status,
    evidence: shallowCopy(evidence),
    observedAt,
  }

  return {
    ...receipt,
    phases: { ...receipt.phases, [phase]: status },
    attempts: [...receipt.attempts, record],
  }
}

// Custody state rules -- the ladder (module header "CUSTODY LADDER"), applied precisely:
//  - owner: confirmed with no evidence required -- the state before any movement.
//  - stellar-agent: confirmed ONLY on an exact successful pull (task-6a-brief.md's own rule --
//    transaction success alone IS the movement here, the one exception on the ladder).
//  - stellar-vault / cctp-transit / base-kernel / base-vault: confirmed ONLY when the transaction
//    succeeded AND a matching confirming event corroborates it (share/deposit, burn, mint, or
//    landing-pool event respectively) -- transaction success alone is never enough. Fix round 1
//    gave base-vault matching-event parity with stellar-vault; fix round 2 (controller ruling)
//    extended the same bar to cctp-transit and base-kernel, which were previously confirmable on
//    txSuccess alone -- exactly the "transport acceptance mistaken for custody" defect this task
//    exists to remove, and the reason a later genuine lower-rank claim could incorrectly throw.
function confirmedCustodyBar(location, { txSuccess, matchingEvent }) {
  if (location === 'owner') return true
  if (location === 'stellar-agent') return txSuccess === true
  return txSuccess === true && matchingEvent === true
}

function rejectWeakerCustody(receipt, next) {
  const currentRank = receipt.custody?.confirmed
    ? (CUSTODY_RANK.get(receipt.custody.location) ?? -1)
    : -1
  const nextRank = next.confirmed ? (CUSTODY_RANK.get(next.location) ?? -1) : -1
  if (nextRank < currentRank) {
    throw new Error(
      `confirmCustody: refusing to replace confirmed custody "${receipt.custody.location}" with ` +
        `weaker custody "${next.location}" -- confirmed evidence is never removed`
    )
  }
  // Mirrors the DB trigger's clause #4 exactly: once a confirmed custody carries a real amount,
  // that amount can never be dropped back to null by a later confirmation (fix round 1, Finding 2).
  if (receipt.custody?.confirmed && receipt.custody.amount != null && next.amount == null) {
    throw new Error(
      `confirmCustody: refusing to drop the confirmed custody amount for "${next.location}" -- ` +
        'confirmed evidence is never removed'
    )
  }
  return { ...receipt, custody: next }
}

// Ambiguous/insufficient evidence must never throw and must never un-confirm the last PROVEN
// custody -- see the module header's "AMBIGUOUS EVIDENCE MUST NOT THROW". If a confirmed custody
// already exists, it is returned unchanged except for `reason` (the ambiguity is recorded, the
// fact is not). If none exists yet (the INSERT-time-only unknown/unconfirmed state), there is
// nothing to preserve, so the ambiguity itself becomes the -- already unconfirmed -- custody value.
// `fallbackReason` is ALWAYS a non-null string (fix round 2, review item 3): a bare `{location:
// 'unknown'}` report with no explicit reason must still journal that an ambiguity was reported,
// not silently no-op the call.
function custodyAfterAmbiguousEvidence(receipt, { location, reason }) {
  const fallbackReason =
    reason ??
    (location === 'unknown'
      ? 'ambiguous custody evidence reported (no confirmable location)'
      : `${location} custody claimed without evidence meeting its confirmation bar`)
  if (receipt.custody?.confirmed) {
    return { ...receipt, custody: { ...receipt.custody, reason: fallbackReason } }
  }
  return {
    ...receipt,
    custody: { location: 'unknown', confirmed: false, amount: null, reason: fallbackReason },
  }
}

/**
 * Record custody evidence and return a new receipt with `custody` updated. NEVER throws on
 * ambiguous/insufficient evidence (fix round 1, Finding 1) -- it keeps the last PROVEN location
 * unchanged and records the ambiguity in `custody.reason` only, because a confirmed custody fact
 * never becomes unproven; you only ever learn more. It DOES throw when evidence is sufficient but
 * would replace an already-confirmed custody with a weaker one, or would drop an already-confirmed
 * amount to null -- both are refused locally, matching the DB trigger's clauses #3/#4 (module
 * header) rather than depending on the database to catch what this producer should have refused.
 * @param {object} receipt AllocationReceiptV2
 * @param {{location:string, amount?:{token:string,units:string,decimals:number}|null,
 *   reason?:string, txSuccess?:boolean, matchingEvent?:boolean}} evidence
 * @returns {object} a NEW receipt; `receipt` is never mutated
 */
export function confirmCustody(receipt, evidence) {
  requireReceipt(receipt)
  const {
    location,
    amount = null,
    reason = null,
    txSuccess = false,
    matchingEvent = false,
  } = evidence || {}
  if (!RECEIPT_CUSTODY_LOCATIONS.includes(location)) {
    throw new Error(`confirmCustody: unknown custody location "${location}"`)
  }
  // Validated here (fix round 2, review item 4) so a non-string reason fails locally and
  // immediately, matching `initialCustodyState`'s equivalent validation, rather than only at
  // models.js:223 once this receipt eventually reaches the server.
  const validatedReason = optionalString(reason, 'custody.reason')

  if (location === 'unknown' || !confirmedCustodyBar(location, { txSuccess, matchingEvent })) {
    return custodyAfterAmbiguousEvidence(receipt, { location, reason: validatedReason })
  }

  const validatedAmount = assertAmount(amount, 'custody.amount')
  return rejectWeakerCustody(receipt, {
    location,
    confirmed: true,
    amount: validatedAmount,
    reason: validatedReason,
  })
}
