// frontend/src/store/storageFallback.js
// Shared localStorage-with-in-memory-fallback wrapper for browser storage modules. Injected
// storage always wins; when localStorage is absent or its getter throws, the caller keeps its own
// in-memory Map. Reads and writes are best-effort and never throw; corrupt JSON reads as {}.

function createMemoryStorage() {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  }
}

export function createStorageFallback() {
  let fallback = null
  const resolve = (injected) => {
    if (injected) return injected
    try {
      if (globalThis.localStorage) return globalThis.localStorage
    } catch {
      /* SecurityError in some embeds — fall through */
    }
    if (!fallback) fallback = createMemoryStorage()
    return fallback
  }
  return {
    resolve,
    readJson(key, injected) {
      try {
        return JSON.parse(resolve(injected).getItem(key) || '{}') || {}
      } catch {
        return {}
      }
    },
    writeJson(key, value, injected) {
      try {
        resolve(injected).setItem(key, JSON.stringify(value))
        return true
      } catch {
        return false
      }
    },
    getItem(key, injected) {
      try {
        return resolve(injected).getItem(key)
      } catch {
        return null
      }
    },
    setItem(key, value, injected) {
      try {
        resolve(injected).setItem(key, String(value))
        return true
      } catch {
        return false
      }
    },
  }
}
