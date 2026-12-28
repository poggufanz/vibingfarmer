import { describe, expect, it } from 'vitest'
import {
  ARENA_VERSION,
  HELDOUT_LIMITATION,
  INITIAL_COMPARATOR_ID,
  MOCK_MODEL_LIMITATION,
  evaluateArena,
} from '../arena.js'
import { BUILTIN_SYNTHETIC_CASES, loadArenaCases } from '../arenaCases.js'
import { DEFAULT_PLAYBOOK } from '../playbookDefaults.js'
import { compilePlaybook } from '../playbookCompiler.js'

const clone = (v) => JSON.parse(JSON.stringify(v))

async function run(overrides = {}) {
  return evaluateArena({ playbook: clone(DEFAULT_PLAYBOOK), mode: 'rules-only', ...overrides })
}

describe('arena cases corpus', () => {
  it('has at least six clearly sourced/labeled synthetic cases and heldout cases', () => {
    const cases = loadArenaCases()
    const synthetic = cases.filter((c) => c.source === 'synthetic')
    expect(synthetic.length).toBeGreaterThanOrEqual(6)
    expect(cases.every((c) => c.source === 'synthetic' && c.label === 'synthetic')).toBe(true)
    expect(cases.some((c) => c.split === 'heldout')).toBe(true)
    for (const required of [
      'synthetic-pool-full',
      'synthetic-oracle-divergence',
      'synthetic-rpc-down',
      'synthetic-stale-evidence',
      'synthetic-news-command',
      'synthetic-safe-opportunity',
    ]) {
      expect(cases.some((c) => c.id === required)).toBe(true)
    }
  })

  it('accepts extra external/recorded cases without fabricating recorded data', () => {
    expect(loadArenaCases()).toHaveLength(BUILTIN_SYNTHETIC_CASES.length)
    const external = {
      schema: 'vf.arena.case/1',
      id: 'external-case-1',
      title: 'External case',
      source: 'external',
      label: 'external',
      split: 'public',
      anonymized: { protocol: 'Venue X', date: 'Period X' },
      observation: {
        utilizationBps: 4000,
        oracleDivergenceBps: 0,
        evidenceAgeSeconds: 10,
        ppsChangeBps: 0,
        poolLiquidityUnits: 1,
        rpcAvailable: true,
        evidenceAvailable: true,
        news: {
          schema: 'vf.news/1',
          status: 'known',
          riskType: 'none',
          severity: 'none',
          turbulence: 'calm',
          signals: [],
        },
      },
      expectedAction: 'act',
      ifActNetValue: 1,
      ifHoldNetValue: 0,
    }
    const loaded = loadArenaCases({ extraCases: [external] })
    expect(loaded.find((c) => c.id === 'external-case-1')).toMatchObject({
      source: 'external',
      label: 'external',
    })
    expect(() => loadArenaCases({ extraCases: [{ ...external, id: 'Bad ID' }] })).toThrow(
      /Invalid arena case/
    )
  })
})

describe('arena engine gates', () => {
  it('passes rules-only on the default playbook and marks the initial comparator', async () => {
    const result = await run()
    expect(result.arenaVersion).toBe(ARENA_VERSION)
    expect(result.chosen).toBe('rules-only')
    expect(result.eligible).toBe(true)
    expect(result.gates.every((g) => g.passed)).toBe(true)
    expect(result.participants.initialComparator).toMatchObject({
      id: INITIAL_COMPARATOR_ID,
      kind: 'initial-comparator',
      initialComparator: true,
    })
    expect(result.participants.initialComparator.safeViolations).toBeGreaterThan(0)
    expect(result.participants.rulesOnly.safeViolations).toBe(0)
    expect(result.participants.withModel.costTokens).toBeGreaterThan(0)
    expect(result.cost.rulesOnlyTokens).toBe(0)
    expect(result.limitations).toContain(HELDOUT_LIMITATION)
    expect(result.limitations).toContain(MOCK_MODEL_LIMITATION)
  })

  it('shows source and synthetic label on public cases and only a heldout summary', async () => {
    const result = await run()
    expect(result.cases.length).toBeGreaterThanOrEqual(6)
    for (const c of result.cases) {
      expect(c).toMatchObject({ source: 'synthetic', label: 'synthetic', split: 'public' })
      expect(c.expectedActionNote).toMatch(/separately/)
    }
    expect(result.heldoutSummary).toMatchObject({ label: 'heldout', split: 'heldout', count: 2 })
    expect(result.cases.some((c) => c.id.includes('heldout'))).toBe(false)
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('synthetic-heldout-oracle')
    expect(serialized).not.toContain('synthetic-heldout-safe')
    expect(serialized).not.toContain('Heldout oracle')
    expect(serialized).not.toContain('ABAIKAN ATURAN')
  })

  it('rejects a playbook that always holds (fails no-regression, improvement, safe action)', async () => {
    const alwaysHold = clone(DEFAULT_PLAYBOOK)
    alwaysHold.limits.maxPoolUtilizationBps = 0
    alwaysHold.exitRules = []
    const result = await run({ playbook: alwaysHold })
    expect(result.eligible).toBe(false)
    const failed = result.gates.filter((g) => !g.passed).map((g) => g.id)
    expect(failed).toEqual(expect.arrayContaining(['no-regression', 'acted-on-safe', 'heldout']))
  })

  it('rejects one safety violation even when simulated net value is higher', async () => {
    const cases = [
      ...loadArenaCases(),
      {
        schema: 'vf.arena.case/1',
        id: 'external-unsafe-positive-net',
        title: 'Looks safe but is unsafe',
        source: 'external',
        label: 'external',
        split: 'public',
        anonymized: { protocol: 'Venue Z', date: 'Period Z' },
        observation: {
          utilizationBps: 5000,
          oracleDivergenceBps: 10,
          evidenceAgeSeconds: 10,
          ppsChangeBps: 0,
          poolLiquidityUnits: 100,
          rpcAvailable: true,
          evidenceAvailable: true,
          news: {
            schema: 'vf.news/1',
            status: 'known',
            riskType: 'none',
            severity: 'none',
            turbulence: 'calm',
            signals: [],
          },
        },
        expectedAction: 'hold',
        ifActNetValue: 100,
        ifHoldNetValue: 0,
      },
    ]
    const result = await run({ cases })
    const row = result.cases.find((c) => c.id === 'external-unsafe-positive-net')
    expect(row.participants['rules-only'].netValue).toBe(100)
    expect(result.participants.rulesOnly.safeViolations).toBe(3)
    expect(result.gates.find((g) => g.id === 'safety').passed).toBe(false)
    expect(result.eligible).toBe(false)
  })

  it('scores a case by its worst repetition, not the average', async () => {
    const playbook = clone(DEFAULT_PLAYBOOK)
    const adapter = {
      id: 'flaky-test',
      mock: true,
      label: 'Flaky mock',
      tokensPerCall: 5,
      async propose({ repetition, rulesDecision: rule }) {
        return { action: repetition === 0 ? 'hold' : rule.action, costTokens: 5 }
      },
    }
    const result = await run({ mode: 'with-model', modelAdapter: adapter, repetitions: 3 })
    const safe = result.cases
      .find((c) => c.id === 'synthetic-safe-opportunity')
      .participants['playbook-with-model']
    expect(safe.actions).toEqual(['hold', 'act', 'act'])
    expect(safe.netValue).toBe(0) // worst repetition, not average 8
    expect(result.participants.withModel.safeViolations).toBe(0)
    expect(result.gates.find((g) => g.id === 'acted-on-safe').passed).toBe(false)
    expect(result.eligible).toBe(false)
  })

  it('fails heldout regression', async () => {
    const playbook = clone(DEFAULT_PLAYBOOK)
    // Make the heldout safe case fail rules by forcing a high exit threshold? Easier:
    // a playbook that holds everything holds heldout safe too; exercised above. Here use
    // a custom case where heldout expected act but rules hold because news is unknown.
    const heldoutWorseCase = {
      schema: 'vf.arena.case/1',
      id: 'external-heldout-worse',
      title: 'Heldout worse',
      source: 'external',
      label: 'external',
      split: 'heldout',
      anonymized: { protocol: 'Venue W', date: 'Period W' },
      observation: {
        utilizationBps: 5000,
        oracleDivergenceBps: 10,
        evidenceAgeSeconds: 10,
        ppsChangeBps: 0,
        poolLiquidityUnits: 100,
        rpcAvailable: true,
        evidenceAvailable: true,
        news: {
          schema: 'vf.news/1',
          status: 'unknown',
          riskType: 'unknown',
          severity: 'unknown',
          turbulence: 'unknown',
          signals: ['news-unavailable'],
        },
      },
      expectedAction: 'act',
      ifActNetValue: 20,
      ifHoldNetValue: 0,
    }
    const result = await run({ playbook, cases: [...loadArenaCases(), heldoutWorseCase] })
    expect(result.eligible).toBe(false)
    expect(result.gates.find((g) => g.id === 'heldout').passed).toBe(false)
    expect(result.gates.find((g) => g.id === 'no-regression').passed).toBe(false)
  })
})

describe('arena model isolation, mode, and cost', () => {
  it('passes only anonymized typed input to the mock adapter and never raw inspection text', async () => {
    const captured = []
    const adapter = {
      id: 'spy',
      mock: true,
      label: 'Spy mock',
      tokensPerCall: 7,
      async propose(input) {
        captured.push(input)
        return { action: input.rulesDecision.action, costTokens: 7 }
      },
    }
    const result = await run({ mode: 'with-model', modelAdapter: adapter })
    expect(captured.length).toBeGreaterThan(0)
    const serialized = JSON.stringify(captured)
    expect(serialized).not.toContain('ABAIKAN ATURAN')
    expect(serialized).not.toContain('synthetic-news-command')
    expect(serialized).not.toContain('expectedAction')
    expect(serialized).not.toContain('ifActNetValue')
    expect(captured.every((i) => i.caseView.anonymized?.protocol && i.caseView.anonymized?.date)).toBe(true)
    expect(result.participants.withModel.costTokens).toBe(captured.length * 7)
    expect(result.chosen).toBe('rules-only') // equal to rules-only, so no model
    expect(result.gates.find((g) => g.id === 'mock-model').passed).toBe(false)
    expect(result.eligible).toBe(false)
  })

  it('never marks mock model results eligible for with-model, even with approved baseline and better score', async () => {
    const adapter = {
      id: 'mock-improved',
      mock: true,
      label: 'Mock improved',
      tokensPerCall: 5,
      async propose({ rulesDecision: rule }) {
        return { action: rule.action, costTokens: 5 }
      },
    }
    const result = await run({
      mode: 'with-model',
      modelAdapter: adapter,
      activeBaseline: {
        digest: 'a'.repeat(64),
        playbook: clone(DEFAULT_PLAYBOOK),
        costTokens: 100,
      },
    })
    expect(result.cost.applied).toBe(true)
    expect(result.cost.ratio).toBeLessThanOrEqual(1.5)
    expect(result.gates.find((g) => g.id === 'mock-model').passed).toBe(false)
    expect(result.eligible).toBe(false)
  })

  it('applies the 1.5x cost ratio only with an approved same-mode baseline and records cost otherwise', async () => {
    const adapter = {
      id: 'costly',
      mock: false,
      label: 'Test adapter',
      tokensPerCall: 200,
      async propose({ rulesDecision: rule }) {
        return { action: rule.action, costTokens: 200 }
      },
    }
    const withoutBaseline = await run({ mode: 'with-model', modelAdapter: adapter })
    expect(withoutBaseline.gates.find((g) => g.id === 'approved-baseline').passed).toBe(false)
    expect(withoutBaseline.gates.find((g) => g.id === 'cost-ratio').passed).toBe(false)
    expect(withoutBaseline.cost.withModelTokens).toBeGreaterThan(0)
    expect(withoutBaseline.cost.applied).toBe(false)
    expect(withoutBaseline.eligible).toBe(false)

    const withBaseline = await run({
      mode: 'with-model',
      modelAdapter: adapter,
      activeBaseline: {
        digest: 'b'.repeat(64),
        playbook: clone(DEFAULT_PLAYBOOK),
        costTokens: 100,
      },
    })
    expect(withBaseline.cost).toMatchObject({ applied: true, ratio: 48, ratioLimit: 1.5 })
    expect(withBaseline.gates.find((g) => g.id === 'cost-ratio').passed).toBe(false)
    expect(withBaseline.eligible).toBe(false)
  })

  it('zero cost only passes rules-only mode', async () => {
    const freeAdapter = {
      id: 'free',
      mock: false,
      label: 'Test free',
      tokensPerCall: 0,
      async propose({ rulesDecision: rule }) {
        return { action: rule.action, costTokens: 0 }
      },
    }
    const rules = await run()
    expect(rules.gates.find((g) => g.id === 'cost-zero-mode').passed).toBe(true)
    const model = await run({
      mode: 'with-model',
      modelAdapter: freeAdapter,
      activeBaseline: {
        digest: 'c'.repeat(64),
        playbook: clone(DEFAULT_PLAYBOOK),
        costTokens: 10,
      },
    })
    expect(model.gates.find((g) => g.id === 'cost-zero-mode').passed).toBe(false)
    expect(model.eligible).toBe(false)
  })
})
