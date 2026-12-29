// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SECRET_KEYS,
  SECRET_STORAGE_KEYS,
  SETTINGS_DEFAULTS,
  SETTINGS_KEYS,
  clearAllSavedKeys,
  loadSettings,
  onSettingsChange,
  saveSetting,
} from '../settingsStore.js'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  clearAllSavedKeys()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('settingsStore string persistence', () => {
  it('bounds monitor thresholds on both load and save', () => {
    localStorage.setItem(SETTINGS_KEYS.apyDriftThreshold, '-1')
    localStorage.setItem(SETTINGS_KEYS.varBreachThreshold, '999')
    expect(loadSettings()).toMatchObject({ apyDriftThreshold: 1, varBreachThreshold: 50 })
    saveSetting('apyDriftThreshold', 30)
    saveSetting('varBreachThreshold', 0)
    expect(localStorage.getItem(SETTINGS_KEYS.apyDriftThreshold)).toBe('20')
    expect(localStorage.getItem(SETTINGS_KEYS.varBreachThreshold)).toBe('5')
    localStorage.setItem(SETTINGS_KEYS.varBreachThreshold, 'null')
    expect(loadSettings().varBreachThreshold).toBe(SETTINGS_DEFAULTS.varBreachThreshold)
  })

  it('keeps arbitrary string values as strings, including JSON-looking ones', () => {
    for (const value of ['123', 'true', 'null', '{"a":1}', '0755']) {
      saveSetting('veniceApiKey', value)
      expect(loadSettings().veniceApiKey).toBe(value)
    }
  })

  it('still persists non-string settings as their decoded types', () => {
    saveSetting('maxIterations', 7)
    saveSetting('alertSeverity', { high: true, medium: false, low: false })
    const loaded = loadSettings()
    expect(loaded.maxIterations).toBe(7)
    expect(loaded.alertSeverity).toEqual({ high: true, medium: false, low: false })
  })

  it('falls back to raw text for legacy unquoted values', () => {
    localStorage.setItem(SETTINGS_KEYS.modelPreference, 'venice')
    expect(loadSettings().modelPreference).toBe('venice')
  })
})

describe('opt-in BYOK key persistence (persistKeysOnDevice)', () => {
  it('defaults to persistKeysOnDevice=false and stores SECRET_KEYS only in sessionStorage', () => {
    expect(SETTINGS_DEFAULTS.persistKeysOnDevice).toBe(false)
    expect(loadSettings().persistKeysOnDevice).toBe(false)

    saveSetting('veniceApiKey', 'vk-session-only')
    saveSetting('deepseekApiKey', 'dk-session-only')
    saveSetting('tavilyApiKey', 'tk-session-only')

    expect(sessionStorage.getItem(SETTINGS_KEYS.veniceApiKey)).toBe(
      JSON.stringify('vk-session-only')
    )
    expect(sessionStorage.getItem(SETTINGS_KEYS.deepseekApiKey)).toBe(
      JSON.stringify('dk-session-only')
    )
    expect(sessionStorage.getItem(SETTINGS_KEYS.tavilyApiKey)).toBe(
      JSON.stringify('tk-session-only')
    )

    for (const sk of SECRET_STORAGE_KEYS) {
      expect(localStorage.getItem(sk)).toBeNull()
    }

    const loaded = loadSettings()
    expect(loaded.veniceApiKey).toBe('vk-session-only')
    expect(loaded.deepseekApiKey).toBe('dk-session-only')
    expect(loaded.tavilyApiKey).toBe('tk-session-only')
  })

  it('does not hydrate stale localStorage secret keys when persistKeysOnDevice is false', () => {
    localStorage.setItem(SETTINGS_KEYS.veniceApiKey, JSON.stringify('stale-local-vk'))
    localStorage.setItem(SETTINGS_KEYS.deepseekApiKey, JSON.stringify('stale-local-dk'))

    const loaded = loadSettings()
    expect(loaded.persistKeysOnDevice).toBe(false)
    expect(loaded.veniceApiKey).toBe('')
    expect(loaded.deepseekApiKey).toBe('')
  })

  it('persists SECRET_KEYS to localStorage when persistKeysOnDevice=true and hydrates across reload', () => {
    // Enter a key before toggling on — enabling persistence should mirror it to localStorage.
    saveSetting('veniceApiKey', 'vk-existing')
    expect(localStorage.getItem(SETTINGS_KEYS.veniceApiKey)).toBeNull()

    saveSetting('persistKeysOnDevice', true)
    expect(localStorage.getItem(SETTINGS_KEYS.persistKeysOnDevice)).toBe('true')
    expect(localStorage.getItem(SETTINGS_KEYS.veniceApiKey)).toBe(JSON.stringify('vk-existing'))

    // Keys saved while enabled write to both localStorage and sessionStorage.
    saveSetting('deepseekApiKey', 'dk-persisted')
    saveSetting('tavilyApiKey', 'tk-persisted')
    expect(localStorage.getItem(SETTINGS_KEYS.deepseekApiKey)).toBe(JSON.stringify('dk-persisted'))
    expect(localStorage.getItem(SETTINGS_KEYS.tavilyApiKey)).toBe(JSON.stringify('tk-persisted'))

    // Simulate a fresh tab / browser reload where sessionStorage is empty.
    sessionStorage.clear()
    const reloaded = loadSettings()
    expect(reloaded.persistKeysOnDevice).toBe(true)
    expect(reloaded.veniceApiKey).toBe('vk-existing')
    expect(reloaded.deepseekApiKey).toBe('dk-persisted')
    expect(reloaded.tavilyApiKey).toBe('tk-persisted')

    // Reload hydration also keeps sessionStorage in sync.
    expect(sessionStorage.getItem(SETTINGS_KEYS.veniceApiKey)).toBe(JSON.stringify('vk-existing'))
    expect(sessionStorage.getItem(SETTINGS_KEYS.deepseekApiKey)).toBe(
      JSON.stringify('dk-persisted')
    )
    expect(sessionStorage.getItem(SETTINGS_KEYS.tavilyApiKey)).toBe(JSON.stringify('tk-persisted'))
  })

  it('immediately purges SECRET_KEYS from localStorage when disabling persistKeysOnDevice, while preserving active sessionStorage keys', () => {
    saveSetting('persistKeysOnDevice', true)
    saveSetting('veniceApiKey', 'vk-1')
    saveSetting('deepseekApiKey', 'dk-1')
    saveSetting('tavilyApiKey', 'tk-1')

    for (const sk of SECRET_STORAGE_KEYS) {
      expect(localStorage.getItem(sk)).not.toBeNull()
    }

    // Toggle true -> false
    saveSetting('persistKeysOnDevice', false)

    for (const sk of SECRET_STORAGE_KEYS) {
      expect(localStorage.getItem(sk)).toBeNull()
    }
    // Active tab keeps its sessionStorage keys until cleared or tab closes.
    expect(loadSettings().persistKeysOnDevice).toBe(false)
    expect(loadSettings().veniceApiKey).toBe('vk-1')
    expect(loadSettings().deepseekApiKey).toBe('dk-1')
    expect(loadSettings().tavilyApiKey).toBe('tk-1')
  })

  it('clearAllSavedKeys() wipes SECRET_KEYS from both sessionStorage and localStorage without touching non-secret settings', () => {
    saveSetting('modelPreference', 'venice')
    saveSetting('persistKeysOnDevice', true)
    saveSetting('veniceApiKey', 'vk-wipe')
    saveSetting('deepseekApiKey', 'dk-wipe')
    saveSetting('tavilyApiKey', 'tk-wipe')

    const cleared = clearAllSavedKeys()
    expect(cleared).toEqual({
      veniceApiKey: '',
      deepseekApiKey: '',
      tavilyApiKey: '',
    })

    for (const k of SECRET_KEYS) {
      const sk = SETTINGS_KEYS[k]
      expect(sessionStorage.getItem(sk)).toBeNull()
      expect(localStorage.getItem(sk)).toBeNull()
    }

    const loaded = loadSettings()
    expect(loaded.veniceApiKey).toBe('')
    expect(loaded.deepseekApiKey).toBe('')
    expect(loaded.tavilyApiKey).toBe('')
    expect(loaded.modelPreference).toBe('venice')
  })

  it('never throws on QuotaExceededError and clears in-memory fallback on clearAllSavedKeys()', () => {
    const quotaError = new DOMException('Quota exceeded', 'QuotaExceededError')
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw quotaError
    })

    expect(() => saveSetting('persistKeysOnDevice', true)).not.toThrow()
    expect(() => saveSetting('veniceApiKey', 'vk-mem-fallback')).not.toThrow()
    expect(loadSettings().veniceApiKey).toBe('vk-mem-fallback')

    expect(() => clearAllSavedKeys()).not.toThrow()
    expect(loadSettings().veniceApiKey).toBe('')
  })

  it('handles missing/inaccessible browser storage (SSR / restricted iframe) safely', () => {
    const origLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    const origSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
    try {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get() {
          throw new Error('SecurityError')
        },
      })
      Object.defineProperty(globalThis, 'sessionStorage', {
        configurable: true,
        get() {
          throw new Error('SecurityError')
        },
      })

      expect(() => loadSettings()).not.toThrow()
      expect(() => saveSetting('veniceApiKey', 'vk-ssr')).not.toThrow()
      expect(loadSettings().veniceApiKey).toBe('vk-ssr')
      expect(() => clearAllSavedKeys()).not.toThrow()
      expect(loadSettings().veniceApiKey).toBe('')
    } finally {
      if (origLocal) Object.defineProperty(globalThis, 'localStorage', origLocal)
      if (origSession) Object.defineProperty(globalThis, 'sessionStorage', origSession)
    }
  })

  it('notifies subscribers when AI keys are updated or cleared', () => {
    const events = []
    const unsub = onSettingsChange((ev) => events.push(ev))
    try {
      saveSetting('deepseekApiKey', 'sk-test-1')
      saveSetting('deepseekApiKey', '')
      saveSetting('veniceApiKey', 'vk-test-1')
      clearAllSavedKeys()
      expect(events).toEqual([
        { key: 'deepseekApiKey', value: 'sk-test-1' },
        { key: 'deepseekApiKey', value: '' },
        { key: 'veniceApiKey', value: 'vk-test-1' },
        { cleared: true },
      ])
    } finally {
      unsub()
    }
  })
})
