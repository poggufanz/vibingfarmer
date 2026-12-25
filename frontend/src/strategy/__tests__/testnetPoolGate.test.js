import { describe, it, expect, vi } from 'vitest'
import {
  POOL_UTILIZATION_LIMIT_BPS,
  TESTNET_POOL_CODES,
  TESTNET_POOL_MESSAGES,
  readTestnetPoolState,
  evaluateTestnetPool,
} from '../testnetPoolGate.js'

const NOW = 1_900_000_000_000
const ADMIN = 'GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56'
const ADDRESSES = {
  vaultAddress: 'CVAULT',
  poolAddress: 'CPOOL',
  tokenAddress: 'CUSDC',
  strategyAddress: 'CSTRAT',
  horizonUrl: 'https://horizon.test',
}

const reserve = (dSupply = 5_000_000_000n) => ({
  config: { enabled: true, index: 3 },
  data: {
    b_supply: '10000000000',
    b_rate: '1000000000000',
    d_supply: dSupply.toString(),
    d_rate: '1000000000000',
  },
})

function makeReadContract(overrides = {}) {
  const values = {
    paused: false,
    lifeboat_state: { derisked: false, mandate_expiry: 0n, authority: null },
    get_config: { status: 0, bstop_rate: 0n, max_positions: 8 },
    get_reserve: reserve(),
    get_admin: ADMIN,
    ...overrides,
  }
  return vi.fn(async ({ contract, method }) => {
    if (method === 'balance') {
      if (contract === ADDRESSES.tokenAddress) return 10_0000000n
      if (contract === ADDRESSES.strategyAddress) return 9_0000000n
    }
    const value = values[method]
    if (value instanceof Error) throw value
    return value
  })
}

function makeFetch(overrides = {}) {
  const account = {
    account_id: ADMIN,
    thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
    signers: [{ key: ADMIN, weight: 1, type: 'ed25519_public_key' }],
    ...overrides,
  }
  return vi.fn(async () => ({ ok: true, status: 200, json: async () => account }))
}

async function readWith(readContract = makeReadContract(), nowMs = NOW) {
  return readTestnetPoolState({
    readContract,
    nowMs,
    fetchImpl: makeFetch(),
    ...ADDRESSES,
  })
}

const stateResult = (over = {}) => ({
  ok: true,
  readAt: NOW,
  state: {
    vaultPaused: false,
    lifeboatDerisked: false,
    poolStatus: 0,
    usdcEnabled: true,
    utilizationBps: 5000,
    poolCash: 1000n,
    strategyBalance: 900n,
    poolAdmin: ADMIN,
    adminKeyType: 'single_key',
    ...over,
  },
})

describe('shared 85% utilization limit', () => {
  it('is 8500 bps and reused in the POOL_FULL message', () => {
    expect(POOL_UTILIZATION_LIMIT_BPS).toBe(8500)
    expect(TESTNET_POOL_MESSAGES.POOL_FULL).toContain('85%')
  })
})

describe('readTestnetPoolState', () => {
  it('reads all required chain state without cache and preserves BigInt token amounts', async () => {
    const readContract = makeReadContract()
    const result = await readWith(readContract)
    expect(result.ok).toBe(true)
    expect(result.readAt).toBe(NOW)
    expect(result.state).toEqual({
      vaultPaused: false,
      lifeboatDerisked: false,
      poolStatus: 0,
      usdcEnabled: true,
      utilizationBps: 5000,
      poolCash: 10_0000000n,
      strategyBalance: 9_0000000n,
      poolAdmin: ADMIN,
      adminKeyType: 'single_key',
    })
    expect(readContract).toHaveBeenCalledTimes(7)
    const methods = readContract.mock.calls.map(([arg]) => arg.method)
    expect(methods).toEqual(
      expect.arrayContaining([
        'paused',
        'lifeboat_state',
        'get_config',
        'get_reserve',
        'balance',
        'get_admin',
      ])
    )
    expect(methods.filter((m) => m === 'balance')).toHaveLength(2)
  })

  it('does not cache: a second call re-reads the network and reflects the new condition', async () => {
    const first = await readWith(makeReadContract(), NOW)
    const second = await readWith(
      makeReadContract({ get_reserve: reserve(8_500_000_000n) }),
      NOW + 365 * 86_400_000
    )
    expect(evaluateTestnetPool(first).code).toBe('OK')
    expect(evaluateTestnetPool(second)).toMatchObject({
      eligible: false,
      code: 'POOL_FULL',
      readAt: NOW + 365 * 86_400_000,
    })
  })

  it.each([
    ['paused throws', { paused: new Error('rpc down') }],
    ['paused malformed', { paused: 'false' }],
    ['lifeboat throws', { lifeboat_state: new Error('rpc down') }],
    ['lifeboat malformed', { lifeboat_state: { derisked: 'no' } }],
    ['config throws', { get_config: new Error('rpc down') }],
    ['config status malformed', { get_config: { status: '0' } }],
    ['reserve throws', { get_reserve: new Error('rpc down') }],
    ['reserve enabled malformed', { get_reserve: { config: { enabled: 'yes' } } }],
    [
      'reserve zero supply',
      {
        get_reserve: {
          config: { enabled: true },
          data: {
            b_supply: '0',
            b_rate: '1000000000000',
            d_supply: '0',
            d_rate: '1000000000000',
          },
        },
      },
    ],
    ['admin throws', { get_admin: new Error('rpc down') }],
    ['admin malformed', { get_admin: null }],
  ])('%s -> ok false with missing fields and READ_FAILED', async (_label, overrides) => {
    const result = await readWith(makeReadContract(overrides))
    expect(result.ok).toBe(false)
    expect(Array.isArray(result.missing)).toBe(true)
    expect(result.missing.length).toBeGreaterThan(0)
    expect(result.readAt).toBe(NOW)
    expect(evaluateTestnetPool(result)).toEqual({
      eligible: false,
      code: TESTNET_POOL_CODES.READ_FAILED,
      message: TESTNET_POOL_MESSAGES.READ_FAILED,
      readAt: NOW,
    })
    expect(evaluateTestnetPool(result).message).toBe(
      'Pool condition cannot be checked right now. Please try again shortly.'
    )
  })

  it.each([
    ['pool cash non-BigInt', ADDRESSES.tokenAddress, 1000],
    ['pool cash negative', ADDRESSES.tokenAddress, -1n],
    ['strategy balance non-BigInt', ADDRESSES.strategyAddress, '900'],
    ['strategy balance negative', ADDRESSES.strategyAddress, -1n],
  ])('malformed token balance (%s) -> READ_FAILED', async (_label, contract, badBalance) => {
    const base = makeReadContract()
    const readContract = vi.fn(async (arg) => {
      if (arg.method === 'balance' && arg.contract === contract) return badBalance
      return base(arg)
    })
    const result = await readWith(readContract)
    expect(result.ok).toBe(false)
    expect(evaluateTestnetPool(result).code).toBe('READ_FAILED')
  })

  it('Horizon failure gives admin unknown and does not reject solely for unknown admin', async () => {
    const readContract = makeReadContract()
    const fetchImpl = vi.fn(async () => {
      throw new Error('horizon down')
    })
    const result = await readTestnetPoolState({
      readContract,
      nowMs: NOW,
      fetchImpl,
      ...ADDRESSES,
    })
    expect(result.ok).toBe(true)
    expect(result.state.adminKeyType).toBe('unknown')
    expect(evaluateTestnetPool(result)).toMatchObject({ eligible: true, code: 'OK' })
  })
})

describe('evaluateTestnetPool — pure rule table', () => {
  it('rejects malformed or failed read results as READ_FAILED', () => {
    for (const input of [
      null,
      undefined,
      { ok: false, missing: ['paused'], readAt: NOW },
      { ok: true, state: null, readAt: NOW },
      { ok: true, state: {}, readAt: NOW },
      stateResult({ poolCash: 1 }),
      stateResult({ utilizationBps: NaN }),
    ]) {
      expect(evaluateTestnetPool(input)).toEqual({
        eligible: false,
        code: 'READ_FAILED',
        message: 'Pool condition cannot be checked right now. Please try again shortly.',
        readAt: input?.readAt ?? null,
      })
    }
  })

  it('vault paused -> VAULT_STOPPED with exact message', () => {
    expect(evaluateTestnetPool(stateResult({ vaultPaused: true }))).toEqual({
      eligible: false,
      code: 'VAULT_STOPPED',
      message: 'Deposits are temporarily paused.',
      readAt: NOW,
    })
  })

  it('vault lifeboat derisked -> VAULT_STOPPED with exact message', () => {
    expect(evaluateTestnetPool(stateResult({ lifeboatDerisked: true }))).toEqual({
      eligible: false,
      code: 'VAULT_STOPPED',
      message: 'Deposits are temporarily paused.',
      readAt: NOW,
    })
  })

  it('pool status other than 0 or 1 -> POOL_INACTIVE', () => {
    for (const poolStatus of [2, -1, 3]) {
      expect(evaluateTestnetPool(stateResult({ poolStatus }))).toEqual({
        eligible: false,
        code: 'POOL_INACTIVE',
        message: 'The pool is not accepting deposits safely right now.',
        readAt: NOW,
      })
    }
  })

  it('pool status 1 and 0 are both accepted when everything else passes', () => {
    for (const poolStatus of [0, 1]) {
      expect(evaluateTestnetPool(stateResult({ poolStatus }))).toMatchObject({
        eligible: true,
        code: 'OK',
        message: '',
      })
    }
  })

  it('USDC reserve disabled -> POOL_INACTIVE with exact message', () => {
    expect(evaluateTestnetPool(stateResult({ usdcEnabled: false }))).toEqual({
      eligible: false,
      code: 'POOL_INACTIVE',
      message: 'The pool is not accepting deposits safely right now.',
      readAt: NOW,
    })
  })

  it('utilization 84.99% is allowed and exactly 85% is POOL_FULL', () => {
    expect(evaluateTestnetPool(stateResult({ utilizationBps: 8499 }))).toEqual({
      eligible: true,
      code: 'OK',
      message: '',
      readAt: NOW,
    })
    expect(evaluateTestnetPool(stateResult({ utilizationBps: 8500 }))).toEqual({
      eligible: false,
      code: 'POOL_FULL',
      message:
        'The pool is too full and withdrawals may be delayed. Deposits reopen when utilization falls below 85%.',
      readAt: NOW,
    })
    expect(evaluateTestnetPool(stateResult({ utilizationBps: 9000 })).code).toBe('POOL_FULL')
  })

  it('computes utilization from get_reserve and applies the 8499/8500 boundary', async () => {
    const allowed = await readWith(makeReadContract({ get_reserve: reserve(8_499_000_000n) }))
    const full = await readWith(makeReadContract({ get_reserve: reserve(8_500_000_000n) }))
    expect(allowed.state.utilizationBps).toBe(8499)
    expect(evaluateTestnetPool(allowed).code).toBe('OK')
    expect(full.state.utilizationBps).toBe(8500)
    expect(evaluateTestnetPool(full).code).toBe('POOL_FULL')
  })

  it('pool cash smaller than strategy balance -> EXIT_NOT_COVERED; equal is covered', () => {
    expect(evaluateTestnetPool(stateResult({ poolCash: 899n, strategyBalance: 900n }))).toEqual({
      eligible: false,
      code: 'EXIT_NOT_COVERED',
      message: 'The pool cash cannot cover the vault position for withdrawal.',
      readAt: NOW,
    })
    expect(evaluateTestnetPool(stateResult({ poolCash: 900n, strategyBalance: 900n }))).toEqual({
      eligible: true,
      code: 'OK',
      message: '',
      readAt: NOW,
    })
    expect(
      evaluateTestnetPool(stateResult({ poolCash: 901n, strategyBalance: 900n })).eligible
    ).toBe(true)
  })

  it('otherwise allowed -> OK with empty message', () => {
    expect(evaluateTestnetPool(stateResult())).toEqual({
      eligible: true,
      code: 'OK',
      message: '',
      readAt: NOW,
    })
  })

  it('rule priority: stopped beats inactive/full/shortfall; inactive beats full; full beats shortfall', () => {
    expect(
      evaluateTestnetPool(
        stateResult({
          vaultPaused: true,
          poolStatus: 2,
          utilizationBps: 9500,
          poolCash: 1n,
          strategyBalance: 900n,
        })
      ).code
    ).toBe('VAULT_STOPPED')
    expect(
      evaluateTestnetPool(
        stateResult({ poolStatus: 2, utilizationBps: 9500, poolCash: 1n, strategyBalance: 900n })
      ).code
    ).toBe('POOL_INACTIVE')
    expect(
      evaluateTestnetPool(
        stateResult({ utilizationBps: 9500, poolCash: 1n, strategyBalance: 900n })
      ).code
    ).toBe('POOL_FULL')
  })

  it('advancing the system clock one year keeps the result for the same pool data', async () => {
    const readContract = makeReadContract()
    const baseline = await readWith(readContract, NOW)
    const advanced = await readWith(makeReadContract(), NOW + 365 * 86_400_000)
    expect(evaluateTestnetPool(advanced).eligible).toBe(evaluateTestnetPool(baseline).eligible)
    expect(evaluateTestnetPool(advanced).code).toBe(evaluateTestnetPool(baseline).code)
    expect(evaluateTestnetPool(advanced).message).toBe(evaluateTestnetPool(baseline).message)
    expect(advanced.readAt).toBe(NOW + 365 * 86_400_000)
  })
})
