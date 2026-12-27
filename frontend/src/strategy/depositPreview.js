// frontend/src/strategy/depositPreview.js
// Pure deposit preview calculator (#37): exact BigInt share estimation matching
// soroban/contracts/autofarm_vault/src/vault.rs (`deposit`, lines 208-235), honest fee
// disclosure, and truthful net APY classification (never fabricating or elevating static
// catalog APY numbers).

import { FIRST_DEPOSIT_MIN_UNITS } from './amountValidation.js'

/**
 * Shares minted to the vault itself on the first deposit and locked forever
 * (`soroban/contracts/autofarm_vault/src/vault.rs::DEAD_SHARES`).
 */
export const DEAD_SHARES = 1000n

export { FIRST_DEPOSIT_MIN_UNITS }

export const VAULT_FEE_BPS = 0
export const NETWORK_FEE_MODEL = 'sponsored-by-relay'
export const EXTERNAL_SLIPPAGE_NOTE = 'not-included'

const HONEST_FEES = Object.freeze({
  vaultFeeBps: VAULT_FEE_BPS,
  networkFee: NETWORK_FEE_MODEL,
  externalSlippageNote: EXTERNAL_SLIPPAGE_NOTE,
})

const UNAVAILABLE_APY = Object.freeze({ state: 'unavailable', apy: null })

/**
 * Parse a bigint or integer decimal string into a bigint. Rejects JS floats/numbers so
 * floating-point arithmetic can never silently enter share math.
 */
function parseBigIntExact(value) {
  if (typeof value === 'bigint') return value
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value)
  return null
}

/**
 * Normalize a yield view into an honest net APY representation:
 * - `'known'` with `kind: 'live'`, `isEstimated: false` ONLY when `yieldView` carries
 *   verified `state: 'live'` and a finite numeric `apy` (and is not marked estimated).
 * - `'known'` with `kind: 'estimated-indicative'`, `isEstimated: true` when sourced from
 *   `estimateSupplyAprBps` (`state: 'estimated'`, `source: 'estimateSupplyAprBps'`,
 *   `isEstimated: true`, or `kind: 'estimated-indicative'`) with a finite `apy` or `aprBps`.
 * - `'unavailable'` for missing, failed, `'none'`, or bare static catalog records
 *   (e.g. `{ apy: 5.5 }` without `state: 'live'`).
 *
 * @param {object|null|undefined} yieldView
 * @returns {
 *   | { state: 'known', kind: 'live'|'estimated-indicative', isEstimated: boolean, apy: number, aprBps?: number, asOf?: number, source?: string }
 *   | { state: 'unavailable', apy: null }
 * }
 */
export function normalizeNetApy(yieldView) {
  if (!yieldView || typeof yieldView !== 'object') return UNAVAILABLE_APY

  const isMarkedEstimated =
    yieldView.state === 'estimated' ||
    yieldView.isEstimated === true ||
    yieldView.source === 'estimateSupplyAprBps' ||
    yieldView.kind === 'estimated-indicative'

  if (isMarkedEstimated) {
    let apy = null
    let aprBps
    if (typeof yieldView.apy === 'number' && Number.isFinite(yieldView.apy)) {
      apy = yieldView.apy
    } else if (typeof yieldView.aprBps === 'number' && Number.isFinite(yieldView.aprBps)) {
      aprBps = yieldView.aprBps
      apy = yieldView.aprBps / 100
    }
    if (apy == null) return UNAVAILABLE_APY
    return {
      state: 'known',
      kind: 'estimated-indicative',
      isEstimated: true,
      apy,
      ...(aprBps !== undefined ? { aprBps } : {}),
      ...(typeof yieldView.asOf === 'number' ? { asOf: yieldView.asOf } : {}),
      ...(typeof yieldView.source === 'string' && yieldView.source
        ? { source: yieldView.source }
        : {}),
    }
  }

  if (
    yieldView.state === 'live' &&
    typeof yieldView.apy === 'number' &&
    Number.isFinite(yieldView.apy)
  ) {
    return {
      state: 'known',
      kind: 'live',
      isEstimated: false,
      apy: yieldView.apy,
      ...(typeof yieldView.asOf === 'number' ? { asOf: yieldView.asOf } : {}),
      ...(typeof yieldView.source === 'string' && yieldView.source
        ? { source: yieldView.source }
        : {}),
    }
  }

  return UNAVAILABLE_APY
}

/**
 * Compute an exact BigInt deposit preview for the Soroban Autofarm vault.
 *
 * On-chain formula (`soroban/contracts/autofarm_vault/src/vault.rs::deposit`):
 * - `totalShares === 0n`: requires `amountUnits >= 1_0000000n` (1 USDC);
 *   `estimatedShares = amountUnits - 1000n` (`DEAD_SHARES`).
 * - `totalShares > 0n`: requires `totalAssets > 0n`;
 *   `estimatedShares = (amountUnits * totalShares) / totalAssets` (exact BigInt floor division).
 * - Rejects if `estimatedShares <= 0n` (matches `vault.rs::VaultError::InvalidAmount`).
 *
 * @param {{
 *   amountUnits: bigint|string|null,
 *   totalAssets: bigint|string|null,
 *   totalShares: bigint|string|null,
 *   yieldView?: object|null
 * }} [params]
 * @returns {
 *   | {
 *       state: 'known',
 *       estimatedSharesUnits: string,
 *       estimatedShares: bigint,
 *       isFirstDeposit: boolean,
 *       deadSharesUnits: string,
 *       fees: { vaultFeeBps: 0, networkFee: 'sponsored-by-relay', externalSlippageNote: 'not-included' },
 *       vaultFeeBps: 0,
 *       networkFee: 'sponsored-by-relay',
 *       externalSlippageNote: 'not-included',
 *       netApy: ReturnType<typeof normalizeNetApy>
 *     }
 *   | {
 *       state: 'unavailable',
 *       reason: 'invalid-amount'|'vault-state-unavailable'|'below-first-deposit-minimum'|'vault-assets-unavailable'|'zero-shares-rounded',
 *       minUnits?: string,
 *       estimatedSharesUnits: null,
 *       estimatedShares: null,
 *       fees: { vaultFeeBps: 0, networkFee: 'sponsored-by-relay', externalSlippageNote: 'not-included' },
 *       vaultFeeBps: 0,
 *       networkFee: 'sponsored-by-relay',
 *       externalSlippageNote: 'not-included',
 *       netApy: ReturnType<typeof normalizeNetApy>
 *     }
 * }
 */
export function computeDepositPreview({ amountUnits, totalAssets, totalShares, yieldView } = {}) {
  const netApy = normalizeNetApy(yieldView)
  const unavailable = (reason, extra = {}) => ({
    state: 'unavailable',
    reason,
    estimatedSharesUnits: null,
    estimatedShares: null,
    fees: HONEST_FEES,
    vaultFeeBps: VAULT_FEE_BPS,
    networkFee: NETWORK_FEE_MODEL,
    externalSlippageNote: EXTERNAL_SLIPPAGE_NOTE,
    netApy,
    ...extra,
  })

  const amount = parseBigIntExact(amountUnits)
  if (amount == null || amount <= 0n) {
    return unavailable('invalid-amount')
  }

  const assets = parseBigIntExact(totalAssets)
  const shares = parseBigIntExact(totalShares)
  if (assets == null || shares == null || assets < 0n || shares < 0n) {
    return unavailable('vault-state-unavailable')
  }

  const isFirstDeposit = shares === 0n
  let estimatedShares
  if (isFirstDeposit) {
    if (amount < FIRST_DEPOSIT_MIN_UNITS) {
      return unavailable('below-first-deposit-minimum', {
        minUnits: FIRST_DEPOSIT_MIN_UNITS.toString(),
      })
    }
    estimatedShares = amount - DEAD_SHARES
  } else {
    if (assets <= 0n) {
      return unavailable('vault-assets-unavailable')
    }
    estimatedShares = (amount * shares) / assets
  }

  if (estimatedShares <= 0n) {
    return unavailable('zero-shares-rounded')
  }

  return {
    state: 'known',
    estimatedSharesUnits: estimatedShares.toString(),
    estimatedShares,
    isFirstDeposit,
    deadSharesUnits: isFirstDeposit ? DEAD_SHARES.toString() : '0',
    fees: HONEST_FEES,
    vaultFeeBps: VAULT_FEE_BPS,
    networkFee: NETWORK_FEE_MODEL,
    externalSlippageNote: EXTERNAL_SLIPPAGE_NOTE,
    netApy,
  }
}
