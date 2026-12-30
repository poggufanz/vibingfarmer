import { typedNewsFromSearchData } from '../../src/strategy/newsSignal.js'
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
            title: 'secret headline USDC depeg',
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
it('G caches unavailable news for one hour and never leaks failures', async () => {
  const cache = memory(),
    fetchImpl = vi.fn(async () => {
      throw Error('Bearer private-token')
    })
  const read = (offset) => getTypedNews({ now: now + offset, apiKey, fetchImpl, cache })
  expect((await read(0)).news.status).toBe('unknown')
  await read(3599999)
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  expect(JSON.stringify([await read(3600000), cache.read()])).not.toMatch(/Bearer|private-token/)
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
  await vi.advanceTimersByTimeAsync(5200)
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
    (await getTypedNews({ now, cache, apiKey, fetchImpl: async () => reply(tavily) })).news.status
  ).toBe('known')
})
it('never serves stale known news after a failed refresh', async () => {
  const cache = memory()
  const fetchImpl = vi
    .fn()
    .mockResolvedValueOnce(reply(tavily))
    .mockResolvedValueOnce(new Response('private-token', { status: 500 }))
  await getTypedNews({ now, cache, apiKey, fetchImpl })
  expect((await getTypedNews({ now: now + 7200000, cache, apiKey, fetchImpl })).news.status).toBe(
    'unknown'
  )
  expect(cache.read().ttl).toBe(3600)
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

const tavily = {
  query: 'USDC',
  answer: null,
  results: [
    {
      title: 'Circle update',
      content: 'USDC on Stellar',
      url: 'https://example.org/item',
      score: 0.9,
      published_date: 'Mon, 01 Jun 2026 12:00:00 GMT',
    },
  ],
}
it('bypasses the old cache namespaces and stores only relevant typed news in news-v3', async () => {
  const legacy = {
    news: typedNewsFromSearchData({ results: [{ title: 'Other stablecoin depegged' }] }, { now }),
    fetchedAt: now,
    ttl: 7200,
  }
  const fetchImpl = vi.fn(async () =>
    reply({
      results: [
        { title: 'Drift hacked PRIVATE_TITLE' },
        {
          title: 'Stellar update',
          content: 'PRIVATE_BODY',
          url: 'https://example.org/PRIVATE_URL',
        },
      ],
    })
  )
  const current = memory()
  const cache = {
    match: vi.fn(async (key) =>
      key.url.endsWith('/news-v3') ? current.match(key) : reply(legacy)
    ),
    put: current.put,
  }
  const read = () => getTypedNews({ now, apiKey, fetchImpl, cache })
  const out = await read()
  expect(out.news).toMatchObject({ status: 'known', turbulence: 'calm', sources: [] })
  expect(await read()).toEqual(out)
  expect(fetchImpl).toHaveBeenCalledOnce()
  expect(cache.match.mock.calls.map(([key]) => new URL(key.url).pathname)).toEqual([
    '/__shadow/v1/news-v3',
    '/__shadow/v1/news-v3',
  ])
  expect(cache.put.mock.calls[0][0].url).toMatch(/\/news-v3$/)
  expect(JSON.stringify([out, current.read()])).not.toContain('PRIVATE_')
})
it('caches no relevant evidence as unknown for one hour and rejects forged reason codes', async () => {
  const cache = memory()
  const fetchImpl = vi.fn(async () => reply({ results: [{ title: 'Drift hacked' }] }))
  const read = (offset = 0) => getTypedNews({ now: now + offset, apiKey, fetchImpl, cache })
  const cold = await read()
  expect(cold.news).toMatchObject({
    status: 'unknown',
    reasonCode: 'no-relevant-news',
    signals: ['news-unavailable'],
  })
  expect(cache.read().ttl).toBe(3600)
  expect(await read(3599999)).toEqual(cold)
  expect(fetchImpl).toHaveBeenCalledOnce()
  cache.read().news.reasonCode = 'PRIVATE_BODY'
  expect(await read()).toEqual(cold)
  expect(fetchImpl).toHaveBeenCalledTimes(2)
  await read(3600000)
  expect(fetchImpl).toHaveBeenCalledTimes(3)
})
it('posts a neutral weekly news search', async () => {
  const fetchImpl = vi.fn(async () => reply(tavily))
  await getTypedNews({ now, apiKey, fetchImpl })
  const [url, init] = fetchImpl.mock.calls[0]
  expect(url).toBe('https://api.tavily.com/search')
  expect(init).toMatchObject({
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
  })
  const body = JSON.parse(init.body)
  const { query } = body
  for (const word of ['USDC', 'Circle', 'Stellar', 'Blend']) expect(query).toContain(word)
  expect(typedNewsFromSearchData({ results: [{ title: query }] })).toMatchObject({
    riskType: 'none',
    severity: 'none',
    signals: [],
  })
  expect(body).toEqual({
    query,
    time_range: 'week',
    filter_by_published_date: true,
    topic: 'news',
    search_depth: 'basic',
    max_results: 5,
  })
})
it.each([[], [null, { title: ' ', content: 3 }], undefined])(
  'requires usable search results despite an answer (%j)',
  async (results) => {
    const cache = memory()
    const out = await getTypedNews({
      now,
      apiKey,
      cache,
      fetchImpl: async () => reply({ results, answer: 'private-token depeg' }),
    })
    expect(out.news.status).toBe('unknown')
    expect(cache.read().ttl).toBe(3600)
  }
)
it('aborts stalled Tavily at five seconds independently of price timeouts', async () => {
  vi.useFakeTimers()
  const fetchImpl = vi.fn(hang)
  const pending = getTypedNews({ now, apiKey, fetchImpl })
  const price = getReferencePrice({ now, fetchImpl })
  await vi.advanceTimersByTimeAsync(1199)
  expect(fetchImpl.mock.calls.every(([, init]) => !init.signal.aborted)).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  expect((await price).value).toBeNull()
  await vi.advanceTimersByTimeAsync(3799)
  const signal = fetchImpl.mock.calls.find(([url]) => url.includes('tavily'))[1].signal
  expect(signal.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(signal.aborted).toBe(true)
  expect((await pending).news.status).toBe('unknown')
})
it('coalesces before delayed cache misses across wrappers and retries after failure TTL', async () => {
  vi.useFakeTimers()
  const cache = memory()
  const fetchImpl = vi.fn(async () => reply(tavily)).mockRejectedValueOnce(Error('offline'))
  const read = (offset, delay) =>
    getTypedNews({
      now: now + offset,
      apiKey,
      fetchImpl,
      cache: {
        ...cache,
        match: async (key) => {
          const hit = await cache.match(key)
          await new Promise((resolve) => setTimeout(resolve, delay))
          return hit
        },
      },
    })
  const ticks = Promise.all([read(0, 40), read(1, 5)])
  await vi.advanceTimersByTimeAsync(50)
  expect((await ticks).map((r) => r.news.status)).toEqual(['unknown', 'unknown'])
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  const retry = read(3600000, 0)
  await vi.advanceTimersByTimeAsync(1)
  expect((await retry).news.status).toBe('known')
  expect(fetchImpl).toHaveBeenCalledTimes(2)
})
it('isolates origins, ignores follower cancellation and releases aborted leaders', async () => {
  const leader = new AbortController(),
    follower = new AbortController()
  const fetchImpl = vi.fn(async () => reply(tavily)).mockImplementationOnce(hang)
  const read = (signal, origin) => getTypedNews({ now, apiKey, fetchImpl, signal, origin })
  const first = read(leader.signal)
  await Promise.resolve()
  const second = read(follower.signal)
  await Promise.resolve()
  follower.abort()
  expect((await second).news.status).toBe('unknown')
  expect((await read(undefined, 'https://other.invalid')).news.status).toBe('known')
  leader.abort()
  expect((await first).news.status).toBe('unknown')
  expect((await read()).news.status).toBe('known')
  expect(fetchImpl).toHaveBeenCalledTimes(3)
})

it('serves simultaneous warm ticks from independent cache reads', async () => {
  const cache = memory()
  const fetchImpl = vi.fn(async () => reply(tavily))
  const read = () => getTypedNews({ now, apiKey, fetchImpl, cache: { ...cache } })
  const warm = await read()
  expect(warm.news.status).toBe('known')
  expect(await Promise.all([read(), read()])).toEqual([warm, warm])
  expect(fetchImpl).toHaveBeenCalledOnce()
  expect(cache.match).toHaveBeenCalledTimes(3)
})
