// frontend/src/strategy/fetchDag.test.js
import { describe, it, expect, vi } from 'vitest'
import { runFetchDag } from '../fetchDag.js'

vi.mock('../defiLlama.js', () => ({
  fetchDeFiLlamaVaults: vi.fn(async () => [{ address: '0xV', apy: 5 }]),
}))
vi.mock('../../store/positionsStore.js', () => ({
  reconcilePositionsFromChain: vi.fn(async () => ({ '0xV': { balance: '1000000' } })),
}))
vi.mock('../gasSnapshot.js', () => ({
  fetchGasSnapshot: vi.fn(async () => ({ gwei: 95, level: 'high' })),
}))

import { runStrategyFetchDag } from '../fetchDag.js'

const tick = (ms) => new Promise((r) => setTimeout(r, ms))

describe('runFetchDag', () => {
  it('runs independent nodes in one concurrent layer (all start before any ends)', async () => {
    const events = []
    const mk = (id) => ({
      id,
      deps: [],
      run: async () => {
        events.push(`start:${id}`)
        await tick(10)
        events.push(`end:${id}`)
        return id
      },
    })
    const { results } = await runFetchDag([mk('a'), mk('b'), mk('c')])
    expect(results).toEqual({ a: 'a', b: 'b', c: 'c' })
    // Concurrency proof: the three starts all precede the first end.
    const firstEnd = events.findIndex((e) => e.startsWith('end:'))
    const startsBeforeFirstEnd = events.slice(0, firstEnd).filter((e) => e.startsWith('start:'))
    expect(startsBeforeFirstEnd).toHaveLength(3)
  })

  it('isolates a failing node as null without aborting siblings', async () => {
    const nodes = [
      { id: 'ok', deps: [], run: async () => 'value' },
      {
        id: 'bad',
        deps: [],
        run: async () => {
          throw new Error('boom')
        },
      },
    ]
    const { results } = await runFetchDag(nodes)
    expect(results.ok).toBe('value')
    expect(results.bad).toBeNull()
  })

  it('runs a dependent node only after its dep resolves, passing the dep value', async () => {
    const order = []
    const nodes = [
      {
        id: 'market',
        deps: [],
        run: async () => {
          order.push('market')
          return 'ctx'
        },
      },
      {
        id: 'signals',
        deps: ['market'],
        run: async (ctx) => {
          order.push('signals')
          return `sig:${ctx.market}`
        },
      },
    ]
    const { results } = await runFetchDag(nodes)
    expect(order).toEqual(['market', 'signals'])
    expect(results.signals).toBe('sig:ctx')
  })

  it('reports timings and a wall time no larger than the slowest layer plus slack', async () => {
    const nodes = [
      {
        id: 'fast',
        deps: [],
        run: async () => {
          await tick(10)
          return 1
        },
      },
      {
        id: 'slow',
        deps: [],
        run: async () => {
          await tick(40)
          return 2
        },
      },
    ]
    const { timings, wallMs } = await runFetchDag(nodes)
    expect(timings.slow).toBeGreaterThanOrEqual(timings.fast)
    // Parallel: wall ~= slowest (40ms), far below the 50ms sequential sum.
    expect(wallMs).toBeLessThan(timings.fast + timings.slow)
  })

  it('isolates a throwing start observer without losing a successful node result', async () => {
    const nodes = [{ id: 'a', deps: [], run: async () => 'A' }]
    const onEvent = vi.fn((event) => {
      if (event.phase === 'start') throw new Error('observer failure')
    })
    const { results } = await runFetchDag(nodes, {}, onEvent)
    expect(results).toEqual({ a: 'A' })
  })

  it('isolates a throwing end observer without overwriting a successful node result', async () => {
    const nodes = [{ id: 'a', deps: [], run: async () => 'A' }]
    const onEvent = vi.fn((event) => {
      if (event.phase === 'end' && event.ok) throw new Error('observer failure')
    })
    const { results } = await runFetchDag(nodes, {}, onEvent)
    expect(results).toEqual({ a: 'A' })
  })

  it('fails unsatisfiable nodes as null instead of hanging', async () => {
    const nodes = [{ id: 'orphan', deps: ['missing'], run: async () => 'never' }]
    const { results } = await runFetchDag(nodes)
    expect(results.orphan).toBeNull()
  })
})

const typedNews = {
  schema: 'vf.news/1',
  status: 'known',
  source: 'tavily',
  fetchedAt: '2026-01-01T00:00:00.000Z',
  riskType: 'volatility',
  severity: 'low',
  turbulence: 'elevated',
  signals: ['volatil'],
  sourceCount: 1,
  sources: [],
}

describe('runStrategyFetchDag', () => {
  const deps = {
    loadVaultSkill: async () => ({ content: 'SKILL', source: 'default' }),
    fetchMarketContext: async () => typedNews,
  }

  it('gathers all nodes and derives signals from market + gas', async () => {
    const out = await runStrategyFetchDag({
      riskLevel: 'medium',
      address: '0xUser',
      useStaticVaults: false,
      marketContextEnabled: true,
      ...deps,
    })
    expect(out.pools).toEqual([{ address: '0xV', apy: 5 }])
    expect(out.gas.level).toBe('high')
    expect(out.positions).toEqual({ '0xV': { balance: '1000000' } })
    expect(out.marketContext).toBe(typedNews)
    // signals = deriveSignals(typedNews, { level:'high' }) -> elevated + gas-spike
    expect(out.signals.turbulence).toBe('elevated')
    expect(out.signals.signals).toEqual(['volatil', 'gas-spike'])
    expect(out.signals.signals).toContain('gas-spike')
    expect(typeof out.wallMs).toBe('number')
  })

  it('skips pools when static vaults are selected and skips positions with no address', async () => {
    const out = await runStrategyFetchDag({
      riskLevel: 'low',
      address: null,
      useStaticVaults: true,
      marketContextEnabled: false,
      ...deps,
    })
    expect(out.pools).toBeNull()
    expect(out.positions).toBeNull()
    expect(out.marketContext).toBeNull()
  })

  it('keeps enabled market failure as unknown typed news and unknown signals (never calm)', async () => {
    const out = await runStrategyFetchDag({
      riskLevel: 'low',
      address: null,
      useStaticVaults: true,
      marketContextEnabled: true,
      loadVaultSkill: async () => ({ content: 'SKILL', source: 'default' }),
      fetchMarketContext: async () => {
        throw new Error('market timeout')
      },
    })
    expect(out.marketContext).toMatchObject({
      schema: 'vf.news/1',
      status: 'unknown',
      turbulence: 'unknown',
      signals: ['news-unavailable'],
    })
    expect(out.signals.turbulence).toBe('unknown')
    expect(out.signals.signals).toContain('news-unavailable')
  })

  it('keeps disabled market context null and calm-only gas signals', async () => {
    const out = await runStrategyFetchDag({
      riskLevel: 'low',
      address: null,
      useStaticVaults: true,
      marketContextEnabled: false,
      loadVaultSkill: async () => ({ content: 'SKILL', source: 'default' }),
      fetchMarketContext: async () => {
        throw new Error('must not be called')
      },
    })
    expect(out.marketContext).toBeNull()
    expect(out.signals.turbulence).toBe('elevated') // mocked gas is high; no invented calm news veto
  })
})
