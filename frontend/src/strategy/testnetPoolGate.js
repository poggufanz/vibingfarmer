// frontend/src/strategy/testnetPoolGate.js
// Live read-only condition gate for the Vibing Farmer Stellar testnet pool.
//
// `readTestnetPoolState` is the ONLY networked part: every contract read arrives through the
// injected `readContract` (defaulting to the browser Soroban client). `evaluateTestnetPool` is
// pure and turns that read result into the exact user-facing allow/reject rule table.
import {
  SOROBAN_AUTOFARM_VAULT_ADDRESS,
  SOROBAN_BLEND_POOL_ADDRESS,
  SOROBAN_TOKEN_ADDRESS,
  SOROBAN_STRATEGY_1_ADDRESS,
  HORIZON_URL,
} from '../stellar/config.js'
import { readContract as defaultReadContract } from '../stellar/client.js'
import { utilizationBps } from '../../../keeper/src/apr.js'
import { POOL_UTILIZATION_LIMIT_BPS } from '../../../keeper/src/poolLimits.js'

export { POOL_UTILIZATION_LIMIT_BPS }

export const TESTNET_POOL_PROTOCOL = 'blend-usdc'

export const TESTNET_POOL_CODES = Object.freeze({
  OK: 'OK',
  READ_FAILED: 'READ_FAILED',
  VAULT_STOPPED: 'VAULT_STOPPED',
  POOL_INACTIVE: 'POOL_INACTIVE',
  POOL_FULL: 'POOL_FULL',
  EXIT_NOT_COVERED: 'EXIT_NOT_COVERED',
})

export const TESTNET_POOL_MESSAGES = Object.freeze({
  OK: '',
  READ_FAILED: 'Pool condition cannot be checked right now. Please try again shortly.',
  VAULT_STOPPED: 'Deposits are temporarily paused.',
  POOL_INACTIVE: 'The pool is not accepting deposits safely right now.',
  POOL_FULL: `The pool is too full and withdrawals may be delayed. Deposits reopen when utilization falls below ${POOL_UTILIZATION_LIMIT_BPS / 100}%.`,
  EXIT_NOT_COVERED: 'The pool cash cannot cover the vault position for withdrawal.',
})

const ADMIN_ADDRESS_RE = /^G[A-Z2-7]{55}$/

export function isTestnetNetwork(network) {
  return network === 'testnet' || network === 'stellar-testnet'
}

function isNonNegativeBigInt(value) {
  return typeof value === 'bigint' && value >= 0n
}

function normalizedPoolStatus(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null
    return Number(value)
  }
  return Number.isInteger(value) ? value : null
}

async function readAdminKeyType(admin, fetchImpl, horizonUrl) {
  if (typeof admin !== 'string' || !ADMIN_ADDRESS_RE.test(admin)) return 'unknown'
  if (typeof fetchImpl !== 'function') return 'unknown'
  try {
    const url = `${String(horizonUrl || '').replace(/\/$/, '')}/accounts/${admin}`
    const response = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? { signal: AbortSignal.timeout(5000) }
        : {}),
    })
    if (!response || response.ok !== true) return 'unknown'
    const account = await response.json()
    const signers = Array.isArray(account?.signers) ? account.signers : null
    const thresholds = account?.thresholds
    if (!signers || !thresholds || typeof thresholds !== 'object') return 'unknown'
    const weighted = signers.filter((signer) => Number(signer?.weight) > 0)
    const medium = Number(thresholds.med_threshold ?? 0)
    const high = Number(thresholds.high_threshold ?? 0)
    if (!Number.isFinite(medium) || !Number.isFinite(high)) return 'unknown'
    if (weighted.length > 1 || medium > 1 || high > 1) return 'multisig'
    const master = weighted.find((signer) => signer?.key === admin)
    if (weighted.length === 1 && master) return 'single_key'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

async function readRequired(label, run, validate) {
  try {
    const value = await run()
    if (!validate(value)) return { ok: false, label }
    return { ok: true, value }
  } catch {
    return { ok: false, label }
  }
}

/**
 * Read every required testnet pool fact fresh (no cache).
 * @returns {Promise<{ok:true,state:object,readAt:number|null}|{ok:false,missing:string[],readAt:number|null}>}
 */
export async function readTestnetPoolState({
  readContract = defaultReadContract,
  nowMs = Date.now(),
  fetchImpl = globalThis.fetch,
  horizonUrl = HORIZON_URL,
  vaultAddress = SOROBAN_AUTOFARM_VAULT_ADDRESS,
  poolAddress = SOROBAN_BLEND_POOL_ADDRESS,
  tokenAddress = SOROBAN_TOKEN_ADDRESS,
  strategyAddress = SOROBAN_STRATEGY_1_ADDRESS,
} = {}) {
  const readAt = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : null
  if (typeof readContract !== 'function') {
    return {
      ok: false,
      missing: [
        'vault.paused',
        'vault.lifeboat_state',
        'pool.get_config',
        'pool.get_reserve',
        'pool.cash',
        'strategy.balance',
        'pool.get_admin',
      ],
      readAt,
    }
  }

  const reads = await Promise.all([
    readRequired(
      'vault.paused',
      () => readContract({ contract: vaultAddress, method: 'paused', args: [] }),
      (value) => typeof value === 'boolean'
    ),
    readRequired(
      'vault.lifeboat_state',
      () => readContract({ contract: vaultAddress, method: 'lifeboat_state', args: [] }),
      (value) => value && typeof value === 'object' && typeof value.derisked === 'boolean'
    ),
    readRequired(
      'pool.get_config',
      () => readContract({ contract: poolAddress, method: 'get_config', args: [] }),
      (value) => value && typeof value === 'object' && normalizedPoolStatus(value.status) !== null
    ),
    readRequired(
      'pool.get_reserve',
      () =>
        readContract({
          contract: poolAddress,
          method: 'get_reserve',
          args: [{ addr: tokenAddress }],
        }),
      (reserve) => {
        if (!reserve?.config || typeof reserve.config.enabled !== 'boolean') return false
        const bps = utilizationBps(reserve)
        return typeof bps === 'number' && Number.isFinite(bps) && bps >= 0
      }
    ),
    readRequired(
      'pool.cash',
      () =>
        readContract({ contract: tokenAddress, method: 'balance', args: [{ addr: poolAddress }] }),
      isNonNegativeBigInt
    ),
    readRequired(
      'strategy.balance',
      () => readContract({ contract: strategyAddress, method: 'balance', args: [] }),
      isNonNegativeBigInt
    ),
    readRequired(
      'pool.get_admin',
      () => readContract({ contract: poolAddress, method: 'get_admin', args: [] }),
      (value) => typeof value === 'string' && value.length > 0
    ),
  ])

  const [paused, lifeboat, config, reserve, poolCash, strategyBalance, admin] = reads
  const missing = reads.filter((entry) => !entry.ok).map((entry) => entry.label)
  if (missing.length > 0) return { ok: false, missing, readAt }

  const adminKeyType = await readAdminKeyType(admin.value, fetchImpl, horizonUrl)
  return {
    ok: true,
    readAt,
    state: {
      vaultPaused: paused.value,
      lifeboatDerisked: lifeboat.value.derisked,
      poolStatus: normalizedPoolStatus(config.value.status),
      usdcEnabled: reserve.value.config.enabled,
      utilizationBps: utilizationBps(reserve.value),
      poolCash: poolCash.value,
      strategyBalance: strategyBalance.value,
      poolAdmin: admin.value,
      adminKeyType,
    },
  }
}

function isValidState(state) {
  return (
    state &&
    typeof state === 'object' &&
    typeof state.vaultPaused === 'boolean' &&
    typeof state.lifeboatDerisked === 'boolean' &&
    Number.isInteger(state.poolStatus) &&
    typeof state.usdcEnabled === 'boolean' &&
    typeof state.utilizationBps === 'number' &&
    Number.isFinite(state.utilizationBps) &&
    state.utilizationBps >= 0 &&
    isNonNegativeBigInt(state.poolCash) &&
    isNonNegativeBigInt(state.strategyBalance) &&
    typeof state.poolAdmin === 'string' &&
    state.poolAdmin.length > 0 &&
    typeof state.adminKeyType === 'string' &&
    state.adminKeyType.length > 0
  )
}

function result(eligible, code, readAt) {
  return {
    eligible,
    code,
    message: TESTNET_POOL_MESSAGES[code],
    readAt,
  }
}

/** Pure evaluation of a `readTestnetPoolState` result. Never performs I/O. */
export function evaluateTestnetPool(readResult) {
  const readAt =
    typeof readResult?.readAt === 'number' && Number.isFinite(readResult.readAt)
      ? readResult.readAt
      : null
  if (!readResult || readResult.ok !== true || !isValidState(readResult.state)) {
    return result(false, TESTNET_POOL_CODES.READ_FAILED, readAt)
  }
  const state = readResult.state
  if (state.vaultPaused === true || state.lifeboatDerisked === true) {
    return result(false, TESTNET_POOL_CODES.VAULT_STOPPED, readAt)
  }
  if ((state.poolStatus !== 0 && state.poolStatus !== 1) || state.usdcEnabled !== true) {
    return result(false, TESTNET_POOL_CODES.POOL_INACTIVE, readAt)
  }
  if (state.utilizationBps >= POOL_UTILIZATION_LIMIT_BPS) {
    return result(false, TESTNET_POOL_CODES.POOL_FULL, readAt)
  }
  if (state.poolCash < state.strategyBalance) {
    return result(false, TESTNET_POOL_CODES.EXIT_NOT_COVERED, readAt)
  }
  return result(true, TESTNET_POOL_CODES.OK, readAt)
}

/** Shape a testnet evaluation into the verdict shape used by basket/API/review callers. */
export function testnetPoolVerdict(evaluation, protocol = TESTNET_POOL_PROTOCOL) {
  return {
    protocol,
    eligible: evaluation.eligible === true,
    code: evaluation.code,
    message: evaluation.message,
    reasons: evaluation.eligible ? [] : [evaluation.message],
    readAt: evaluation.readAt,
    isFixture: false,
  }
}
