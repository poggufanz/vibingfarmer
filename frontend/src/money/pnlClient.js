// Client reader & post-tx sync for the persistent D1 PnL & Principal Ledger (Stitch #39).
// Calls:
//   GET  /api/agent-index/pnl?owner=<G|C>&network=<id>
//   POST /api/agent-index/pnl-sync  (Authorization: Bearer <SEP-10 JWT>, body: { networkId, txHash })
//
// Honesty rule: never fabricate "0" when the endpoint or D1 store is unreachable, returns a
// non-2xx status, or returns a malformed payload. Always degrade to explicit `unavailable`.

import { formatAssetUnits } from './assetUnits.js'

const PNL_UNIT_DECIMALS = 7
const PNL_READ_PATH = '/api/agent-index/pnl'
const PNL_SYNC_PATH = '/api/agent-index/pnl-sync'
const UINT_RE = /^[0-9]+$/
const SIGNED_INT_RE = /^-?[0-9]+$/
const VALID_COVERAGE_STATUSES = new Set(['complete', 'partial', 'unavailable'])

function unavailablePnlResult({ owner = null, network = null } = {}) {
  return {
    state: 'unavailable',
    owner,
    network,
    principalRemainingUnits: null,
    totalDepositedUnits: null,
    totalWithdrawnUnits: null,
    realizedPnlUnits: null,
    principalUnavailable: true,
    byAgent: [],
    events: [],
    coverage: {
      status: 'unavailable',
      indexedThroughLedger: null,
    },
  }
}

function isValidUintString(value) {
  return typeof value === 'string' && UINT_RE.test(value)
}

function isValidSignedIntString(value) {
  return typeof value === 'string' && SIGNED_INT_RE.test(value)
}

function validatePnlResponse(body, { owner, network }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  if (body.owner !== owner || body.network !== network) return null
  if (typeof body.principalUnavailable !== 'boolean') return null
  if (!Array.isArray(body.byAgent)) return null

  const coverage = body.coverage
  if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)) return null
  if (!VALID_COVERAGE_STATUSES.has(coverage.status)) return null
  if (
    coverage.indexedThroughLedger !== null &&
    coverage.indexedThroughLedger !== undefined &&
    !Number.isSafeInteger(coverage.indexedThroughLedger)
  ) {
    return null
  }

  if (body.totalDepositedUnits !== null && !isValidUintString(body.totalDepositedUnits)) return null
  if (body.totalWithdrawnUnits !== null && !isValidUintString(body.totalWithdrawnUnits)) return null

  if (!body.principalUnavailable) {
    if (!isValidUintString(body.principalRemainingUnits)) return null
    if (!isValidSignedIntString(body.realizedPnlUnits)) return null
  } else {
    if (body.principalRemainingUnits !== null && !isValidUintString(body.principalRemainingUnits)) {
      return null
    }
    if (body.realizedPnlUnits !== null && !isValidSignedIntString(body.realizedPnlUnits)) {
      return null
    }
  }

  const state =
    coverage.status === 'unavailable'
      ? 'unavailable'
      : coverage.status === 'complete' && !body.principalUnavailable
        ? 'complete'
        : 'partial'

  return {
    state,
    owner: body.owner,
    network: body.network,
    principalRemainingUnits: body.principalUnavailable ? null : body.principalRemainingUnits,
    totalDepositedUnits: body.totalDepositedUnits ?? null,
    totalWithdrawnUnits: body.totalWithdrawnUnits ?? null,
    realizedPnlUnits: body.principalUnavailable ? null : body.realizedPnlUnits,
    principalUnavailable: body.principalUnavailable || state !== 'complete',
    byAgent: body.byAgent,
    events: Array.isArray(body.events) ? body.events : [],
    coverage: {
      ...coverage,
      indexedThroughLedger: coverage.indexedThroughLedger ?? null,
    },
  }
}

/**
 * Fetch the persistent PnL & principal ledger for `owner` on `network`.
 * Never throws; degrades honestly to `{ state: 'unavailable', principalUnavailable: true, ... }`
 * when unreachable, non-2xx, or malformed.
 */
export async function readOwnerPnl({
  owner,
  network = 'stellar-testnet',
  fetchImpl = fetch,
  apiBase = '',
  signal,
} = {}) {
  if (!owner || !network) {
    return unavailablePnlResult({ owner: owner ?? null, network: network ?? null })
  }
  const params = new URLSearchParams({ owner, network })
  let response
  try {
    response = await fetchImpl(`${apiBase}${PNL_READ_PATH}?${params.toString()}`, { signal })
  } catch {
    return unavailablePnlResult({ owner, network })
  }
  if (!response?.ok) {
    return unavailablePnlResult({ owner, network })
  }
  let body
  try {
    body = await response.json()
  } catch {
    return unavailablePnlResult({ owner, network })
  }
  return validatePnlResponse(body, { owner, network }) ?? unavailablePnlResult({ owner, network })
}

/**
 * Trigger instant server-side RPC verification and persistence of a confirmed vault deposit
 * or redeem transaction. Sends ONLY `{ networkId, txHash }` with the caller's SEP-10 JWT.
 */
export async function syncOwnerPnlTx({
  networkId = 'stellar-testnet',
  txHash,
  token,
  fetchImpl = fetch,
  apiBase = '',
  signal,
} = {}) {
  if (!networkId || !txHash || !token) {
    return { ok: false, status: 0, error: 'Missing networkId, txHash, or auth token' }
  }
  let response
  try {
    response = await fetchImpl(`${apiBase}${PNL_SYNC_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ networkId, txHash }),
      signal,
    })
  } catch {
    return { ok: false, status: 0, error: 'Network error contacting PnL sync endpoint' }
  }
  let body = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      error: body?.error ?? 'PnL sync failed',
      code: body?.code ?? null,
    }
  }
  return {
    ok: true,
    status: response.status,
    ...(body && typeof body === 'object' ? body : {}),
  }
}

function formatPnlUnits(units, { signed = false } = {}) {
  const valid = signed ? isValidSignedIntString(units) : isValidUintString(units)
  if (!valid) return null
  const sign = signed && BigInt(units) > 0n ? '+' : ''
  return `${sign}${formatAssetUnits(units, PNL_UNIT_DECIMALS)} USDC`
}

/**
 * Display strings for a ledger from `readOwnerPnl`. Null means "say Unavailable": amounts are
 * only shown once coverage is complete, so a half-indexed ledger never reads as a final figure.
 */
export function describePnlLedger(ledger) {
  const status = ledger?.coverage?.status ?? 'unavailable'
  if (status !== 'complete' || ledger.principalUnavailable !== false) {
    return { principal: null, realized: null }
  }
  return {
    principal: formatPnlUnits(ledger.principalRemainingUnits),
    realized: formatPnlUnits(ledger.realizedPnlUnits, { signed: true }),
  }
}
