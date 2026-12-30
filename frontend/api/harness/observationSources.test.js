import { it, expect, vi } from 'vitest'
import { handleRunnerObservation } from './shadowHandler.js'
import { OBSERVATION_DEADLINE_MS as budget } from './observationSources.js'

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
      return Response.json({ results: [{ title: 'calm' }] })
    },
  })
  const before = JSON.stringify(result)
  expect(result.body.news.status).toBe('unknown')
  expect(background).toBeInstanceOf(Promise)
  await background
  expect(writes.some((entry) => entry.ttl === 7200)).toBe(true)
  expect(JSON.stringify(result)).toBe(before)
})
