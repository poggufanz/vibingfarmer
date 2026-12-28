import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  COMPILER_VERSION,
  canonicalJson,
  compilePlaybook,
  evaluateExitRules,
} from '../playbookCompiler.js'

const vector = JSON.parse(
  readFileSync(fileURLToPath(new URL('./playbookVector.json', import.meta.url)), 'utf8')
)
const clone = (v) => JSON.parse(JSON.stringify(v))
const valid = () => clone(vector.playbook)

const digestOf = async (playbook, compilerVersion = COMPILER_VERSION) =>
  (await compilePlaybook(playbook, { compilerVersion })).digest

describe('playbook compiler — fixed vector & canonicalization', () => {
  it('matches the fixed browser+server vector', async () => {
    const out = await compilePlaybook(vector.playbook, { compilerVersion: vector.compilerVersion })
    expect(out.ok).toBe(true)
    expect(out.canonical).toBe(vector.canonical)
    expect(out.digest).toBe(vector.digest)
    expect(out.digest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is invariant to key order anywhere in the object tree', async () => {
    const p = valid()
    const reversed = Object.fromEntries(Object.entries(p).reverse())
    reversed.limits = Object.fromEntries(Object.entries(p.limits).reverse())
    reversed.failurePolicy = Object.fromEntries(Object.entries(p.failurePolicy).reverse())
    reversed.exitRules = p.exitRules.map((r) => ({
      when: { value: r.when.value, op: r.when.op, field: r.when.field },
      action: r.action,
      id: r.id,
    }))
    expect(await digestOf(reversed)).toBe(vector.digest)
  })

  it('normalizes strings to NFC before hashing and storing', async () => {
    const composed = valid()
    composed.name = 'Caf\u00e9 plan'
    const decomposed = valid()
    decomposed.name = 'Cafe\u0301 plan'
    expect(await digestOf(decomposed)).toBe(await digestOf(composed))
    const out = await compilePlaybook(decomposed)
    expect(out.playbook.name).toBe('Caf\u00e9 plan')
  })

  it('changes digest when any valid field changes, including arrays/compiler version', async () => {
    const cases = [
      ['name', (p) => (p.name += ' v2')],
      ['goal', (p) => (p.goal += ' aman')],
      ['guidance', (p) => (p.guidance += ' ')],
      ['maxTrancheBps', (p) => (p.limits.maxTrancheBps = 1001)],
      ['minIntervalSeconds', (p) => (p.limits.minIntervalSeconds = 86401)],
      ['maxPoolUtilizationBps', (p) => (p.limits.maxPoolUtilizationBps = 8501)],
      ['maxEvidenceAgeSeconds', (p) => (p.limits.maxEvidenceAgeSeconds = 901)],
      ['ladder capBps', (p) => (p.ladder[1].capBps = 5000)],
      ['ladder minRuns', (p) => (p.ladder[1].minRuns = 4)],
      ['ladder minAgeSeconds', (p) => (p.ladder[1].minAgeSeconds = 259201)],
      ['exitRules order', (p) => p.exitRules.reverse()],
      ['exitRule id', (p) => (p.exitRules[0].id = 'pool-crowded-2')],
      ['exitRule field', (p) => (p.exitRules[0].when.field = 'poolLiquidityUnits')],
      ['exitRule op', (p) => (p.exitRules[0].when.op = '>')],
      ['exitRule value', (p) => (p.exitRules[0].when.value = 9501)],
      ['exitRules length', (p) => p.exitRules.pop()],
    ]
    for (const [label, mutate] of cases) {
      const p = valid()
      mutate(p)
      const out = await compilePlaybook(p)
      expect(out.ok, label).toBe(true)
      expect(out.digest, label).not.toBe(vector.digest)
    }
    expect(await digestOf(valid(), 'vf.playbook.compiler/2')).not.toBe(vector.digest)
  })

  it('canonicalJson sorts keys by code unit and preserves arrays', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }], A: 5 })).toBe(
      '{"A":5,"a":[2,{"c":4,"d":3}],"b":1}'
    )
    expect(() => canonicalJson({ x: undefined })).toThrow()
    expect(() => canonicalJson({ x: Number.NaN })).toThrow()
  })
})

describe('playbook compiler — validation', () => {
  it('rejects unknown fields at every level', async () => {
    const mutations = [
      (p) => (p.extra = 1),
      (p) => (p.limits.extra = 1),
      (p) => (p.ladder[0].extra = 1),
      (p) => (p.exitRules[0].extra = 1),
      (p) => (p.exitRules[0].when.extra = 1),
      (p) => (p.failurePolicy.extra = 1),
    ]
    for (const mutate of mutations) {
      const p = valid()
      mutate(p)
      const out = await compilePlaybook(p)
      expect(out.ok).toBe(false)
      expect(out.errors.join(' ')).toMatch(/unknown field/)
    }
  })

  it('rejects invalid types, unsafe integers, bad bounds, and duplicate/invalid exit rules', async () => {
    const bad = [
      (p) => (p.schema = 'vf.playbook/2'),
      (p) => (p.name = 3),
      (p) => (p.name = '   '),
      (p) => (p.guidance = 3),
      (p) => (p.limits = null),
      (p) => (p.limits.maxTrancheBps = 1.5),
      (p) => (p.limits.maxTrancheBps = Number.MAX_SAFE_INTEGER + 1),
      (p) => (p.limits.maxTrancheBps = 0),
      (p) => (p.limits.maxPoolUtilizationBps = 10001),
      (p) => (p.limits.maxEvidenceAgeSeconds = 0),
      (p) => (p.ladder = []),
      (p) =>
        (p.ladder = [1, 2, 3, 4, 5].map((cap) => ({ capBps: cap, minRuns: 0, minAgeSeconds: 0 }))),
      (p) => (p.ladder[1].capBps = 500),
      (p) => (p.ladder[0].minRuns = -1),
      (p) => (p.exitRules[1].id = p.exitRules[0].id),
      (p) => (p.exitRules[0].id = 'Bad ID'),
      (p) => (p.exitRules[0].action = 'withdraw'),
      (p) => (p.exitRules[0].when.field = 'unknownField'),
      (p) => (p.exitRules[0].when.op = '='),
      (p) => (p.exitRules[0].when.value = '9500'),
      (p) => (p.exitRules[0].when.value = 10001),
      (p) => (p.exitRules = 'x'),
      (p) => (p.failurePolicy.missingEvidence = 'deposit'),
      (p) => (p.failurePolicy.modelUnavailable = 'average'),
    ]
    for (const mutate of bad) {
      const p = valid()
      mutate(p)
      const out = await compilePlaybook(p)
      expect(out.ok).toBe(false)
      expect(out.digest).toBeNull()
      expect(out.errors.length).toBeGreaterThan(0)
    }
  })

  it('allows omitted guidance and defaults it to empty string', async () => {
    const p = valid()
    delete p.guidance
    const out = await compilePlaybook(p)
    expect(out.ok).toBe(true)
    expect(out.playbook.guidance).toBe('')
  })
})

describe('playbook compiler — guidance conflicts', () => {
  it('blocks clear-unit numeric conflicts with limits', async () => {
    const cases = [
      ['Setor maksimal 20% per tranche.', /maxTranche/],
      ['Jangan masuk bila utilisasi di atas 90%.', /maxPoolUtilization/],
      ['Jeda minimal 1 menit antar setoran.', /minInterval/],
      ['Bukti harus lebih muda dari 30 menit.', /maxEvidenceAge/],
    ]
    for (const [guidance, pattern] of cases) {
      const p = valid()
      p.guidance = guidance
      const out = await compilePlaybook(p)
      expect(out.ok, guidance).toBe(false)
      expect(out.errors.join(' '), guidance).toMatch(pattern)
    }
  })

  it('keeps vague/non-conflicting language as warnings only', async () => {
    const p = valid()
    p.guidance = 'Tunda masuk jika kondisi pasar tidak jelas. Setor 500 USDC saja.'
    const out = await compilePlaybook(p)
    expect(out.ok).toBe(true)
    expect(out.warnings.length).toBeGreaterThan(0)
  })

  it('does not reject guidance that matches or is stricter than limits', async () => {
    for (const guidance of [
      'Setor maksimal 10% per tranche.',
      'Jangan masuk bila utilisasi di atas 85%.',
      'Jeda minimal 1 hari antar setoran.',
      'Bukti harus lebih muda dari 15 menit.',
    ]) {
      const p = valid()
      p.guidance = guidance
      const out = await compilePlaybook(p)
      expect(out.ok, guidance).toBe(true)
    }
  })
})

describe('playbook compiler — deterministic exit rules', () => {
  const rules = [
    {
      id: 'pool-crowded',
      when: { field: 'utilizationBps', op: '>=', value: 9500 },
      action: 'exit_all',
    },
    {
      id: 'oracle-diverged',
      when: { field: 'oracleDivergenceBps', op: '>=', value: 2500 },
      action: 'exit_all',
    },
  ]

  it('triggers exit_all only from typed observation comparisons', () => {
    expect(
      evaluateExitRules(rules, { utilizationBps: 9499, oracleDivergenceBps: 10 })
    ).toMatchObject({
      action: 'hold',
      exit: false,
      warnings: [],
    })
    expect(
      evaluateExitRules(rules, { utilizationBps: 9500, oracleDivergenceBps: 10 })
    ).toMatchObject({
      action: 'exit_all',
      exit: true,
      triggered: ['pool-crowded'],
    })
  })

  it('unreadable fields hold with warnings and never trigger/assume safe', () => {
    const out = evaluateExitRules(rules, { utilizationBps: 9999 })
    expect(out.action).toBe('hold')
    expect(out.exit).toBe(false)
    expect(out.triggered).toEqual([])
    expect(out.warnings).toEqual([
      { code: 'field-unreadable', field: 'oracleDivergenceBps', ruleId: 'oracle-diverged' },
    ])
    // Even when another rule would trigger, an unreadable field makes the whole result hold.
    const bad = evaluateExitRules(rules, { utilizationBps: '9999', oracleDivergenceBps: 9999 })
    expect(bad.action).toBe('hold')
    expect(bad.exit).toBe(false)
    expect(bad.warnings).toHaveLength(1)
  })
})
