import { afterEach, describe, expect, it, vi } from 'vitest'
import { Account, Address, Keypair, nativeToScVal, rpc } from '@stellar/stellar-sdk'
import { readPoolObservation } from '../src/chain.js'

const POOL = 'CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF'
const VAULT = 'CDWHNHIHOGBPXAK23NCU37BCXRRHCNNCEG6IPE4Q7FXBYLTJ7UYYKM77'
const USDC = 'CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU'
const KEEPER_SECRET = Keypair.random().secret()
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

function rpcEnv(overrides = {}) {
  return {
    ...ENV,
    SOROBAN_RPC_URL: 'https://127.0.0.1:1',
    STELLAR_KEEPER_SECRET: KEEPER_SECRET,
    NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
    ...overrides,
  }
}

function installRpcSpies(responder, ledgerResponder = async () => ({ sequence: 12345 })) {
  const getAccount = vi
    .spyOn(rpc.Server.prototype, 'getAccount')
    .mockImplementation(async (id) => new Account(id, '1'))
  const simulate = vi
    .spyOn(rpc.Server.prototype, 'simulateTransaction')
    .mockImplementation(async (tx) => {
      const inv = tx.operations[0].func.invokeContract()
      const contract = Address.fromScAddress(inv.contractAddress()).toString()
      const method = inv.functionName().toString()
      return responder(contract, method)
    })
  const ledger = vi
    .spyOn(rpc.Server.prototype, 'getLatestLedger')
    .mockImplementation(ledgerResponder)
  const prepare = vi
    .spyOn(rpc.Server.prototype, 'prepareTransaction')
    .mockImplementation(async () => {
      throw new Error('must not prepare a transaction')
    })
  const send = vi
    .spyOn(rpc.Server.prototype, 'sendTransaction')
    .mockImplementation(async () => {
      throw new Error('must not send')
    })
  return { getAccount, simulate, ledger, prepare, send }
}

function zeroRpcResponder(contract, method) {
  if (contract === POOL && method === 'get_reserve') {
    return {
      result: {
        retval: nativeToScVal({
          data: {
            b_supply: 1000n,
            b_rate: 1000000000000n,
            d_supply: 500n,
            d_rate: 1000000000000n,
          },
        }),
      },
    }
  }
  if (
    (contract === USDC && method === 'balance') ||
    (contract === VAULT && method === 'price_per_share')
  ) {
    return { result: { retval: nativeToScVal(0n, { type: 'i128' }) } }
  }
  throw new Error(`unexpected call ${contract}.${method}`)
}

describe('readPoolObservation — RPC mocked below simCall and default ledger path', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('decodes a real zero ScVal through getAccount/TransactionBuilder/simulateTransaction and getLatestLedger', async () => {
    const spies = installRpcSpies(zeroRpcResponder)
    const obs = await readPoolObservation(rpcEnv(), POOL)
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
    expect(spies.getAccount).toHaveBeenCalledTimes(1)
    expect(spies.simulate).toHaveBeenCalledTimes(3)
    expect(spies.ledger).toHaveBeenCalledTimes(1)
    expect(spies.prepare).not.toHaveBeenCalled()
    expect(spies.send).not.toHaveBeenCalled()
  })

  it('keeps missing retval, simulation errors, malformed reserve, and null PPS/ledger honest', async () => {
    let spies = installRpcSpies(
      () => ({ result: {} }),
      async () => ({ sequence: null })
    )
    let obs = await readPoolObservation(rpcEnv(), POOL)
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
    expect(spies.prepare).not.toHaveBeenCalled()
    expect(spies.send).not.toHaveBeenCalled()
    vi.restoreAllMocks()

    spies = installRpcSpies(() => ({ error: 'simulation failed' }))
    obs = await readPoolObservation(rpcEnv(), POOL)
    expect(obs).toMatchObject({
      utilizationBps: null,
      utilizationReason: 'utilization-unavailable',
      freeBalanceUnits: null,
      freeBalanceReason: 'free-balance-unavailable',
      ppsUnits: null,
      ppsReason: 'pps-unavailable',
      ledgerSeq: 12345,
      ledgerReason: null,
    })
    expect(spies.prepare).not.toHaveBeenCalled()
    expect(spies.send).not.toHaveBeenCalled()
    vi.restoreAllMocks()

    spies = installRpcSpies(
      (contract, method) => {
        if (contract === POOL && method === 'get_reserve') {
          return { result: { retval: nativeToScVal('not-a-reserve') } }
        }
        if (contract === USDC && method === 'balance') {
          return { result: { retval: nativeToScVal(0n, { type: 'i128' }) } }
        }
        if (contract === VAULT && method === 'price_per_share') {
          return { result: {} }
        }
        throw new Error(`unexpected call ${contract}.${method}`)
      },
      async () => ({ sequence: null })
    )
    obs = await readPoolObservation(rpcEnv(), POOL)
    expect(obs).toMatchObject({
      utilizationBps: null,
      utilizationReason: 'utilization-unavailable',
      freeBalanceUnits: '0',
      freeBalanceDecimals: 8,
      freeBalanceReason: null,
      ppsUnits: null,
      ppsDecimals: 6,
      ppsReason: 'pps-unavailable',
      ledgerSeq: null,
      ledgerReason: 'ledger-unavailable',
    })
    expect(spies.prepare).not.toHaveBeenCalled()
    expect(spies.send).not.toHaveBeenCalled()
  })

  it('accepts only explicit digit strings or safe integers 0..18 and falls back to 7', async () => {
    const spies = installRpcSpies(zeroRpcResponder)
    for (const invalid of [
      '',
      '   ',
      ' 7 ',
      null,
      false,
      true,
      undefined,
      -1,
      19,
      1.5,
      '19',
      '1.5',
      'abc',
      '7px',
    ]) {
      const obs = await readPoolObservation(
        rpcEnv({ USDC_DECIMALS: invalid, VAULT_DECIMALS: invalid }),
        POOL
      )
      expect(obs.freeBalanceDecimals, String(invalid)).toBe(7)
      expect(obs.ppsDecimals, String(invalid)).toBe(7)
      expect(obs.freeBalanceUnits, String(invalid)).toBe('0')
      expect(obs.ppsUnits, String(invalid)).toBe('0')
    }
    for (const [raw, expected] of [
      ['0', 0],
      [0, 0],
      ['18', 18],
      [18, 18],
    ]) {
      const obs = await readPoolObservation(
        rpcEnv({ USDC_DECIMALS: raw, VAULT_DECIMALS: raw }),
        POOL
      )
      expect(obs.freeBalanceDecimals, String(raw)).toBe(expected)
      expect(obs.ppsDecimals, String(raw)).toBe(expected)
    }
    expect(spies.prepare).not.toHaveBeenCalled()
    expect(spies.send).not.toHaveBeenCalled()
  })
})
