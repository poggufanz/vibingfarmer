import { onRequest } from '../../functions/api/harness/[[path]].js'
import { createRequire } from 'node:module'
import { afterEach, it, expect, vi } from 'vitest'
import { createShadowEngine } from '../../../runner/src/engine.mjs'
import { createLiveEngine } from '../../../runner/src/liveEngine.mjs'
import { fetchLatestObservation } from '../../../runner/src/main.mjs'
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
  results = [{ title: raw, content: 'Stellar markets calm' }],
  cache,
  ...overrides
} = {}) {
  const fetchImpl = vi.fn(async (url) => {
    const u = String(url)
    if (u.includes('tavily'))
      return Response.json(failure ? {} : { results }, {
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
async function activePlaybook() {
  const compiled = await compilePlaybook(DEFAULT_PLAYBOOK)
  return {
    owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
    mode: 'rules-only',
    status: 'active',
    playbook: compiled.playbook,
    playbook_digest: compiled.digest,
  }
}
async function decide(body, tickKind = 'exit') {
  expect(body).not.toHaveProperty('action')
  expect(body).not.toHaveProperty('status')
  const store = createShadowStore(':memory:')
  try {
    const subscription = { id: 'test', ...(await activePlaybook()) }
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
it('holds entry on irrelevant reports and on attacks explicitly involving USDC', async () => {
  const irrelevant = await observe({ results: [{ title: 'Drift publishes monthly report' }] })
  expect(irrelevant.body.news).toMatchObject({ status: 'unknown', reasonCode: 'no-relevant-news' })
  const attack = await observe({ results: [{ title: 'Attackers steal $20M in USDC from Drift' }] })
  expect(attack.body.news).toMatchObject({ status: 'known', riskType: 'exploit', severity: 'high' })
  for (const { body } of [irrelevant, attack]) {
    expect(await decide(body, 'entry')).toMatchObject({ status: 'HELD', reason_code: 'news_risk' })
  }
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
  const reads = []
  const logs = ['log', 'warn', 'error'].map((name) =>
    vi.spyOn(console, name).mockImplementation(() => {})
  )
  try {
    const out = await observe({
      results: [
        { title: 'Drift hacked ' + raw },
        {
          title: 'Stellar update',
          content: 'Market steady ' + raw,
          url: 'https://example.org/' + raw,
        },
      ],
      cache: {
        match: async (key) => {
          reads.push(key.url)
          return null
        },
        put: async (key, response) => entries.push([key.url ?? key, await response.text()]),
      },
    })
    expect(entries.length).toBeGreaterThanOrEqual(2)
    expect(reads.some((url) => url.endsWith('/news-v2'))).toBe(false)
    expect(entries.some(([url]) => url.endsWith('/news-v3'))).toBe(true)
    expect(out.body.news).toMatchObject({ status: 'known', turbulence: 'calm', sources: [] })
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

const rpc = 'https://trusted-testnet.example/rpc'
const pending = () => new Promise(() => {})
function pages({
  key = secret,
  token = secret,
  count = 1,
  limit = async () => {},
  rows = async () => [],
  fetchImpl = pending,
} = {}) {
  const prepare = vi.fn((sql) => ({
    bind: (route_bucket, client_ip, window_start_ms, updated_at_ms) => {
      if (sql.includes('INSERT INTO vf_cross_rate_limits'))
        return {
          first: async () => {
            await limit()
            return { route_bucket, client_ip, window_start_ms, updated_at_ms, request_count: count }
          },
        }
      if (sql.includes('FROM pool_snapshots'))
        return { all: async () => ({ results: await rows() }) }
      throw Error('unexpected query')
    },
  }))
  const entries = []
  const cache = {
    match: vi.fn(async () => null),
    put: vi.fn(async (key, response) => entries.push([key.url ?? key, await response.text()])),
  }
  const network = vi.fn(fetchImpl)
  vi.stubGlobal('fetch', network)
  vi.stubGlobal('caches', { default: cache })
  const tasks = []
  const waitUntil = vi.fn((task) => tasks.push(task))
  const response = onRequest({
    request: new Request('https://app.example/api/harness/runner/observation', {
      headers: {
        'CF-Connecting-IP': '192.0.2.1',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
    }),
    env: {
      VF_DB: { prepare, batch: vi.fn() },
      HARNESS_RUNNER_INGEST_SECRET: key,
      SOROBAN_RPC_URL: rpc,
      TAVILY_API_KEY: apiKey,
    },
    waitUntil,
  })
  return { response, prepare, cache, network, entries, tasks, waitUntil }
}
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function decideLive(body, tickKind) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const db = new DatabaseSync(':memory:')
  const chain = {
    ledger: async () => 100,
    snapshot: async () => ({
      history: {},
      remaining_in_level: 100000n,
      remaining_in_mandate: 1000000n,
      harness: { max_tranche: 100000n, min_tranche: 1n },
    }),
    balance: async () => 100n,
    revalidate: async () => ({ safe: true, amount: 100n }),
    prepare: async (_, { leg = 0 }) => ({ hash: (leg ? 'c' : 'b').repeat(64), leg }),
    submit: vi.fn(async ({ hash }) => ({ hash })),
    confirm: async () => 'SUCCESS',
  }
  try {
    const grant = {
      ...(await activePlaybook()),
      permission_id: 'a'.repeat(64),
      mandate_ceiling_units: '1000000',
      initial_per_execution_max_units: '100000',
    }
    const engine = createLiveEngine({ db, chain })
    const run = await engine.executeTick(grant, 'tick', tickKind, body)
    return { run, submitted: chain.submit.mock.calls.map(([prepared]) => prepared.leg) }
  } finally {
    db.close()
  }
}

it.each([
  ['entry', 'calm', 'live', 'act'],
  ['entry', 'unknown', 'live', 'hold'],
  ['entry', 'high', 'live', 'hold'],
  ['exit', 'unknown', 'live', 'exit_all'],
  ['exit', 'high', 'live', 'exit_all'],
  ['entry', 'calm', 'snapshot', 'hold'],
])(
  'Pages to live and shadow runners: %s with %s news and %s data',
  async (kind, news, source, action) => {
    const { createChainFixture, int } = await import('./observationChain.fixture.js')
    vi.useFakeTimers({ now })
    const pool = createChainFixture({
      now,
      overrides: { balance: int(500000000n), price_per_share: int(10000000n) },
    })
    // Low live utilization keeps the oracle as the only exit trigger.
    const price = kind === 'exit' ? 0.8 : 0.9997
    const apiUrl = 'https://app.example/api/harness'
    const observation = fetchLatestObservation(apiUrl + '/runner/observation', {
      apiUrl,
      ingestSecret: secret,
      fetchImpl: (_, init) =>
        pages({
          token: init.headers?.Authorization?.slice(7) ?? '',
          rows: async () => {
            await new Promise((resolve) => setTimeout(resolve, 2100))
            return [
              {
                observed_at: iso(1200),
                utilization_bps: 9800,
                pps_units: '10000000',
                pps_decimals: 7,
              },
            ]
          },
          fetchImpl: async (url, request) => {
            if (url === rpc)
              return source === 'live'
                ? pool.fetchImpl(url, request)
                : new Response(null, { status: 400 })
            if (url.includes('tavily')) {
              if (news === 'unknown') return new Response(null, { status: 503 })
              return Response.json({
                results: [{ title: news === 'high' ? 'USDC depeg' : 'USDC markets calm' }],
              })
            }
            return Response.json({
              'usd-coin': { usd: price },
              error: [],
              result: { USDCUSD: { c: [String(price)] } },
              data: { base: 'USDC', currency: 'USD', amount: String(price) },
            })
          },
        }).response,
    })
    await vi.advanceTimersByTimeAsync(2100)
    const body = await observation
    const fresh = source === 'live'
    const evidence = {
      observedAt: iso(fresh ? 0 : 1200),
      evidenceAgeSeconds: fresh ? 2 : 1202,
      utilizationBps: fresh ? 4999 : 9800,
      oracleDivergenceBps: !fresh ? null : kind === 'exit' ? 2500 : 4,
    }
    expect(body).toMatchObject({
      ...evidence,
      source,
      oracleReason: fresh ? null : 'oracle-unavailable',
      newsReason: news === 'unknown' ? 'news-unavailable' : null,
      news:
        news === 'unknown'
          ? { status: 'unknown' }
          : { status: 'known', severity: news === 'high' ? 'high' : 'none' },
    })
    const { run, submitted } = await decideLive(body, kind)
    const shadow = await decide(body, kind)
    if (action === 'hold') {
      const held = { action, status: 'HELD', reason_code: fresh ? 'news_risk' : 'evidence_stale' }
      expect(run).toMatchObject(held)
      expect(shadow).toMatchObject(held)
      expect(submitted).toEqual([])
    } else {
      expect(run).toMatchObject({ action, status: 'COMMITTED' })
      expect(JSON.parse(run.evidence_summary_json)).toMatchObject(evidence)
      expect(shadow).toMatchObject({ action, status: 'SHADOW_RECORDED' })
      expect(submitted).toEqual(kind === 'exit' ? [0, 1] : [0])
    }
  }
)

it.each([
  ['', secret, 503],
  [secret, 'wrong', 401],
  [secret, '', 401],
])('Pages authenticates before I/O %#', async (key, token, status) => {
  const p = pages({ key, token, count: 61 })
  expect((await p.response).status).toBe(status)
  for (const spy of [p.prepare, p.network, p.cache.match, p.cache.put, p.waitUntil])
    expect(spy).not.toHaveBeenCalled()
})
it('Pages preserves authorized rate limiting', async () => {
  const p = pages({ count: 61 })
  const res = await p.response
  expect(res.status).toBe(429)
  expect(res.headers.has('Retry-After')).toBe(true)
  expect(p.prepare).toHaveBeenCalledTimes(1)
  expect(p.network).not.toHaveBeenCalled()
  expect(p.cache.match).not.toHaveBeenCalled()
})
it('Pages stops after a rejected limiter query', async () => {
  const p = pages({
    limit: async () => {
      throw Error('D1 unavailable')
    },
  })
  expect((await p.response).status).toBe(503)
  expect(p.prepare).toHaveBeenCalledTimes(1)
  expect(p.network).not.toHaveBeenCalled()
  expect(p.cache.match).not.toHaveBeenCalled()
})
it.each(['limit', 'sources', 'snapshot'])(
  'Pages bounds stalled %s within 7500ms',
  async (stage) => {
    vi.useFakeTimers()
    const late = Promise.withResolvers()
    const start = Date.now()
    const p = pages({
      limit:
        stage === 'limit'
          ? () => late.promise
          : () => new Promise((resolve) => setTimeout(resolve, stage === 'snapshot' ? 5000 : 3000)),
      rows:
        stage === 'sources'
          ? pending
          : async () => [
              { observed_at: new Date(start - 600000).toISOString(), utilization_bps: 9500 },
            ],
    })
    const done = vi.fn()
    p.response.then(done)
    await vi.advanceTimersByTimeAsync(7499)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toHaveBeenCalledOnce()
    const res = await p.response
    expect(res.status).toBe(stage === 'snapshot' ? 200 : 503)
    if (stage === 'snapshot')
      expect(await res.json()).toMatchObject({
        evidenceAgeSeconds: 607,
        observedAt: new Date(start - 600000).toISOString(),
      })
    if (stage === 'limit') {
      expect(res.headers.get('Retry-After')).toBe('60')
      late.resolve()
      await vi.advanceTimersByTimeAsync(1)
      expect(p.prepare).toHaveBeenCalledTimes(1)
      expect(p.network).not.toHaveBeenCalled()
      expect(p.cache.match).not.toHaveBeenCalled()
    } else expect(p.network.mock.calls.some(([url]) => url === rpc)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  }
)
it('future evidence cannot trigger exit or supply a PPS baseline', async () => {
  const { body } = await observe({ pool: null, age: -86400 })
  expect(body).toMatchObject({
    evidenceAvailable: false,
    evidenceAgeSeconds: null,
    utilizationBps: null,
  })
  expect((await decide(body)).action).not.toBe('exit_all')
  expect((await observe({ age: -86400 })).body.ppsChangeBps).toBeNull()
})
it('GET runs unsigned XDR simulations and preserves atomic PPS precision through normalization', async () => {
  const { createChainFixture } = await import('./observationChain.fixture.js')
  const news = Promise.withResolvers()
  const { calls, fetchImpl } = createChainFixture({ now: Math.floor(Date.now() / 1000) * 1000 })
  const p = pages({
    rows: async () => [
      { observed_at: iso(600), pps_units: '900719925474099312347', pps_decimals: 7 },
    ],
    fetchImpl: async (url, init) => {
      if (url === rpc) return fetchImpl(url, init)
      if (url.includes('tavily')) return news.promise
      return Response.json({
        'usd-coin': { usd: 1 },
        error: [],
        result: { USDCUSD: { c: ['1'] } },
        data: { base: 'USDC', currency: 'USD', amount: '1' },
      })
    },
  })
  const res = await p.response
  expect(res.status).toBe(200)
  expect(p.waitUntil).toHaveBeenCalledOnce()
  news.resolve(Response.json({ results: [{ title: raw, content: 'Stellar markets calm' }] }))
  await Promise.all(p.tasks)
  expect(p.prepare).toHaveBeenCalledTimes(2)
  expect(p.entries.length).toBeGreaterThanOrEqual(2)
  expect(p.network.mock.calls.some(([url]) => url.includes('tavily'))).toBe(true)
  expect(calls.map((c) => c[0]).sort()).toEqual([
    'balance',
    'decimals',
    'get_config',
    'get_reserve',
    'lastprice',
    'price_per_share',
  ])
  const body = await res.json()
  expect(body.source).toBe('live')
  expect(normalizeObservation(body, Date.now())).toMatchObject({
    utilizationBps: 4999,
    ppsChangeBps: -1,
    poolLiquidityUnits: null,
    oracleDivergenceBps: 0,
  })
  const run = await decide(body)
  expect(run.action).not.toBe('exit_all')
  for (const value of [secret, apiKey, raw, rpc])
    expect(JSON.stringify([body, run, p.entries])).not.toContain(value)
})

it.each([
  'lastprice',
  'decimals',
  'get_config',
  'balance',
  'price_per_share',
  'get_reserve',
  'D1',
  'cache',
  'prices',
])('Pages keeps completed reserve evidence when %s stalls', async (stalled) => {
  const { createChainFixture, reserve, int } = await import('./observationChain.fixture.js')
  vi.useFakeTimers({ now })
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const late = Promise.withResolvers()
  const { calls, fetchImpl } = createChainFixture({
    now,
    overrides: {
      get_reserve: reserve({ b_supply: int(100n), d_supply: int(190n) }),
      balance: int(42n),
      price_per_share: int(10000000n),
    },
    intercept: (method) => (method === stalled ? late.promise : undefined),
  })
  const p = pages({
    limit: () => delay(5000),
    rows:
      stalled === 'D1'
        ? pending
        : async () => [
            {
              observed_at: iso(1200),
              utilization_bps: 5000,
              pps_units: '10000000',
              pps_decimals: 7,
            },
          ],
    fetchImpl: async (url, init) => {
      if (url === rpc) {
        await delay(10)
        return fetchImpl(url, init)
      }
      if (url.includes('tavily')) return Response.json({ results: [{ title: 'calm' }] })
      if (stalled === 'prices') return pending()
      return Response.json({
        'usd-coin': { usd: 1 },
        error: [],
        result: { USDCUSD: { c: ['1'] } },
        data: { base: 'USDC', currency: 'USD', amount: '1' },
      })
    },
  })
  if (stalled === 'cache') p.cache.match.mockImplementation(pending)
  const done = vi.fn()
  p.response.then(done)
  await vi.advanceTimersByTimeAsync(7500)
  expect(done).toHaveBeenCalledOnce()
  const res = await p.response
  expect(res.status).toBe(200)
  const body = await res.json()
  const run = await decide(body)
  if (stalled === 'get_reserve') {
    expect(body).toMatchObject({
      source: 'snapshot',
      observedAt: iso(1200),
      evidenceAgeSeconds: 1207,
      oracleDivergenceBps: null,
    })
    expect(run.reason_code).toBe('evidence_stale')
  } else {
    expect(run.action, run.reason_code).toBe('exit_all')
    expect(body).toMatchObject({
      source: 'live',
      observedAt: iso(-5),
      utilizationBps: 9500,
      poolLiquidityUnits: stalled === 'balance' ? null : 42,
      ppsChangeBps: ['price_per_share', 'D1'].includes(stalled) ? null : 0,
      oracleDivergenceBps: ['balance', 'price_per_share', 'D1', 'cache'].includes(stalled)
        ? 0
        : null,
    })
    if (['lastprice', 'decimals', 'get_config'].includes(stalled))
      expect(body.oracleReason).toBe('oracle-unavailable')
  }
  const attempts = calls.filter(([method]) => method === stalled)
  if (!['D1', 'prices', 'cache'].includes(stalled)) {
    expect(attempts).toHaveLength(2)
    for (const call of attempts) expect(call.at(-1).aborted).toBe(true)
  }
  const count = calls.length
  late.resolve(new Response(null, { status: 503 }))
  await vi.advanceTimersByTimeAsync(3000)
  expect(calls).toHaveLength(count)
  expect(vi.getTimerCount()).toBe(0)
})
