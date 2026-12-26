import { describe, it, expect } from 'vitest'
import { agoText } from '../consoleUtils.js'

describe('consoleUtils', () => {
  it('agoText buckets', () => {
    const now = 1_000_000_000_000
    expect(agoText(null, now)).toBe('-')
    expect(agoText(now - 12_000, now)).toBe('12s ago')
    expect(agoText(now - 3 * 60_000, now)).toBe('3 min ago')
    expect(agoText(now - 2 * 3_600_000, now)).toBe('2 hr ago')
  })
})
