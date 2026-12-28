import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  COMPILER_VERSION,
  canonicalJson,
  compilePlaybook,
  evaluateExitRules,
  projectPlaybookExitRules,
  projectPlaybookForContract,
  projectPlaybookForModel,
} from '../playbookCompiler.js'
import { DEFAULT_PLAYBOOK } from '../playbookDefaults.js'

const vector = JSON.parse(
  readFileSync(fileURLToPath(new URL('./playbookVector.json', import.meta.url)), 'utf8')
)
const clone = (v) => JSON.parse(JSON.stringify(v))
const valid = () => clone(vector.playbook)

const digestOf = async (playbook, compilerVersion = COMPILER_VERSION) =>
  (await compilePlaybook(playbook, { compilerVersion })).digest

describe('playbook compiler — fixed vector & canonicalization', () => {
  it('matches the fixed browser+server vector and the English default draft', async () => {
    expect(vector.playbook).toEqual(DEFAULT_PLAYBOOK)
    const out = await compilePlaybook(vector.playbook, { compilerVersion: vector.compilerVersion })
    expect(out.ok).toBe(true)
    expect(out.canonical).toBe(vector.canonical)
    expect(out.digest).toBe(vector.digest)
    expect(out.digest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('keeps the legacy fixed vector digest unchanged for the same playbook data', async () => {
    const legacy = valid()
    legacy.name = 'Masuk pelan, keluar cepat'
    legacy.goal = 'Bunga pinjaman USDC dengan likuiditas terjaga'
    legacy.guidance = 'Tunda masuk jika kepadatan pool naik pada tiga pembacaan terakhir.'
    const out = await compilePlaybook(legacy, { compilerVersion: 'vf.playbook.compiler/1' })
    expect(out.ok).toBe(true)
    expect(out.digest).toBe('89c5b7d350146d3f77edbe04ad204fe4caf4e1e0962e045468daf4e6d6858a68')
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

  it('normalizes object keys to NFC before code-unit sorting and rejects NFC collisions', () => {
    expect(canonicalJson({ 'e\u0301': 1, z: 2 })).toBe('{"z":2,"\u00e9":1}')
    expect(canonicalJson({ z: 2, 'e\u0301': 1 })).toBe('{"z":2,"\u00e9":1}')
    expect(() => canonicalJson({ 'e\u0301': 1, '\u00e9': 2 })).toThrow(/collision/)
  })

  it('projects only guidance to the model and only limits/ladder to the contract', async () => {
    const out = await compilePlaybook(vector.playbook)
    const modelView = projectPlaybookForModel(out.playbook)
    expect(Object.keys(modelView)).toEqual(['guidance'])
    expect(modelView.guidance).toBe(vector.playbook.guidance)
    const contractView = projectPlaybookForContract(out.playbook)
    expect(Object.keys(contractView).sort()).toEqual(['ladder', 'limits'])
    expect(contractView.limits).toEqual(out.playbook.limits)
    expect(contractView.ladder).toEqual(out.playbook.ladder)
    expect(projectPlaybookExitRules(out.playbook)).toEqual(out.playbook.exitRules)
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

  it('parses decimals, comma decimals, persen, and bps with the right limit context', async () => {
    const bad = [
      ['Setor maksimal 20.5% per tranche.', /maxTranche/],
      ['Setor maksimal 20,5% per tranche.', /maxTranche/],
      ['Setor maksimal 20 persen per tranche.', /maxTranche/],
      ['Tranche maksimal 1500 bps.', /maxTranche/],
      ['Utilisasi maksimal 9000 bps.', /maxPoolUtilization/],
      ['Utilisasi tidak boleh di atas 90%.', /maxPoolUtilization/],
    ]
    for (const [guidance, pattern] of bad) {
      const p = valid()
      p.guidance = guidance
      const out = await compilePlaybook(p)
      expect(out.ok, guidance).toBe(false)
      expect(out.errors.join(' '), guidance).toMatch(pattern)
    }
    const good = [
      'Tranche maksimal 500 bps.',
      'Utilisasi maksimal 500 bps.',
      'Jangan setor saat utilisasi di atas 50%.',
      'Setor maksimal 10% per tranche.',
      'Jangan masuk saat utilisasi melebihi 85%.',
    ]
    for (const guidance of good) {
      const p = valid()
      p.guidance = guidance
      const out = await compilePlaybook(p)
      expect(out.ok, guidance).toBe(true)
    }
  })

  it('classifies each number in a mixed clause by its own subject and warns on ambiguous/no context', async () => {
    const p = valid()
    p.guidance = 'Setor maksimal 20% saat utilisasi di atas 90%.'
    const out = await compilePlaybook(p)
    expect(out.ok).toBe(false)
    expect(out.errors.some((e) => /maxTranche/.test(e))).toBe(true)
    expect(out.errors.some((e) => /maxPoolUtilization/.test(e))).toBe(true)

    const vague = valid()
    vague.guidance = 'Nilai 20% untuk batas ini dan 500 unit lain.'
    const vagueOut = await compilePlaybook(vague)
    expect(vagueOut.ok).toBe(true)
    expect(vagueOut.warnings).toContain('guidance-number-without-known-limit-context')
    expect(vagueOut.warnings).toContain('guidance-number-without-clear-unit')
  })

  it('warns on genuinely ambiguous subject contexts without blocking, and still rejects clear >100% conflicts', async () => {
    for (const [guidance, warning] of [
      ['Batas 50% antara utilisasi dan setor.', 'guidance-number-context-ambiguous'],
      ['Batas 50% antara setor dan utilisasi.', 'guidance-number-context-ambiguous'],
      ['Antara utilisasi dan setor 50%.', 'guidance-number-context-ambiguous'],
      ['Batas 30 menit antara jeda dan bukti.', 'guidance-time-context-ambiguous'],
      ['Antara jeda dan bukti 30 menit.', 'guidance-time-context-ambiguous'],
    ]) {
      const p = valid()
      p.guidance = guidance
      const out = await compilePlaybook(p)
      expect(out.ok, guidance).toBe(true)
      expect(out.errors, guidance).toEqual([])
      expect(out.warnings, guidance).toContain(warning)
    }

    const safe = valid()
    safe.guidance = 'Jangan setor saat utilisasi di atas 50%.'
    const safeOut = await compilePlaybook(safe)
    expect(safeOut.ok).toBe(true)
    expect(safeOut.errors).toEqual([])
    expect(safeOut.warnings).not.toContain('guidance-number-context-ambiguous')

    const mixed = valid()
    mixed.guidance = 'Setor 20% dan utilisasi 90%.'
    const mixedOut = await compilePlaybook(mixed)
    expect(mixedOut.ok).toBe(false)
    expect(mixedOut.errors.some((e) => /maxTranche/.test(e))).toBe(true)
    expect(mixedOut.errors.some((e) => /maxPoolUtilization/.test(e))).toBe(true)

    for (const [guidance, pattern] of [
      ['Setor maksimal 150% per tranche.', /maxTranche/],
      ['Utilisasi di atas 150%.', /maxPoolUtilization/],
    ]) {
      const p = valid()
      p.guidance = guidance
      const out = await compilePlaybook(p)
      expect(out.ok, guidance).toBe(false)
      expect(out.errors.join(' '), guidance).toMatch(pattern)
      expect(out.warnings, guidance).toContain('guidance-percent-out-of-range')
    }
  })

  it('handles time units and interval vs evidence contexts', async () => {
    const bad = [
      ['Jeda minimal 1 menit antar setoran.', /minInterval/],
      ['Jeda minimal 500 ms antar setoran.', /minInterval/],
      ['Bukti harus lebih muda dari 30 menit.', /maxEvidenceAge/],
      ['Data harus segar maksimal 2 jam.', /maxEvidenceAge/],
    ]
    for (const [guidance, pattern] of bad) {
      const p = valid()
      p.guidance = guidance
      const out = await compilePlaybook(p)
      expect(out.ok, guidance).toBe(false)
      expect(out.errors.join(' '), guidance).toMatch(pattern)
    }
    for (const guidance of [
      'Jeda minimal 1 hari antar setoran.',
      'Bukti harus lebih muda dari 15 menit.',
      'Tunggu 1 jam sebelum setor berikutnya, lalu jeda 1 hari.',
    ]) {
      const p = valid()
      p.guidance = guidance
      const out = await compilePlaybook(p)
      if (guidance.startsWith('Tunggu')) {
        expect(out.ok, guidance).toBe(false)
      } else {
        expect(out.ok, guidance).toBe(true)
      }
    }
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

  it('returns readable triggers together with warnings and holds only when nothing readable triggered', () => {
    const out = evaluateExitRules(rules, { utilizationBps: 9999 })
    expect(out).toMatchObject({
      action: 'exit_all',
      exit: true,
      triggered: ['pool-crowded'],
      warnings: [
        { code: 'field-unreadable', field: 'oracleDivergenceBps', ruleId: 'oracle-diverged' },
      ],
    })
    // One unreadable field invalidates only its own rule; another readable trigger still exits.
    const bad = evaluateExitRules(rules, { utilizationBps: '9999', oracleDivergenceBps: 9999 })
    expect(bad).toMatchObject({
      action: 'exit_all',
      exit: true,
      triggered: ['oracle-diverged'],
      warnings: [{ code: 'field-unreadable', field: 'utilizationBps', ruleId: 'pool-crowded' }],
    })
    const hold = evaluateExitRules(rules, { utilizationBps: '9999', oracleDivergenceBps: null })
    expect(hold).toMatchObject({ action: 'hold', exit: false, triggered: [] })
    expect(hold.warnings).toHaveLength(2)
  })
})
