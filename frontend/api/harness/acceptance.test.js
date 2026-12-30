import { it, expect, vi } from 'vitest'
import { createShadowEngine } from '../../../runner/src/engine.mjs'
import { createShadowStore } from '../../../runner/src/store.mjs'
import { normalizeObservation } from '../../../runner/src/decision.mjs'
import { compilePlaybook } from '../../src/strategy/playbookCompiler.js'
import { DEFAULT_PLAYBOOK } from '../../src/strategy/playbookDefaults.js'
import { handleRunnerObservation } from './shadowHandler.js'

const secret = 'runner-test-bearer'
const apiKey = 'fake-tavily-key'
const raw = 'PRIVATE_NEWS_TEXT'
const now = Date.now()
const iso = (age) => new Date(now - age * 1000).toISOString()
const live = {
  utilizationBps: 5000,
  freeBalanceUnits: '500000000',
  ppsUnits: '10000000',
  oracle: { price: '10000000', decimals: 7, timestamp: Math.floor(now / 1000) },
  oracleReason: null,
}

async function observe({
  age = 1200,
  pool = live,
  prices = [1, 1, 1],
  failure = false,
  cache,
  ...overrides
} = {}) {
  const fetchImpl = vi.fn(async (url) => {
    const u = String(url)
    if (u.includes('tavily'))
      return Response.json(failure ? {} : { results: [{ title: raw, content: 'markets calm' }] }, {
        status: failure ? 503 : 200,
      })
    if (u.includes('coingecko')) return Response.json({ 'usd-coin': { usd: prices[0] } })
    if (u.includes('kraken'))
      return Response.json({ error: [], result: { USDCUSD: { c: [String(prices[1])] } } })
    if (u.includes('coinbase'))
      return Response.json({ data: { amount: String(prices[2]), base: 'USDC', currency: 'USD' } })
    throw Error('unexpected source')
  })
  const out = await handleRunnerObservation({
    secret,
    providedSecret: secret,
    tavilyApiKey: apiKey,
    now,
    cache,
    fetchImpl,
    store: {
      getLatestPoolSnapshots: async () => [
        {
          observed_at: iso(age),
          utilization_bps: 9500,
          free_balance_units: '22',
          pps_units: '10000000',
          pps_decimals: 7,
        },
      ],
    },
    readPool: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      if (!pool) throw Error('offline')
      return pool
    },
    ...overrides,
  })
  return out
}
async function decide(body, tickKind = 'exit') {
  expect(body).not.toHaveProperty('action')
  expect(body).not.toHaveProperty('status')
  const store = createShadowStore(':memory:')
  try {
    const compiled = await compilePlaybook(DEFAULT_PLAYBOOK)
    const subscription = {
      id: 'test',
      owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      mode: 'rules-only',
      status: 'active',
      playbook: compiled.playbook,
      playbook_digest: compiled.digest,
    }
    const { run } = await createShadowEngine({ store }).executeTick({
      subscription,
      tickKind,
      tickKey: tickKind + ':' + iso(0),
      rawObservation: normalizeObservation(body, now),
      nowMs: now,
    })
    return run
  } finally {
    store.close()
  }
}
it('A live pool supersedes old snapshot', async () => {
  const { body } = await observe({ pool: { ...live, utilizationBps: 9500 } })
  expect(body).toMatchObject({ source: 'live', observedAt: iso(0), ppsChangeBps: 0 })
  expect(body.evidenceAgeSeconds).toBeLessThanOrEqual(15)
  expect((await decide(body)).action).toBe('exit_all')
})
it('B snapshot retains its age and triggers exit', async () => {
  const { body } = await observe({ pool: null, age: 600 })
  expect(body).toMatchObject({
    source: 'snapshot',
    observedAt: iso(600),
    evidenceAgeSeconds: 600,
    oracleDivergenceBps: null,
  })
  expect((await decide(body)).action).toBe('exit_all')
})
it('C runner rejects stale evidence', async () => {
  const { body } = await observe({ pool: null })
  expect((await decide(body)).reason_code).toBe('evidence_stale')
})
it('D small divergence is readable', async () => {
  const { body } = await observe({ prices: [0.9997, 0.9997, 0.9997] })
  expect(body.oracleDivergenceBps).toBe(4)
  expect((await decide(body)).reason_code).not.toBe('exit_field_unreadable')
})
it.each([
  [0.5, 1, 1],
  [1, null, null],
])('E insufficient consensus %s', async (a, b, c) => {
  const { body } = await observe({ prices: [a, b, c] })
  expect(body.oracleDivergenceBps).toBeNull()
  expect((await decide(body)).action).not.toBe('exit_all')
})
it('F oracle threshold alone triggers exit', async () => {
  const { body } = await observe({ prices: [0.8, 0.8, 0.8] })
  expect(body.oracleDivergenceBps).toBe(2500)
  expect((await decide(body)).action).toBe('exit_all')
})
it('G typed news gates entry independently of pool', async () => {
  const good = await observe()
  expect((await decide(good.body, 'entry')).status).toBe('SHADOW_RECORDED')
  const bad = await observe({ failure: true })
  expect(bad.body.source).toBe('live')
  expect(await decide(bad.body, 'entry')).toMatchObject({
    status: 'HELD',
    reason_code: 'news_risk',
  })
})
it('H auth precedes all reads', async () => {
  const spy = vi.fn()
  for (const [key, providedSecret, status] of [
    ['', secret, 503],
    [secret, 'bad', 401],
    [secret, '', 401],
  ]) {
    expect(
      (
        await observe({
          secret: key,
          providedSecret,
          fetchImpl: spy,
          readPool: spy,
          cache: { match: spy, put: spy },
          store: { getLatestPoolSnapshots: spy },
        })
      ).status
    ).toBe(status)
  }
  expect(spy).not.toHaveBeenCalled()
})
it('I credentials and raw news stay out of cache, logs and response', async () => {
  const entries = []
  const logs = ['log', 'warn', 'error'].map((name) =>
    vi.spyOn(console, name).mockImplementation(() => {})
  )
  try {
    const out = await observe({
      cache: {
        match: async () => null,
        put: async (key, response) => entries.push([key.url ?? key, await response.text()]),
      },
    })
    expect(entries.length).toBeGreaterThanOrEqual(2)
    const run = await decide(out.body, 'entry')
    expect(run.status).toBe('SHADOW_RECORDED')
    const data = JSON.stringify([entries, out, run, logs.map((l) => l.mock.calls)])
    for (const value of [secret, raw, apiKey]) expect(data).not.toContain(value)
  } finally {
    logs.forEach((l) => l.mockRestore())
  }
})
it('oracle and PPS failures preserve live utilization', async () => {
  const { body } = await observe({
    pool: { ...live, oracle: null, oracleReason: 'stale', ppsUnits: null },
  })
  expect(body).toMatchObject({
    source: 'live',
    utilizationBps: 5000,
    oracleDivergenceBps: null,
    oracleReason: 'stale',
    ppsChangeBps: null,
  })
})

it('GET runs unsigned XDR simulations and preserves atomic PPS precision through normalization', async () => {
  const { createChainFixture } = await import('./observationChain.fixture.js')
  const { default: route } = await import('../harness.js')
  const { calls, fetchImpl } = createChainFixture({ now: Math.floor(Date.now() / 1000) * 1000 })
  const db = {
    batch: vi.fn(),
    prepare: () => ({
      bind: () => ({
        all: async () => ({ results: [{ pps_units: '900719925474099312347', pps_decimals: 7 }] }),
      }),
    }),
  }
  const rpc = 'https://soroban-testnet.stellar.org'
  vi.stubGlobal('fetch', async (url, init) =>
    url === rpc
      ? fetchImpl(url, init)
      : Response.json({
          'usd-coin': { usd: 1 },
          error: [],
          result: { USDCUSD: { c: ['1'] } },
          data: { base: 'USDC', currency: 'USD', amount: '1' },
        })
  )
  try {
    const res = { setHeader: vi.fn(), end: vi.fn() }
    await route(
      {
        url: '/api/harness/runner/observation',
        method: 'GET',
        headers: { authorization: 'Bearer ' + secret },
        env: { VF_DB: db, HARNESS_RUNNER_INGEST_SECRET: secret },
      },
      res,
      { rateLimitImpl: async () => true }
    )
    expect(res.statusCode).toBe(200)
    expect(calls.map((c) => c[0]).sort()).toEqual([
      'balance',
      'decimals',
      'get_config',
      'get_reserve',
      'lastprice',
      'price_per_share',
    ])
    const body = JSON.parse(res.end.mock.calls[0][0])
    expect(body.source).toBe('live')
    expect(normalizeObservation(body, Date.now())).toMatchObject({
      utilizationBps: 4999,
      ppsChangeBps: -1,
      poolLiquidityUnits: null,
      oracleDivergenceBps: 0,
    })
  } finally {
    vi.unstubAllGlobals()
  }
})
