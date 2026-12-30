import { it, expect, vi } from 'vitest'
import { handleRunnerObservation } from './shadowHandler.js'
import {
  createObservationDeadline,
  OBSERVATION_DEADLINE_MS as budget,
} from './observationSources.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const auth = { secret: 'test', providedSecret: 'test', tavilyApiKey: 'test-key' }
const live = {
  utilizationBps: 100,
  freeBalanceUnits: '123',
  ppsUnits: '1',
  oracle: null,
  oracleReason: 'unavailable',
}

it('shares one deadline across delayed store, pool, cache, fetch and parsing', async () => {
  const completed = []
  const aborted = []
  const settled = []
  const watch = (name, signal) => signal.addEventListener('abort', () => aborted.push(name))
  const started = Date.now()
  const row = {
    observed_at: new Date(started - 600000).toISOString(),
    utilization_bps: 9500,
    free_balance_units: '22',
  }
  let observed, shared
  const result = await handleRunnerObservation({
    ...auth,
    store: {
      async getLatestPoolSnapshots({ signal, observedAt }) {
        observed = Date.parse(observedAt)
        shared = signal
        watch('store', signal)
        await delay(350)
        return [row]
      },
    },
    async readPool({ signal }) {
      watch('pool', signal)
      await delay(budget + 150)
      settled.push('pool')
      return live
    },
    cache: {
      async match(key, { signal }) {
        watch('match', signal)
        await delay(75)
        return null
      },
      async put(key, response, { signal }) {
        watch('put', signal)
        await delay(budget)
        settled.push('put')
      },
    },
    async fetchImpl(url, { signal }) {
      const news = String(url).includes('tavily')
      expect(signal.aborted).toBe(false)
      completed.push(news ? 'news' : 'price')
      await delay(75)
      const data = news
        ? { results: [{ title: 'calm' }] }
        : {
            'usd-coin': { usd: 1 },
            error: [],
            result: { USDCUSD: { c: ['1'] } },
            data: { amount: '1', currency: 'USD', base: 'USDC' },
          }
      return new Response(
        new ReadableStream({
          async pull(controller) {
            await delay(75)
            completed.push('parse')
            controller.enqueue(new TextEncoder().encode(JSON.stringify(data)))
            controller.close()
          },
        })
      )
    },
  })
  const elapsed = Date.now() - started
  expect(observed).toBeGreaterThanOrEqual(started)
  expect(observed - started).toBeLessThan(50)
  expect(shared.aborted).toBe(true)
  expect(elapsed).toBeGreaterThanOrEqual(budget - 5)
  expect(elapsed).toBeLessThan(budget + 150)
  // Completed fetches release their abort listeners. Only outstanding work must abort.
  expect(completed.sort()).toEqual(
    ['news', 'price', 'price', 'price', 'parse', 'parse', 'parse', 'parse'].sort()
  )
  expect(aborted.sort()).toEqual(['store', 'pool', 'match', 'match', 'put', 'put'].sort())
  expect(result.body).toMatchObject({
    source: 'snapshot',
    observedAt: row.observed_at,
    evidenceAgeSeconds: 600 + Math.floor(budget / 1000),
    evidenceAvailable: true,
    utilizationBps: 9500,
    poolLiquidityUnits: 22,
    oracleDivergenceBps: null,
  })
  const before = JSON.stringify(result)
  expect(settled).toHaveLength(0)
  await delay(500)
  expect(settled).toHaveLength(3)
  expect(JSON.stringify(result)).toBe(before)
}, 12000)
it('does not wait for stalled news after the pool is ready', async () => {
  const aborted = []
  const fetchImpl = vi.fn(
    (url, { signal }) =>
      new Promise(() => {
        signal.addEventListener('abort', () => aborted.push(url))
      })
  )
  const started = Date.now()
  const { body } = await handleRunnerObservation({
    ...auth,
    store: { getLatestPoolSnapshots: async () => [] },
    readPool: async () => {
      await delay(20)
      return live
    },
    fetchImpl,
  })
  expect(Date.now() - started).toBeLessThan(500)
  expect(aborted).toHaveLength(4)
  expect(body.source).toBe('live')
  expect(body.news.status).toBe('unknown')
  expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('tavily'))).toBe(true)
})
it('lets Pages finish a bounded news refresh without changing the returned evidence', async () => {
  let background
  const writes = []
  const result = await handleRunnerObservation({
    ...auth,
    waitUntil: (task) => {
      background = task
    },
    store: { getLatestPoolSnapshots: async () => [] },
    readPool: async () => live,
    cache: { match: async () => null, put: async (key, res) => writes.push(await res.json()) },
    fetchImpl: async (url) => {
      if (!String(url).includes('tavily')) return Response.json({})
      await delay(60)
      return Response.json({ results: [{ title: 'Stellar markets calm' }] })
    },
  })
  const before = JSON.stringify(result)
  expect(result.body.news.status).toBe('unknown')
  expect(background).toBeInstanceOf(Promise)
  await background
  expect(writes.some((entry) => entry.ttl === 7200)).toBe(true)
  expect(JSON.stringify(result)).toBe(before)
})

const title = 'Stellar PRIVATE_SYNTHETIC_ARTICLE'
function newsTicks(reply = () => Response.json({ results: [{ title }] })) {
  const entries = new Map()
  const cache = {
    async match(request) {
      const entry = entries.get(request.url)
      return entry && Response.json(entry)
    },
    async put(request, response) {
      entries.set(request.url, await response.json())
    },
  }
  const tavily = vi.fn(async (signal) => {
    await delay(2000)
    if (signal.aborted) throw new Error('aborted')
    return reply()
  })
  function tick(deadline, poolMs = 0) {
    const tasks = []
    const result = handleRunnerObservation({
      ...auth,
      deadline,
      cache,
      waitUntil: (task) => tasks.push(task),
      store: { getLatestPoolSnapshots: async () => [] },
      readPool: async () => {
        if (poolMs) await delay(poolMs)
        return live
      },
      fetchImpl: async (url, { signal }) =>
        String(url).includes('tavily') ? tavily(signal) : Response.json({}),
    })
    return { result, tasks }
  }
  return { tick, tavily, entries }
}

it.each([0, 50])(
  'shares a two-second background news refresh across cold ticks %i ms apart',
  async (gap) => {
    vi.useFakeTimers()
    try {
      const { tick, tavily, entries } = newsTicks()
      const first = tick()
      if (gap) await vi.advanceTimersByTimeAsync(gap)
      const second = tick()
      await vi.advanceTimersByTimeAsync(0)
      const cold = await Promise.all([first.result, second.result])
      for (const result of cold)
        expect(result.body).toMatchObject({ source: 'live', news: { status: 'unknown' } })
      const before = JSON.stringify(cold)
      expect(first.tasks).toHaveLength(1)
      const finished = vi.fn()
      const background = Promise.all([...first.tasks, ...second.tasks]).then(finished)
      await vi.advanceTimersByTimeAsync(1999 - gap)
      expect(finished).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await background
      expect(tavily).toHaveBeenCalledOnce()
      expect([...entries.values()]).toContainEqual(
        expect.objectContaining({ ttl: 7200, news: expect.objectContaining({ status: 'known' }) })
      )
      // Both requests can finish cache reads before the simulated pool RPC.
      const warm = [tick(undefined, 10), tick(undefined, 10)]
      await vi.advanceTimersByTimeAsync(10)
      const results = await Promise.all(warm.map((request) => request.result))
      await Promise.all(warm.flatMap((request) => request.tasks))
      expect(results.map((result) => result.body.news.status)).toEqual(['known', 'known'])
      expect(tavily).toHaveBeenCalledOnce()
      expect(JSON.stringify(cold)).toBe(before)
      const exposed = JSON.stringify([results, cold, [...entries]])
      for (const value of [title, auth.tavilyApiKey]) expect(exposed).not.toContain(value)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  }
)

it.each([200, 503])(
  'caches unknown news after empty or failed search (%i) for one hour',
  async (status) => {
    vi.useFakeTimers()
    try {
      const { tick, tavily, entries } = newsTicks(() => Response.json({ results: [] }, { status }))
      const cold = tick()
      await vi.advanceTimersByTimeAsync(2000)
      await Promise.all(cold.tasks)
      expect([...entries.values()]).toContainEqual(
        expect.objectContaining({ ttl: 3600, news: expect.objectContaining({ status: 'unknown' }) })
      )
      await vi.advanceTimersByTimeAsync(3597999)
      const warm = tick()
      await vi.advanceTimersByTimeAsync(0)
      expect((await warm.result).body.news.status).toBe('unknown')
      expect(tavily).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      const expired = tick()
      await vi.advanceTimersByTimeAsync(2000)
      await Promise.all([...warm.tasks, ...expired.tasks])
      expect(tavily).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  }
)

it('limits background news to the remaining shared budget', async () => {
  vi.useFakeTimers()
  try {
    const { tick, tavily, entries } = newsTicks()
    const deadline = createObservationDeadline()
    await vi.advanceTimersByTimeAsync(budget - 500)
    const cold = tick(deadline)
    await vi.advanceTimersByTimeAsync(499)
    expect((await cold.result).body.news.status).toBe('unknown')
    expect(cold.tasks).toHaveLength(1)
    const signal = tavily.mock.calls[0][0]
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal.aborted).toBe(true)
    await Promise.all(cold.tasks)
    await vi.advanceTimersByTimeAsync(1500)
    expect(entries.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
