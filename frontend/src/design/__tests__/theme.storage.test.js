// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readStoredTheme, storeTheme } from '../theme.js'

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('stored theme', () => {
  it('opens dark until a choice is saved, then keeps the choice', () => {
    expect(readStoredTheme()).toBe('forest')
    storeTheme('day-field')
    expect(readStoredTheme()).toBe('day-field')
  })

  it('still works when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(readStoredTheme()).toBe('forest')
    expect(() => storeTheme('day-field')).not.toThrow()
  })
})
