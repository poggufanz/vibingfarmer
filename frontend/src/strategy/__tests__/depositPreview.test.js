// frontend/src/strategy/__tests__/depositPreview.test.js
import { describe, test, expect } from 'vitest'
import {
  computeDepositPreview,
  normalizeNetApy,
  DEAD_SHARES,
  FIRST_DEPOSIT_MIN_UNITS,
  VAULT_FEE_BPS,
  NETWORK_FEE_MODEL,
  EXTERNAL_SLIPPAGE_NOTE,
} from '../depositPreview.js'

describe('computeDepositPreview — first deposit (totalShares === 0n)', () => {
  test('returns unavailable with below-first-deposit-minimum when amount < 1 USDC', () => {
    const preview = computeDepositPreview({
      amountUnits: FIRST_DEPOSIT_MIN_UNITS - 1n,
      totalAssets: 0n,
      totalShares: 0n,
    })
    expect(preview.state).toBe('unavailable')
    expect(preview.reason).toBe('below-first-deposit-minimum')
    expect(preview.minUnits).toBe(FIRST_DEPOSIT_MIN_UNITS.toString())
    expect(preview.estimatedSharesUnits).toBeNull()
    expect(preview.estimatedShares).toBeNull()
  })

  test('computes amount - DEAD_SHARES (1000n) when amount === 1 USDC', () => {
    const preview = computeDepositPreview({
      amountUnits: FIRST_DEPOSIT_MIN_UNITS,
      totalAssets: 0n,
      totalShares: 0n,
    })
    expect(preview.state).toBe('known')
    expect(preview.isFirstDeposit).toBe(true)
    expect(preview.deadSharesUnits).toBe(DEAD_SHARES.toString())
    expect(preview.estimatedShares).toBe(FIRST_DEPOSIT_MIN_UNITS - 1000n)
    expect(preview.estimatedSharesUnits).toBe('9999000')
  })

  test('computes amount - DEAD_SHARES for > 1 USDC first deposit (accepts exact bigint strings too)', () => {
    const preview = computeDepositPreview({
      amountUnits: '1000000000', // 100 USDC
      totalAssets: '0',
      totalShares: '0',
    })
    expect(preview.state).toBe('known')
    expect(preview.estimatedShares).toBe(999_999_000n)
    expect(preview.estimatedSharesUnits).toBe('999999000')
  })
})

describe('computeDepositPreview — subsequent deposits (totalShares > 0n)', () => {
  test('uses exact BigInt floor(amount * totalShares / totalAssets)', () => {
    // 10 * 3 / 7 = 4.2857... -> floor = 4
    const preview = computeDepositPreview({
      amountUnits: 10n,
      totalAssets: 7n,
      totalShares: 3n,
    })
    expect(preview.state).toBe('known')
    expect(preview.isFirstDeposit).toBe(false)
    expect(preview.deadSharesUnits).toBe('0')
    expect(preview.estimatedShares).toBe(4n)
    expect(preview.estimatedSharesUnits).toBe('4')
  })

  test('preserves exact precision beyond Number.MAX_SAFE_INTEGER', () => {
    const amount = 123_456_789_012_345_678n
    const totalShares = 10_000_000_000_000_000n
    const totalAssets = 10_000_000_000_000_001n
    const expected = (amount * totalShares) / totalAssets
    const preview = computeDepositPreview({
      amountUnits: amount,
      totalAssets,
      totalShares,
    })
    expect(preview.state).toBe('known')
    expect(preview.estimatedShares).toBe(expected)
    expect(preview.estimatedSharesUnits).toBe(expected.toString())
  })

  test('returns unavailable when shares round down to 0', () => {
    const preview = computeDepositPreview({
      amountUnits: 1n,
      totalAssets: 1_000_000n,
      totalShares: 100n,
    })
    expect(preview.state).toBe('unavailable')
    expect(preview.reason).toBe('zero-shares-rounded')
  })
})

describe('computeDepositPreview — unavailable vault/input states', () => {
  test('returns unavailable when totalShares > 0n and totalAssets === 0n', () => {
    const preview = computeDepositPreview({
      amountUnits: 10_0000000n,
      totalAssets: 0n,
      totalShares: 1000n,
    })
    expect(preview.state).toBe('unavailable')
    expect(preview.reason).toBe('vault-assets-unavailable')
  })

  test.each([
    [
      'null amountUnits',
      { amountUnits: null, totalAssets: 100n, totalShares: 100n },
      'invalid-amount',
    ],
    [
      'zero amountUnits',
      { amountUnits: 0n, totalAssets: 100n, totalShares: 100n },
      'invalid-amount',
    ],
    [
      'negative amountUnits',
      { amountUnits: -1n, totalAssets: 100n, totalShares: 100n },
      'invalid-amount',
    ],
    [
      'float number amountUnits rejected',
      { amountUnits: 10.5, totalAssets: 100n, totalShares: 100n },
      'invalid-amount',
    ],
    [
      'null totalAssets',
      { amountUnits: 10_0000000n, totalAssets: null, totalShares: 100n },
      'vault-state-unavailable',
    ],
    [
      'null totalShares',
      { amountUnits: 10_0000000n, totalAssets: 100n, totalShares: null },
      'vault-state-unavailable',
    ],
  ])('returns unavailable for %s', (_label, input, expectedReason) => {
    const preview = computeDepositPreview(input)
    expect(preview.state).toBe('unavailable')
    expect(preview.reason).toBe(expectedReason)
    expect(preview.estimatedSharesUnits).toBeNull()
  })
})

describe('computeDepositPreview — honest fees and netApy', () => {
  test('always reports honest fee fields', () => {
    const preview = computeDepositPreview({
      amountUnits: 10_0000000n,
      totalAssets: 100_0000000n,
      totalShares: 100_0000000n,
    })
    expect(preview.vaultFeeBps).toBe(VAULT_FEE_BPS)
    expect(preview.vaultFeeBps).toBe(0)
    expect(preview.networkFee).toBe(NETWORK_FEE_MODEL)
    expect(preview.networkFee).toBe('sponsored-by-relay')
    expect(preview.externalSlippageNote).toBe(EXTERNAL_SLIPPAGE_NOTE)
    expect(preview.externalSlippageNote).toBe('not-included')
    expect(preview.fees).toEqual({
      vaultFeeBps: 0,
      networkFee: 'sponsored-by-relay',
      externalSlippageNote: 'not-included',
    })
  })

  test('marks netApy known + live ONLY when yieldView has verified state: "live"', () => {
    const preview = computeDepositPreview({
      amountUnits: 10_0000000n,
      totalAssets: 100_0000000n,
      totalShares: 100_0000000n,
      yieldView: { state: 'live', apy: 4.82, asOf: 1700000000000, source: 'blend-v2' },
    })
    expect(preview.netApy).toEqual({
      state: 'known',
      kind: 'live',
      isEstimated: false,
      apy: 4.82,
      asOf: 1700000000000,
      source: 'blend-v2',
    })
  })

  test('marks estimateSupplyAprBps yield explicitly as estimated-indicative (never guaranteed live)', () => {
    expect(normalizeNetApy({ source: 'estimateSupplyAprBps', aprBps: 425 })).toEqual({
      state: 'known',
      kind: 'estimated-indicative',
      isEstimated: true,
      apy: 4.25,
      aprBps: 425,
      source: 'estimateSupplyAprBps',
    })
    expect(normalizeNetApy({ state: 'live', apy: 4.25, isEstimated: true })).toEqual({
      state: 'known',
      kind: 'estimated-indicative',
      isEstimated: true,
      apy: 4.25,
    })
  })

  test('returns netApy unavailable when yield read is missing, failed, none, or bare static catalog number', () => {
    expect(normalizeNetApy(null)).toEqual({ state: 'unavailable', apy: null })
    expect(normalizeNetApy(undefined)).toEqual({ state: 'unavailable', apy: null })
    expect(normalizeNetApy({ state: 'unavailable', apy: null })).toEqual({
      state: 'unavailable',
      apy: null,
    })
    expect(normalizeNetApy({ state: 'none', apy: null })).toEqual({
      state: 'unavailable',
      apy: null,
    })
    // Bare static catalog number MUST NOT be elevated to known!
    expect(normalizeNetApy({ apy: 7.5 })).toEqual({ state: 'unavailable', apy: null })
  })
})
