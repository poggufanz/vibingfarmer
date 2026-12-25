// frontend/src/vfapi/client.test.js
// TDD: RED → GREEN. Tests the vfapi thin client over real eligibilityGate.evaluate.
import { describe, it, expect, vi } from 'vitest'
import { eligibility, buildUnsignedTx } from '../client.js'
import { CAPTURED_AT } from '../../strategy/vaultFactsSnapshot.js'
import { STELLAR_NETWORK } from '../../stellar/config.js'

// nowMs derived from the snapshot capture date so the snapshot stays inside both
// MAX_FACT_AGE_MS and the clock-skew guard regardless of when CAPTURED_AT is bumped
// (same convention as vaultFacts.test.js; a fixed literal rots every recapture).
const NOW = CAPTURED_AT + 3 * 86_400_000

const ADMIN = 'GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56'
const OK_READ = {
  ok: true,
  readAt: NOW,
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
  },
}

// Known-rejected fixture: annualizedDistributed / protocolRevenue = 3.0 >= PONZI_RATIO_MAX (1.5)
// → yieldReality.verdict = 'ponzi' → eligible = false → allow = false.
// All required facts are present and fresh (asOf === nowMs, so age = 0 ≤ MAX_FACT_AGE_MS).
const PONZI_FIXTURE = {
  annualizedDistributed: { value: 3, asOf: 1_000_000, source: 'snapshot' },
  protocolRevenue: { value: 1, asOf: 1_000_000, source: 'snapshot' },
  audit: { value: 'audited', asOf: 1_000_000, source: 'snapshot' },
  ageDays: { value: 365, asOf: 1_000_000, source: 'snapshot' },
  tvl: { value: 1_000_000, asOf: 1_000_000, source: 'snapshot' },
  adminKey: { value: 'timelock_multisig', asOf: 1_000_000, source: 'snapshot' },
  // Lifeboat F8 facts — healthy values so this fixture's rejection stays attributable to the
  // ponzi ratio alone (the thing this test is actually asserting), not the new required facts.
  oracleType: { value: 'circuit_breaker', asOf: 1_000_000, source: 'snapshot' },
  collateralLiquidityDepthUsd: { value: 1_000_000, asOf: 1_000_000, source: 'snapshot' },
  poolClass: { value: 'curated', asOf: 1_000_000, source: 'snapshot' },
  supplierConcentrationPct: { value: 25, asOf: 1_000_000, source: 'snapshot' },
}

describe('vfapi thin client', () => {
  it('eligibility delegates to the F8 gate and returns a fail-closed verdict', async () => {
    const out = await eligibility({
      vault: 'CVAULT',
      amount: 100n,
      facts: PONZI_FIXTURE,
      nowMs: 1_000_000,
      network: 'mainnet',
    })
    expect(out).toHaveProperty('allow')
    expect(out).toHaveProperty('reasons')
    // Confirm the fixture is genuinely rejected (fail-closed)
    expect(out.allow).toBe(false)
    expect(out.reasons.length).toBeGreaterThan(0)
    expect(out.reasons[0]).toMatch(/exceeds the 1\.5 limit/i)
  })

  it('resolves snapshot facts from the protocol slug when facts are omitted', async () => {
    const out = await eligibility({
      vault: 'blend-usdc',
      amount: 100n,
      nowMs: NOW,
      network: 'mainnet',
    })
    expect(out.allow).toBe(true)
    expect(out.verdict.protocol).toBe('blend-usdc')
  })

  it('fails closed for an unknown protocol/address (no facts = no eligibility)', async () => {
    const out = await eligibility({
      vault: 'CUNKNOWNVAULTADDRESS',
      amount: 100n,
      nowMs: Date.parse('2026-07-01T00:00:00Z'),
      network: 'mainnet',
    })
    expect(out.allow).toBe(false)
    expect(out.reasons[0]).toMatch(/facts unavailable/)
  })

  it('defaults to STELLAR_NETWORK and uses the testnet gate when network is omitted', async () => {
    expect(STELLAR_NETWORK).toBe('testnet')
    const out = await eligibility({
      vault: 'blend-usdc',
      amount: 100n,
      testnetPoolRead: OK_READ,
      nowMs: NOW,
    })
    expect(out.allow).toBe(true)
    expect(out.verdict).toMatchObject({
      protocol: 'blend-usdc',
      eligible: true,
      code: 'OK',
      message: '',
      readAt: NOW,
    })
  })

  it('returns READ_FAILED when the default testnet path has no testnet pool read', async () => {
    const out = await eligibility({ vault: 'blend-usdc', amount: 100n })
    expect(out.allow).toBe(false)
    expect(out.verdict).toMatchObject({
      protocol: 'blend-usdc',
      eligible: false,
      code: 'READ_FAILED',
      message: 'Pool condition cannot be checked right now. Please try again shortly.',
    })
  })

  it('keeps explicit network mainnet on the old gate even with a testnetPoolRead', async () => {
    const fullRead = { ...OK_READ, state: { ...OK_READ.state, utilizationBps: 8500 } }
    const out = await eligibility({
      vault: 'blend-usdc',
      amount: 100n,
      network: 'mainnet',
      testnetPoolRead: fullRead,
      nowMs: NOW,
    })
    expect(out.allow).toBe(true)
    expect(out.verdict.eligible).toBe(true)
    expect(out.verdict.protocol).toBe('blend-usdc')
    expect(out.verdict.code).toBeUndefined()
  })

  it('buildUnsignedTx returns { xdr } and never a signature/secret', async () => {
    const assemble = vi.fn(async () => ({ xdr: 'AAAA...' }))
    const out = await buildUnsignedTx({ kind: 'deposit', params: { amount: 100n }, assemble })
    expect(out).toEqual({ xdr: 'AAAA...' })
    expect(JSON.stringify(out)).not.toMatch(/secret|seed|privateKey/i)
  })
})
