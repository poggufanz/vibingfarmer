// frontend/src/strategy/merge.test.js
import { describe, it, expect } from 'vitest'
import { mergePass, trigramCosine, MERGE_CFG } from '../merge.js'

const rule = (over) => ({
  id: 'r',
  role: 'yield',
  category: 'strategy',
  text: 't',
  helpful: 0,
  harmful: 0,
  evals: 0,
  status: 'active',
  origin: 'grown',
  createdAt: 1,
  ...over,
})

describe('trigramCosine', () => {
  it('is 1.0 for identical text and lower for different text', () => {
    expect(trigramCosine('gas is high', 'gas is high')).toBeCloseTo(1.0, 5)
    expect(trigramCosine('gas is high now', 'gas is high right now')).toBeGreaterThan(0.6)
    expect(trigramCosine('deposit on uplift', 'turbulent regime veto')).toBeLessThan(0.3)
  })
})

describe('mergePass', () => {
  it('merges near-duplicate same-role rules: oldest id, summed counters', () => {
    const out = mergePass([
      rule({
        id: 'old',
        text: 'Avoid deposits when gas is very high',
        helpful: 2,
        harmful: 1,
        evals: 3,
        createdAt: 1,
      }),
      rule({
        id: 'new',
        text: 'Avoid deposits when gas is very high now',
        helpful: 3,
        harmful: 0,
        evals: 3,
        createdAt: 9,
      }),
    ])
    expect(out.length).toBe(1)
    expect(out[0].id).toBe('old')
    expect(out[0].helpful).toBe(5)
    expect(out[0].harmful).toBe(1)
    expect(out[0].evals).toBe(6)
  })

  it('never merges across roles even if text is identical', () => {
    const out = mergePass([
      rule({ id: 'a', role: 'yield', text: 'identical text here' }),
      rule({ id: 'b', role: 'risk', text: 'identical text here' }),
    ])
    expect(out.length).toBe(2)
  })

  it('a seed+grown collision keeps the seed untouched and the grown rule as a separate candidate', () => {
    const seed = rule({
      id: 'seed-1',
      origin: 'seed',
      text: 'Gas cost is small relative to yield',
      createdAt: 1,
    })
    const out = mergePass([
      seed,
      rule({
        id: 'grown-1',
        origin: 'grown',
        text: 'Gas cost is small relative to the yield',
        createdAt: 9,
      }),
    ])
    expect(out.length).toBe(2)
    expect(out.find((r) => r.id === 'seed-1')).toEqual(seed)
    expect(out.find((r) => r.id === 'grown-1')).toMatchObject({
      origin: 'grown',
      status: 'candidate',
    })
  })

  it('leaves dissimilar rules untouched', () => {
    const out = mergePass([
      rule({ id: 'a', text: 'deposit on risk-adjusted uplift' }),
      rule({ id: 'b', text: 'withdraw in turbulent regime' }),
    ])
    expect(out.length).toBe(2)
  })

  it('exposes default config', () => {
    expect(MERGE_CFG.THRESHOLD).toBe(0.8)
  })
})

describe('mergePass legacy evidence history', () => {
  it('combines and deduplicates legacyEvidence from every merged candidate', () => {
    const a = rule({
      id: 'older',
      origin: 'grown',
      status: 'candidate',
      text: 'Avoid deposits when gas is very high',
      helpful: 0,
      harmful: 0,
      evals: 0,
      createdAt: 1,
      legacyEvidence: [{ helpful: 2, harmful: 1, evals: 3, status: 'active', evidenceEpoch: 1 }],
    })
    const b = rule({
      id: 'newer',
      origin: 'grown',
      status: 'candidate',
      text: 'Avoid deposits when gas is very high now',
      helpful: 0,
      harmful: 0,
      evals: 0,
      createdAt: 9,
      legacyEvidence: [
        { helpful: 2, harmful: 1, evals: 3, status: 'active', evidenceEpoch: 1 },
        { helpful: 0, harmful: 6, evals: 6, status: 'retired', evidenceEpoch: 1 },
      ],
    })
    const out = mergePass([a, b])
    expect(out).toHaveLength(1)
    expect(out[0].legacyEvidence).toEqual([
      { helpful: 2, harmful: 1, evals: 3, status: 'active', evidenceEpoch: 1 },
      { helpful: 0, harmful: 6, evals: 6, status: 'retired', evidenceEpoch: 1 },
    ])
    // Re-merging/reloading must keep the same snapshots without duplicating them.
    const again = mergePass([...out, { ...a, legacyEvidence: a.legacyEvidence }])
    expect(again).toHaveLength(1)
    expect(again[0].legacyEvidence).toHaveLength(2)
  })

  it('preserves legacyEvidence from all seed members of a merged seed cluster', () => {
    const seedA = rule({
      id: 'seed-a',
      origin: 'seed',
      status: 'active',
      text: 'Gas cost is small relative to yield',
      createdAt: 1,
      legacyEvidence: [{ helpful: 4, harmful: 1, evals: 5, status: 'active', evidenceEpoch: 1 }],
    })
    const seedB = rule({
      id: 'seed-b',
      origin: 'seed',
      status: 'active',
      text: 'Gas cost is small relative to the yield',
      createdAt: 2,
      legacyEvidence: [{ helpful: 3, harmful: 2, evals: 5, status: 'active', evidenceEpoch: 1 }],
    })
    const out = mergePass([seedA, seedB])
    expect(out).toHaveLength(1)
    expect(out[0].legacyEvidence).toHaveLength(2)
    expect(out[0].legacyEvidence).toEqual(
      expect.arrayContaining(seedA.legacyEvidence.concat(seedB.legacyEvidence))
    )
  })
})
