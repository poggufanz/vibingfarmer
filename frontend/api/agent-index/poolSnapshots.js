// Pure validation + D1 writes for keeper pool snapshots
// (POST /api/agent-index?action=pool-snapshot, protected by the same
// AGENT_INDEX_INGEST_SECRET bearer used by action=ingest).
import { reporterAuthenticationGate } from './handler.js'

const UTC_ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/
const DIGITS = /^[0-9]{1,80}$/
const CODE = /^[a-z0-9][a-z0-9-]{0,63}$/
const MAX_DECIMALS = 18
export const POOL_SNAPSHOT_FIELDS = Object.freeze([
  'networkId',
  'poolAddress',
  'vaultAddress',
  'scheduledAt',
  'observedAt',
  'source',
  'utilizationBps',
  'utilizationReason',
  'freeBalanceUnits',
  'freeBalanceDecimals',
  'freeBalanceReason',
  'ppsUnits',
  'ppsDecimals',
  'ppsReason',
  'ledgerSeq',
  'ledgerReason',
])
const FIELD_SET = new Set(POOL_SNAPSHOT_FIELDS)

const isUtcIso = (v) => {
  if (typeof v !== 'string') return false
  const match = UTC_ISO.exec(v)
  if (!match) return false
  const [, y, mo, d, h, mi, sec, ms] = match.map(Number)
  const date = new Date(0)
  date.setUTCFullYear(y, mo - 1, d)
  date.setUTCHours(h, mi, sec, ms)
  return (
    Number.isFinite(date.getTime()) &&
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d &&
    date.getUTCHours() === h &&
    date.getUTCMinutes() === mi &&
    date.getUTCSeconds() === sec &&
    date.getUTCMilliseconds() === ms
  )
}
const isSafeInt = (v) => typeof v === 'number' && Number.isSafeInteger(v)
const isCode = (v) => typeof v === 'string' && CODE.test(v)
const isDigits = (v) => typeof v === 'string' && DIGITS.test(v)
const isText = (v) => typeof v === 'string' && v.length > 0 && v.length <= 128

export const INSERT_POOL_SNAPSHOT_SQL = `
  INSERT OR IGNORE INTO pool_snapshots
    (network_id, pool_address, vault_address, scheduled_at, observed_at, source,
     utilization_bps, utilization_reason,
     free_balance_units, free_balance_decimals, free_balance_reason,
     pps_units, pps_decimals, pps_reason,
     ledger_seq, ledger_reason, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`

function validateOptional(value, validate, field) {
  if (value === null || value === undefined) return null
  if (!validate(value)) throw new Error(`${field} is invalid`)
  return value
}

function requireReasonWhenNull(value, reason, label) {
  if (value === null) {
    if (!isCode(reason)) throw new Error(`${label} reason is required when null`)
    return reason
  }
  if (reason !== null && reason !== undefined) {
    throw new Error(`${label} reason must be null when value is present`)
  }
  return null
}

export function validatePoolSnapshot(
  body,
  { knownPools = [], knownVaults = [], configuredNetworkId = null } = {}
) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Invalid pool snapshot body' }
  }
  for (const key of Object.keys(body)) {
    if (!FIELD_SET.has(key)) return { ok: false, error: 'Unknown pool snapshot field' }
  }
  if (!isCode(body.networkId)) return { ok: false, error: 'Invalid networkId' }
  if (!configuredNetworkId) return { ok: false, error: 'Network is not configured' }
  if (body.networkId !== configuredNetworkId) {
    return { ok: false, error: 'Network does not match configuration' }
  }
  if (!isText(body.poolAddress) || !knownPools.includes(body.poolAddress)) {
    return { ok: false, error: 'Unknown pool' }
  }
  if (!isText(body.vaultAddress) || !knownVaults.includes(body.vaultAddress)) {
    return { ok: false, error: 'Unknown vault' }
  }
  if (!isUtcIso(body.scheduledAt) || !isUtcIso(body.observedAt)) {
    return { ok: false, error: 'Invalid snapshot time' }
  }
  if (Date.parse(body.observedAt) < Date.parse(body.scheduledAt)) {
    return { ok: false, error: 'observedAt precedes scheduledAt' }
  }
  if (!isCode(body.source)) return { ok: false, error: 'Invalid source' }

  try {
    const utilizationBps = validateOptional(
      body.utilizationBps,
      (v) => isSafeInt(v) && v >= 0 && v <= 10_000,
      'utilizationBps'
    )
    const utilizationReason = requireReasonWhenNull(
      utilizationBps,
      body.utilizationReason ?? null,
      'utilization'
    )
    const freeBalanceUnits = validateOptional(body.freeBalanceUnits, isDigits, 'freeBalanceUnits')
    if (
      body.freeBalanceDecimals < 0 ||
      body.freeBalanceDecimals > MAX_DECIMALS ||
      !isSafeInt(body.freeBalanceDecimals)
    ) {
      throw new Error('freeBalanceDecimals is invalid')
    }
    const freeBalanceReason = requireReasonWhenNull(
      freeBalanceUnits,
      body.freeBalanceReason ?? null,
      'freeBalance'
    )
    const ppsUnits = validateOptional(body.ppsUnits, isDigits, 'ppsUnits')
    if (body.ppsDecimals < 0 || body.ppsDecimals > MAX_DECIMALS || !isSafeInt(body.ppsDecimals)) {
      throw new Error('ppsDecimals is invalid')
    }
    const ppsReason = requireReasonWhenNull(ppsUnits, body.ppsReason ?? null, 'pps')
    const ledgerSeq = validateOptional(body.ledgerSeq, (v) => isSafeInt(v) && v >= 1, 'ledgerSeq')
    const ledgerReason = requireReasonWhenNull(ledgerSeq, body.ledgerReason ?? null, 'ledger')

    return {
      ok: true,
      value: {
        networkId: body.networkId,
        poolAddress: body.poolAddress,
        vaultAddress: body.vaultAddress,
        scheduledAt: body.scheduledAt,
        observedAt: body.observedAt,
        source: body.source,
        utilizationBps,
        utilizationReason,
        freeBalanceUnits,
        freeBalanceDecimals: body.freeBalanceDecimals,
        freeBalanceReason,
        ppsUnits,
        ppsDecimals: body.ppsDecimals,
        ppsReason,
        ledgerSeq,
        ledgerReason,
      },
    }
  } catch (error) {
    return { ok: false, error: error?.message || 'Invalid pool snapshot' }
  }
}

export function createPoolSnapshotStore(db) {
  if (!db || typeof db.prepare !== 'function') return null
  return {
    async insertPoolSnapshot(snapshot, { createdAt } = {}) {
      const result = await db
        .prepare(INSERT_POOL_SNAPSHOT_SQL)
        .bind(
          snapshot.networkId,
          snapshot.poolAddress,
          snapshot.vaultAddress,
          snapshot.scheduledAt,
          snapshot.observedAt,
          snapshot.source,
          snapshot.utilizationBps,
          snapshot.utilizationReason,
          snapshot.freeBalanceUnits,
          snapshot.freeBalanceDecimals,
          snapshot.freeBalanceReason,
          snapshot.ppsUnits,
          snapshot.ppsDecimals,
          snapshot.ppsReason,
          snapshot.ledgerSeq,
          snapshot.ledgerReason,
          createdAt || new Date().toISOString()
        )
        .run()
      return { inserted: Number(result?.meta?.changes || 0) === 1 }
    },
  }
}

export async function handlePoolSnapshot({
  body,
  secret,
  providedSecret,
  store,
  configuredNetworkId = null,
  knownPools = [],
  knownVaults = [],
  now = Date.now(),
}) {
  const gate = await reporterAuthenticationGate({ secret, providedSecret })
  if (gate) return gate
  if (!store) {
    return { status: 503, body: { error: 'Pool snapshot store unavailable', configured: false } }
  }
  if (!knownPools.length || !knownVaults.length || !configuredNetworkId) {
    return { status: 503, body: { error: 'Pool snapshot validation is not configured' } }
  }
  const validated = validatePoolSnapshot(body, {
    knownPools,
    knownVaults,
    configuredNetworkId,
  })
  if (!validated.ok) return { status: 400, body: { error: validated.error } }
  try {
    const createdAt = new Date(now).toISOString()
    const result = await store.insertPoolSnapshot(validated.value, { createdAt })
    return {
      status: 200,
      body: { ok: true, inserted: result.inserted, duplicate: !result.inserted },
    }
  } catch {
    return { status: 503, body: { error: 'Pool snapshot store unavailable' } }
  }
}
