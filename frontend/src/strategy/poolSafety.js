// frontend/src/strategy/poolSafety.js
// Pool-safety panel data layer. Projects ACTUAL testnet pool readings (read-only RPC + Horizon
// key type) into display rows, while keeping Blend mainnet reputation facts in a separate,
// clearly labelled reference-only section — never presented as this testnet pool's own metrics.
import { resolve } from './vaultFacts.js'
import { utilizationBps } from '../../../keeper/src/apr.js'
import { readContract as _readContract } from '../stellar/client.js'
import { SOROBAN_BLEND_POOL_ADDRESS, SOROBAN_TOKEN_ADDRESS } from '../stellar/config.js'
import {
  evaluateTestnetPool,
  readTestnetPoolState,
  TESTNET_POOL_PROTOCOL,
} from './testnetPoolGate.js'

export const POOL_SAFETY_PROTOCOL = TESTNET_POOL_PROTOCOL
export const POOL_SAFETY_LABEL = 'Blend USDC (Stellar testnet)'
export const MAINNET_REPUTATION_LABEL =
  'Blend mainnet reputation — reference only, not this testnet pool'

// @typedef {{ id:string, label:string, value:string|null, source:string, asOf:number|null, note:string|null }} PoolSafetyRow

function fieldOf(facts, key) {
  const field = facts?.[key]
  if (!field || typeof field !== 'object') return null
  return field
}

function factValue(facts, key) {
  return fieldOf(facts, key)?.value ?? null
}

function factAsOf(facts, key) {
  const asOf = fieldOf(facts, key)?.asOf
  return typeof asOf === 'number' && Number.isFinite(asOf) ? asOf : null
}

const ORACLE_LABELS = {
  circuit_breaker: 'Circuit breaker',
  vwap_no_breaker: 'VWAP, no breaker',
}

const ADMIN_LABELS = {
  timelock_multisig: 'Timelock + multisig',
  multisig: 'Multisig',
  timelock: 'Timelock',
  eoa: 'Single key (EOA)',
}

const ADMIN_KEY_TYPE_LABELS = {
  single_key: 'Single key (Horizon)',
  multisig: 'Multisig (Horizon)',
  contract: 'Contract (Horizon)',
  unknown: 'Unknown (Horizon unavailable)',
}

const AUDIT_LABELS = {
  audited: 'Audited',
  none: 'No audit found',
}

function labeled(map, value) {
  if (value == null) return null
  if (typeof value !== 'string') return null
  return map[value] ?? value
}

/** 127174055 -> '$127.2M'. null for anything that is not a positive finite number. */
export function formatUsdCompact(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  if (value >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(1)}B`
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`
  return `$${Math.round(value)}`
}

/** 6532 (bps) -> '65.32%'. null for anything outside 0..10000 bps. */
export function formatUtilizationBps(bps) {
  if (typeof bps !== 'number' || !Number.isFinite(bps) || bps < 0 || bps > 10_000) return null
  return `${(bps / 100).toFixed(2)}%`
}

/** 7dp USDC base units (BigInt) -> '$100.00'. null for malformed input. */
export function formatUsdcUnits(units) {
  if (typeof units !== 'bigint' || units < 0n) return null
  const whole = units / 10_000_000n
  const frac = (units % 10_000_000n) / 100_000n
  const wholeText = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `$${wholeText}.${frac.toString().padStart(2, '0')}`
}

function testnetRows(testnetPoolRead, evaluation) {
  const state = testnetPoolRead?.ok === true ? testnetPoolRead.state : null
  const readAt =
    typeof evaluation?.readAt === 'number'
      ? evaluation.readAt
      : typeof testnetPoolRead?.readAt === 'number'
        ? testnetPoolRead.readAt
        : null
  const statusText =
    state == null
      ? null
      : state.poolStatus === 0 || state.poolStatus === 1
        ? `Active (status ${state.poolStatus})`
        : `Inactive (status ${state.poolStatus})`
  const adminKeyType = state?.adminKeyType
  const adminKeyLabel = adminKeyType
    ? ADMIN_KEY_TYPE_LABELS[adminKeyType] || `Unknown (${adminKeyType})`
    : null
  const gateText =
    evaluation == null
      ? null
      : evaluation.eligible
        ? 'OK'
        : `${evaluation.code}: ${evaluation.message}`
  return [
    {
      id: 'pool-status',
      label: 'Testnet pool status',
      value: statusText,
      source: 'Blend testnet pool · get_config',
      asOf: readAt,
      note: null,
    },
    {
      id: 'usdc-reserve',
      label: 'USDC reserve',
      value: state == null ? null : state.usdcEnabled ? 'Enabled' : 'Disabled',
      source: 'Blend testnet pool · get_reserve',
      asOf: readAt,
      note: null,
    },
    {
      id: 'utilization',
      label: 'Pool utilization (live)',
      value: state == null ? null : formatUtilizationBps(state.utilizationBps),
      source: 'Blend testnet pool · get_reserve',
      asOf: readAt,
      note: null,
    },
    {
      id: 'pool-cash',
      label: 'Pool USDC cash',
      value: state == null ? null : formatUsdcUnits(state.poolCash),
      source: 'USDC balance of testnet pool',
      asOf: readAt,
      note: null,
    },
    {
      id: 'strategy-balance',
      label: 'Vault strategy balance',
      value: state == null ? null : formatUsdcUnits(state.strategyBalance),
      source: 'Blend testnet strategy · balance()',
      asOf: readAt,
      note: null,
    },
    {
      id: 'vault-paused',
      label: 'Vault paused',
      value: state == null ? null : state.vaultPaused ? 'Yes' : 'No',
      source: 'Autofarm vault · paused()',
      asOf: readAt,
      note: null,
    },
    {
      id: 'lifeboat-state',
      label: 'Lifeboat rescue state',
      value: state == null ? null : state.lifeboatDerisked ? 'Engaged' : 'Not engaged',
      source: 'Autofarm vault · lifeboat_state()',
      asOf: readAt,
      note: null,
    },
    {
      id: 'pool-admin',
      label: 'Testnet pool admin',
      value: state == null ? null : `${state.poolAdmin} · ${adminKeyLabel}`,
      source: 'Blend testnet pool get_admin · Horizon key type',
      asOf: readAt,
      note: null,
    },
    {
      id: 'gate-decision',
      label: 'Deposit gate',
      value: gateText,
      source: 'Testnet pool gate',
      asOf: evaluation?.readAt ?? readAt,
      note: null,
    },
  ]
}

function reputationRows(facts) {
  const source = 'Curated Blend mainnet snapshot · reference only'
  const note = 'Reference only — not this testnet pool.'
  const auditValue =
    factValue(facts, 'audit') == null
      ? null
      : factValue(facts, 'audit') === 'audited'
        ? 'Audited (mainnet Blend only, not this testnet pool)'
        : `${labeled(AUDIT_LABELS, factValue(facts, 'audit'))} (mainnet only, not this testnet pool)`
  const oracle = labeled(ORACLE_LABELS, factValue(facts, 'oracleType'))
  const admin = labeled(ADMIN_LABELS, factValue(facts, 'adminKey'))
  const poolClass =
    factValue(facts, 'poolClass') == null
      ? null
      : `${factValue(facts, 'poolClass')} (mainnet reference, not this pool)`
  return [
    {
      id: 'reputation-audit',
      label: 'Mainnet Blend audit reference',
      value: auditValue,
      source,
      asOf: factAsOf(facts, 'audit'),
      note,
    },
    {
      id: 'reputation-oracle',
      label: 'Mainnet oracle design reference',
      value: oracle == null ? null : `${oracle} (mainnet reference, not this pool)`,
      source,
      asOf: factAsOf(facts, 'oracleType'),
      note,
    },
    {
      id: 'reputation-admin',
      label: 'Mainnet admin model reference',
      value: admin == null ? null : `${admin} (mainnet reference, not this pool)`,
      source,
      asOf: factAsOf(facts, 'adminKey'),
      note,
    },
    {
      id: 'reputation-pool-class',
      label: 'Mainnet pool class reference',
      value: poolClass,
      source,
      asOf: factAsOf(facts, 'poolClass'),
      note,
    },
  ]
}

/**
 * Pure projection: actual testnet pool read + evaluation -> testnet rows, plus a separately
 * labelled mainnet reputation reference section. Never throws on malformed/null input.
 * @param {{ facts?: object|null, poolLabel?: string, testnetPoolRead?: object|null, evaluation?: object|null }} input
 */
export function buildPoolSafetyView({
  facts = null,
  poolLabel = POOL_SAFETY_LABEL,
  testnetPoolRead = null,
  evaluation,
} = {}) {
  const evalResult =
    evaluation !== undefined
      ? evaluation
      : testnetPoolRead
        ? evaluateTestnetPool(testnetPoolRead)
        : null
  return {
    poolLabel,
    rows: testnetRows(testnetPoolRead, evalResult),
    reputation: {
      label: MAINNET_REPUTATION_LABEL,
      rows: reputationRows(facts),
    },
  }
}

/**
 * Live pool utilization from the Blend reserve books. `{ bps, asOf }`, or null on ANY failure
 * (RPC down, undecodable reserve, empty pool) — never throws, never a guessed number.
 */
export async function readPoolUtilization({
  poolAddress = SOROBAN_BLEND_POOL_ADDRESS,
  tokenAddress = SOROBAN_TOKEN_ADDRESS,
  server,
  readContractImpl = _readContract,
  nowMs = Date.now(),
} = {}) {
  try {
    const reserve = await readContractImpl({
      contract: poolAddress,
      method: 'get_reserve',
      args: [{ addr: tokenAddress }],
      server,
    })
    const bps = utilizationBps(reserve)
    if (bps == null) return null
    return { bps, asOf: nowMs }
  } catch {
    return null
  }
}

function safeResolve(protocol, resolveImpl) {
  try {
    return resolveImpl(protocol)
  } catch {
    return null
  }
}

/** Snapshot-only first paint for the panel: zero I/O, actual testnet readings still unavailable. */
export function initialPoolSafetyView({
  protocol = POOL_SAFETY_PROTOCOL,
  poolLabel = POOL_SAFETY_LABEL,
  resolveImpl = resolve,
} = {}) {
  const resolved = safeResolve(protocol, resolveImpl)
  return buildPoolSafetyView({
    facts: resolved?.facts ?? null,
    poolLabel,
    testnetPoolRead: null,
    evaluation: null,
  })
}

/**
 * Full load: fresh read-only testnet pool state + evaluation, with Blend mainnet reputation
 * kept separate. Fail-soft end to end — a total failure yields unavailable rows, never throws.
 */
export async function loadPoolSafety({
  protocol = POOL_SAFETY_PROTOCOL,
  poolLabel = POOL_SAFETY_LABEL,
  server: _server,
  readContract,
  readContractImpl,
  fetchImpl,
  horizonUrl,
  vaultAddress,
  poolAddress,
  tokenAddress,
  strategyAddress,
  resolveImpl = resolve,
  nowMs = Date.now(),
} = {}) {
  const resolved = safeResolve(protocol, resolveImpl)
  let testnetPoolRead
  try {
    testnetPoolRead = await readTestnetPoolState({
      readContract: readContract ?? readContractImpl ?? _readContract,
      nowMs,
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(horizonUrl ? { horizonUrl } : {}),
      ...(vaultAddress ? { vaultAddress } : {}),
      ...(poolAddress ? { poolAddress } : {}),
      ...(tokenAddress ? { tokenAddress } : {}),
      ...(strategyAddress ? { strategyAddress } : {}),
    })
  } catch {
    testnetPoolRead = { ok: false, missing: ['readTestnetPoolState'], readAt: nowMs }
  }
  const evaluation = evaluateTestnetPool(testnetPoolRead)
  return buildPoolSafetyView({
    facts: resolved?.facts ?? null,
    poolLabel,
    testnetPoolRead,
    evaluation,
  })
}
