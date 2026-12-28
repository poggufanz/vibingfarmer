import { describe, it, expect } from 'vitest'
import { normalizeRisk, deriveTurbulence, deriveSignals, buildStrategyState } from '../mdp.js'

const typedNews = (over = {}) => ({
  schema: 'vf.news/1',
  status: 'known',
  source: 'tavily',
  fetchedAt: '2026-01-01T00:00:00.000Z',
  riskType: 'none',
  severity: 'none',
  turbulence: 'calm',
  signals: [],
  sourceCount: 1,
  sources: [],
  ...over,
})
const newsTurbulent = typedNews({
  riskType: 'exploit',
  severity: 'high',
  turbulence: 'turbulent',
  signals: ['exploit', 'drain'],
})
const newsElevated = typedNews({
  riskType: 'volatility',
  severity: 'low',
  turbulence: 'elevated',
  signals: ['volatil'],
})
const newsCalm = typedNews()
const rawNews = 'yields stable'

describe('normalizeRisk', () => {
  it('maps the app-internal "med" to "medium"', () => {
    expect(normalizeRisk('med')).toBe('medium')
  })
  it('lowercases and passes through canonical tiers', () => {
    expect(normalizeRisk('HIGH')).toBe('high')
    expect(normalizeRisk('low')).toBe('low')
  })
  it('defaults unknown values to "medium"', () => {
    expect(normalizeRisk(undefined)).toBe('medium')
    expect(normalizeRisk('weird')).toBe('medium')
  })
})

describe('deriveTurbulence (FinRL turbulence-index analog)', () => {
  it('returns calm only when news is disabled, and unknown for legacy raw text', () => {
    expect(deriveTurbulence(null).turbulence).toBe('calm')
    expect(deriveTurbulence(newsCalm).turbulence).toBe('calm')
    expect(deriveTurbulence(rawNews)).toEqual({
      turbulence: 'unknown',
      signals: ['news-unavailable'],
    })
  })
  it('flags turbulent from typed risk fields/signals', () => {
    const r = deriveTurbulence(newsTurbulent)
    expect(r.turbulence).toBe('turbulent')
    expect(r.signals).toEqual(['exploit', 'drain'])
  })
  it('flags elevated from a typed record', () => {
    expect(deriveTurbulence(newsElevated).turbulence).toBe('elevated')
  })
  it('treats unreadable/failed news as unknown, never calm', () => {
    const failed = typedNews({
      status: 'unknown',
      turbulence: 'unknown',
      signals: ['news-unavailable'],
    })
    expect(deriveTurbulence(failed)).toEqual({
      turbulence: 'unknown',
      signals: ['news-unavailable'],
    })
  })
})

describe('buildStrategyState', () => {
  const vaultData = [
    {
      address: '0xAAA',
      protocol: 'aave-v3',
      apy: 4.8,
      risk: 'low',
      yield_source: 'lending',
      drawdown: '-1.2',
      min_capital: 100,
    },
    {
      address: '0xBBB',
      protocol: 'pendle-v2',
      apy: 9.4,
      risk: 'high',
      yield_source: 'structured',
      drawdown: '-6.5',
      min_capital: 1000,
    },
  ]
  it('captures capital, profile, universe, and market regime', () => {
    const s = buildStrategyState({
      amountUsdc: 5000,
      riskLevel: 'med',
      numVaults: 2,
      vaultData,
      marketContext: newsElevated,
    })
    expect(s.capital.amountUsdc).toBe(5000)
    expect(s.profile.riskLevel).toBe('medium')
    expect(s.universe).toHaveLength(2)
    expect(s.universe[0].riskTier).toBe('low')
    expect(s.market.turbulence).toBe('elevated')
  })
  it('derives heldUsdc from 7-decimal position balances', () => {
    const s = buildStrategyState({
      amountUsdc: 1000,
      riskLevel: 'low',
      numVaults: 1,
      vaultData,
      marketContext: null,
      positions: { '0xAAA': { balance: '25000000' } }, // 2.5 USDC (7-dp)
    })
    expect(s.capital.heldUsdc).toBeCloseTo(2.5, 5)
    expect(s.portfolio.heldVaultCount).toBe(1)
  })
})

import { riskCeiling, enforceActionSpace, ACTION_SPACE } from '../mdp.js'

const UNIVERSE = [
  {
    address: '0xAAA',
    protocol: 'aave-v3',
    apy: 4.8,
    risk: 'low',
    drawdown: '-1.2',
    min_capital: 100,
  },
  {
    address: '0xBBB',
    protocol: 'morpho-blue',
    apy: 6.1,
    risk: 'medium',
    drawdown: '-2.8',
    min_capital: 500,
  },
  {
    address: '0xCCC',
    protocol: 'pendle-v2',
    apy: 9.4,
    risk: 'high',
    drawdown: '-6.5',
    min_capital: 1000,
  },
]
const stateWith = (riskLevel, marketContext) =>
  buildStrategyState({
    amountUsdc: 5000,
    riskLevel,
    numVaults: 3,
    vaultData: UNIVERSE,
    marketContext,
  })

describe('riskCeiling', () => {
  it('is the profile risk when the market is calm', () => {
    expect(riskCeiling(stateWith('high', null))).toBe('high')
    expect(riskCeiling(stateWith('low', null))).toBe('low')
  })
  it('a turbulent market forces the ceiling down to low', () => {
    expect(riskCeiling(stateWith('high', newsTurbulent))).toBe('low')
  })
  it('an elevated market caps a high-risk profile at medium', () => {
    expect(riskCeiling(stateWith('high', newsElevated))).toBe('medium')
  })
})

describe('enforceActionSpace', () => {
  it('drops vaults above the ceiling and re-normalizes weights to 1.0', () => {
    const state = stateWith('medium', null) // ceiling = medium
    const proposed = [
      { address: '0xAAA', allocation: 0.5, risk_tier: 'low' },
      { address: '0xCCC', allocation: 0.5, risk_tier: 'high' }, // gated out
    ]
    const { allocations, violations } = enforceActionSpace(proposed, state)
    expect(allocations).toHaveLength(1)
    expect(allocations[0].address).toBe('0xAAA')
    expect(allocations[0].allocation).toBe(1)
    expect(violations.some((v) => v.includes('pendle-v2'))).toBe(true)
  })
  it('normalizes a valid set whose weights do not sum to 1.0', () => {
    const state = stateWith('high', null)
    const proposed = [
      { address: '0xAAA', allocation: 0.2 },
      { address: '0xBBB', allocation: 0.2 },
    ]
    const { allocations } = enforceActionSpace(proposed, state)
    const sum = allocations.reduce((s, a) => s + a.allocation, 0)
    expect(sum).toBeCloseTo(1.0, 4)
  })
  it('falls back to the safest vault when everything is gated', () => {
    const state = stateWith('low', 'exploit everywhere') // ceiling = low
    const proposed = [{ address: '0xCCC', allocation: 1, risk_tier: 'high' }]
    const { allocations, violations } = enforceActionSpace(proposed, state)
    expect(allocations).toHaveLength(1)
    expect(allocations[0].address).toBe('0xAAA') // lowest-risk in universe
    expect(violations.some((v) => v.includes('safest eligible vault was selected'))).toBe(true)
  })
  it('does not fall back to a vault that still exceeds the risk ceiling', () => {
    const state = buildStrategyState({
      amountUsdc: 5000,
      riskLevel: 'low',
      numVaults: 2,
      vaultData: UNIVERSE.filter((v) => v.address !== '0xAAA'), // medium + high only
      marketContext: null,
    })
    const proposed = [{ address: '0xCCC', allocation: 1, risk_tier: 'high' }]
    const { allocations, violations } = enforceActionSpace(proposed, state)
    expect(allocations).toEqual([])
    expect(allocations.reduce((s, a) => s + a.allocation, 0)).toBe(0)
    expect(violations.some((v) => /no vault meets the low risk limit/i.test(v))).toBe(true)
  })
  it('ignores the proposed risk label and enforces the universe tier', () => {
    const state = stateWith('low', null) // ceiling = low
    const proposed = [{ address: '0xCCC', allocation: 1, risk_tier: 'low' }] // catalog CCC is high
    const { allocations, violations } = enforceActionSpace(proposed, state)
    expect(allocations.some((a) => a.address.toLowerCase() === '0xccc')).toBe(false)
    expect(allocations[0]?.address).toBe('0xAAA')
    expect(violations.some((v) => v.includes('pendle-v2') && v.includes('high'))).toBe(true)
  })
  it('stamps kept allocations with the universe risk tier for UI callers', () => {
    const state = stateWith('high', null)
    const proposed = [{ address: '0xAAA', allocation: 1, risk_tier: 'high' }] // catalog AAA is low
    const { allocations } = enforceActionSpace(proposed, state)
    expect(allocations[0].risk_tier).toBe('low')
  })
  it('exposes a static ACTION_SPACE description for the UI', () => {
    expect(ACTION_SPACE.allocate.constraint).toMatch(/sum to 1\.0/)
  })
})

import { scoreReward, realizedReward } from '../mdp.js'

describe('scoreReward (projected reward)', () => {
  const state = buildStrategyState({
    amountUsdc: 10000,
    riskLevel: 'high',
    numVaults: 2,
    vaultData: UNIVERSE,
    marketContext: null,
  })
  it('computes the allocation-weighted blended APY', () => {
    const r = scoreReward(
      [
        { address: '0xAAA', allocation: 0.5, expected_apy: 4.8, risk_tier: 'low', drawdown: -1.2 },
        { address: '0xCCC', allocation: 0.5, expected_apy: 9.4, risk_tier: 'high', drawdown: -6.5 },
      ],
      state
    )
    expect(r.blendedApy).toBeCloseTo(7.1, 2)
  })
  it('projects annual USDC yield on deployed capital', () => {
    const r = scoreReward(
      [{ address: '0xAAA', allocation: 1, expected_apy: 5, risk_tier: 'low', drawdown: -1 }],
      state
    )
    expect(r.projectedAnnualUsdc).toBeCloseTo(500, 2) // 5% of 10000
  })
  it('a turbulent market inflates the risk penalty', () => {
    const calm = buildStrategyState({
      amountUsdc: 1000,
      riskLevel: 'high',
      numVaults: 1,
      vaultData: UNIVERSE,
      marketContext: null,
    })
    const turbulent = buildStrategyState({
      amountUsdc: 1000,
      riskLevel: 'high',
      numVaults: 1,
      vaultData: UNIVERSE,
      marketContext: newsTurbulent,
    })
    const alloc = [
      { address: '0xCCC', allocation: 1, expected_apy: 9.4, risk_tier: 'high', drawdown: -6.5 },
    ]
    expect(scoreReward(alloc, turbulent).riskPenalty).toBeGreaterThan(
      scoreReward(alloc, calm).riskPenalty
    )
  })
  it('weights risk from the universe tier, never the proposed risk_tier', () => {
    const state = buildStrategyState({
      amountUsdc: 10000,
      riskLevel: 'high',
      numVaults: 2,
      vaultData: UNIVERSE,
      marketContext: null,
    })
    const asLow = scoreReward(
      [
        {
          address: '0xCCC',
          allocation: 1,
          expected_apy: 9.4,
          risk_tier: 'low',
          drawdown: -6.5,
        },
      ],
      state
    )
    const asHigh = scoreReward(
      [
        {
          address: '0xCCC',
          allocation: 1,
          expected_apy: 9.4,
          risk_tier: 'high',
          drawdown: -6.5,
        },
      ],
      state
    )
    expect(asLow.riskAdjustedScore).toBe(asHigh.riskAdjustedScore)
    expect(asLow.riskAdjustedScore).toBeCloseTo(9.4 / 3, 2) // catalog CCC is high
  })
  it('risk-adjusted score rewards safer allocations per unit of risk', () => {
    const lowOnly = scoreReward(
      [{ address: '0xAAA', allocation: 1, expected_apy: 4.8, risk_tier: 'low', drawdown: -1.2 }],
      state
    )
    expect(lowOnly.riskAdjustedScore).toBeGreaterThan(0)
  })

  it('reports projection as known+numeric when every allocation has a real yield', () => {
    const r = scoreReward(
      [{ address: '0xAAA', allocation: 1, expected_apy: 4.8, risk_tier: 'low', drawdown: -1.2 }],
      state
    )
    expect(r.projection).toEqual({ state: 'known', value: r.projectedAnnualUsdc })
  })

  it('reports projection as unavailable (never a fabricated zero) when a yield is explicitly null', () => {
    const r = scoreReward(
      [
        { address: '0xAAA', allocation: 0.5, expected_apy: null, risk_tier: 'low', drawdown: -1.2 },
        { address: '0xCCC', allocation: 0.5, expected_apy: 9.4, risk_tier: 'high', drawdown: -6.5 },
      ],
      state
    )
    expect(r.projection).toEqual({ state: 'unavailable', value: null })
    // the legacy numeric fields stay untouched (existing out-of-scope consumers still work) —
    // an unknown-yield allocation still contributes 0, exactly as before.
    expect(r.blendedApy).toBeCloseTo(4.7, 2) // 0.5*0 + 0.5*9.4
  })
})

describe('realizedReward (closes the RL loop from memory)', () => {
  it('returns zeros for no entries', () => {
    expect(realizedReward([])).toEqual({ successRate: 0, avgSlippage: 0, totalGas: 0 })
  })
  it('aggregates success rate, avg slippage, and total gas', () => {
    const r = realizedReward([
      { status: 'success', slippageActual: 0.12, gasUsed: 45000 },
      { status: 'failed', slippageActual: 0.3, gasUsed: 21000 },
    ])
    expect(r.successRate).toBe(0.5)
    expect(r.avgSlippage).toBeCloseTo(0.21, 3)
    expect(r.totalGas).toBe(66000)
  })
})

describe('deriveSignals (typed market context + on-chain gas)', () => {
  it('returns calm with no signals when typed news is calm and gas normal', () => {
    const r = deriveSignals(newsCalm, { level: 'normal', gwei: 10 })
    expect(r.turbulence).toBe('calm')
    expect(r.signals).toEqual([])
  })

  it('adds a gas-spike signal and bumps calm -> elevated on high gas', () => {
    const r = deriveSignals(newsCalm, { level: 'high', gwei: 95 })
    expect(r.turbulence).toBe('elevated')
    expect(r.signals).toContain('gas-spike')
  })

  it('keeps turbulent from typed market context even when gas is high', () => {
    const r = deriveSignals(newsTurbulent, { level: 'high', gwei: 95 })
    expect(r.turbulence).toBe('turbulent')
    expect(r.signals).toContain('exploit')
    expect(r.signals).toContain('gas-spike')
  })

  it('keeps unknown dominant and never lets high gas turn unknown into calm', () => {
    const r = deriveSignals(rawNews, { level: 'high', gwei: 95 })
    expect(r.turbulence).toBe('unknown')
    expect(r.signals).toEqual(['news-unavailable', 'gas-spike'])
  })

  it('tolerates a null gas snapshot (chain read failed)', () => {
    const r = deriveSignals(newsElevated, null)
    expect(r.turbulence).toBe('elevated')
    expect(r.signals).not.toContain('gas-spike')
  })
})

describe('buildStrategyState gas awareness', () => {
  it('adds a gas-spike signal when a high gas snapshot is supplied', () => {
    const state = buildStrategyState({
      amountUsdc: 1000,
      riskLevel: 'high',
      numVaults: 2,
      vaultData: [],
      marketContext: newsCalm,
      positions: {},
      gas: { level: 'high', gwei: 120 },
    })
    expect(state.market.signals).toContain('gas-spike')
  })
  it('omits gas-spike when no gas snapshot is supplied', () => {
    const state = buildStrategyState({
      amountUsdc: 1000,
      riskLevel: 'high',
      numVaults: 2,
      vaultData: [],
      marketContext: newsCalm,
      positions: {},
    })
    expect(state.market.signals).not.toContain('gas-spike')
  })
})
