import { beforeEach, describe, expect, it } from 'vitest'
import { saveSnapshot, loadLatestSnapshot, diffMarket } from '../councilMonitor.js'

function memoryStorage() {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  }
}

describe('council monitor snapshots', () => {
  beforeEach(() => {
    globalThis.localStorage = memoryStorage()
  })

  it('persists result VaR/CVaR so diffMarket can detect a later VaR change', () => {
    saveSnapshot(
      { verdict: 'keep', VaR: -10, CVaR: -12 },
      { apyByVault: {}, turbulence: 'calm', gasGwei: 0 }
    )
    expect(loadLatestSnapshot().marketData).toMatchObject({ VaR: -10, CVaR: -12 })

    const diff = diffMarket(
      { apyByVault: {}, turbulence: 'calm', gasGwei: 0, estimatedVaR: -1, estimatedCVaR: -1.2 },
      loadLatestSnapshot()
    )
    expect(diff.reasons.some((reason) => /VaR changed/i.test(reason))).toBe(true)
  })
})
