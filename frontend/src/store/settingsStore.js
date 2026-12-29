// settingsStore.js
// Persistence for non-agent settings (agent config stays in yv_agent_settings).
// Non-secret settings map to yv_* localStorage keys.
// User BYOK API keys (SECRET_KEYS) are sessionStorage-only by default
// (persistKeysOnDevice: false) for safety on shared devices, with an explicit
// opt-in to persist on this device in localStorage. Keys are never sent to
// Vibing Farmer servers. Plus a tiny i18n table.

import { MONITOR_LIMITS, boundedNumber } from './settingLimits.js'

export const SETTINGS_KEYS = {
  modelPreference: 'yv_model_preference', // 'auto' | 'venice' | 'deepseek'
  persistKeysOnDevice: 'yv_persist_keys_on_device', // boolean (default false: sessionStorage only)
  veniceApiKey: 'yv_venice_api_key',
  deepseekApiKey: 'yv_deepseek_api_key',
  tavilyApiKey: 'yv_tavily_api_key',
  vaultDataSource: 'yv_vault_data_source', // 'live' | 'static'
  marketContext: 'yv_market_context', // boolean
  alertSeverity: 'yv_alert_severity', // { high, medium, low }
  alertPersistence: 'yv_alert_persistence', // 'session' | 'permanent'
  alertBanner: 'yv_alert_banner', // boolean
  timestampFormat: 'yv_timestamp_format', // 'relative' | 'absolute'
  language: 'yv_language', // 'en' | 'id'
  maxIterations: 'yv_max_iterations', // 1-10, default 5
  varAlpha: 'yv_var_alpha', // 0.01-0.10, default 0.05
  monitorEnabled: 'yv_monitor_enabled', // boolean — council auto re-eval on/off
  autoApprove: 'yv_auto_approve', // boolean — silent auto-approve if fast eval passes
  apyDriftThreshold: 'yv_apy_drift_threshold', // 1-20, min % APY drift to trigger re-eval
  varBreachThreshold: 'yv_var_breach_threshold', // 5-50, min % VaR relative change to trigger re-eval
}

export const SETTINGS_DEFAULTS = {
  modelPreference: 'auto',
  persistKeysOnDevice: false,
  veniceApiKey: '',
  deepseekApiKey: '',
  tavilyApiKey: '',
  vaultDataSource: 'live',
  marketContext: true,
  alertSeverity: { high: true, medium: true, low: false },
  alertPersistence: 'session',
  alertBanner: true,
  timestampFormat: 'relative',
  language: 'en',
  maxIterations: 5,
  varAlpha: 0.05,
  monitorEnabled: false,
  autoApprove: false,
  apyDriftThreshold: 5,
  varBreachThreshold: 10,
}

export const SECRET_KEYS = new Set(['veniceApiKey', 'deepseekApiKey', 'tavilyApiKey'])
export const SECRET_STORAGE_KEYS = new Set(Array.from(SECRET_KEYS, (k) => SETTINGS_KEYS[k]))

const settingsListeners = new Set()

/** Subscribe to settings mutations (key updates and key clears). */
export function onSettingsChange(listener) {
  if (typeof listener !== 'function') return () => {}
  settingsListeners.add(listener)
  return () => settingsListeners.delete(listener)
}

function emitSettingsChange(event) {
  for (const listener of settingsListeners) {
    try {
      listener(event)
    } catch {
      // Never let a subscriber break settings persistence.
    }
  }
}

function createMemoryStorage() {
  const data = new Map()
  return {
    getItem(k) {
      return data.has(k) ? data.get(k) : null
    },
    setItem(k, v) {
      data.set(k, String(v))
    },
    removeItem(k) {
      data.delete(k)
    },
    clear() {
      data.clear()
    },
  }
}

// Separate in-memory fallbacks so SSR / missing-storage / QuotaExceededError
// environments keep session and device scopes cleanly isolated.
const memoryFallback = {
  sessionStorage: createMemoryStorage(),
  localStorage: createMemoryStorage(),
}

function getBrowserStorage(kind) {
  try {
    const store = globalThis?.[kind]
    if (
      store &&
      typeof store.getItem === 'function' &&
      typeof store.setItem === 'function' &&
      typeof store.removeItem === 'function'
    ) {
      return store
    }
  } catch {
    // Accessing storage can throw SecurityError in sandboxed contexts.
  }
  return null
}

function safeGet(kind, storageKey) {
  const browser = getBrowserStorage(kind)
  if (browser) {
    try {
      const val = browser.getItem(storageKey)
      if (val != null) return val
    } catch {
      // Fall through to in-memory fallback.
    }
  }
  return memoryFallback[kind].getItem(storageKey)
}

function safeSet(kind, storageKey, rawValue) {
  const browser = getBrowserStorage(kind)
  if (browser) {
    try {
      browser.setItem(storageKey, rawValue)
      memoryFallback[kind].removeItem(storageKey)
      return true
    } catch {
      // QuotaExceededError or SecurityError — fall back in memory without throwing.
    }
  }
  memoryFallback[kind].setItem(storageKey, rawValue)
  return false
}

function safeRemove(kind, storageKey) {
  const browser = getBrowserStorage(kind)
  if (browser) {
    try {
      browser.removeItem(storageKey)
    } catch {
      // Ignore restricted storage errors.
    }
  }
  memoryFallback[kind].removeItem(storageKey)
}

const parse = (raw, def) => {
  if (raw == null) return def
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  } // bare strings stored unquoted
}

function isPersistKeysEnabled() {
  return parse(safeGet('localStorage', SETTINGS_KEYS.persistKeysOnDevice), false) === true
}

export function loadSettings() {
  const out = { ...SETTINGS_DEFAULTS }
  const persistKeys = isPersistKeysEnabled()
  out.persistKeysOnDevice = persistKeys

  for (const k in SETTINGS_KEYS) {
    if (k === 'persistKeysOnDevice') continue
    const sk = SETTINGS_KEYS[k]
    if (SECRET_KEYS.has(k)) {
      if (persistKeys) {
        const localRaw = safeGet('localStorage', sk)
        if (localRaw != null) {
          out[k] = parse(localRaw, SETTINGS_DEFAULTS[k])
          // Keep sessionStorage hydrated and in sync across reloads/new tabs.
          safeSet('sessionStorage', sk, localRaw)
          continue
        }
      }
      const sessionRaw = safeGet('sessionStorage', sk)
      if (sessionRaw != null) out[k] = parse(sessionRaw, SETTINGS_DEFAULTS[k])
    } else {
      const raw = safeGet('localStorage', sk)
      if (raw != null) out[k] = parse(raw, SETTINGS_DEFAULTS[k])
    }
  }
  for (const [key, limits] of Object.entries(MONITOR_LIMITS)) {
    out[key] = boundedNumber(out[key], limits, SETTINGS_DEFAULTS[key])
  }
  return out
}

export function saveSetting(key, value) {
  const sk = SETTINGS_KEYS[key]
  if (!sk) return

  if (key === 'persistKeysOnDevice') {
    const enabled = value === true
    safeSet('localStorage', sk, JSON.stringify(enabled))
    if (enabled) {
      // Opt-in enabled: mirror any active session keys to localStorage immediately.
      for (const secretKey of SECRET_KEYS) {
        const secretStorageKey = SETTINGS_KEYS[secretKey]
        const sessionRaw = safeGet('sessionStorage', secretStorageKey)
        if (sessionRaw != null && parse(sessionRaw, '') !== '') {
          safeSet('localStorage', secretStorageKey, sessionRaw)
        }
      }
    } else {
      // Opt-in disabled: immediately purge persisted secrets from localStorage
      // while keeping active sessionStorage keys intact for the current tab.
      for (const secretKey of SECRET_KEYS) {
        safeRemove('localStorage', SETTINGS_KEYS[secretKey])
      }
    }
    emitSettingsChange({ key, value: enabled })
    return
  }

  if (SECRET_KEYS.has(key)) {
    const isEmpty = value === '' || value == null
    const serialized = isEmpty ? null : JSON.stringify(value)

    if (isEmpty) {
      safeRemove('sessionStorage', sk)
    } else {
      safeSet('sessionStorage', sk, serialized)
    }

    if (isPersistKeysEnabled()) {
      if (isEmpty) {
        safeRemove('localStorage', sk)
      } else {
        safeSet('localStorage', sk, serialized)
      }
    } else {
      // Never retain secret keys in localStorage when persistence is off.
      safeRemove('localStorage', sk)
    }
    emitSettingsChange({ key, value: isEmpty ? '' : value })
    return
  }

  const limits = MONITOR_LIMITS[key]
  const saved = limits ? boundedNumber(value, limits, SETTINGS_DEFAULTS[key]) : value
  safeSet('localStorage', sk, JSON.stringify(saved))
  emitSettingsChange({ key, value: saved })
}

/**
 * Remove all BYOK secret keys from both sessionStorage and localStorage
 * (plus in-memory fallbacks) simultaneously and return cleared key defaults.
 */
export function clearAllSavedKeys() {
  const cleared = {}
  for (const secretKey of SECRET_KEYS) {
    const sk = SETTINGS_KEYS[secretKey]
    safeRemove('sessionStorage', sk)
    safeRemove('localStorage', sk)
    cleared[secretKey] = SETTINGS_DEFAULTS[secretKey]
  }
  emitSettingsChange({ cleared: true })
  return cleared
}

// Minimal i18n — UI labels only, never AI reasoning output.
export const I18N = {
  en: {
    depositAmount: 'Deposit amount',
    getRecommendation: 'Get Recommendation',
    getReco: 'Get Recommendation',
    strategy: 'AI Strategy',
    connect: 'Connect & Upgrade',
    skills: 'Review Skills',
    permission: 'Grant Permission',
    execute: 'Auto-Execute',
    done: 'Complete',
    riskLevel: 'Risk level',
    connectWallet: 'Connect Wallet',
    grantPermission: 'Grant Permission',
    activePositions: 'Active Positions',
    agentStatus: 'Autonomous Agent',
    recentActivity: 'Recent Activity',
    marketPulse: 'Market Pulse',
    withdraw: 'Withdraw',
    harvest: 'Harvest',
    dismiss: 'Dismiss',
    newStrategy: 'New Strategy',
    // vf-autofarm: compounding/rebalancing is now the keeper's job, vault-wide — this toggle
    // no longer triggers any execution. Copy must say so plainly (see settings-honesty task).
    automationLabel: 'Compound & rebalance alerts',
    automationDesc:
      'Automation runs vault-wide via the keeper. This toggle controls your notifications.',
  },
  id: {
    depositAmount: 'Jumlah deposit',
    getRecommendation: 'Dapatkan Rekomendasi',
    getReco: 'Dapatkan Rekomendasi',
    strategy: 'Strategi AI',
    connect: 'Hubungkan & Upgrade',
    skills: 'Tinjau Skill',
    permission: 'Beri Izin',
    execute: 'Eksekusi Otomatis',
    done: 'Selesai',
    riskLevel: 'Tingkat risiko',
    connectWallet: 'Hubungkan Wallet',
    grantPermission: 'Beri Izin',
    activePositions: 'Posisi Aktif',
    agentStatus: 'Agen Otonom',
    recentActivity: 'Aktivitas Terkini',
    marketPulse: 'Denyut Pasar',
    withdraw: 'Tarik Dana',
    harvest: 'Panen',
    dismiss: 'Abaikan',
    newStrategy: 'Strategi Baru',
    automationLabel: 'Notifikasi compound & rebalance',
    automationDesc:
      'Otomatisasi berjalan di seluruh vault melalui keeper. Toggle ini hanya mengatur notifikasi Anda.',
  },
}

export const t = (lang, key) => (I18N[lang] && I18N[lang][key]) || I18N.en[key] || key
