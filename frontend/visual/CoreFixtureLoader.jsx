import { useEffect, useRef, useState } from 'react'
import { CORE_FIXTURE_CLOCK, withCoreFixtureEnvironment } from './coreFixtures.js'

export function installCoreMemoryStorage() {
  if (typeof window === 'undefined') return () => {}
  const makeStorage = () => {
    const memory = new Map()
    return {
      get length() {
        return memory.size
      },
      clear: () => memory.clear(),
      getItem: (key) => (memory.has(String(key)) ? memory.get(String(key)) : null),
      key: (index) => [...memory.keys()][index] ?? null,
      removeItem: (key) => memory.delete(String(key)),
      setItem: (key, value) => memory.set(String(key), String(value)),
    }
  }
  const storages = [
    ['localStorage', makeStorage()],
    ['sessionStorage', makeStorage()],
  ]
  const descriptors = storages.map(([key]) => [key, Object.getOwnPropertyDescriptor(window, key)])
  try {
    for (const [key, storage] of storages) {
      Object.defineProperty(window, key, { configurable: true, value: storage })
    }
  } catch {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(window, key, descriptor)
      else delete window[key]
    }
    return () => {}
  }
  return () => {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(window, key, descriptor)
      else delete window[key]
    }
  }
}

export function CoreFixtureLoader({ fixtureId, build, children, allowFixtureStorage = false }) {
  const [ready, setReady] = useState(false)
  const [error, setError] = useState(null)
  const fixturesRef = useRef(null)
  if (!fixturesRef.current) fixturesRef.current = build()

  useEffect(() => {
    let cancelled = false
    let release
    const hold = new Promise((resolve) => {
      release = resolve
    })
    let restoreFixtureStorage
    void withCoreFixtureEnvironment(async () => {
      // SettingsPage is a real route consumer of localStorage/sessionStorage.  Keep the
      // fixture's network/storage guard in force for every other branch, but give this one route
      // the already-defined in-memory adapter so its source code can render without touching a
      // browser-persistent store.  This is still offline fixture state, never production storage.
      if (allowFixtureStorage) restoreFixtureStorage = installCoreMemoryStorage()
      if (!cancelled) setReady(true)
      await hold
    }).catch((error) => {
      if (!cancelled) {
        // eslint-disable-next-line no-console
        console.error(`${fixtureId} fixture environment failed:`, error)
        setError(error instanceof Error ? error.message : String(error))
        setReady(true)
      }
    })
    return () => {
      cancelled = true
      release?.()
      restoreFixtureStorage?.()
    }
  }, [allowFixtureStorage, fixtureId])

  return (
    <main
      data-fixture={fixtureId}
      data-fixture-pending={!ready ? 'true' : undefined}
      data-fixture-clock={CORE_FIXTURE_CLOCK.nowIso}
    >
      {error ? (
        <div data-fixture-error={error} role="alert" />
      ) : ready ? (
        children(fixturesRef.current)
      ) : null}
    </main>
  )
}
