import { beforeEach, describe, expect, it } from 'vitest'
import {
  saveSnapshot,
  loadLatestSnapshot,
  diffMarket,
  canStartCouncilAiAttempt,
  councilAiCooldownRemaining,
  recordCouncilAiAttempt,
  COUNCIL_AI_COOLDOWN_MS,
} from '../councilMonitor.js'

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

describe('council monitor AI cooldown', () => {
  beforeEach(() => {
    globalThis.localStorage = memoryStorage()
  })

  it('persists one 15-minute cooldown per account and allows exactly one attempt after it', () => {
    const startedAt = 1_000_000
    expect(canStartCouncilAiAttempt('GACCOUNT', startedAt)).toBe(true)
    recordCouncilAiAttempt('GACCOUNT', startedAt)
    expect(canStartCouncilAiAttempt('GACCOUNT', startedAt + COUNCIL_AI_COOLDOWN_MS - 1)).toBe(false)
    expect(councilAiCooldownRemaining('GACCOUNT', startedAt + 60_000)).toBe(840_000)
    expect(canStartCouncilAiAttempt('GACCOUNT', startedAt + COUNCIL_AI_COOLDOWN_MS)).toBe(true)
    expect(canStartCouncilAiAttempt('GOTHER', startedAt + 1)).toBe(true)
  })

  it('keeps the cooldown when localStorage rejects the write', () => {
    globalThis.localStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
      removeItem: () => {},
    }
    recordCouncilAiAttempt('GBLOCKED', 1_000)
    expect(canStartCouncilAiAttempt('GBLOCKED', 2_000)).toBe(false)
    expect(canStartCouncilAiAttempt('GBLOCKED', 1_000 + COUNCIL_AI_COOLDOWN_MS)).toBe(true)
  })
})
