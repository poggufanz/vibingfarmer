// Tahap 0 corrective regression: legacy seed retirement migration must not
// reactivate intentionally retired zero-counter seeds; only old-metric proof or
// an explicit metric retirement reason reactivates, and post-migration manual
// retirements survive reloads.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getRules, upsertSeeds, retireRule, weight } from '../ruleStore.js'
import { allRuleIds, rulesForRole } from '../playbookRules.js'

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

describe('Tahap 0 — legacy seed retirement migration', () => {
  beforeEach(stubStorage)

  it('keeps intentionally retired legacy seeds retired while reactivating only metric-proven retirees', () => {
    stubStorage()
    upsertSeeds()
    const doc = JSON.parse(localStorage.getItem('yv_playbook_v2'))
    delete doc.evidenceVersion
    for (const r of doc.rules) delete r.evidenceEpoch
    const zero = doc.rules.find((r) => r.id === 'yield-uplift')
    zero.status = 'retired'
    zero.helpful = 0
    zero.harmful = 0
    zero.evals = 0
    const metric = doc.rules.find((r) => r.id === 'risk-calm-clear')
    metric.status = 'retired'
    metric.helpful = 0
    metric.harmful = 8
    metric.evals = 8
    const explicit = doc.rules.find((r) => r.id === 'mkt-gas-affordable')
    explicit.status = 'retired'
    explicit.helpful = 0
    explicit.harmful = 0
    explicit.evals = 0
    explicit.retirementReason = 'underperform'
    const subthreshold = doc.rules.find((r) => r.id === 'yld-tvl-adequate')
    subthreshold.status = 'retired'
    subthreshold.helpful = 0
    subthreshold.harmful = 2
    subthreshold.evals = 2
    const manualWithCounters = doc.rules.find((r) => r.id === 'mkt-signals-clear')
    manualWithCounters.status = 'retired'
    manualWithCounters.helpful = 1
    manualWithCounters.harmful = 8
    manualWithCounters.evals = 9
    manualWithCounters.retirementReason = 'manual'
    const manualAliasWithCounters = doc.rules.find((r) => r.id === 'rsk-gates-clear')
    manualAliasWithCounters.status = 'retired'
    manualAliasWithCounters.helpful = 0
    manualAliasWithCounters.harmful = 7
    manualAliasWithCounters.evals = 7
    manualAliasWithCounters.retiredReason = 'manual'
    localStorage.setItem('yv_playbook_v2', JSON.stringify(doc))

    const rules = getRules()
    expect(rules.find((r) => r.id === 'yield-uplift')).toMatchObject({
      status: 'retired',
      helpful: 0,
      harmful: 0,
      evals: 0,
    })
    expect(rules.find((r) => r.id === 'yield-uplift').legacyEvidence).toContainEqual(
      expect.objectContaining({ status: 'retired', helpful: 0, harmful: 0, evals: 0 })
    )
    expect(weight('yield-uplift')).toBe(0.5)
    expect(rulesForRole('yield').map((r) => r.id)).not.toContain('yield-uplift')
    expect(allRuleIds()).not.toContain('yield-uplift')
    expect(rules.find((r) => r.id === 'risk-calm-clear').status).toBe('active')
    expect(weight('risk-calm-clear')).toBe(1.0)
    expect(rules.find((r) => r.id === 'risk-calm-clear').legacyEvidence).toContainEqual(
      expect.objectContaining({ status: 'retired', helpful: 0, harmful: 8, evals: 8 })
    )
    expect(rules.find((r) => r.id === 'mkt-gas-affordable').status).toBe('active')
    expect(weight('mkt-gas-affordable')).toBe(1.0)
    expect(rules.find((r) => r.id === 'yld-tvl-adequate').status).toBe('retired')
    expect(weight('yld-tvl-adequate')).toBe(0.5)
    for (const id of ['mkt-signals-clear', 'rsk-gates-clear']) {
      expect(rules.find((r) => r.id === id).status, id).toBe('retired')
      expect(weight(id), id).toBe(0.5)
      expect(allRuleIds(), id).not.toContain(id)
      expect(rules.find((r) => r.id === id).legacyEvidence).toContainEqual(
        expect.objectContaining({ status: 'retired', retirementReason: 'manual' })
      )
    }
    expect(rules.find((r) => r.id === 'mkt-signals-clear').helpful).toBe(0)
    expect(rules.find((r) => r.id === 'mkt-signals-clear').harmful).toBe(0)
    expect(rules.find((r) => r.id === 'mkt-signals-clear').evals).toBe(0)

    const persisted = JSON.parse(localStorage.getItem('yv_playbook_v2'))
    expect(persisted.evidenceVersion).toBe(2)
    expect(persisted.rules.find((r) => r.id === 'yield-uplift').status).toBe('retired')
    expect(persisted.rules.find((r) => r.id === 'yield-uplift').helpful).toBe(0)

    retireRule('mkt-timing-favorable')
    expect(getRules().find((r) => r.id === 'mkt-timing-favorable')).toMatchObject({
      status: 'retired',
      retirementReason: 'manual',
    })
    expect(weight('mkt-timing-favorable')).toBe(0.5)
    // Reading again/localStorage reload must not reactivate a post-migration retirement.
    expect(getRules().find((r) => r.id === 'mkt-timing-favorable').status).toBe('retired')
    expect(
      JSON.parse(localStorage.getItem('yv_playbook_v2')).rules.find(
        (r) => r.id === 'mkt-timing-favorable'
      ).status
    ).toBe('retired')
  })
})
