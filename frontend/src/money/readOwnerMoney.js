// frontend/src/money/readOwnerMoney.js
// Pocket Crew "My money" Task 7: turns OwnerDiscoveryV1 (ownerDiscovery.js's discoverOwnerScopes)
// into the actual money and custody read model the /agent route renders. Every agent's Stellar
// vault-share/idle-token balances and — when a durable, relayer-attested Base association exists
// (Task 5) — its Base custody are read defensively (Promise.allSettled at TWO layers: the two
// Stellar reads per agent, and every agent against every other) so one bad address never blanks
// the rest. Unknown money is never rendered as zero: a read that could not be confirmed leaves
// `amount: null`, never a guessed number, matching the "never coerce a null" discipline
// ownerDiscovery.js and vaultReads.js already establish for this codebase.
//
// Task 10: a bridge agent can carry MORE THAN ONE durable Base child (two separate runs/
// allocations that both landed real money). The old `latestBaseChild` picked the freshest one and
// silently discarded any sibling's proven money -- deleted. Every valid child now survives via
// baseChildPositions.js's `normalizeBaseChildren`, grouped by the real on-chain position it shares
// with any sibling (same kernel+vault+asset), and valued via `readBasePositions`'s pinned-block
// reads (delegated through dashboardPositions.js's loadIndexedBasePositions -- see its own header).
import {
  readVaultShares as _readVaultShares,
  readTokenBalance as _readTokenBalance,
} from '../stellar/agentDeposit.js'
import {
  readPricePerShare as _readPricePerShare,
  readSupplyAprBps as _readSupplyAprBps,
  sharesToAssetUnits,
} from '../stellar/vaultReads.js'
import { loadIndexedBasePositions as _loadIndexedBasePositions } from '../base/dashboardPositions.js'
import { normalizeBaseChildren } from './baseChildPositions.js'
import { SOROBAN_DECIMALS, SOROBAN_BLEND_POOL_ADDRESS } from '../stellar/config.js'
import { BASE_USDC_DECIMALS } from '../base/config.js'
import { BASE_POOL_CATALOG } from '../config.js'
import { custodyForAgent, custodyBreakdownForAgent, normalizeCustodyLocation } from './custody.js'
import { mapSettledWithConcurrency } from '../async/mapSettledWithConcurrency.js'

const TOKEN = 'USDC'
// Every OwnerMoneyReadV1 amount this module produces is canonicalized to the Stellar side's 7dp
// so Stellar-vault and Base-proxy money can be summed as plain BigInt units without a per-field
// decimals lookup at every call site. Fix loop 1, Fix 8: sourced from base/config.js's own
// BASE_USDC_DECIMALS rather than a second, independently hardcoded '6' here — one rule, not two.
const BASE_TO_CANONICAL_SCALE = 10n ** BigInt(SOROBAN_DECIMALS - BASE_USDC_DECIMALS)
const TERMINAL_BASE_STATUSES = new Set(['deposited', 'held'])
// Labels HOW every Base figure this module reports was derived — never maxWithdraw (no ABI
// fragment for it exists in this codebase), never per-child yield attribution. See
// baseChildPositions.js's readBasePositions docblock for the same rule at the read layer.
const BASE_VALUATION_KIND = 'convertToAssets-current-estimate'

function amountOf(units) {
  return { token: TOKEN, units: String(units), decimals: SOROBAN_DECIMALS }
}

// A raw association amount (base/config.js's BASE_USDC_DECIMALS = 6) rescaled to this module's
// canonical 7dp — the association's own decimals field is trusted over a hardcoded assumption,
// in case a future report ever reviews at a different precision.
function canonicalizeReportedAmount(amount) {
  if (!amount || typeof amount !== 'object') return null
  const decimals = amount.decimals
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > SOROBAN_DECIMALS) return null
  let units
  try {
    if (typeof amount.units === 'bigint') {
      if (amount.units < 0n) return null
      units = amount.units
    } else if (typeof amount.units === 'string' && /^\d+$/.test(amount.units)) {
      units = BigInt(amount.units)
    } else {
      return null
    }
  } catch {
    return null
  }
  const delta = SOROBAN_DECIMALS - decimals
  // Fix loop 1, Fix 8: a report finer than the canonical scale would need integer division to
  // rescale down, silently truncating (rounding money away) with no signal to the caller. Decided:
  // reject (treat as unavailable) rather than truncate — money must never be silently lost.
  if (delta < 0) return null
  return amountOf(units * 10n ** BigInt(delta))
}

function buildSharesRead(rawShares, pps, now) {
  if (rawShares == null) return { state: 'unavailable', amount: null, checkedAt: now }
  const units = sharesToAssetUnits(rawShares, pps)
  if (units == null) return { state: 'unavailable', amount: null, checkedAt: now } // shares known, price wasn't
  return { state: 'known', amount: amountOf(units), checkedAt: now }
}

function buildIdleRead(rawIdle, now) {
  if (rawIdle == null) return { state: 'unavailable', amount: null, checkedAt: now }
  return { state: 'known', amount: amountOf(rawIdle), checkedAt: now }
}

// Task 10: the multi-child counterpart of the old single-child `mapExecutionStatus` switch (now
// deleted -- this fully replaces it) — the most-advanced status among every one of this agent's
// valid Base children wins
// ('queued' only when EVERY in-flight child is still queued; any child past that is 'executing';
// no in-flight child but at least one landed is 'succeeded'; otherwise every child failed).
// Reduces to the exact old per-child result whenever there is only one child (every existing
// single-child test keeps its exact expectation).
function summarizeExecutionStatus(children) {
  const inFlight = children.filter(
    (c) => c.executionStatus !== 'failed' && !TERMINAL_BASE_STATUSES.has(c.executionStatus)
  )
  if (inFlight.length > 0) {
    return inFlight.every((c) => c.executionStatus === 'queued') ? 'queued' : 'executing'
  }
  if (children.some((c) => TERMINAL_BASE_STATUSES.has(c.executionStatus))) return 'succeeded'
  return 'failed'
}

// Review round 1, finding 5 (Critical->Important, fixed): 'failed' is deliberately ABSENT from
// this ranked list. It used to rank above 'deposited'/'held', so a failed sibling could win the
// representative slot over money a live read just proved landed. An unranked status falls to
// `?? -1` below, so any real progress (even 'queued') always beats a failed sibling.
const STATUS_PROGRESS = new Map(
  ['queued', 'accepted', 'burn-confirmed', 'minted', 'deposited', 'held'].map((s, i) => [s, i])
)
// Which child's own `custody` best represents a whole GROUP: the most-advanced one — once any part
// of a shared position has landed, the group's honest "home" is wherever it landed, not an
// earlier in-flight claim. For a single child this trivially returns that child.
function mostAdvancedChild(children) {
  return children.reduce((a, b) =>
    (STATUS_PROGRESS.get(b.executionStatus) ?? -1) > (STATUS_PROGRESS.get(a.executionStatus) ?? -1)
      ? b
      : a
  )
}

// Fix loop 1, Fix 1 (CRITICAL): `poolAddress` is the EVM pool address readPositions.js returns
// as `pool` — NOT `proxyTarget`, which is a venue slug ('aave-v3', 'morpho-blue', 'moonwell';
// BASE_POOL_CATALOG, config.js) that can never match an on-chain address. Comparing against the
// slug always missed, so every settled Base allocation with a successful live read was valued at
// a fabricated zero.
function liveUnitsForPool(liveAccount, poolAddress) {
  // Fix loop 1, Fix 4: loadIndexedBasePositions only ever queries BASE_POOL_CATALOG addresses —
  // a pool absent from that catalog (a historical/retired allocation) was never asked about at
  // all, so treating its absence from `positions` as a confirmed zero was wrong; it's unknown.
  const queried = BASE_POOL_CATALOG.some(
    (p) => p.address.toLowerCase() === String(poolAddress).toLowerCase()
  )
  if (!queried) return null
  const pos = (liveAccount.positions ?? []).find(
    (p) => String(p.pool).toLowerCase() === String(poolAddress).toLowerCase()
  )
  // readPositions() filters out zero-share pools entirely (base/readPositions.js) — absence here,
  // once we know the pool WAS queried, is a confirmed zero, not a missing read.
  return pos ? BigInt(pos.assets) : 0n
}

function sumReported(children) {
  let sum = 0n
  let anyKnown = false
  let rejected = false
  for (const c of children) {
    const reported = canonicalizeReportedAmount(c.amount)
    if (reported) {
      sum += BigInt(reported.units)
      anyKnown = true
    } else {
      rejected = true
    }
  }
  return { sum, anyKnown, rejected }
}

// Task 10: values ONE Base position group (every child sharing the same kernel+vault+asset — see
// baseChildPositions.js's normalizeBaseChildren). Terminal children (deposited/held) are merged
// on-chain already; in-flight children have not landed yet.
//
// Review round 1, finding 1 (Critical, fixed): a group is valued from the live on-chain balance
// OR from reported evidence, NEVER additively from both. The live balance for a kernel+pool
// already IS the whole current truth the moment it can be read — it was double-counting to also
// add an in-flight sibling's reported amount on top, because that sibling's money may already be
// INSIDE the live balance under a stale lifecycle status (a lifecycle report stuck/dead-lettered
// while the deposit itself already landed). We cannot tell landed-but-unreported apart from
// genuinely-still-elsewhere, so an in-flight sibling next to a successful live read contributes
// NOTHING numerically and is flagged `base-inflight-unaccounted` instead — a coverage downgrade,
// never a guess in either direction. Reported evidence (terminal AND in-flight) is only summed
// when there is no live read to double-count against at all.
function valueBaseGroup({ group, children, baseAccountsMap }) {
  const terminal = children.filter((c) => TERMINAL_BASE_STATUSES.has(c.executionStatus))
  const inFlight = children.filter(
    (c) => c.executionStatus !== 'failed' && !TERMINAL_BASE_STATUSES.has(c.executionStatus)
  )
  const failed = children.filter((c) => c.executionStatus === 'failed')

  const problems = []
  let units = 0n
  let known = false
  let live = false

  if (terminal.length > 0) {
    const account = baseAccountsMap.get(group.kernelAddress)
    const liveUnits = account ? liveUnitsForPool(account, group.poolAddress) : null
    if (liveUnits != null) {
      // The live balance IS the whole truth for this kernel+pool right now — report it alone.
      units = liveUnits * BASE_TO_CANONICAL_SCALE
      known = true
      live = true
      if (inFlight.length > 0) problems.push('base-inflight-unaccounted')
    } else {
      problems.push('base-read-unavailable')
      // No live confirmation exists for this group at all — fall back to the sum of every
      // child's own reported evidence (terminal AND in-flight; nothing to double-count against).
      const { sum, anyKnown, rejected } = sumReported([...terminal, ...inFlight])
      if (rejected) problems.push('base-reported-amount-rejected')
      if (anyKnown) {
        units = sum
        known = true
      }
    }
  } else {
    // Nothing has landed yet — no live read applies; sum whatever is reported in-flight (mirrors
    // the pre-Task-10 single-child rule exactly).
    const { sum, anyKnown, rejected } = sumReported(inFlight)
    if (rejected) problems.push('base-reported-amount-rejected')
    if (anyKnown) {
      units = sum
      known = true
    }
  }

  if (failed.length > 0) problems.push('base-execution-failed')

  return { units: known ? units : null, problems, live }
}

// Fix loop 2, Fix 3 (bullet 1): both records below used to hardcode `custody: {location:'unknown'}`
// inline, which meant custody.js's own `scope.state !== 'known'` guard was never actually reached
// by the only production caller — routing through custodyForAgent with the real (unavailable)
// scope state makes that guard live code again, not dead code only exercised by custody.test.js's
// own unit tests. Output is unchanged (still 'unknown') by construction.
const UNAVAILABLE_LEG = { state: 'unavailable', amount: null }

function unavailableScopeRecord(address, now) {
  return {
    address,
    scope: { state: 'unavailable', value: null, checkedAt: now },
    vaultShares: { state: 'unavailable', amount: null, checkedAt: now },
    idleToken: { state: 'unavailable', amount: null, checkedAt: now },
    amount: null,
    executionStatus: 'unknown',
    custody: custodyForAgent({
      scope: { state: 'unavailable' },
      vaultShares: UNAVAILABLE_LEG,
      idleToken: UNAVAILABLE_LEG,
      baseChild: null,
    }),
    custodyBreakdown: [],
    problems: ['scope-read-failed'],
  }
}

// Outer Promise.allSettled's rejection fallback: whatever the read model itself learned before
// blowing up is gone, but the OTHER agents in this run must not lose theirs (see ownerDiscovery.js
// for the same "one dead read must not drop the whole owner" philosophy).
function unreadableRecord(address, now) {
  return {
    address,
    scope: { state: 'unavailable', value: null, checkedAt: now },
    vaultShares: { state: 'unavailable', amount: null, checkedAt: now },
    idleToken: { state: 'unavailable', amount: null, checkedAt: now },
    amount: null,
    executionStatus: 'unknown',
    custody: custodyForAgent({
      scope: { state: 'unavailable' },
      vaultShares: UNAVAILABLE_LEG,
      idleToken: UNAVAILABLE_LEG,
      baseChild: null,
    }),
    custodyBreakdown: [],
    problems: ['unexpected-error'],
  }
}

// Fix loop 2, Fix 1: the yield gate must key off whether THIS agent's OWN vault-shares leg is
// confirmed positive, not the collapsed custody.location summary — a split agent (real vault money
// alongside a Base child) reports custody.location:'unknown' by design (a single value can't
// honestly name two places at once), but its vault leg is still known and still earns real Blend
// yield. Falls back to the collapsed location when `vaultShares` isn't present at all, which only
// happens for aggregateOwnerPositions's own synthetic test fixtures (never a real production
// record — every real OwnerMoneyReadV1 always carries `vaultShares`).
function hasKnownVaultLeg(a) {
  if (a.vaultShares) {
    return (
      a.vaultShares.state === 'known' &&
      a.vaultShares.amount != null &&
      BigInt(a.vaultShares.amount.units) > 0n
    )
  }
  return Boolean(a.amount) && a.custody?.location === 'stellar-vault'
}

// Fix loop 1, Fix 3: a leg counts toward the sum only when its OWN read is truly 'known' — never
// treat an 'unavailable' leg as a silent zero contribution.
function knownLegUnits(read) {
  return read?.state === 'known' && read.amount != null ? BigInt(read.amount.units) : 0n
}
function isLegKnown(read) {
  return read?.state === 'known' && read.amount != null
}

function isKnownPositiveAmount(amount) {
  return amount != null && BigInt(amount.units) > 0n
}

// Fix loop 1, Fixes 2 & 3: a per-agent `amount` can be non-null yet still be incomplete evidence
// — a stale Base figure kept only because the live read couldn't run, or the Stellar-only
// remainder of a Base leg that outright failed. These problem markers say the underlying READ was
// incomplete, which is a different axis from scope-revoked/scope-expired (a fully-known balance
// that simply can't move right now — see the "revoked-but-funded" product truth) and must not be
// conflated with it. Hoisted above readOneAgentMoney/readOwnerMoney (was previously declared only
// beside aggregateOwnerPositions) so readOwnerMoney's own owner-wide completeness gate (review
// round 1, finding 4) can share this exact set rather than re-deriving it.
const READ_INCOMPLETE_PROBLEMS = new Set([
  'vault-shares-unavailable',
  'idle-token-unavailable',
  'base-read-unavailable',
  'base-execution-failed',
  'base-reported-amount-rejected',
  'base-child-invalid',
  'base-child-conflict',
  'base-inflight-unaccounted',
])

// Review round 1, finding 8: a real, catalog-backed pool name for a Base leg's identity, so the
// renderer can show WHICH pool a leg belongs to instead of two visually identical rows.
function poolNameFor(poolAddress) {
  const cat = BASE_POOL_CATALOG.find(
    (p) => p.address.toLowerCase() === String(poolAddress ?? '').toLowerCase()
  )
  return cat?.name ?? null
}

// Review round 1, finding 6: derives a leg's coverage reason from the SIGNAL that actually caused
// it, instead of the old `live ? null : 'stale'` ternary (which mislabeled every in-flight group
// and every failed live-re-read as 'stale'). 'stale' is reserved for R2's own meaning — the
// association RECORD itself hasn't been updated recently (`child.freshness`) — never conflated
// with a read failure or an ordinary in-flight bridge.
function coverageReasonFor({ units, groupProblems, groupChildren }) {
  if (units == null) return 'unavailable'
  if (
    groupProblems.includes('base-read-unavailable') ||
    groupProblems.includes('base-inflight-unaccounted')
  )
    return 'unavailable'
  if (groupChildren.some((c) => c.freshness === 'stale')) return 'stale'
  return null
}

async function readOneAgentMoney({ row, sharesResult, idleResult, pps, baseAccountsMap, now }) {
  const address = row.address
  if (row.scopeReadStatus !== 'ok') return unavailableScopeRecord(address, now)
  if (sharesResult?.status === 'rejected') throw sharesResult.reason
  if (idleResult?.status === 'rejected') throw idleResult.reason

  const problems = []
  if (row.revoked) problems.push('scope-revoked')
  const nowSec = Math.floor(now / 1000)
  if (Number.isFinite(row.expiry) && row.expiry > 0 && row.expiry <= nowSec)
    problems.push('scope-expired')

  // Fix loop 1, Fix 8 (bullet 4): computed once and reused below (custodyForAgent + the returned
  // record) instead of a second hardcoded `{ state: 'known' }` literal at the custody call site —
  // by construction this is always 'known' here (the failed-scope-read case already returned
  // above), but one computed value can't silently drift out of sync with itself.
  const scope = {
    state: 'known',
    value: {
      vault: row.vault,
      revoked: row.revoked,
      expiry: row.expiry,
      authorized: row.authorized,
    },
    checkedAt: now,
  }

  const rawShares = sharesResult?.status === 'fulfilled' ? sharesResult.value : null
  const rawIdle = idleResult?.status === 'fulfilled' ? idleResult.value : null

  const vaultShares = buildSharesRead(rawShares, pps, now)
  const idleToken = buildIdleRead(rawIdle, now)
  if (vaultShares.state === 'unavailable') problems.push('vault-shares-unavailable')
  if (idleToken.state === 'unavailable') problems.push('idle-token-unavailable')

  // Task 10: every valid Base child survives, grouped by the real on-chain position it shares
  // with any sibling — never a single picked "latest" child.
  const normalized = normalizeBaseChildren(row.baseChildren)
  if (normalized.invalid.length > 0) problems.push('base-child-invalid')
  if (normalized.conflicts.length > 0) problems.push('base-child-conflict')

  let amount = null
  let executionStatus = 'idle'
  // Every base leg this agent can prove, each carrying its OWN real identity (kernelAddress +
  // poolAddress) — the fix for PositionList.jsx's key collision (two Base children on one agent
  // used to render on the exact same React key): each leg here is distinguishable.
  const baseLegs = []

  if (normalized.groups.length > 0) {
    executionStatus = summarizeExecutionStatus(normalized.children)

    let anyGroupKnown = false
    let totalBaseUnits = 0n
    for (const group of normalized.groups) {
      const groupChildren = normalized.children.filter((c) =>
        group.childAllocationIds.includes(c.allocationId)
      )
      const { units, problems: groupProblems } = valueBaseGroup({
        group,
        children: groupChildren,
        baseAccountsMap,
      })
      problems.push(...groupProblems)
      const representative = mostAdvancedChild(groupChildren)
      baseLegs.push({
        location: normalizeCustodyLocation(representative.custody?.location),
        amount: units != null ? amountOf(units) : null,
        kernelAddress: group.kernelAddress,
        poolAddress: group.poolAddress,
        asset: group.asset,
        poolName: poolNameFor(group.poolAddress),
        coverageReason: coverageReasonFor({ units, groupProblems, groupChildren }),
      })
      if (units != null) {
        anyGroupKnown = true
        totalBaseUnits += units
      }
    }

    // Fix loop 1, Fix 3: every leg whose balance is actually known contributes — a bridge agent
    // can hold real money on BOTH sides at once (not yet swept, or swept but still accruing idle
    // Stellar dust). Only truly nothing-known-anywhere stays null.
    const stellarUnits = knownLegUnits(vaultShares) + knownLegUnits(idleToken)
    const stellarKnown = isLegKnown(vaultShares) || isLegKnown(idleToken)
    if (anyGroupKnown || stellarKnown) {
      amount = amountOf(totalBaseUnits + stellarUnits)
    }
  } else if (vaultShares.state === 'known' && idleToken.state === 'known') {
    // Fix loop 2, Fix 3 (bullet 4): unlike the base-groups branch above (which sums whatever legs
    // are individually known, tolerating one side being unread), a non-bridge agent requires BOTH
    // legs known before reporting any amount at all. That's safe specifically because there is no
    // in-flight child to race against: crossChainFarm.js awaits the burn (`burn(...)`, line ~116)
    // and only writes the durable association afterwards (`postFarmFn(...)`, line ~130) — so a
    // `queued`/`accepted` child can never exist with its units still sitting in this agent's own
    // Stellar balances. A plain agent's two legs are independent facts about the SAME idle money,
    // not a race between two systems, so the stricter both-known rule is the right one here.
    amount = amountOf(BigInt(vaultShares.amount.units) + BigInt(idleToken.amount.units))
  }

  // custody / custodyBreakdown: zero or one base leg routes through custody.js unchanged (byte-
  // identical to the pre-Task-10 single-child behaviour); two or more distinct base positions
  // can't be honestly represented by custody.js's single-`baseChild` API, so they're composed
  // directly here, mirroring its own "two independently-known legs can't be one location" rule.
  let custody
  let custodyBreakdown
  if (baseLegs.length <= 1) {
    const leg = baseLegs[0] ?? null
    custody = custodyForAgent({
      scope,
      vaultShares,
      idleToken,
      baseChild: leg ? { custody: { location: leg.location } } : null,
    })
    custodyBreakdown = custodyBreakdownForAgent({
      scope,
      vaultShares,
      idleToken,
      baseChild: leg ? { custody: { location: leg.location }, amount: leg.amount } : null,
    }).map((entry) =>
      leg && entry.amount === leg.amount
        ? {
            ...entry,
            kernelAddress: leg.kernelAddress,
            poolAddress: leg.poolAddress,
            asset: leg.asset,
            poolName: leg.poolName,
            coverageReason: leg.coverageReason,
          }
        : entry
    )
  } else {
    custodyBreakdown = []
    if (scope.state === 'known') {
      if (isKnownPositiveAmount(vaultShares.amount) && vaultShares.state === 'known')
        custodyBreakdown.push({ location: 'stellar-vault', amount: vaultShares.amount })
      if (isKnownPositiveAmount(idleToken.amount) && idleToken.state === 'known')
        custodyBreakdown.push({ location: 'agent', amount: idleToken.amount })
    }
    for (const leg of baseLegs) {
      if (leg.amount != null) {
        custodyBreakdown.push({
          location: leg.location,
          amount: leg.amount,
          kernelAddress: leg.kernelAddress,
          poolAddress: leg.poolAddress,
          asset: leg.asset,
          poolName: leg.poolName,
          coverageReason: leg.coverageReason,
        })
      }
    }
    // Two or more distinct Base positions are, by construction, two or more distinct places —
    // never collapsible to one honest `location` string, regardless of whether every leg's
    // amount happened to resolve.
    custody = { location: 'unknown' }
  }

  return {
    address,
    scope,
    vaultShares,
    idleToken,
    amount,
    executionStatus,
    custody,
    custodyBreakdown,
    problems,
  }
}

/**
 * @param {{owner?: string, discovery: object, stellar?: object, base?: object,
 *   associationDelivery?: {events?: Array<{allocationId?:string, status:string}>}|null,
 *   now?: number, signal?:AbortSignal}} p
 *   `discovery` is an OwnerDiscoveryV1 envelope (ownerDiscovery.js). `stellar`/`base` are
 *   injectable read seams (tests); production defaults are the real Stellar RPC reads and
 *   dashboardPositions.js's loadIndexedBasePositions. `associationDelivery` is an OPTIONAL
 *   injected input (Task 10, R2) -- the relayer's own dead-letter signal
 *   (`GET /status/:jobId`'s `associationDelivery.events[].status==='dead'`) is not wired through
 *   any UI-facing code path today (crossChainFarm.js's runFarmFlow drops it -- see
 *   task-10-interface-notes.md's Known Hazards table); a caller that DOES have it can pass it here.
 *   Its absence never upgrades `associationCoverage`: per R2's constraint 1, an owner with at
 *   least one Base child and no supplied `associationDelivery` reads `associationCoverage:
 *   {state:'unknown', reasons:['unavailable']}` (fail closed) until a caller actually wires this
 *   through — not `'complete'` merely because nothing contradicted it.
 * @returns {Promise<{status:'complete'|'partial'|'unavailable', owner:string|null,
 *   networkId:string|null, checkedAt:number, agents:Array, baseBindingStatus:string,
 *   baseIdle:Array<{kernelAddress:string, state:'known'|'unavailable', amount:object|null,
 *   checkedAt:number}>, stellarYield:{state:string, apy:number|null},
 *   stellarSubtotalUnits:bigint, baseSubtotalUnits:bigint, completeBaseTotalUnits:bigint|null,
 *   overallTotalUnits:bigint|null, baseValuationKind:string,
 *   baseGroups:Array<{groupKey:string, kernelAddress:string, poolAddress:string, asset:string,
 *   amount:{token:string, units:string, decimals:number}|null,
 *   coverage:{state:'complete'|'partial'|'unavailable', problems:string[]}}>,
 *   ownerBaseCustodyBreakdown:Record<string,bigint>,
 *   associationCoverage:{state:'complete'|'partial'|'unknown', reasons:string[]},
 *   baseSourceCoverage:{state:'complete'|'unknown'},
 *   basePositionCoverage:{state:'complete'|'partial'|'unknown', reasons:string[]}}>}
 */
export async function readOwnerMoney({
  owner,
  discovery,
  stellar = {},
  base = {},
  associationDelivery = null,
  depositLedger = null,
  pnlLedger = null,
  now = Date.now(),
  signal,
}) {
  const {
    readVaultShares = _readVaultShares,
    readTokenBalance = _readTokenBalance,
    readPricePerShare = _readPricePerShare,
    readSupplyAprBps = _readSupplyAprBps,
  } = stellar
  const { loadIndexedBasePositions = _loadIndexedBasePositions } = base

  const rows = discovery?.agents ?? []

  // Only a TERMINAL (deposited/held) baseChild needs a live cross-check (see readOneAgentMoney) —
  // gather every such kernel address ONCE so N agents cost one batched Base read, not N.
  const indexedBaseAccounts = [
    ...new Set(
      rows.flatMap((row) =>
        (Array.isArray(row?.baseChildren) ? row.baseChildren : [])
          .filter(
            (c) => c && typeof c === 'object' && TERMINAL_BASE_STATUSES.has(c.executionStatus)
          )
          .map((c) => c.kernelAddress)
      )
    ),
  ]

  // One operation list owns every Stellar RPC in this hydration pass. In particular, shares and
  // idle balance are separate work items, so eight logical agents can never fan out into sixteen
  // simultaneous RPC calls.
  const stellarOperations = [{ kind: 'price-per-share', rowIndex: null, address: null }]
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]
    if (row.scopeReadStatus !== 'ok') continue
    stellarOperations.push({ kind: 'vault-shares', rowIndex, address: row.address })
    stellarOperations.push({ kind: 'idle-token', rowIndex, address: row.address })
  }

  const [stellarResults, baseResult] = await Promise.all([
    mapSettledWithConcurrency(
      stellarOperations,
      (operation) => {
        if (operation.kind === 'price-per-share') return readPricePerShare()
        if (operation.kind === 'vault-shares') return readVaultShares(operation.address, { signal })
        return readTokenBalance(operation.address, { signal })
      },
      { concurrency: 8, signal }
    ),
    indexedBaseAccounts.length > 0
      ? loadIndexedBasePositions({ stellarOwner: owner, indexedBaseAccounts }).catch(() => ({
          status: 'unavailable',
          accounts: [],
        }))
      : Promise.resolve({ status: 'empty', accounts: [] }),
  ])
  const pps = stellarResults[0]?.status === 'fulfilled' ? stellarResults[0].value : null
  const sharesByRow = new Map()
  const idleByRow = new Map()
  for (let index = 1; index < stellarOperations.length; index += 1) {
    const operation = stellarOperations[index]
    const result = stellarResults[index]
    if (operation.kind === 'vault-shares') sharesByRow.set(operation.rowIndex, result)
    else idleByRow.set(operation.rowIndex, result)
  }
  const baseAccountsMap = new Map(
    (baseResult.accounts ?? []).map((a) => [String(a.kernelAddress).toLowerCase(), a])
  )

  // Fix loop 2, Fix 2: idleUsdc sits at the KERNEL, not any one agent — several bridge agents can
  // legitimately share the same kernel address, so folding it into any single agent's `amount`
  // would double-count it across them the moment more than one agent points at that kernel.
  // Surfaced instead as its own list, keyed by kernel address, for aggregateOwnerPositions to turn
  // into an owner-level `unattributed` bucket. `idleUsdc: null` (dashboardPositions.js's honest
  // "the balanceOf call itself failed" — never a guessed 0n) stays 'unavailable' here too, so
  // Fix loop 1, Fix 6's null finally has a consumer instead of being read and discarded.
  const baseIdle = (baseResult.accounts ?? []).map((a) => ({
    kernelAddress: String(a.kernelAddress).toLowerCase(),
    state: a.idleUsdc == null ? 'unavailable' : 'known',
    amount: a.idleUsdc == null ? null : amountOf(BigInt(a.idleUsdc) * BASE_TO_CANONICAL_SCALE),
    checkedAt: now,
  }))

  const settled = await Promise.allSettled(
    rows.map((row, rowIndex) =>
      readOneAgentMoney({
        row,
        sharesResult: sharesByRow.get(rowIndex),
        idleResult: idleByRow.get(rowIndex),
        pps,
        baseAccountsMap,
        now,
      })
    )
  )
  const agents = settled.map((r, i) =>
    r.status === 'fulfilled' ? r.value : unreadableRecord(rows[i]?.address, now)
  )

  // The vault APR is one shared, owner-independent fact — skip the network call entirely when
  // nobody's confirmed money is actually in the vault (nothing would use it). Fix loop 2, Fix 1:
  // keys off the agent's own vault-shares leg (hasKnownVaultLeg), not the collapsed
  // custody.location summary — a split agent (real vault money + a Base child) reports
  // custody.location:'unknown' by design, but its vault leg is still known and still earns yield.
  const hasVaultCustody = agents.some(hasKnownVaultLeg)
  let stellarYield = { state: 'unavailable', apy: null }
  if (hasVaultCustody) {
    const [aprResult] = await mapSettledWithConcurrency(
      [SOROBAN_BLEND_POOL_ADDRESS],
      (poolAddress) => readSupplyAprBps(poolAddress, { signal }),
      { concurrency: 8, signal }
    )
    const aprBps = aprResult.status === 'fulfilled' ? aprResult.value : null
    stellarYield =
      aprBps != null ? { state: 'live', apy: aprBps / 100 } : { state: 'unavailable', apy: null }
  }

  // --- Task 10: owner-wide subtotal + coverage composition (additive — R7). Computed from the
  // OWNER-WIDE normalized group set (not summed per-agent) so a kernel+vault shared by more than
  // one agent is valued exactly once, never double-counted, the same way baseIdle already avoids
  // double-counting shared kernel idle balances above. ---
  const allBaseChildren = rows.flatMap((row) =>
    Array.isArray(row?.baseChildren) ? row.baseChildren : []
  )
  const ownerNormalized = normalizeBaseChildren(allBaseChildren)
  // Review round 1, finding 2 (Critical, fixed): no producer in this tree ever emits
  // `baseChildren` as null/missing — `joinBaseAssociations` (associations.js) and
  // `ownerDiscovery.js`'s `placeholderApiFields` both always stamp `[]`, including the exact
  // "genuinely unavailable, never indexed" case. Testing for a shape nothing ever produces was a
  // dead branch that always read `false`, so an unreadable Base source silently passed as
  // positively-confirmed-empty. The one real, always-present signal for "did we get a complete
  // enumeration of this owner's agents (and therefore their Base children)" is the envelope's own
  // `status` — anything short of 'complete' means some agent, and therefore possibly its Base
  // children, may be missing from `rows` entirely. Fail closed on that instead.
  const sourceUnknown = discovery?.status !== 'complete'

  const stellarSubtotalUnits = agents.reduce(
    (sum, a) => sum + knownLegUnits(a.vaultShares) + knownLegUnits(a.idleToken),
    0n
  )
  const stellarFullyKnown =
    discovery?.status === 'complete' &&
    agents.every((a) => isLegKnown(a.vaultShares) && isLegKnown(a.idleToken))

  let terminalGroupsTotal = 0
  let terminalGroupsLive = 0
  let baseSubtotalUnits = 0n
  // Deterministic, owner-wide numeric evidence for Crew and any future projection that must not
  // sum repeated per-agent views of one shared Base position. ownerNormalized.groups is already
  // sorted by its normalized groupKey, so this list is stable across discovery/page order.
  const baseGroups = []
  const ownerBaseCustodyBreakdown = {}
  let anyGroupUnknown = false
  // Review round 1, finding 4 (Important, fixed): the old loop kept only `{units, live}`,
  // discarding `valueBaseGroup`'s own `problems` — so a group could carry a
  // READ_INCOMPLETE_PROBLEMS marker (e.g. a failed sibling, an unaccounted in-flight sibling) and
  // still count as fully complete here, while `aggregateOwnerPositions` downgraded to 'partial' on
  // the IDENTICAL evidence. Any such marker on any group now clears completeness.
  let anyGroupIncomplete = false
  for (const group of ownerNormalized.groups) {
    const groupChildren = ownerNormalized.children.filter((c) =>
      group.childAllocationIds.includes(c.allocationId)
    )
    const {
      units,
      live,
      problems: groupProblems,
    } = valueBaseGroup({ group, children: groupChildren, baseAccountsMap })
    const groupIncomplete = groupProblems.some((p) => READ_INCOMPLETE_PROBLEMS.has(p))
    baseGroups.push({
      groupKey: group.groupKey,
      kernelAddress: group.kernelAddress,
      poolAddress: group.poolAddress,
      asset: group.asset,
      // amountOf is the one canonical 7-decimal string-money constructor for this module. Never
      // leak the internal BigInt (or a precision-losing Number) across this evidence boundary.
      amount: units == null ? null : amountOf(units),
      coverage: {
        state: units == null ? 'unavailable' : groupIncomplete ? 'partial' : 'complete',
        problems: [...groupProblems],
      },
    })
    if (group.hasTerminal) {
      terminalGroupsTotal += 1
      if (live) terminalGroupsLive += 1
    }
    if (units != null) {
      baseSubtotalUnits += units
      const location = normalizeCustodyLocation(mostAdvancedChild(groupChildren)?.custody?.location)
      ownerBaseCustodyBreakdown[location] = (ownerBaseCustodyBreakdown[location] ?? 0n) + units
    } else anyGroupUnknown = true
    if (groupIncomplete) anyGroupIncomplete = true
  }

  const hasTaintedEvidence =
    ownerNormalized.invalid.length > 0 || ownerNormalized.conflicts.length > 0
  const hasStaleAssociation = ownerNormalized.children.some((c) => c.freshness === 'stale')
  const hasDeadLetter = (associationDelivery?.events ?? []).some((e) => e?.status === 'dead')
  const hasChildren = ownerNormalized.children.length > 0
  const deliveryEvidenceSupplied = associationDelivery != null

  let associationState = 'complete'
  const associationReasons = []
  if (sourceUnknown || (ownerNormalized.children.length === 0 && hasTaintedEvidence)) {
    // The source itself couldn't be read, or every reported child was untrustworthy — nothing
    // usable survived to reason about.
    associationState = 'unknown'
    associationReasons.push('unavailable')
  } else if (hasChildren && !deliveryEvidenceSupplied) {
    // Review round 1, finding 3 (Important, fixed): R2's hard constraint 1 — "not being handed
    // delivery evidence must never produce 'complete'. Fail closed." — is stricter than the plain
    // per-signal mapping below. An owner with zero children still stays 'complete' (nothing was
    // ever expected here); an owner with at least one child but no supplied delivery evidence
    // cannot claim complete delivery coverage on a signal it never observed.
    associationState = 'unknown'
    associationReasons.push('unavailable')
  } else {
    if (hasTaintedEvidence) {
      associationState = 'partial'
      associationReasons.push('unavailable')
    }
    if (hasStaleAssociation) {
      associationState = 'partial'
      associationReasons.push('stale')
    }
    if (hasDeadLetter) {
      associationState = 'partial'
      associationReasons.push('dead-letter')
    }
  }
  const associationCoverage = { state: associationState, reasons: associationReasons }
  const baseSourceCoverage = { state: sourceUnknown ? 'unknown' : 'complete' }

  // Review round 1, finding 4's second bullet (fixed): an all-failed group has no terminal child
  // (hasTerminal stays false), so it never touched terminalGroupsTotal/Live at all — the old
  // `terminalGroupsTotal === 0 -> 'complete'` branch silently called that "complete" even though
  // its own value is unknown. `anyGroupUnknown` now gates the zero-terminal-groups case too.
  const basePositionState =
    terminalGroupsTotal > 0 && terminalGroupsLive < terminalGroupsTotal
      ? terminalGroupsLive === 0
        ? 'unknown'
        : 'partial'
      : anyGroupUnknown
        ? 'unknown'
        : 'complete'
  const basePositionCoverage = {
    state: basePositionState,
    reasons: basePositionState === 'complete' ? [] : ['unavailable'],
  }

  const baseFullyComplete =
    !anyGroupUnknown &&
    !anyGroupIncomplete &&
    associationState === 'complete' &&
    basePositionState === 'complete' &&
    baseSourceCoverage.state === 'complete'
  const completeBaseTotalUnits = baseFullyComplete ? baseSubtotalUnits : null
  const overallTotalUnits =
    stellarFullyKnown && completeBaseTotalUnits != null
      ? stellarSubtotalUnits + completeBaseTotalUnits
      : null

  return {
    status: discovery?.status ?? 'unavailable',
    owner: owner ?? discovery?.owner ?? null,
    networkId: discovery?.networkId ?? null,
    checkedAt: now,
    agents,
    baseBindingStatus: baseResult.status,
    baseIdle,
    stellarYield,
    stellarSubtotalUnits,
    baseSubtotalUnits,
    baseGroups,
    ownerBaseCustodyBreakdown,
    completeBaseTotalUnits,
    overallTotalUnits,
    // P0 G1 honest-PnL cost basis (positionsStore.js deposit ledger). Carried verbatim for
    // aggregateOwnerPositions below; null (not []) when the caller supplies none, so "no
    // ledger" stays distinguishable from "an empty ledger" — both fail closed to unavailable.
    depositLedger: depositLedger ?? null,
    // Stitch #39 persistent D1 PnL & principal ledger (pnlClient.js readOwnerPnl). When
    // supplied, takes precedence over localStorage depositLedger in computeEarned and is
    // surfaced as a structured `pnl` view-model on aggregateOwnerPositions.
    pnlLedger: pnlLedger ?? null,
    baseValuationKind: BASE_VALUATION_KIND,
    associationCoverage,
    baseSourceCoverage,
    basePositionCoverage,
  }
}

// P0 G1 honest-PnL: `earned` from the deposit ledger's cost basis (positionsStore.js) versus
// the live vault value this aggregate already totals. `currentValue` is Σ known vault-share
// legs — each leg is 'known' only when live `price_per_share` itself was readable
// (buildSharesRead), so leg-knownness IS the PPS-live signal, no second read needed.
// `principal` is Σ ledger `assetsIn` (canonical 7-dp): `earned ≈ currentValue − principal`,
// labeled unrealized by the renderer.
//
// Fail-closed: 'known' ONLY when ALL of these hold —
// - a non-empty, valid ledger exists (no principal → any figure would be invented),
// - discovery is 'complete' (a partial enumeration may hide agents holding value),
// - EVERY enumerated agent's vault leg is individually known (one unread leg voids the total),
// - the live vault value is positive (fully exited → no unrealized position left).
// Anything else → the historical `{ state: 'unavailable', amount: null }` shape, exactly.
// A negative diff (unrealized loss) stays 'known' with `loss: true`; the amount itself is the
// UNSIGNED magnitude because the whole amount pipeline (normalizeCoreAmount and below) is
// unsigned-only — the renderer prefixes the minus sign.
function validDepositLedgerEntries(ledger) {
  if (!Array.isArray(ledger)) return []
  return ledger.filter(
    (e) =>
      e != null &&
      typeof e.agent === 'string' &&
      e.agent.length > 0 &&
      typeof e.assetsIn === 'string' &&
      /^[0-9]+$/.test(e.assetsIn) &&
      BigInt(e.assetsIn) > 0n
  )
}

function normalizePnlViewModel(pnlLedger) {
  if (!pnlLedger || typeof pnlLedger !== 'object') {
    return {
      state: 'unavailable',
      principalRemainingUnits: null,
      totalDepositedUnits: null,
      totalWithdrawnUnits: null,
      realizedPnlUnits: null,
      principalUnavailable: true,
      byAgent: [],
      coverage: { status: 'unavailable', indexedThroughLedger: null },
    }
  }
  const coverageStatus = pnlLedger.coverage?.status ?? 'unavailable'
  const unavailable =
    pnlLedger.state === 'unavailable' ||
    coverageStatus === 'unavailable' ||
    pnlLedger.principalUnavailable === true
  const state =
    coverageStatus === 'unavailable' || pnlLedger.state === 'unavailable'
      ? 'unavailable'
      : coverageStatus === 'complete' && !unavailable
        ? 'complete'
        : 'partial'
  return {
    state,
    principalRemainingUnits: unavailable ? null : (pnlLedger.principalRemainingUnits ?? null),
    totalDepositedUnits: pnlLedger.totalDepositedUnits ?? null,
    totalWithdrawnUnits: pnlLedger.totalWithdrawnUnits ?? null,
    realizedPnlUnits: unavailable ? null : (pnlLedger.realizedPnlUnits ?? null),
    principalUnavailable: unavailable || state !== 'complete',
    byAgent: Array.isArray(pnlLedger.byAgent) ? pnlLedger.byAgent : [],
    coverage: {
      ...(pnlLedger.coverage && typeof pnlLedger.coverage === 'object' ? pnlLedger.coverage : {}),
      status: coverageStatus,
      indexedThroughLedger: pnlLedger.coverage?.indexedThroughLedger ?? null,
    },
  }
}

function computeEarned(reads, agents) {
  // Stitch #39: when the persistent D1 PnL ledger is supplied, use it as the authoritative
  // cost basis. Fails closed to unavailable whenever coverage is not complete, principal is
  // unavailable, discovery is incomplete, or any vault leg is unread — never fabricates 0.
  if (reads?.pnlLedger != null) {
    const pnl = normalizePnlViewModel(reads.pnlLedger)
    if (
      pnl.state !== 'complete' ||
      pnl.principalUnavailable ||
      typeof pnl.principalRemainingUnits !== 'string' ||
      !/^[0-9]+$/.test(pnl.principalRemainingUnits)
    ) {
      return { state: 'unavailable', amount: null }
    }
    if (reads?.status !== 'complete') return { state: 'unavailable', amount: null }
    let currentValue = 0n
    for (const a of agents) {
      if (!isLegKnown(a?.vaultShares)) return { state: 'unavailable', amount: null }
      currentValue += BigInt(a.vaultShares.amount.units)
    }
    const principal = BigInt(pnl.principalRemainingUnits)
    if (principal <= 0n || currentValue <= 0n) return { state: 'unavailable', amount: null }
    const diff = currentValue - principal
    return {
      state: 'known',
      source: 'pnl-ledger',
      amount: amountOf(diff >= 0n ? diff : -diff),
      realizedPnlUnits: pnl.realizedPnlUnits,
      ...(diff < 0n ? { loss: true } : {}),
    }
  }

  const rawLedger = reads?.depositLedger
  if (!Array.isArray(rawLedger)) return { state: 'unavailable', amount: null }
  if (rawLedger.some((e) => e?.principalUnavailable === true)) {
    return { state: 'unavailable', amount: null }
  }
  const entries = validDepositLedgerEntries(rawLedger)
  // A malformed entry is incomplete cost-basis data: fail closed rather than dropping it and
  // understating principal (which would overstate earned).
  if (entries.length === 0 || entries.length !== rawLedger.length) {
    return { state: 'unavailable', amount: null }
  }
  if (reads?.status !== 'complete') return { state: 'unavailable', amount: null }
  let currentValue = 0n
  for (const a of agents) {
    if (!isLegKnown(a?.vaultShares)) return { state: 'unavailable', amount: null }
    currentValue += BigInt(a.vaultShares.amount.units)
  }
  if (currentValue <= 0n) return { state: 'unavailable', amount: null }
  let principal = 0n
  for (const e of entries) principal += BigInt(e.assetsIn)
  const diff = currentValue - principal
  return {
    state: 'known',
    amount: amountOf(diff >= 0n ? diff : -diff),
    deposits: entries.map((e) => ({
      agent: e.agent,
      txHash: typeof e.txHash === 'string' && e.txHash.length > 0 ? e.txHash : null,
    })),
    ...(diff < 0n ? { loss: true } : {}),
  }
}

export function aggregateOwnerPositions(reads) {
  const agents = reads?.agents ?? []
  const status = reads?.status ?? 'unavailable'

  let knownUnits = 0n
  let anyUnread = status === 'partial'
  const custodyBreakdown = {}
  const hasOwnerBaseCustody = reads?.ownerBaseCustodyBreakdown != null
  const executionBreakdown = {}
  let problemAgentCount = 0

  for (const a of agents) {
    executionBreakdown[a.executionStatus] = (executionBreakdown[a.executionStatus] ?? 0) + 1
    if (a.problems?.length) problemAgentCount += 1
    if (a.problems?.some((p) => READ_INCOMPLETE_PROBLEMS.has(p))) anyUnread = true
    if (a.amount) {
      const units = BigInt(a.amount.units)
      knownUnits += units
      // Fix loop 2, Fix 1: a split agent's per-leg breakdown (Base-associated agents only) files
      // each independently-known leg under its OWN real location instead of collapsing the whole
      // known amount under the single 'unknown' summary — two known legs must never both land in
      // the same 'unknown' bucket. Agents without a breakdown (the common, non-split case) keep
      // the pre-existing whole-amount-under-one-location behavior.
      if (a.custodyBreakdown?.length) {
        for (const leg of a.custodyBreakdown) {
          if (hasOwnerBaseCustody && leg.kernelAddress && leg.poolAddress) continue
          const location = normalizeCustodyLocation(leg.location)
          custodyBreakdown[location] = (custodyBreakdown[location] ?? 0n) + BigInt(leg.amount.units)
        }
      } else {
        const loc = normalizeCustodyLocation(a.custody?.location)
        custodyBreakdown[loc] = (custodyBreakdown[loc] ?? 0n) + units
      }
    } else {
      anyUnread = true
    }
  }

  if (hasOwnerBaseCustody) {
    for (const [location, units] of Object.entries(reads.ownerBaseCustodyBreakdown)) {
      const normalized = normalizeCustodyLocation(location)
      custodyBreakdown[normalized] = (custodyBreakdown[normalized] ?? 0n) + BigInt(units)
    }
  }

  const state = status === 'unavailable' ? 'unavailable' : anyUnread ? 'partial' : 'known'

  // Final review, Fix 1 (CRITICAL): a Base kernel+pool shared by more than one agent (several
  // bridge agents legitimately sharing one kernel -- see this file's own header) folds its WHOLE
  // live balance into EVERY agent that independently reports a child pointing at it, so summing
  // agents[].amount double(N)-counts every shared group. readOwnerMoney already computes the
  // correct, owner-wide-deduped total for exactly this reason -- stellarSubtotalUnits sums each
  // agent's OWN legs (never shared across agents, so no dedup needed there) and baseSubtotalUnits
  // sums each owner-wide GROUP exactly once (:637-671) -- use that when the caller supplies it
  // (every real readOwnerMoney() result does). `knownUnits` (the old per-agent sum, still used
  // above for `anyUnread`/custodyBreakdown/state) stays the fallback for callers/tests that hand
  // this function a bare {status, agents} fixture without those fields; `state` itself is entirely
  // unaffected by this substitution.
  const dedupedUnits =
    reads?.stellarSubtotalUnits != null && reads?.baseSubtotalUnits != null
      ? reads.stellarSubtotalUnits + reads.baseSubtotalUnits
      : knownUnits

  const hasVaultCustody = agents.some(hasKnownVaultLeg)
  // Fix loop 1, Fix 7: 'no yield' is a positive claim that no vault money exists anywhere for
  // this owner — it can only be asserted once the total itself is fully known. A 'partial' or
  // 'unavailable' total might still be hiding a vault agent that simply couldn't be read yet.
  const yieldInfo =
    state !== 'known'
      ? { state: 'unavailable', apy: null }
      : hasVaultCustody
        ? (reads?.stellarYield ?? { state: 'unavailable', apy: null })
        : { state: 'none', apy: null }

  // Fix loop 2, Fix 2: idle USDC sitting at a shared Base kernel (e.g. after a partial withdraw
  // drained the pool position but left money at the kernel) is never attributable to one agent —
  // reported here on its own, keyed by kernel address, never folded into any agent's `amount` or
  // into `confirmedTotal`. Each entry keeps its OWN state so a consumer can tell a confirmed zero
  // (`state:'known'`, `amount` zero) apart from a failed read (`state:'unavailable'`, `amount`
  // null) instead of a single number pretending both cases look the same.
  const unattributed = Object.fromEntries(
    (reads?.baseIdle ?? []).map((k) => [
      k.kernelAddress,
      { state: k.state, amount: k.amount, checkedAt: k.checkedAt },
    ])
  )

  return {
    status,
    confirmedTotal: {
      state,
      amount: state === 'unavailable' ? null : amountOf(dedupedUnits),
    },
    yield: yieldInfo,
    // P0 G1: honest unrealized PnL from the deposit ledger (see computeEarned above) —
    // 'known' only with a valid ledger AND fully-known live vault value, else unavailable.
    earned: computeEarned(reads, agents),
    // Stitch #39: persistent D1 PnL & principal ledger view-model (degrades to unavailable
    // when absent, partial, or unreachable — never fabricates 0).
    pnl: normalizePnlViewModel(reads?.pnlLedger),
    custodyBreakdown: Object.fromEntries(
      Object.entries(custodyBreakdown).map(([k, v]) => [k, String(v)])
    ),
    unattributed,
    executionBreakdown,
    agentCount: agents.length,
    problemAgentCount,
  }
}
