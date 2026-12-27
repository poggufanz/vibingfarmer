// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

beforeEach(async () => {
  Reflect.deleteProperty(globalThis, 'chrome')
  globalThis.localStorage.clear()
  vi.resetModules()
  await import('../chromeShim.js')
})

afterEach(() => {
  globalThis.localStorage.clear()
  Reflect.deleteProperty(globalThis, 'chrome')
})

describe('chromeShim storage', () => {
  it('round-trips strings, empty strings, JSON-like strings, numbers, null, and objects', async () => {
    const storage = globalThis.chrome.storage.local
    await storage.set({
      numericString: '123',
      empty: '',
      stringifyLike: '{"a":1}',
      text: 'hello',
      num: 123,
      nil: null,
      obj: { a: 1 },
    })

    expect(await storage.get('numericString')).toEqual({ numericString: '123' })
    expect(await storage.get('empty')).toEqual({ empty: '' })
    expect(await storage.get('stringifyLike')).toEqual({ stringifyLike: '{"a":1}' })
    expect(await storage.get('text')).toEqual({ text: 'hello' })
    expect(await storage.get('num')).toEqual({ num: 123 })
    expect(await storage.get('nil')).toEqual({ nil: null })
    expect(await storage.get('obj')).toEqual({ obj: { a: 1 } })
  })

  it('reads arrays, all keys, and default objects consistently with set', async () => {
    const storage = globalThis.chrome.storage.local
    await storage.set({ a: '1', b: '', c: null })

    expect(await storage.get(['a', 'b'])).toEqual({ a: '1', b: '' })
    expect(await storage.get({ a: 'fallback', missing: 'default' })).toEqual({
      a: '1',
      missing: 'default',
    })
    expect(await storage.get()).toEqual({ a: '1', b: '', c: null })
  })
})
