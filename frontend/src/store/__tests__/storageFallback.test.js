// Contract for the shared localStorage-with-in-memory-fallback helper.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStorageFallback } from '../storageFallback.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createStorageFallback', () => {
  it('prefers injected storage and round-trips JSON maps', () => {
    const store = new Map()
    const injected = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    }
    const fallback = createStorageFallback()
    expect(fallback.readJson('k', injected)).toEqual({})
    expect(fallback.writeJson('k', { a: 1 }, injected)).toBe(true)
    expect(fallback.readJson('k', injected)).toEqual({ a: 1 })
    expect(store.get('k')).toBe('{"a":1}')
  })

  it('falls back to its own in-memory storage when localStorage is absent', () => {
    vi.stubGlobal('localStorage', undefined)
    const fallback = createStorageFallback()
    expect(fallback.writeJson('k', { a: 1 })).toBe(true)
    expect(fallback.readJson('k')).toEqual({ a: 1 })
    expect(fallback.getItem('k')).toBe('{"a":1}')
    expect(fallback.setItem('raw', 'value')).toBe(true)
    expect(fallback.getItem('raw')).toBe('value')
  })

  it('falls back to memory when the localStorage getter throws', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError')
      },
    })
    try {
      const fallback = createStorageFallback()
      expect(fallback.writeJson('k', [1, 2])).toBe(true)
      expect(fallback.readJson('k')).toEqual([1, 2])
    } finally {
      if (original) Object.defineProperty(globalThis, 'localStorage', original)
      else delete globalThis.localStorage
    }
  })

  it('reads corrupt JSON as an empty object and never throws on read/write failures', () => {
    const fallback = createStorageFallback()
    const corrupt = { getItem: () => '{not json', setItem: () => {} }
    expect(fallback.readJson('k', corrupt)).toEqual({})

    const failing = {
      getItem: () => {
        throw new Error('read denied')
      },
      setItem: () => {
        throw new Error('write denied')
      },
    }
    expect(fallback.readJson('k', failing)).toEqual({})
    expect(fallback.writeJson('k', { a: 1 }, failing)).toBe(false)
    expect(fallback.getItem('k', failing)).toBeNull()
    expect(fallback.setItem('k', 'v', failing)).toBe(false)
  })
})
