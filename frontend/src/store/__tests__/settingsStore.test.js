// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { SETTINGS_KEYS, loadSettings, saveSetting } from '../settingsStore.js'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

describe('settingsStore string persistence', () => {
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
