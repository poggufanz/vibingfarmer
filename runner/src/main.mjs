// Runner daemon starts in shadow mode unless testnet execution is explicitly enabled.
import { createSafeLogger } from './safeLogger.mjs'
import { runnerPreflight } from './preflight.mjs'
import { createShadowStore } from './store.mjs'
import {
  DEFAULT_DAILY_OWNER_TOKEN_QUOTA,
  DEFAULT_ENTRY_INTERVAL_MS,
  DEFAULT_EXIT_INTERVAL_MS,
  DEFAULT_MODEL_TIMEOUT_MS,
  buildHostModelAdapter,
} from './decision.mjs'
import { createShadowEngine } from './engine.mjs'
import { fetchActiveSubscriptions, flushOutbox } from './outbox.mjs'

export const DEFAULT_FETCH_TIMEOUT_MS = 10_000
export const DEFAULT_OUTBOX_FLUSH_INTERVAL_MS = 15_000

function envInt(name, fallback) {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

export function createOverlapGuard() {
  const active = new Set()
  return {
    isRunning(key) {
      return active.has(key)
    },
    async run(key, fn) {
      if (active.has(key)) {
        return { skipped: true }
      }
      active.add(key)
      try {
        const value = await fn()
        return { skipped: false, value }
      } finally {
        active.delete(key)
      }
    },
  }
}

export function resolveObservationUrl({ observationUrl = '', apiUrl = '' } = {}) {
  const explicit = String(observationUrl || '').trim()
  if (explicit) return explicit
  const base = String(apiUrl || '').trim()
  if (!base) return ''
  return `${base.replace(/\/+$/, '')}/runner/observation`
}

export function shouldSendBearerForObservation(observationUrl, apiUrl) {
  if (!observationUrl || !apiUrl) return false
  try {
    return new URL(observationUrl).origin === new URL(apiUrl).origin
  } catch {
    return false
  }
}

export async function fetchLatestObservation(
  url,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    apiUrl = '',
    ingestSecret = '',
  } = {}
) {
  if (!url || typeof fetchImpl !== 'function') return null
  const headers = {}
  if (ingestSecret && shouldSendBearerForObservation(url, apiUrl)) {
    headers.Authorization = `Bearer ${ingestSecret}`
  }
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res || !res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

function tickKeyFor(kind, intervalMs, nowMs) {
  const bucket = Math.floor(nowMs / intervalMs) * intervalMs
  return `${kind}:${new Date(bucket).toISOString()}`
}

export async function startRunner(env = process.env) {
  const mode = env.NODE_ENV || 'development'
  const logger = createSafeLogger({ mode })
  runnerPreflight({ env, mode, logger })

  const dbPath = env.RUNNER_DB_PATH || '/data/runner.db'
  const apiUrl = env.HARNESS_API_URL || ''
  const ingestSecret = env.HARNESS_RUNNER_INGEST_SECRET || ''
  const entryIntervalMs = envInt('RUNNER_ENTRY_INTERVAL_MS', DEFAULT_ENTRY_INTERVAL_MS)
  const exitIntervalMs = envInt('RUNNER_EXIT_INTERVAL_MS', DEFAULT_EXIT_INTERVAL_MS)
  const modelTimeoutMs = envInt('RUNNER_MODEL_TIMEOUT_MS', DEFAULT_MODEL_TIMEOUT_MS)
  const fetchTimeoutMs = envInt('RUNNER_FETCH_TIMEOUT_MS', DEFAULT_FETCH_TIMEOUT_MS)
  const flushIntervalMs = envInt(
    'RUNNER_OUTBOX_FLUSH_INTERVAL_MS',
    DEFAULT_OUTBOX_FLUSH_INTERVAL_MS
  )
  const dailyOwnerTokenQuota = envInt(
    'RUNNER_DAILY_OWNER_TOKEN_QUOTA',
    DEFAULT_DAILY_OWNER_TOKEN_QUOTA
  )
  const observationUrl = resolveObservationUrl({
    observationUrl: env.RUNNER_OBSERVATION_URL,
    apiUrl,
  })

  const modelAdapter = buildHostModelAdapter({
    url: env.RUNNER_HOST_AI_URL || '',
    apiKey: env.RUNNER_HOST_AI_KEY || '',
    model: env.RUNNER_HOST_AI_MODEL || 'deepseek-v4-flash',
    timeoutMs: modelTimeoutMs,
  })

  if (env.RUNNER_MODE === 'testnet') {
    const { startLive } = await import('./liveRuntime.mjs')
    return startLive({
      env,
      logger,
      modelAdapter,
      quota: dailyOwnerTokenQuota,
      intervals: { entry: entryIntervalMs, exit: exitIntervalMs, flush: flushIntervalMs },
      observe: () =>
        fetchLatestObservation(observationUrl, { timeoutMs: fetchTimeoutMs, apiUrl, ingestSecret }),
    })
  }

  const store = createShadowStore(dbPath)
  const engine = createShadowEngine({
    store,
    modelAdapter,
    dailyOwnerTokenQuota,
    modelTimeoutMs,
    logger,
  })
  const guard = createOverlapGuard()

  async function runTickKind(kind, intervalMs) {
    const out = await guard.run(`tick:${kind}`, async () => {
      const nowMs = Date.now()
      let subscriptions = []
      try {
        subscriptions = await fetchActiveSubscriptions({
          apiUrl,
          ingestSecret,
          timeoutMs: fetchTimeoutMs,
        })
      } catch {
        logger.warn('SUBSCRIPTIONS_FETCH_FAILED', { component: 'http', tickKind: kind })
        return
      }
      const rawObservation = await fetchLatestObservation(observationUrl, {
        timeoutMs: fetchTimeoutMs,
        apiUrl,
        ingestSecret,
      })
      const tickKey = tickKeyFor(kind, intervalMs, nowMs)
      for (const sub of subscriptions) {
        if (sub.status !== 'active') continue
        try {
          await engine.executeTick({
            subscription: sub,
            tickKey,
            tickKind: kind,
            rawObservation,
            history: sub.history != null ? sub.history : undefined,
            nowMs,
          })
        } catch {
          logger.error('SHADOW_TICK_FAILED', { component: 'runner', tickKind: kind })
        }
      }
    })
    if (out.skipped) {
      logger.warn('SHADOW_TICK_SKIPPED_OVERLAP', { component: 'runner', tickKind: kind })
    }
    return out
  }

  async function runFlushOutbox() {
    const out = await guard.run('outbox', () =>
      flushOutbox({
        store,
        apiUrl,
        ingestSecret,
        timeoutMs: fetchTimeoutMs,
        logger,
      })
    )
    if (out.skipped) {
      logger.warn('OUTBOX_FLUSH_SKIPPED_OVERLAP', { component: 'outbox' })
    }
    return out
  }

  // Recover incomplete runs persisted before a crash/restart.
  try {
    const subs =
      apiUrl && ingestSecret
        ? await fetchActiveSubscriptions({
            apiUrl,
            ingestSecret,
            timeoutMs: fetchTimeoutMs,
          })
        : []
    const byId = new Map(subs.map((s) => [s.id, s]))
    await engine.recoverIncompleteRuns({
      subscriptionsById: byId,
      getObservation: async () =>
        fetchLatestObservation(observationUrl, {
          timeoutMs: fetchTimeoutMs,
          apiUrl,
          ingestSecret,
        }),
    })
  } catch {
    logger.warn('RECOVERY_DEFERRED', { component: 'runner' })
  }

  await runFlushOutbox()

  const timers = [
    setInterval(() => runTickKind('exit', exitIntervalMs), exitIntervalMs),
    setInterval(() => runTickKind('entry', entryIntervalMs), entryIntervalMs),
    setInterval(() => runFlushOutbox(), flushIntervalMs),
  ]

  logger.info('RUNNER_STARTED', { component: 'runner', action: 'start' })

  const stop = () => {
    for (const t of timers) clearInterval(t)
    store.close()
    logger.info('RUNNER_STOPPED', { component: 'runner', action: 'stop' })
  }
  return { stop, store, engine, runTickKind, runFlushOutbox }
}

const isDirect = import.meta.url === `file://${process.argv[1]}`
if (isDirect) {
  startRunner().then(
    ({ stop }) => {
      process.once('SIGINT', () => {
        stop()
        process.exit(0)
      })
      process.once('SIGTERM', () => {
        stop()
        process.exit(0)
      })
    },
    (err) => {
      console.error(
        JSON.stringify({ level: 'error', code: err?.reasonCode || 'RUNNER_START_FAILED' })
      )
      process.exit(1)
    }
  )
}
