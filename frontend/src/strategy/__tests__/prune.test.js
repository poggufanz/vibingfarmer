// frontend/src/strategy/prune.test.js
import { describe, it, expect } from 'vitest'
import { prunePass, PRUNE_CFG } from '../prune.js'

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

describe('prunePass', () => {
  it('keeps a rule below MIN_EVALS even if harmful-heavy', () => {
    const out = prunePass([rule({ helpful: 0, harmful: 3, evals: 3 })])
    expect(out.length).toBe(1)
  })

  it('keeps a grown candidate harmful-heavy past MIN_EVALS as candidate history without deleting it', () => {
    const out = prunePass([rule({ helpful: 1, harmful: 6, evals: 7 })])
    expect(out.length).toBe(1)
    expect(out[0].status).toBe('candidate')
    expect(out[0].helpful).toBe(1)
    expect(out[0].harmful).toBe(6)
  })

  it('retires (not deletes) a seed rule that underperforms', () => {
    const out = prunePass([rule({ origin: 'seed', helpful: 1, harmful: 6, evals: 7 })])
    expect(out.length).toBe(1)
    expect(out[0].status).toBe('retired')
  })

  it('a healthy grown rule remains a candidate, never promoted to active', () => {
    const out = prunePass([rule({ helpful: 8, harmful: 1, evals: 9 })])
    expect(out[0].status).toBe('candidate')
    expect(out.length).toBe(1)
  })

  it('reactivates a retired rule that recovered (helpful >= harmful)', () => {
    const out = prunePass([
      rule({ origin: 'seed', status: 'retired', helpful: 5, harmful: 4, evals: 9 }),
    ])
    expect(out[0].status).toBe('active')
  })

  it('respects custom config for seed retirement and preserves candidates', () => {
    const seed = prunePass([rule({ origin: 'seed', helpful: 0, harmful: 3, evals: 3 })], {
      MIN_EVALS: 2,
      HARM_RATIO: 2,
    })
    expect(seed[0].status).toBe('retired')
    const candidate = prunePass([rule({ helpful: 0, harmful: 3, evals: 3 })], {
      MIN_EVALS: 2,
      HARM_RATIO: 2,
    })
    expect(candidate).toHaveLength(1)
    expect(candidate[0].status).toBe('candidate')
  })

  it('exposes default config constants', () => {
    expect(PRUNE_CFG.MIN_EVALS).toBe(5)
    expect(PRUNE_CFG.HARM_RATIO).toBe(2)
  })
})

describe('prunePass retirement safety', () => {
  it('never reactivates a retired seed with zero evidence and keeps weight influence off', () => {
    const out = prunePass([
      rule({
        origin: 'seed',
        status: 'retired',
        helpful: 0,
        harmful: 0,
        evals: 0,
        retirementReason: 'manual',
      }),
    ])
    expect(out[0].status).toBe('retired')
    expect(out[0].retirementReason).toBe('manual')
  })

  it('retiring a seed records the underperform reason', () => {
    const out = prunePass([rule({ origin: 'seed', helpful: 1, harmful: 6, evals: 7 })])
    expect(out[0]).toMatchObject({ status: 'retired', retirementReason: 'underperform' })
  })

  it('never reactivates or overwrites a manual-retired seed with nonzero or harmful counters', () => {
    const recovered = prunePass([
      rule({
        origin: 'seed',
        status: 'retired',
        retirementReason: 'manual',
        helpful: 2,
        harmful: 0,
        evals: 2,
      }),
    ])
    expect(recovered[0]).toMatchObject({
      status: 'retired',
      retirementReason: 'manual',
      helpful: 2,
      harmful: 0,
    })
    const alias = prunePass([
      rule({
        origin: 'seed',
        status: 'retired',
        retiredReason: 'manual',
        helpful: 5,
        harmful: 1,
        evals: 6,
      }),
    ])
    expect(alias[0]).toMatchObject({ status: 'retired', retiredReason: 'manual' })
    const heavy = prunePass([
      rule({
        origin: 'seed',
        status: 'retired',
        retirementReason: 'manual',
        helpful: 0,
        harmful: 10,
        evals: 10,
      }),
    ])
    expect(heavy[0]).toMatchObject({ status: 'retired', retirementReason: 'manual' })
  })
})
