// Tahap 0 / Kriteria A regression tests:
// A confirmed transaction is an execution fact, not a positive decision value.
// Nothing may be marked helpful/harmful until a real outcome measurement exists.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getRules, upsertSeeds, increment, retireRule } from '../ruleStore.js'
import { weight } from '../ruleStore.js'
import { reflect } from '../reflector.js'
import { createMonitorLoop, executionFromResult } from '../monitorLoop.js'
import { councilOutcome, executionFacts } from '../outcome.js'

function stubStorage() {
  const store = {}
  vi.stubGlobal('localStorage', {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => {
      store[k] = String(v)
    },
    removeItem: (k) => {
      delete store[k]
    },
  })
  return store
}

const calmState = { market: { turbulence: 'calm' } }

function makeDeps(overrides = {}) {
  const saved = []
  return {
    saved,
    deps: {
      getState: vi.fn(async () => calmState),
      runGates: vi.fn(() => ({ allocations: [{ address: '0xB', allocation: 1 }], violations: [] })),
      simulate: vi.fn(() => ({ riskAdjustedScore: 6, projectedAnnualUsdc: 140 })),
      council: vi.fn(async () => ({
        verdict: 'keep',
        reason: null,
        confidence: 0.8,
        citedRules: ['yield-uplift'],
        specialists: [],
        resolvedBy: 'unanimous',
      })),
      execute: vi.fn(async () => '0xtxhash'),
      reflect: vi.fn(),
      journal: { saveCycle: (r) => saved.push(r) },
      heartbeatMs: 10_000,
      ...overrides,
    },
  }
}

describe('Tahap 0 — execution is not decision value', () => {
  beforeEach(stubStorage)

  it('reflect leaves stored rule counters unchanged for both success and failure outcomes', () => {
    upsertSeeds()
    const before = JSON.stringify(getRules())
    const playbook = { increment }

    reflect(
      { verdict: 'keep', citedRules: ['yield-uplift'], outcome: 'success', txHash: '0xok' },
      playbook
    )
    reflect(
      { verdict: 'keep', citedRules: ['yield-uplift'], outcome: 'failure', error: 'revert' },
      playbook
    )
    expect(JSON.stringify(getRules())).toBe(before)
  })

  it('outcome helpers report execution facts only, never success/failure value', () => {
    const agents = [{ id: 'w1' }, { id: 'w2' }]
    const facts = executionFacts({ w1: { status: 'confirmed' }, w2: { status: 'failed' } }, agents)
    expect(facts).toMatchObject({
      status: 'partial',
      confirmed: ['w1'],
      failed: ['w2'],
      notExecuted: [],
    })
    expect(facts).not.toHaveProperty('value')
    expect(councilOutcome({ w1: { status: 'confirmed' } }, [{ id: 'w1' }])).toEqual({
      status: 'confirmed',
      confirmed: ['w1'],
      failed: [],
      notExecuted: [],
    })
  })

  it('executionFromResult classifies every execute result shape without false success', () => {
    const cases = [
      [null, { status: 'not_executed', txHash: null }],
      [undefined, { status: 'not_executed', txHash: null }],
      [false, { status: 'not_executed', txHash: null }],
      ['', { status: 'not_executed', txHash: null }],
      ['0xtx', { status: 'submitted', txHash: '0xtx' }],
      [{ status: 'failed' }, { status: 'failed', txHash: null }],
      [{ success: false }, { status: 'failed', txHash: null }],
      [{ error: 'boom' }, { status: 'failed', txHash: null, error: 'boom' }],
      [{ txHash: '0xabc' }, { status: 'submitted', txHash: '0xabc' }],
      [{ status: 'confirmed' }, { status: 'not_executed', txHash: null }],
      [
        { status: 'confirmed', txHash: '0xabc' },
        { status: 'confirmed', txHash: '0xabc' },
      ],
      [
        { status: 'not_executed', txHash: '0xabc' },
        { status: 'not_executed', txHash: null },
      ],
      [{ status: 'submitted' }, { status: 'submitted', txHash: null }],
      [{ executed: true }, { status: 'submitted', txHash: null }],
    ]
    for (const [input, expected] of cases) {
      expect(executionFromResult(input), JSON.stringify(input)).toEqual(expected)
    }
  })

  it('monitorLoop does not report execute returning null/undefined as success and leaves rule values unchanged', async () => {
    for (const nil of [null, undefined]) {
      const { saved, deps } = makeDeps({ execute: vi.fn(async () => nil) })
      const loop = createMonitorLoop(deps)
      await loop.submitIdea({ kind: 'rebalance', proposed: [], currentAllocations: [] })
      expect(saved[0]).toMatchObject({
        phase: 'execute',
        verdict: 'keep',
        txHash: null,
        execution: { status: 'not_executed', txHash: null },
      })
      expect(deps.reflect).toHaveBeenCalledWith(
        expect.objectContaining({
          verdict: 'keep',
          execution: { status: 'not_executed', txHash: null },
        })
      )
    }
  })

  it('monitorLoop records resolved {error} and failed objects as failed execution facts', async () => {
    for (const result of [{ error: 'rpc said no' }, { success: false }]) {
      const { saved, deps } = makeDeps({ execute: vi.fn(async () => result) })
      const loop = createMonitorLoop(deps)
      await loop.submitIdea({ kind: 'rebalance', proposed: [], currentAllocations: [] })
      expect(saved[0].execution).toMatchObject({ status: 'failed' })
      expect(saved[0].txHash).toBeNull()
      expect(deps.reflect).toHaveBeenCalledWith(
        expect.objectContaining({ execution: expect.objectContaining({ status: 'failed' }) })
      )
    }
  })

  it('monitorLoop records a failed execute as failed execution fact, not a harmful rule value', async () => {
    const { saved, deps } = makeDeps({
      execute: vi.fn(async () => {
        throw new Error('reverted')
      }),
    })
    const loop = createMonitorLoop(deps)
    await loop.submitIdea({ kind: 'rebalance', proposed: [], currentAllocations: [] })
    expect(saved[0].phase).toBe('crash')
    expect(saved[0].execution).toMatchObject({ status: 'failed', error: 'reverted' })
    expect(deps.reflect).toHaveBeenCalledWith(
      expect.objectContaining({
        verdict: 'keep',
        execution: expect.objectContaining({ status: 'failed' }),
      })
    )
  })

  it('monitorLoop still journals a failed execution fact when reflect throws in the execute catch path', async () => {
    const { saved, deps } = makeDeps({
      execute: vi.fn(async () => {
        throw new Error('reverted')
      }),
      reflect: vi.fn(() => {
        throw new Error('reflector broke')
      }),
      curate: vi.fn(),
      council: vi.fn(async () => ({
        verdict: 'keep',
        reason: null,
        confidence: 0.8,
        citedRules: ['yield-uplift'],
        specialists: [],
        resolvedBy: 'ai-conflict',
      })),
    })
    const loop = createMonitorLoop(deps)
    await loop.submitIdea({ kind: 'rebalance', proposed: [], currentAllocations: [] })
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      phase: 'crash',
      verdict: 'crash',
      error: 'reverted',
      execution: { status: 'failed', error: 'reverted' },
    })
    expect(deps.curate).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failure', executionStatus: 'failed' })
    )
  })

  it('monitorLoop still journals submitted execution when reflect throws on success path', async () => {
    const { saved, deps } = makeDeps({
      reflect: vi.fn(() => {
        throw new Error('reflector broke')
      }),
    })
    const loop = createMonitorLoop(deps)
    await loop.submitIdea({ kind: 'rebalance', proposed: [], currentAllocations: [] })
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      phase: 'execute',
      verdict: 'keep',
      execution: { status: 'submitted', txHash: '0xtxhash' },
    })
  })

  it('monitorLoop records a submitted tx as execution fact separate from verdict', async () => {
    const { saved, deps } = makeDeps()
    const loop = createMonitorLoop(deps)
    await loop.submitIdea({ kind: 'rebalance', proposed: [], currentAllocations: [] })
    expect(saved[0]).toMatchObject({
      phase: 'execute',
      verdict: 'keep',
      execution: { status: 'submitted', txHash: '0xtxhash' },
    })
  })

  it('stored rule evidence stays byte-for-byte unchanged for monitorLoop execute outcomes', async () => {
    for (const result of ['0xtxhash', null, undefined, { status: 'failed', error: 'revert' }]) {
      stubStorage()
      upsertSeeds()
      const before = localStorage.getItem('yv_playbook_v2')
      const { deps } = makeDeps({ execute: vi.fn(async () => result) })
      deps.reflect = (cycle) => reflect(cycle, { increment })
      const loop = createMonitorLoop(deps)
      await loop.submitIdea({ kind: 'rebalance', proposed: [], currentAllocations: [] })
      expect(localStorage.getItem('yv_playbook_v2')).toBe(before)
    }
  })

  it('legacy stored seed evidence is archived and cannot raise or lower council weight', () => {
    stubStorage()
    upsertSeeds()
    const doc = JSON.parse(localStorage.getItem('yv_playbook_v2'))
    // Simulate a doc written before evidence epoch 2 (no epoch markers).
    delete doc.evidenceVersion
    for (const r of doc.rules) delete r.evidenceEpoch
    const seed = doc.rules.find((r) => r.id === 'yield-uplift')
    seed.helpful = 12
    seed.harmful = 0
    seed.evals = 12
    const retired = doc.rules.find((r) => r.id === 'risk-calm-clear')
    retired.helpful = 0
    retired.harmful = 9
    retired.evals = 9
    retired.status = 'retired'
    localStorage.setItem('yv_playbook_v2', JSON.stringify(doc))

    const active = getRules().find((r) => r.id === 'yield-uplift')
    expect(active).toMatchObject({ helpful: 0, harmful: 0, evals: 0, status: 'active' })
    expect(active.legacyEvidence).toContainEqual({
      helpful: 12,
      harmful: 0,
      evals: 12,
      status: 'active',
      evidenceEpoch: 1,
    })
    expect(weight('yield-uplift')).toBe(1.0)
    expect(getRules().find((r) => r.id === 'risk-calm-clear').status).toBe('active')
    expect(weight('risk-calm-clear')).toBe(1.0)
    expect(
      JSON.parse(localStorage.getItem('yv_playbook_v2')).rules.find((r) => r.id === 'yield-uplift')
        .helpful
    ).toBe(0)
  })
})
