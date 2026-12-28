import { describe, expect, it, vi } from 'vitest'
import { readPoolObservation } from '../src/chain.js'

const POOL = 'CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF'
const VAULT = 'CDWHNHIHOGBPXAK23NCU37BCXRRHCNNCEG6IPE4Q7FXBYLTJ7UYYKM77'
const USDC = 'CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU'
const ENV = {
  NETWORK_ID: 'stellar-testnet',
  POOL_1: POOL,
  VAULT_ADDRESS: VAULT,
  USDC,
  USDC_DECIMALS: '8',
  VAULT_DECIMALS: '6',
}

const reserve = (over = {}) => ({
  data: {
    b_supply: '1000',
    b_rate: '1000000000000',
    d_supply: '500',
    d_rate: '1000000000000',
    ...over,
  },
})

function fakeServer() {
  return {
    getLatestLedger: vi.fn(async () => ({ sequence: 12345 })),
    submitTransaction: vi.fn(async () => {
      throw new Error('must not submit')
    }),
    sendTransaction: vi.fn(async () => {
      throw new Error('must not send')
    }),
  }
}

describe('readPoolObservation (real reader with injected RPC seam)', () => {
  it('distinguishes a real zero balance/PPS and preserves decimals, utilization, ledger, and read-only behavior', async () => {
    const server = fakeServer()
    const simCall = vi.fn(async (contract, method) => {
      if (contract === POOL && method === 'get_reserve') return reserve()
      if (contract === USDC && method === 'balance') return 0n
      if (contract === VAULT && method === 'price_per_share') return 0n
      throw new Error(`unexpected call ${contract}.${method}`)
    })
    const obs = await readPoolObservation(ENV, POOL, {
      server,
      simSource: 'GKEEPER',
      simCall,
      getLatestLedger: () => server.getLatestLedger(),
    })
    expect(obs).toEqual({
      networkId: 'stellar-testnet',
      poolAddress: POOL,
      vaultAddress: VAULT,
      utilizationBps: 5000,
      utilizationReason: null,
      freeBalanceUnits: '0',
      freeBalanceDecimals: 8,
      freeBalanceReason: null,
      ppsUnits: '0',
      ppsDecimals: 6,
      ppsReason: null,
      ledgerSeq: 12345,
      ledgerReason: null,
    })
    expect(simCall).toHaveBeenCalledTimes(3)
    expect(server.submitTransaction).not.toHaveBeenCalled()
    expect(server.sendTransaction).not.toHaveBeenCalled()
  })

  it('keeps missing simulation results as null + reason instead of zero', async () => {
    const server = fakeServer()
    server.getLatestLedger.mockResolvedValue({ sequence: null })
    const obs = await readPoolObservation(ENV, POOL, {
      server,
      simSource: 'GKEEPER',
      simCall: vi.fn(async () => null),
      getLatestLedger: () => server.getLatestLedger(),
    })
    expect(obs).toMatchObject({
      utilizationBps: null,
      utilizationReason: 'utilization-unavailable',
      freeBalanceUnits: null,
      freeBalanceReason: 'free-balance-unavailable',
      ppsUnits: null,
      ppsReason: 'pps-unavailable',
      ledgerSeq: null,
      ledgerReason: 'ledger-unavailable',
    })
    expect(JSON.stringify(obs)).not.toContain('"0"')
  })

  it('keeps fields independent: zero PPS survives while missing balance and throwing reserve stay null', async () => {
    const server = fakeServer()
    const simCall = vi.fn(async (contract, method) => {
      if (contract === POOL) throw new Error('rpc fail')
      if (contract === USDC && method === 'balance') return null
      if (contract === VAULT && method === 'price_per_share') return '0'
      throw new Error('unexpected')
    })
    const obs = await readPoolObservation(
      { ...ENV, USDC_DECIMALS: 'bogus' },
      POOL,
      { server, simSource: 'GKEEPER', simCall, getLatestLedger: () => server.getLatestLedger() }
    )
    expect(obs).toMatchObject({
      utilizationBps: null,
      utilizationReason: 'utilization-unavailable',
      freeBalanceUnits: null,
      freeBalanceDecimals: 7,
      freeBalanceReason: 'free-balance-unavailable',
      ppsUnits: '0',
      ppsDecimals: 6,
      ppsReason: null,
      ledgerSeq: 12345,
      ledgerReason: null,
    })
  })

  it('treats negative/malformed raw units and zero-supply reserves with honest reasons', async () => {
    const server = fakeServer()
    const simCall = vi.fn(async (contract, method) => {
      if (contract === POOL) return reserve({ b_supply: '0' })
      if (contract === USDC) return -1n
      if (contract === VAULT) return 'not-an-integer'
      throw new Error('unexpected')
    })
    const obs = await readPoolObservation(ENV, POOL, {
      server,
      simSource: 'GKEEPER',
      simCall,
      getLatestLedger: () => server.getLatestLedger(),
    })
    expect(obs).toMatchObject({
      utilizationBps: null,
      utilizationReason: 'utilization-no-supply',
      freeBalanceUnits: null,
      ppsUnits: null,
      ledgerSeq: 12345,
    })
  })
})
