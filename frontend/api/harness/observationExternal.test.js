import { afterEach, expect, it, vi } from 'vitest'
import { computeDivergenceBps, getReferencePrice, getTypedNews } from './observationExternal.js'
const now = 1750000000000
const apiKey = 'private-token'
const oracle = { price: '10000000', decimals: 7, timestamp: now / 1000 }
const hang = () => new Promise(() => {})
const reply = (data) => Response.json(data)
function prices(a = 1, b = 1, c = 1) {
  return vi.fn(async (url) =>
    reply(
      url.includes('coingecko')
        ? { 'usd-coin': { usd: a } }
        : url.includes('kraken')
          ? { error: [], result: { USDCUSD: { c: [String(b), '2'] } } }
          : { data: { currency: 'USD', base: 'USDC', amount: String(c) } }
    )
  )
}
function memory() {
  let entry
  return {
    match: vi.fn(async () => entry && reply(entry)),
    put: vi.fn(async (_, r) => {
      entry = await r.json()
    }),
    read: () => entry,
  }
}
afterEach(() => vi.useRealTimers())
it('D/F rounds exact ratios upward even beside the exit boundary', () => {
  expect(computeDivergenceBps(oracle, 0.9997)).toBe(4)
  expect(computeDivergenceBps(oracle, 0.8)).toBe(2500)
  expect(computeDivergenceBps(oracle, 0.7)).toBe(4286)
  expect(computeDivergenceBps({ ...oracle, price: '1250000000000000001', decimals: 18 }, 1)).toBe(
    2501
  )
  expect(computeDivergenceBps({ ...oracle, price: '9997000' }, 1)).toBe(3)
  for (const bad of [
    null,
    { ...oracle, price: '-1' },
    { ...oracle, decimals: 1.5 },
    { ...oracle, timestamp: 0 },
  ])
    expect(computeDivergenceBps(bad, 1)).toBeNull()
  for (const bad of [0, NaN, Infinity, '1']) expect(computeDivergenceBps(oracle, bad)).toBeNull()
})
it.each([
  [0.5, 1, 1, null],
  [0.995, 1, 1.005, 1],
  [0.995, 1, 1.00501, null],
  [1, 1.002, 0, 1.001],
  [0, -1, 1, null],
  [1.002, 1, 1.001, 1.001],
])('E all samples %s %s %s', async (a, b, c, value) => {
  expect(await getReferencePrice({ now, fetchImpl: prices(a, b, c) })).toEqual({
    value,
    reason: value === null ? expect.any(String) : null,
  })
})
it('rejects API errors, different currencies and HTTP errors', async () => {
  const fetchImpl = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ 'usd-coin': { usd: 1 } }, { status: 503 }))
    .mockResolvedValueOnce(reply({ error: ['err'], result: { USDCUSD: { c: ['1'] } } }))
    .mockResolvedValueOnce(reply({ data: { currency: 'EUR', amount: '1' } }))
  expect((await getReferencePrice({ now, fetchImpl })).value).toBeNull()
})
it('price cache expires at 60 seconds and refuses malformed entries', async () => {
  const cache = memory(),
    fetchImpl = prices()
  const read = (offset = 0) => getReferencePrice({ now: now + offset, fetchImpl, cache })
  await read()
  expect((await read(59999)).value).toBe(1)
  expect(fetchImpl).toHaveBeenCalledTimes(3)
  for (const patch of [{ fetchedAt: now + 1 }, { ttl: 999 }, { value: '1' }]) {
    Object.assign(cache.read(), patch)
    await read()
  }
  await read(60000)
  expect(fetchImpl).toHaveBeenCalledTimes(15)
})
it('I caches only typed news for two hours and rejects poisoned records', async () => {
  const cache = memory(),
    fetchImpl = vi.fn(async () =>
      reply({
        results: [
          {
            title: 'secret headline depeg',
            content: 'secret body',
            url: 'https://example.org/private-token',
          },
        ],
      })
    )
  const read = (offset = 0) => getTypedNews({ now: now + offset, apiKey, fetchImpl, cache })
  const out = await read()
  expect(out.news.riskType).toBe('depeg')
  expect(await read(7199999)).toEqual(out)
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  expect(JSON.stringify([out, cache.read(), String(cache.put.mock.calls[0][0])])).not.toMatch(
    /secret|private-token|Bearer/
  )
  cache.read().news.signals = ['secret']
  expect(await read()).toEqual(out)
  cache.read().fetchedAt = now + 1
  await read()
  await read(7200000)
  expect(fetchImpl).toHaveBeenCalledTimes(4)
})
it('G caches unavailable news for ten minutes and never leaks failures', async () => {
  const cache = memory(),
    fetchImpl = vi.fn(async () => {
      throw Error('Bearer private-token')
    })
  const read = (offset) => getTypedNews({ now: now + offset, apiKey, fetchImpl, cache })
  expect((await read(0)).news.status).toBe('unknown')
  await read(599999)
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  expect(JSON.stringify([await read(600000), cache.read()])).not.toMatch(/Bearer|private-token/)
  expect(fetchImpl).toHaveBeenCalledTimes(2)
})
it('skips missing credentials and rejects empty or failed news', async () => {
  const fetchImpl = vi
    .fn()
    .mockResolvedValueOnce(reply({}))
    .mockResolvedValueOnce(Response.json({ answer: 'quiet' }, { status: 429 }))
  for (const key of ['', apiKey, apiKey])
    expect((await getTypedNews({ now, apiKey: key, fetchImpl })).news.status).toBe('unknown')
  expect(fetchImpl).toHaveBeenCalledTimes(2)
})
it('bounds cache, fetch and body stalls independently and launches sources together', async () => {
  vi.useFakeTimers()
  const cache = { match: hang, put: hang }
  const fetchImpl = prices().mockImplementationOnce(hang)
  const price = getReferencePrice({ now, fetchImpl, cache })
  const news = getTypedNews({
    now,
    apiKey,
    cache,
    fetchImpl: async () => ({ ok: true, status: 200, json: hang }),
  })
  await vi.advanceTimersByTimeAsync(200)
  expect(fetchImpl).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(1500)
  expect((await price).value).toBe(1)
  expect(fetchImpl.mock.calls[0][1].signal.aborted).toBe(true)
  expect((await news).news.status).toBe('unknown')
})
it('stops on global abort during body consumption or before dispatch', async () => {
  const controller = new AbortController()
  const signal = controller.signal
  const cancel = vi.fn()
  const fetchImpl = vi.fn(async () => ({
    ok: true,
    status: 200,
    body: { cancel },
    json: () => {
      controller.abort()
      return hang()
    },
  }))
  expect((await getTypedNews({ now, apiKey, signal, fetchImpl })).news.status).toBe('unknown')
  expect(cancel).toHaveBeenCalled()
  await getReferencePrice({ now, signal, fetchImpl })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('treats throwing cache operations as misses', async () => {
  const fail = () => {
    throw Error('private-token')
  }
  const cache = { match: fail, put: fail }
  expect(await getReferencePrice({ now, cache, fetchImpl: prices() })).toEqual({
    value: 1,
    reason: null,
  })
  expect(
    (await getTypedNews({ now, cache, apiKey, fetchImpl: async () => reply({ answer: 'quiet' }) }))
      .news.status
  ).toBe('known')
})
it('never serves stale known news after a failed refresh', async () => {
  const cache = memory()
  const fetchImpl = vi
    .fn()
    .mockResolvedValueOnce(reply({ answer: 'quiet' }))
    .mockResolvedValueOnce(new Response('private-token', { status: 500 }))
  await getTypedNews({ now, cache, apiKey, fetchImpl })
  expect((await getTypedNews({ now: now + 7200000, cache, apiKey, fetchImpl })).news.status).toBe(
    'unknown'
  )
  expect(cache.read().ttl).toBe(600)
  expect(cache.read().news.status).toBe('unknown')
})
it('cancels stalled price and cache readers even after the stream is locked', async () => {
  vi.useFakeTimers()
  const cancel = vi.fn()
  const stuck = async () => new Response(new ReadableStream({ cancel }))
  const fetchImpl = prices().mockImplementationOnce(stuck)
  const pending = getReferencePrice({ now, fetchImpl, cache: { match: stuck, put: hang } })
  await vi.advanceTimersByTimeAsync(1500)
  expect((await pending).value).toBe(1)
  expect(cancel).toHaveBeenCalledTimes(2)
})

it.each([
  ['0.99999999999999999', '0.99999999999999999', 2500],
  ['0.99999999999999999', '1', 2500],
  ['1', '1', 2499],
])('preserves the median of %s and %s fresh and cached', async (b, c, expected) => {
  const cache = memory()
  const fetchImpl = prices(1, b, c).mockRejectedValueOnce(Error('offline'))
  const read = () => getReferencePrice({ now, cache, fetchImpl, apiKey })
  const fresh = await read()
  const hit = await read()
  expect(fetchImpl).toHaveBeenCalledTimes(3)
  expect(JSON.stringify(cache.read())).not.toContain(apiKey)
  expect(
    [fresh, hit].map(({ value }) => computeDivergenceBps({ ...oracle, price: '12499000' }, value))
  ).toEqual([expected, expected])
})
it('allows exactly 100 bps and rejects any excess', async () => {
  const read = (c) => getReferencePrice({ now, fetchImpl: prices(1, '0.995', c) })
  expect(await read('1.005')).toEqual({ value: 1, reason: null })
  expect((await read('1.005000000000000001')).reason).toBe('reference-disagreement')
})
it('bounds provider and cached decimals before integer arithmetic', async () => {
  for (const decimal of ['1e999999999', '1.' + '0'.repeat(10000), '0', '-1']) {
    const cache = memory()
    await getReferencePrice({ now, cache, fetchImpl: prices() })
    cache.read().value = { decimal }
    expect(computeDivergenceBps(oracle, { decimal })).toBeNull()
    expect(
      (await getReferencePrice({ now, cache, fetchImpl: prices('1', decimal, 1) })).reason
    ).toBe('reference-unavailable')
  }
})
it.each([201, 302, 307])('uses manual redirects on Pages and rejects HTTP %i', async (status) => {
  const fetchImpl = vi.fn(async (url) =>
    Response.json(
      {
        ...(await (await prices()(url)).json()),
        answer: 'depeg',
      },
      { status, headers: { Location: 'https://third.invalid/' } }
    )
  )
  expect((await getReferencePrice({ now, fetchImpl })).reason).toBe('reference-unavailable')
  expect((await getTypedNews({ now, fetchImpl, apiKey })).news.status).toBe('unknown')
  expect(fetchImpl).toHaveBeenCalledTimes(4)
  for (const [url, init] of fetchImpl.mock.calls) {
    expect(init.redirect).toBe('manual')
    expect(url).not.toContain('third.invalid')
    if (!url.includes('tavily')) expect(init.headers?.Authorization).toBeUndefined()
  }
})

function rawPrices(usd, kraken = 1, coinbase = 1) {
  return prices(1, kraken, coinbase).mockImplementationOnce(
    async () => new Response(`{"usd-coin":{"usd":2,"usd":${usd}},"other":{"usd":3}}`)
  )
}

it.each([
  ['0.99999999999999999', 2500],
  ['9.9999999999999999E-1', 2500],
  ['1', 2499],
])('preserves raw CoinGecko %s with Kraken on cache miss and hit', async (usd, expected) => {
  const cache = memory()
  const fetchImpl = rawPrices(usd)
    .mockImplementationOnce(async () =>
      reply({ error: [], result: { USDCUSD: { c: ['1', '2'] } } })
    )
    .mockRejectedValueOnce(Error('offline'))
  for (const offset of [0, 1]) {
    const reference = await getReferencePrice({ now: now + offset, cache, fetchImpl })
    expect(computeDivergenceBps({ ...oracle, price: '12499000' }, reference.value)).toBe(expected)
  }
  expect(fetchImpl).toHaveBeenCalledTimes(3)
})

it.each([
  ['0.995', '1', '1.005', null],
  ['0.994999999999999999', '1', '1.005', 'reference-disagreement'],
  ['1.005000000000000001', '0.995', '1', 'reference-disagreement'],
  ['"1"', '0', '1', 'reference-unavailable'],
  ['1e999999999', '0', '1', 'reference-unavailable'],
  ['1.' + '0'.repeat(100), '0', '1', 'reference-unavailable'],
])('checks raw CoinGecko %s against both string feeds', async (usd, b, c, reason) => {
  expect((await getReferencePrice({ now, fetchImpl: rawPrices(usd, b, c) })).reason).toBe(reason)
})
