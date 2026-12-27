import { describe, expect, it, vi } from 'vitest'
import { setVfApiKey } from '../vfKey.js'

describe('setVfApiKey persistence result', () => {
  it('returns true when the key is stored or removed successfully', () => {
    const storage = { setItem: vi.fn(), removeItem: vi.fn() }
    expect(setVfApiKey(' vf_test ', storage)).toBe(true)
    expect(storage.setItem).toHaveBeenCalledWith('vf_wallet_api_key', 'vf_test')
    expect(setVfApiKey('', storage)).toBe(true)
    expect(storage.removeItem).toHaveBeenCalledWith('vf_wallet_api_key')
  })

  it('returns false when storage throws on write or removal', () => {
    const failingSet = {
      setItem: vi.fn(() => {
        throw new Error('quota')
      }),
      removeItem: vi.fn(),
    }
    expect(setVfApiKey('vf_test', failingSet)).toBe(false)
    const failingRemove = {
      setItem: vi.fn(),
      removeItem: vi.fn(() => {
        throw new Error('denied')
      }),
    }
    expect(setVfApiKey('', failingRemove)).toBe(false)
  })

  it('returns false when storage is unavailable', () => {
    expect(setVfApiKey('vf_test', null)).toBe(false)
  })
})
