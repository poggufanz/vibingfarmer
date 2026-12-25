// frontend/src/strategy/__tests__/poolSafety.test.js
// Pool-safety data layer now shows actual testnet pool reads and keeps mainnet Blend reputation
// clearly separated as reference only (never this testnet pool's metrics).
import { describe, it, expect, vi } from 'vitest'
import {
  buildPoolSafetyView,
  loadPoolSafety,
  initialPoolSafetyView,
  formatUtilizationBps,
  formatUsdcUnits,
  POOL_SAFETY_LABEL,
  MAINNET_REPUTATION_LABEL,
} from '../poolSafety.js'
import * as poolSafetyModule from '../poolSafety.js'
import { evaluateTestnetPool } from '../testnetPoolGate.js'

const AS_OF = 1_900_000_000_000
const ADMIN = 'GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56'
const field = (value, source = 'snapshot', asOf = AS_OF) => ({ value, source, asOf })

const MAINNET_FACTS = {
  tvl: field(127_174_055),
  audit: field('audited'),
  oracleType: field('circuit_breaker'),
  poolClass: field('curated'),
  adminKey: field('timelock_multisig'),
  collateralLiquidityDepthUsd: field(1_000_000),
  supplierConcentrationPct: field(25),
}

const okRead = (over = {}) => ({
  ok: true,
  readAt: AS_OF,
  state: {
    vaultPaused: false,
    lifeboatDerisked: false,
    poolStatus: 0,
    usdcEnabled: true,
    utilizationBps: 5000,
    poolCash: 100_0000000n,
    strategyBalance: 90_0000000n,
    poolAdmin: ADMIN,
    adminKeyType: 'single_key',
    ...over,
  },
})

const rowById = (view, id) => view.rows.find((row) => row.id === id)

function viewFor(read = okRead(), over = {}) {
  return buildPoolSafetyView({
    facts: MAINNET_FACTS,
    poolLabel: POOL_SAFETY_LABEL,
    testnetPoolRead: read,
    evaluation: evaluateTestnetPool(read),
    ...over,
  })
}

describe('buildPoolSafetyView — actual testnet readings', () => {
  it('shows the testnet pool state, utilization, cash, strategy position, vault state, admin and gate', () => {
    const view = viewFor()
    expect(view.poolLabel).toBe('Blend USDC (Stellar testnet)')
    expect(rowById(view, 'pool-status')).toMatchObject({
      value: 'Active (status 0)',
      source: 'Blend testnet pool · get_config',
      asOf: AS_OF,
    })
    expect(rowById(view, 'usdc-reserve')).toMatchObject({
      value: 'Enabled',
      source: 'Blend testnet pool · get_reserve',
    })
    expect(rowById(view, 'utilization')).toMatchObject({
      label: 'Pool utilization (live)',
      value: '50.00%',
      asOf: AS_OF,
    })
    expect(rowById(view, 'pool-cash').value).toBe('$100.00')
    expect(rowById(view, 'strategy-balance').value).toBe('$90.00')
    expect(rowById(view, 'vault-paused').value).toBe('No')
    expect(rowById(view, 'lifeboat-state').value).toBe('Not engaged')
    expect(rowById(view, 'pool-admin').value).toBe(`${ADMIN} · Single key (Horizon)`)
    expect(rowById(view, 'gate-decision').value).toBe('Open')
    expect(rowById(view, 'gate-decision').asOf).toBe(AS_OF)
  })

  it('shows message-only rejecting gate decisions and never invents missing values', () => {
    const fullRead = okRead({ utilizationBps: 8500 })
    const view = viewFor(fullRead)
    expect(rowById(view, 'gate-decision').value).toBe(
      'The pool is too full and withdrawals may be delayed. Deposits reopen when utilization falls below 85%.'
    )
    expect(rowById(view, 'gate-decision').value).not.toMatch(/POOL_FULL/)
    const failed = buildPoolSafetyView({
      facts: MAINNET_FACTS,
      testnetPoolRead: { ok: false, missing: ['pool.get_config'], readAt: AS_OF },
      evaluation: evaluateTestnetPool({ ok: false, missing: ['pool.get_config'], readAt: AS_OF }),
    })
    expect(rowById(failed, 'pool-cash').value).toBeNull()
    expect(rowById(failed, 'vault-paused').value).toBeNull()
    expect(rowById(failed, 'gate-decision').value).toBe(
      'Pool condition cannot be checked right now. Please try again shortly.'
    )
    expect(rowById(failed, 'gate-decision').value).not.toMatch(/READ_FAILED/)
  })

  it('keeps mainnet Blend reputation separate and clearly labels it as not this testnet pool', () => {
    const view = viewFor()
    expect(view.reputation.label).toBe(MAINNET_REPUTATION_LABEL)
    expect(view.reputation.label).toMatch(/mainnet/i)
    expect(view.reputation.label).toMatch(/not this testnet pool/i)
    const text = JSON.stringify(view)
    expect(text).not.toContain('$127.2M')
    expect(text).not.toMatch(/TVL from snapshot/i)
    expect(text).not.toMatch(/Audited, TVL/i)
    expect(view.reputation.rows.find((row) => row.id === 'reputation-audit').label).toMatch(
      /mainnet/i
    )
    expect(view.reputation.rows.find((row) => row.id === 'reputation-audit').note).toMatch(
      /not this testnet pool/i
    )
    expect(view.reputation.rows.find((row) => row.id === 'reputation-tvl')).toBeUndefined()
  })

  it('degrades to unavailable rows without throwing for empty/failed reads', () => {
    const view = buildPoolSafetyView({ facts: null, testnetPoolRead: null, evaluation: null })
    expect(view.rows.length).toBeGreaterThan(0)
    expect(rowById(view, 'utilization').value).toBeNull()
    expect(rowById(view, 'gate-decision').value).toBeNull()
    expect(view.reputation.label).toBe(MAINNET_REPUTATION_LABEL)
    for (const row of view.reputation.rows) expect(row.value).toBeNull()
  })
})

describe('formatters', () => {
  it('removes unused legacy helpers', () => {
    expect(poolSafetyModule.formatUsdCompact).toBeUndefined()
    expect(poolSafetyModule.readPoolUtilization).toBeUndefined()
  })

  it('formatUtilizationBps bounds to 0..10000 bps', () => {
    expect(formatUtilizationBps(6532)).toBe('65.32%')
    expect(formatUtilizationBps(0)).toBe('0.00%')
    expect(formatUtilizationBps(10_000)).toBe('100.00%')
    expect(formatUtilizationBps(10_001)).toBeNull()
    expect(formatUtilizationBps(-1)).toBeNull()
    expect(formatUtilizationBps(null)).toBeNull()
  })

  it('formatUsdcUnits formats 7dp BigInt amounts and rejects malformed input', () => {
    expect(formatUsdcUnits(100_0000000n)).toBe('$100.00')
    expect(formatUsdcUnits(0n)).toBe('$0.00')
    expect(formatUsdcUnits(1n)).toBe('$0.00')
    expect(formatUsdcUnits('100')).toBeNull()
    expect(formatUsdcUnits(-1n)).toBeNull()
    expect(formatUsdcUnits(null)).toBeNull()
  })
})

describe('loadPoolSafety (composer)', () => {
  it('reads live testnet pool state through the injected readContract and separates reputation', async () => {
    const readContractImpl = vi.fn(async ({ contract, method }) => {
      if (method === 'paused') return false
      if (method === 'lifeboat_state')
        return { derisked: false, mandate_expiry: 0n, authority: null }
      if (method === 'get_config') return { status: 0, bstop_rate: 0n }
      if (method === 'get_reserve') {
        return {
          config: { enabled: true },
          data: {
            b_supply: '10000000000',
            b_rate: '1000000000000',
            d_supply: '5000000000',
            d_rate: '1000000000000',
          },
        }
      }
      if (method === 'balance') return contract === 'CSTRAT' ? 90_0000000n : 100_0000000n
      if (method === 'get_admin') return ADMIN
      throw new Error(`unexpected ${method}`)
    })
    const view = await loadPoolSafety({
      resolveImpl: () => ({ facts: MAINNET_FACTS }),
      readContractImpl,
      readContract: readContractImpl,
      fetchImpl: vi.fn(async () => ({
        ok: true,
        json: async () => ({
          thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
          signers: [{ key: ADMIN, weight: 1, type: 'ed25519_public_key' }],
        }),
      })),
      nowMs: AS_OF,
      vaultAddress: 'CVAULT',
      poolAddress: 'CPOOL',
      tokenAddress: 'CUSDC',
      strategyAddress: 'CSTRAT',
    })
    expect(rowById(view, 'utilization').value).toBe('50.00%')
    expect(rowById(view, 'pool-cash').value).toBe('$100.00')
    expect(rowById(view, 'gate-decision').value).toBe('Open')
    expect(view.reputation.label).toMatch(/not this testnet pool/i)
  })

  it('never throws: failed resolve and failed reads still yield an unavailable/testnet view', async () => {
    const view = await loadPoolSafety({
      resolveImpl: () => {
        throw new Error('no facts')
      },
      readContractImpl: async () => {
        throw new Error('rpc down')
      },
      nowMs: AS_OF,
    })
    expect(rowById(view, 'pool-cash').value).toBeNull()
    expect(rowById(view, 'gate-decision').value).toBe(
      'Pool condition cannot be checked right now. Please try again shortly.'
    )
    expect(rowById(view, 'gate-decision').value).not.toMatch(/READ_FAILED/)
    for (const row of view.reputation.rows) expect(row.value).toBeNull()
  })
})

describe('initialPoolSafetyView (snapshot first paint)', () => {
  it('does no network I/O and does not show mainnet TVL as a testnet pool metric', () => {
    const view = initialPoolSafetyView()
    expect(view.poolLabel).toBe('Blend USDC (Stellar testnet)')
    expect(rowById(view, 'pool-cash').value).toBeNull()
    expect(rowById(view, 'utilization').value).toBeNull()
    expect(JSON.stringify(view)).not.toContain('$127.2M')
    expect(view.reputation.label).toMatch(/not this testnet pool/i)
  })
})
