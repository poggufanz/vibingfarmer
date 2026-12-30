import { getEventListeners } from 'node:events'
import { it, expect, vi } from 'vitest'
import { nativeToScVal, xdr } from '@stellar/stellar-sdk/base'
import {
  SOROBAN_ACTIVE_VAULT_ADDRESS as vault,
  SOROBAN_BLEND_POOL_ADDRESS as pool,
  SOROBAN_BLEND_USDC_ADDRESS as usdc,
} from '../../src/stellar/config.js'
import { readLivePool } from './observationChain.js'

import {
  oracle,
  huge,
  addr,
  int,
  map,
  reserve,
  price,
  createChainFixture,
} from './observationChain.fixture.js'
const now = 1800000000000
const rpcUrl = 'https://example.invalid/rpc'
function run(
  overrides = {},
  intercept,
  controller = new AbortController(),
  network = 'stellar-testnet'
) {
  const { calls, fetchImpl } = createChainFixture({ now, overrides, intercept })
  const promise = readLivePool({
    rpcUrl,
    network,
    pool,
    vault,
    fetchImpl,
    signal: controller.signal,
    now,
  })
  return { calls, promise, controller, fetchImpl }
}
it('simulates four parallel unsigned reads then two SEP-40 reads with exact arguments', async () => {
  const { calls, promise } = run({ lastprice: price(now) })
  expect(calls).toHaveLength(4)
  expect(await promise).toEqual({
    utilizationBps: 4999,
    freeBalanceUnits: String(huge),
    ppsUnits: String(huge + 1n),
    oracle: { price: String(huge), timestamp: now / 1000, decimals: 7 },
    oracleReason: null,
  })
  const call = (name, target, ...args) => [
    name,
    target,
    args.map((a) => a.toXDR('base64')),
    1,
    0,
    rpcUrl,
    'POST',
    '2.0',
    'simulateTransaction',
    expect.any(AbortSignal),
  ]
  expect(calls).toHaveLength(6)
  expect(calls).toEqual(
    expect.arrayContaining([
      call('get_reserve', pool, addr(usdc)),
      call('balance', usdc, addr(pool)),
      call('price_per_share', vault),
      call('get_config', pool),
      call('lastprice', oracle, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), addr(usdc)])),
      call('decimals', oracle),
    ])
  )
})
it.each([
  [-601, false],
  [-600, true],
  [60, true],
  [61, false],
])('checks oracle age %i', async (offset, valid) => {
  const result = await run({ lastprice: price(now, offset) }).promise
  expect(Boolean(result.oracle)).toBe(valid)
  expect(result.oracleReason).toBe(valid ? null : 'stale')
})
it.each([
  { lastprice: price(now, 0, 0n) },
  { lastprice: xdr.ScVal.scvVoid() },
  { decimals: nativeToScVal(256, { type: 'u32' }) },
  { decimals: int(7n) },
  { get_config: map({ oracle: xdr.ScVal.scvString(oracle) }) },
])('isolates invalid optional reads %#', async (bad) => {
  expect(await run({ ...bad, balance: int(-1n), price_per_share: int(0n) }).promise).toMatchObject({
    utilizationBps: 4999,
    freeBalanceUnits: null,
    ppsUnits: null,
    oracle: null,
    oracleReason: expect.any(String),
  })
})
it.each([
  [{ b_supply: int(0n) }, null],
  [{ d_supply: xdr.ScVal.scvVoid() }, null],
  [{ d_supply: int(-1n) }, null],
  [{ d_supply: int(0n) }, 0],
  [{ d_supply: int(huge * 2n) }, 10000],
  [{ d_supply: int(huge * 3n) }, null],
])('validates reserve %#', async (data, expected) => {
  expect((await run({ get_reserve: reserve(data) }).promise).utilizationBps).toBe(expected)
})
it('retries queue and temporary HTTP failures only once', async () => {
  const { calls, promise } = run({}, (name, id, index) => {
    if (name === 'balance') return new Response(null, { status: 503 })
    if (name === 'get_reserve' && index <= 4)
      return Response.json({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: 'preflight queue full' },
      })
    if (name === 'price_per_share')
      return Response.json({ jsonrpc: '2.0', id, result: { error: 'contract failed' } })
  })
  expect(await promise).toMatchObject({
    utilizationBps: 4999,
    freeBalanceUnits: null,
    ppsUnits: null,
  })
  expect(calls).toHaveLength(8)
})
it('rejects partial and malformed RPC replies without retries', async () => {
  const { calls, promise } = run({}, (name, id) =>
    Response.json({
      jsonrpc: '2.0',
      id,
      result: name === 'balance' ? {} : { results: [{ xdr: 'bad' }] },
    })
  )
  expect(await promise).toMatchObject({
    utilizationBps: null,
    oracle: null,
    freeBalanceUnits: null,
    ppsUnits: null,
  })
  expect(calls).toHaveLength(4)
})
it('aborts hanging fetch and body reads without retry', async () => {
  const hang = () => new Promise(() => {})
  const json = vi.fn(hang)
  const { calls, promise, controller } = run({}, (name) =>
    name === 'balance' ? hang() : { status: 200, ok: true, json }
  )
  await vi.waitFor(() => expect(json).toHaveBeenCalled())
  controller.abort()
  expect((await promise).utilizationBps).toBeNull()
  expect(calls).toHaveLength(4)
})
it('skips other networks', async () => {
  const { calls, promise } = run({}, null, undefined, 'stellar-mainnet')
  expect((await promise).utilizationBps).toBeNull()
  expect(calls).toHaveLength(0)
})
it('limits a hanging oracle independently of the handler deadline', async () => {
  vi.useFakeTimers()
  try {
    const { calls, promise, controller } = run({}, (name) =>
      name === 'lastprice' ? new Promise(() => {}) : undefined
    )
    await vi.runAllTimersAsync()
    expect(await promise).toMatchObject({ utilizationBps: 4999, oracle: null })
    expect(controller.signal.aborted).toBe(false)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    for (const call of calls) expect(getEventListeners(call.at(-1), 'abort')).toHaveLength(0)
    expect(calls.filter(([name]) => name === 'lastprice')).toHaveLength(2)
  } finally {
    vi.useRealTimers()
  }
})

it('does not retry permanent HTTP, invalid JSON or contract failures', async () => {
  const { calls, promise } = run({}, (name, id) => {
    if (name === 'balance') return new Response(null, { status: 403 })
    if (name === 'get_config') return new Response('{')
    if (name === 'price_per_share')
      return Response.json({ jsonrpc: '2.0', id, result: { error: 'HostError' } })
  })
  expect(await promise).toMatchObject({
    utilizationBps: 4999,
    oracle: null,
    ppsUnits: null,
    freeBalanceUnits: null,
  })
  expect(calls).toHaveLength(4)
})
it('retries a transport failure once and accepts zero balance and zero decimal places', async () => {
  let attempts = 0
  const { promise } = run(
    { balance: int(0n), decimals: nativeToScVal(0, { type: 'u32' }) },
    (name) => {
      if (name === 'balance' && ++attempts === 1) throw new TypeError('fetch failed')
    }
  )
  expect(await promise).toMatchObject({ freeBalanceUnits: '0', oracle: { decimals: 0 } })
  expect(attempts).toBe(2)
})
it('rejects a different reserve asset and config masquerading as utilization', async () => {
  const result = await run({
    get_reserve: map({ asset: addr(oracle), data: reserve().map()[1].val() }),
    get_config: map({ utilizationBps: int(42n) }),
  }).promise
  expect(result.utilizationBps).toBeNull()
})

it('uses manual redirects on every RPC request including retries', async () => {
  const { fetchImpl, promise } = run({}, (_, __, index) =>
    index === 1 ? new Response(null, { status: 503 }) : undefined
  )
  await promise
  expect(fetchImpl).toHaveBeenCalledTimes(7)
  for (const [url, init] of fetchImpl.mock.calls) {
    expect(url).toBe(rpcUrl)
    expect(init.redirect).toBe('manual')
  }
})

it.each([201, 206, 301, 302, 303, 307, 308])(
  'discards HTTP %i without following or retrying',
  async (status) => {
    const responses = []
    const { fetchImpl, promise } = run({}, () => {
      const response = new Response('unused', {
        status,
        headers: { Location: 'https://other.invalid/' },
      })
      responses.push(vi.spyOn(response.body, 'cancel'))
      return response
    })
    expect(await promise).toMatchObject({ utilizationBps: null, oracle: null })
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    for (const [url] of fetchImpl.mock.calls) expect(url).toBe(rpcUrl)
    for (const cancel of responses) expect(cancel).toHaveBeenCalledOnce()
  }
)
