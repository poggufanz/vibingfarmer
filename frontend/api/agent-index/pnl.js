// Persistent PnL & Principal Ledger (Stitch #39):
// - Exact BigInt ledger aggregation (`aggregateOwnerPnl`) with proportional partial-redeem
//   ceiling math matching `positionsStore.js` and full-exit retention in `byAgent[]`.
// - Authoritative Soroban `vault_deposit` / `vault_redeem` event decoding for both
//   `getEvents` (indexer) and `getTransaction` (RPC-verified post-tx sync).
// - Bounded vault-event page indexer (`ingestVaultPositionEventsPage`) + honest coverage
//   proof (`vaultPnlCoverage`).
import { StrKey, xdr } from '@stellar/stellar-sdk'
import { fromScVal } from '../../src/stellar/scval.js'
import { AGENT_INDEX_FINALITY_LEDGERS } from '../../src/stellar/agentCreatorManifest.js'
import { D1_NETWORK_SCOPED_ADDRESS_CHUNK_SIZE } from './store.js'

export const PPS_SCALE = 10_000_000n // 7-dp fixed point (vault.rs::PPS_SCALE)
export const PNL_EVENT_TYPES = ['deposit', 'redeem']
export const PNL_EVENT_SOURCES = ['chain-indexed', 'rpc-verified']
export const TX_HASH_RE = /^[0-9a-f]{64}$/i
const UINT_RE = /^[0-9]+$/

export function isValidStellarAddress(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value))
  )
}

export function isValidTxHash(value) {
  return typeof value === 'string' && TX_HASH_RE.test(value)
}

function parsePositiveBigInt(value) {
  if (typeof value === 'bigint') return value > 0n ? value : null
  if (typeof value === 'string' && UINT_RE.test(value)) {
    const parsed = BigInt(value)
    return parsed > 0n ? parsed : null
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return BigInt(value)
  }
  return null
}

function normalizeClosedAt(value) {
  if (value == null) return null
  if (typeof value === 'string' && value.length > 0) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Soroban getTransaction `createdAt` is Unix seconds; ms timestamps are > 1e12.
    const ms = value > 1e12 ? value : value * 1000
    return new Date(ms).toISOString()
  }
  return null
}

function computeImpliedPpsUnits(assets, shares) {
  if (shares <= 0n) return null
  return ((assets * PPS_SCALE) / shares).toString()
}

/**
 * Decode one Soroban `getEvents` (or normalized `ContractEvent`) record against
 * `autofarm_vault`'s `Deposit` (`vault_deposit`) and `Redeem` (`vault_redeem`) schemas
 * from `soroban/contracts/autofarm_vault/src/types.rs`.
 *
 * Three outcomes (mirrors `decodeSourceEvent` in `indexer.js`):
 *   - `{ matched: false }` — topic is neither `vault_deposit` nor `vault_redeem`.
 *   - `{ matched: true, decoded }` — matched and decoded cleanly.
 *   - `{ matched: true, error }` — topic matched but payload failed validation (schema drift).
 */
export function decodeVaultPositionEvent(rec) {
  if (!rec || !Array.isArray(rec.topic) || rec.topic.length === 0) {
    return { matched: false }
  }
  let topic0
  try {
    topic0 = fromScVal(rec.topic[0])
  } catch {
    return { matched: false }
  }
  if (topic0 !== 'vault_deposit' && topic0 !== 'vault_redeem') {
    return { matched: false }
  }

  let data
  try {
    data = fromScVal(rec.value)
  } catch (err) {
    return {
      matched: true,
      error: new Error(
        `decodeVaultPositionEvent: failed to decode '${topic0}' body: ${err.message}`
      ),
    }
  }
  if (!data || typeof data !== 'object') {
    return {
      matched: true,
      error: new Error(`decodeVaultPositionEvent: '${topic0}' body is not a map`),
    }
  }

  const holder = data.holder
  if (!isValidStellarAddress(holder)) {
    return {
      matched: true,
      error: new Error(`decodeVaultPositionEvent: '${topic0}' missing valid holder address`),
    }
  }

  // Note exact field names from `soroban/contracts/autofarm_vault/src/types.rs`:
  //   Deposit { holder, amount, shares }
  //   Redeem  { holder, shares, assets }
  const isDeposit = topic0 === 'vault_deposit'
  const assets = parsePositiveBigInt(isDeposit ? data.amount : data.assets)
  const shares = parsePositiveBigInt(data.shares)
  if (assets == null || shares == null) {
    return {
      matched: true,
      error: new Error(`decodeVaultPositionEvent: '${topic0}' missing positive assets/shares`),
    }
  }

  const ledgerSeq = Number(rec.ledger)
  if (!Number.isSafeInteger(ledgerSeq) || ledgerSeq < 1) {
    return {
      matched: true,
      error: new Error(`decodeVaultPositionEvent: '${topic0}' missing valid ledger sequence`),
    }
  }

  const txHash = typeof rec.txHash === 'string' && rec.txHash.length > 0 ? rec.txHash : null
  if (!txHash) {
    return {
      matched: true,
      error: new Error(`decodeVaultPositionEvent: '${topic0}' missing txHash`),
    }
  }

  const vaultAddress =
    typeof rec.contractId === 'string' && StrKey.isValidContract(rec.contractId)
      ? rec.contractId
      : null
  if (!vaultAddress) {
    return {
      matched: true,
      error: new Error(`decodeVaultPositionEvent: '${topic0}' missing valid contractId`),
    }
  }

  const pagingToken = rec.pagingToken ?? rec.id ?? null
  const closedAt = normalizeClosedAt(rec.ledgerClosedAt ?? rec.closedAt ?? null)

  return {
    matched: true,
    decoded: {
      eventType: isDeposit ? 'deposit' : 'redeem',
      agentAddress: holder,
      vaultAddress,
      assetsUnits: assets.toString(),
      sharesUnits: shares.toString(),
      ppsUnits: computeImpliedPpsUnits(assets, shares),
      ledgerSeq,
      closedAt,
      txHash,
      pagingToken: pagingToken != null ? String(pagingToken) : null,
    },
  }
}

function toContractEventXdr(item) {
  if (!item) return null
  if (typeof item === 'string') {
    return xdr.ContractEvent.fromXDR(item, 'base64')
  }
  if (typeof item.body === 'function' && typeof item.type === 'function') {
    return item
  }
  return null
}

function collectContractEventsFromTxResponse(txResponse) {
  const rawEvents = []

  // 1. Soroban RPC v22+ structured `events.contractEventsXdr` (nested per op or flat)
  const contractEventsXdr = txResponse?.events?.contractEventsXdr
  if (Array.isArray(contractEventsXdr)) {
    for (const entry of contractEventsXdr) {
      if (Array.isArray(entry)) {
        for (const ev of entry) {
          const parsed = toContractEventXdr(ev)
          if (parsed) rawEvents.push(parsed)
        }
      } else {
        const parsed = toContractEventXdr(entry)
        if (parsed) rawEvents.push(parsed)
      }
    }
    if (rawEvents.length > 0) return rawEvents
  }

  // 2. Fallback: `resultMetaXdr` (TransactionMeta V3 or V4)
  let meta = txResponse?.resultMetaXdr
  if (typeof meta === 'string' && meta.length > 0) {
    meta = xdr.TransactionMeta.fromXDR(meta, 'base64')
  }
  if (meta && typeof meta.switch === 'function') {
    const version = meta.switch()
    if (version === 3) {
      const soroban = meta.v3()?.sorobanMeta?.()
      const evs = soroban?.events?.() ?? []
      for (const ev of evs) rawEvents.push(ev)
    } else if (version === 4) {
      const v4 = meta.v4?.()
      const ops = v4?.operations?.() ?? []
      for (const op of ops) {
        const opEvents = op?.events?.() ?? []
        for (const ev of opEvents) rawEvents.push(ev)
      }
      const sorobanEvents = v4?.sorobanMeta?.()?.events?.() ?? []
      for (const ev of sorobanEvents) rawEvents.push(ev)
    }
  }

  return rawEvents
}

/**
 * Extract and decode `vault_deposit` / `vault_redeem` events emitted by any address in
 * `allowedVaultAddresses` from a Soroban RPC `getTransaction` response.
 *
 * Assigns deterministic 0-based `eventIndex` across the matching vault position events
 * in emission order — identical to `ingestVaultPositionEventsPage`'s per-tx ordinal so
 * `rpc-verified` and `chain-indexed` converge on the exact same UNIQUE key.
 */
export function extractVaultEventsFromTransaction({ txResponse, allowedVaultAddresses, txHash }) {
  if (!txResponse || txResponse.status !== 'SUCCESS') {
    return { ok: false, reason: 'TX_NOT_SUCCESSFUL', events: [] }
  }
  const ledgerSeq = Number(txResponse.ledger)
  if (!Number.isSafeInteger(ledgerSeq) || ledgerSeq < 1) {
    return { ok: false, reason: 'TX_MISSING_LEDGER', events: [] }
  }
  const allowedSet = new Set(
    (allowedVaultAddresses || []).filter((a) => typeof a === 'string' && a.length > 0)
  )
  if (allowedSet.size === 0) {
    return { ok: false, reason: 'VAULT_NOT_CONFIGURED', events: [] }
  }

  const closedAt = normalizeClosedAt(txResponse.createdAt ?? null)
  const resolvedTxHash =
    typeof txResponse.txHash === 'string' && txResponse.txHash.length > 0
      ? txResponse.txHash
      : txHash

  const contractEvents = collectContractEventsFromTxResponse(txResponse)
  const matched = []
  const indexByTxVault = new Map()

  for (const ev of contractEvents) {
    let evType
    try {
      evType = ev.type?.()?.name
    } catch {
      continue
    }
    if (evType !== 'contract') continue

    let rawContractId
    try {
      rawContractId = ev.contractId?.()
    } catch {
      continue
    }
    if (!rawContractId) continue

    let contractId
    try {
      contractId = StrKey.encodeContract(Buffer.from(rawContractId))
    } catch {
      continue
    }
    if (!allowedSet.has(contractId)) continue

    let v0
    try {
      v0 = ev.body().v0()
    } catch {
      continue
    }
    const decodedResult = decodeVaultPositionEvent({
      topic: v0.topics(),
      value: v0.data(),
      contractId,
      ledger: ledgerSeq,
      txHash: resolvedTxHash,
      closedAt,
    })
    if (decodedResult.error) {
      return { ok: false, reason: 'EVENT_SCHEMA_INVALID', error: decodedResult.error, events: [] }
    }
    if (!decodedResult.matched || !decodedResult.decoded) continue

    const key = `${decodedResult.decoded.txHash}:${decodedResult.decoded.vaultAddress}`
    const eventIndex = indexByTxVault.get(key) ?? 0
    indexByTxVault.set(key, eventIndex + 1)

    matched.push({
      ...decodedResult.decoded,
      eventIndex,
    })
  }

  if (matched.length === 0) {
    return { ok: false, reason: 'NO_VAULT_POSITION_EVENTS', events: [] }
  }
  return { ok: true, events: matched }
}

function comparePagingToken(a, b) {
  if (a == null && b == null) return 0
  if (a == null) return -1
  if (b == null) return 1
  try {
    const left = BigInt(a)
    const right = BigInt(b)
    return left < right ? -1 : left > right ? 1 : 0
  } catch {
    return String(a).localeCompare(String(b))
  }
}

function compareLedgerEvents(a, b) {
  return (
    a.ledgerSeq - b.ledgerSeq ||
    String(a.txHash).localeCompare(String(b.txHash)) ||
    (a.eventIndex ?? 0) - (b.eventIndex ?? 0)
  )
}

/**
 * Pure exact-BigInt PnL & principal ledger aggregator.
 *
 * Chronologically replays `deposit` and `redeem` events (`ledger_seq ASC, tx_hash ASC, event_index ASC`):
 * - Partial redeem (`remainingShares > 0n`):
 *     `nextPrincipal = (principal * remainingShares + sharesBefore - 1n) / sharesBefore`
 *     (ceiling division, consistent with `positionsStore.js`)
 *     `costBasisExited = principal - nextPrincipal`
 *     `realizedPnlDelta = assets - costBasisExited`
 * - Full exit (`remainingShares === 0n`):
 *     `realizedPnlDelta = assets - principal`
 *     `principal = 0n`, `shares = 0n`, agent RETAINED in `byAgent[]` with `status: 'exited'`.
 * - Missing prior deposit / incomplete coverage:
 *     sets `coverage.status = 'partial'` (unless already `'unavailable'`) and
 *     `principalUnavailable: true`, returning `null` for `principalRemainingUnits` and
 *     `realizedPnlUnits` (never fabricates `"0"`).
 */
export function aggregateOwnerPnl({ owner, network, events = [], coverage = null }) {
  const baseCoverage = coverage ?? {
    status: 'unavailable',
    indexedThroughLedger: null,
    finalizedThroughLedger: null,
    contiguous: false,
    openGapCount: 0,
  }

  const sorted = [...events].sort(compareLedgerEvents)
  const agentsMap = new Map()
  let totalDeposited = 0n
  let totalWithdrawn = 0n
  let hasMathGap = false

  for (const ev of sorted) {
    const assets = BigInt(ev.assetsUnits)
    const shares = BigInt(ev.sharesUnits)
    let state = agentsMap.get(ev.agentAddress)
    if (!state) {
      state = {
        agentAddress: ev.agentAddress,
        vaultAddress: ev.vaultAddress,
        sharesRemaining: 0n,
        principalRemaining: 0n,
        totalDeposited: 0n,
        totalWithdrawn: 0n,
        realizedPnl: 0n,
        depositCount: 0,
        redeemCount: 0,
        lastLedgerSeq: ev.ledgerSeq,
        lastClosedAt: ev.closedAt ?? null,
        principalUnavailable: false,
      }
      agentsMap.set(ev.agentAddress, state)
    }

    state.vaultAddress = ev.vaultAddress
    if (ev.ledgerSeq >= state.lastLedgerSeq) {
      state.lastLedgerSeq = ev.ledgerSeq
      if (ev.closedAt != null) state.lastClosedAt = ev.closedAt
    }

    if (ev.eventType === 'deposit') {
      totalDeposited += assets
      state.totalDeposited += assets
      state.sharesRemaining += shares
      state.principalRemaining += assets
      state.depositCount += 1
    } else if (ev.eventType === 'redeem') {
      totalWithdrawn += assets
      state.totalWithdrawn += assets
      state.redeemCount += 1
      if (
        state.principalUnavailable ||
        state.sharesRemaining <= 0n ||
        shares > state.sharesRemaining
      ) {
        // Redeem observed without sufficient prior tracked shares — missing earlier deposit.
        state.principalUnavailable = true
        hasMathGap = true
        state.sharesRemaining = state.sharesRemaining > shares ? state.sharesRemaining - shares : 0n
      } else {
        const sharesBefore = state.sharesRemaining
        const remainingShares = sharesBefore - shares
        if (remainingShares === 0n) {
          state.realizedPnl += assets - state.principalRemaining
          state.principalRemaining = 0n
          state.sharesRemaining = 0n
        } else {
          // Ceiling division matching positionsStore.js:
          // nextPrincipal = ceil(principal * remainingShares / sharesBefore)
          const nextPrincipal =
            (state.principalRemaining * remainingShares + sharesBefore - 1n) / sharesBefore
          const costBasisExited = state.principalRemaining - nextPrincipal
          state.realizedPnl += assets - costBasisExited
          state.principalRemaining = nextPrincipal
          state.sharesRemaining = remainingShares
        }
      }
    }
  }

  let effectiveStatus = baseCoverage.status ?? 'unavailable'
  if (hasMathGap && effectiveStatus === 'complete') {
    effectiveStatus = 'partial'
  }

  const anyAgentUnavailable = [...agentsMap.values()].some((a) => a.principalUnavailable)
  const principalUnavailable = effectiveStatus !== 'complete' || hasMathGap || anyAgentUnavailable

  let totalPrincipalRemaining = 0n
  let totalRealizedPnl = 0n
  const byAgent = []

  const sortedAgents = [...agentsMap.values()].sort((a, b) =>
    a.agentAddress.localeCompare(b.agentAddress)
  )
  for (const agent of sortedAgents) {
    const agentUnavailable = agent.principalUnavailable || effectiveStatus !== 'complete'
    if (!agentUnavailable) {
      totalPrincipalRemaining += agent.principalRemaining
      totalRealizedPnl += agent.realizedPnl
    }
    byAgent.push({
      agentAddress: agent.agentAddress,
      vaultAddress: agent.vaultAddress,
      status: agent.sharesRemaining > 0n ? 'active' : 'exited',
      sharesRemainingUnits: agentUnavailable ? null : agent.sharesRemaining.toString(),
      principalRemainingUnits: agentUnavailable ? null : agent.principalRemaining.toString(),
      totalDepositedUnits: agent.totalDeposited.toString(),
      totalWithdrawnUnits: agent.totalWithdrawn.toString(),
      realizedPnlUnits: agentUnavailable ? null : agent.realizedPnl.toString(),
      principalUnavailable: agentUnavailable,
      depositCount: agent.depositCount,
      redeemCount: agent.redeemCount,
      lastLedgerSeq: agent.lastLedgerSeq,
      lastClosedAt: agent.lastClosedAt,
    })
  }

  return {
    owner,
    network,
    principalRemainingUnits: principalUnavailable ? null : totalPrincipalRemaining.toString(),
    totalDepositedUnits: totalDeposited.toString(),
    totalWithdrawnUnits: totalWithdrawn.toString(),
    realizedPnlUnits: principalUnavailable ? null : totalRealizedPnl.toString(),
    principalUnavailable,
    byAgent,
    events: sorted.map((ev) => ({
      txHash: ev.txHash,
      eventIndex: ev.eventIndex,
      eventType: ev.eventType,
      agentAddress: ev.agentAddress,
      vaultAddress: ev.vaultAddress,
      assetsUnits: ev.assetsUnits,
      sharesUnits: ev.sharesUnits,
      ppsUnits: ev.ppsUnits ?? null,
      ledgerSeq: ev.ledgerSeq,
      closedAt: ev.closedAt ?? null,
      source: ev.source,
    })),
    coverage: {
      ...baseCoverage,
      status: effectiveStatus,
      ...(hasMathGap ? { missingPriorDeposit: true } : {}),
    },
  }
}

/**
 * Pure coverage computation for vault PnL indexing.
 * Returns `status: 'complete'` ONLY when every configured vault has an `'ok'` cursor,
 * zero open gaps, a known `reportedLatestLedger`, and `indexedThroughLedger` within
 * finality margin of `reportedLatestLedger`. Otherwise returns `'partial'`.
 */
export function vaultPnlCoverage({
  vaultAddresses = [],
  cursors = [],
  gaps = [],
  now = Date.now(),
}) {
  const configured = [
    ...new Set(vaultAddresses.filter((v) => typeof v === 'string' && v.length > 0)),
  ]
  const cursorByVault = new Map(cursors.map((c) => [c.vaultAddress, c]))
  const openGaps = gaps.filter((g) => g.status === 'open')
  const openGapsByVault = new Map()
  for (const gap of openGaps) {
    const list = openGapsByVault.get(gap.vaultAddress) ?? []
    list.push(gap)
    openGapsByVault.set(gap.vaultAddress, list)
  }

  let allCovered = configured.length > 0 && openGaps.length === 0
  const indexedThroughList = []
  const finalizedThroughList = []

  for (const vault of configured) {
    const cursor = cursorByVault.get(vault)
    if (!cursor) {
      allCovered = false
      continue
    }
    if (Number.isInteger(cursor.indexedThroughLedger)) {
      indexedThroughList.push(cursor.indexedThroughLedger)
    }
    if (Number.isInteger(cursor.finalizedThroughLedger)) {
      finalizedThroughList.push(cursor.finalizedThroughLedger)
    }
    const tipKnown = Number.isInteger(cursor.reportedLatestLedger)
    const atTip =
      tipKnown &&
      cursor.indexedThroughLedger >= cursor.reportedLatestLedger - AGENT_INDEX_FINALITY_LEDGERS
    const vaultGaps = openGapsByVault.get(vault) ?? []
    if (cursor.status !== 'ok' || !atTip || vaultGaps.length > 0) {
      allCovered = false
    }
  }

  return {
    status: allCovered ? 'complete' : 'partial',
    indexedThroughLedger: indexedThroughList.length > 0 ? Math.min(...indexedThroughList) : null,
    finalizedThroughLedger:
      finalizedThroughList.length > 0 ? Math.min(...finalizedThroughList) : null,
    contiguous: openGaps.length === 0,
    openGapCount: openGaps.length,
    checkedAt: now,
  }
}

async function resolveOwnersByAgent({ store, networkId, agentAddresses, resolveOwnerForAgent }) {
  const owners = new Map()
  const unique = [...new Set(agentAddresses)]
  for (let offset = 0; offset < unique.length; offset += D1_NETWORK_SCOPED_ADDRESS_CHUNK_SIZE) {
    const chunk = unique.slice(offset, offset + D1_NETWORK_SCOPED_ADDRESS_CHUNK_SIZE)
    const rows = await store.readMembershipsByAgentAddresses({ networkId, agentAddresses: chunk })
    for (const row of rows) {
      owners.set(row.address, row.owner)
    }
  }

  for (const addr of unique) {
    if (owners.has(addr)) continue
    if (StrKey.isValidEd25519PublicKey(addr)) {
      // Direct user wallet deposit/redeem (not an agent_account contract) — self-owned.
      owners.set(addr, addr)
      continue
    }
    if (typeof resolveOwnerForAgent === 'function') {
      try {
        const resolved = await resolveOwnerForAgent(addr)
        if (isValidStellarAddress(resolved)) {
          owners.set(addr, resolved)
        }
      } catch {
        // Leave unmapped so caller records an explicit gap rather than guessing ownership.
      }
    }
  }
  return owners
}

/**
 * Bounded vault-event page indexer for `vault_deposit` and `vault_redeem` events.
 * Resumes from `vault_pnl_index_cursors`, records explicit gaps on retention-floor clamps
 * or unmapped `C...` agent memberships, and inserts mapped events idempotently with
 * `source = 'chain-indexed'`.
 */
export async function ingestVaultPositionEventsPage({
  networkId,
  vaultAddress,
  coverageStartLedger = 1,
  store,
  eventSource,
  finalizedLedger,
  pageLimit = 200,
  resolveOwnerForAgent,
  now = Date.now(),
}) {
  if (!networkId || !StrKey.isValidContract(vaultAddress)) {
    throw new Error('ingestVaultPositionEventsPage requires valid networkId and vaultAddress')
  }
  if (!Number.isInteger(finalizedLedger) || finalizedLedger < 1) {
    throw new Error('ingestVaultPositionEventsPage requires an integer finalizedLedger >= 1')
  }

  const cursors = await store.readVaultPnlCursors({ networkId })
  const existing = cursors.find((c) => c.vaultAddress === vaultAddress)
  let fromLedger = existing ? existing.indexedThroughLedger + 1 : coverageStartLedger

  const reportedLatestAvailable = Number.isInteger(eventSource.latestAvailableLedger)
    ? eventSource.latestAvailableLedger
    : null
  const nowIso = new Date(now).toISOString()

  if (
    Number.isInteger(eventSource.oldestAvailableLedger) &&
    fromLedger < eventSource.oldestAvailableLedger
  ) {
    const gapThrough = Math.min(eventSource.oldestAvailableLedger - 1, finalizedLedger)
    if (gapThrough >= fromLedger) {
      await store.ensureVaultPnlCursor({
        networkId,
        vaultAddress,
        fromLedger,
        reportedOldestLedger: eventSource.oldestAvailableLedger,
        reportedLatestLedger: reportedLatestAvailable,
      })
      await store.recordVaultPnlGap({
        networkId,
        vaultAddress,
        fromLedger,
        throughLedger: gapThrough,
        reason: `${eventSource.endpointClass ?? 'live'}-provider:${eventSource.providerId ?? 'rpc'}:below-oldest-available-ledger`,
        openedAt: nowIso,
      })
      await store.commitVaultPnlPage({
        networkId,
        vaultAddress,
        fromLedger,
        throughLedger: gapThrough,
        finalizedThroughLedger: gapThrough,
        cursor: existing?.cursor ?? null,
        events: [],
        reportedOldestLedger: eventSource.oldestAvailableLedger,
        reportedLatestLedger: reportedLatestAvailable,
        nowIso,
      })
      fromLedger = gapThrough + 1
    }
  }

  const requestEnd = reportedLatestAvailable ?? finalizedLedger
  if (requestEnd < fromLedger) {
    return { networkId, vaultAddress, status: 'idle', insertedCount: 0, unmappedCount: 0 }
  }

  const res = await eventSource.getEvents({
    startLedger: fromLedger,
    endLedger: requestEnd,
    cursor: existing?.cursor ?? undefined,
    limit: pageLimit,
  })
  if (!Number.isInteger(res?.scannedThroughLedger) || res.scannedThroughLedger < fromLedger) {
    throw new Error(
      `ingestVaultPositionEventsPage: eventSource reported no confirmed scanned range for ${vaultAddress}`
    )
  }

  if (Number.isInteger(res.retentionClampedFromLedger)) {
    const gapThrough = Math.min(res.retentionClampedFromLedger - 1, finalizedLedger)
    if (gapThrough >= fromLedger) {
      await store.ensureVaultPnlCursor({
        networkId,
        vaultAddress,
        fromLedger,
        reportedOldestLedger: res.retentionClampedFromLedger,
        reportedLatestLedger: Number.isInteger(res.latestLedger)
          ? res.latestLedger
          : reportedLatestAvailable,
      })
      await store.recordVaultPnlGap({
        networkId,
        vaultAddress,
        fromLedger,
        throughLedger: gapThrough,
        reason: `${eventSource.endpointClass ?? 'live'}-provider:${eventSource.providerId ?? 'rpc'}:below-oldest-available-ledger`,
        openedAt: nowIso,
      })
    }
  }

  const throughLedger = Math.min(res.scannedThroughLedger, requestEnd)
  const reportedLatestLedger = Number.isInteger(res.latestLedger)
    ? res.latestLedger
    : reportedLatestAvailable

  const decoded = []
  for (const rec of res.events || []) {
    const result = decodeVaultPositionEvent(rec)
    if (result.error) {
      await store.recordVaultPnlError({
        networkId,
        vaultAddress,
        fromLedger,
        message: 'VAULT_PNL_EVENT_SCHEMA_INVALID',
        nowIso,
      })
      throw result.error
    }
    if (!result.matched || !result.decoded) continue
    if (result.decoded.vaultAddress !== vaultAddress) continue
    decoded.push(result.decoded)
  }

  // Canonicalize order and assign deterministic per-tx 0-based eventIndex.
  decoded.sort(
    (a, b) =>
      a.ledgerSeq - b.ledgerSeq ||
      String(a.txHash).localeCompare(String(b.txHash)) ||
      comparePagingToken(a.pagingToken, b.pagingToken)
  )
  const seenToken = new Set()
  const deduped = []
  for (const ev of decoded) {
    if (ev.pagingToken != null) {
      if (seenToken.has(ev.pagingToken)) continue
      seenToken.add(ev.pagingToken)
    }
    deduped.push(ev)
  }
  const indexByTxVault = new Map()
  for (const ev of deduped) {
    const key = `${ev.txHash}:${ev.vaultAddress}`
    const idx = indexByTxVault.get(key) ?? 0
    ev.eventIndex = idx
    indexByTxVault.set(key, idx + 1)
  }

  const ownersByAgent =
    deduped.length > 0
      ? await resolveOwnersByAgent({
          store,
          networkId,
          agentAddresses: deduped.map((e) => e.agentAddress),
          resolveOwnerForAgent,
        })
      : new Map()

  const mappedEvents = []
  const unmappedLedgers = new Set()
  for (const ev of deduped) {
    const ownerAddress = ownersByAgent.get(ev.agentAddress)
    if (!ownerAddress) {
      unmappedLedgers.add(ev.ledgerSeq)
      continue
    }
    mappedEvents.push({
      networkId,
      ownerAddress,
      agentAddress: ev.agentAddress,
      vaultAddress: ev.vaultAddress,
      eventType: ev.eventType,
      assetsUnits: ev.assetsUnits,
      sharesUnits: ev.sharesUnits,
      ppsUnits: ev.ppsUnits,
      ledgerSeq: ev.ledgerSeq,
      closedAt: ev.closedAt,
      txHash: ev.txHash,
      eventIndex: ev.eventIndex,
      source: 'chain-indexed',
      createdAt: nowIso,
    })
  }

  if (unmappedLedgers.size > 0) {
    await store.ensureVaultPnlCursor({
      networkId,
      vaultAddress,
      fromLedger,
      reportedOldestLedger: Number.isInteger(eventSource.oldestAvailableLedger)
        ? eventSource.oldestAvailableLedger
        : null,
      reportedLatestLedger,
    })
    for (const ledger of [...unmappedLedgers].sort((a, b) => a - b)) {
      await store.recordVaultPnlGap({
        networkId,
        vaultAddress,
        fromLedger: ledger,
        throughLedger: ledger,
        reason: 'unmapped-agent-membership',
        openedAt: nowIso,
      })
    }
  }

  const finalizedThroughLedger = Math.max(fromLedger - 1, Math.min(throughLedger, finalizedLedger))
  await store.commitVaultPnlPage({
    networkId,
    vaultAddress,
    fromLedger,
    throughLedger,
    finalizedThroughLedger,
    cursor: res.cursor ?? null,
    events: mappedEvents,
    reportedOldestLedger: Number.isInteger(eventSource.oldestAvailableLedger)
      ? eventSource.oldestAvailableLedger
      : null,
    reportedLatestLedger,
    nowIso,
  })

  return {
    networkId,
    vaultAddress,
    status: 'committed',
    fromLedger,
    throughLedger,
    insertedCount: mappedEvents.length,
    unmappedCount: unmappedLedgers.size,
  }
}
