// Idempotent outbox flusher sending shadow run/event copies to Pages
// POST /api/harness/runner/ingest using HARNESS_RUNNER_INGEST_SECRET.

export const DEFAULT_OUTBOX_BATCH_SIZE = 20
export const DEFAULT_BACKOFF_BASE_MS = 2_000
export const DEFAULT_BACKOFF_MAX_MS = 5 * 60 * 1000
export const DEFAULT_INGEST_TIMEOUT_MS = 10_000
export const DEFAULT_SUBSCRIPTIONS_TIMEOUT_MS = 10_000

export function computeBackoffMs(attempts, { baseMs = DEFAULT_BACKOFF_BASE_MS, maxMs = DEFAULT_BACKOFF_MAX_MS } = {}) {
  const safeAttempts = Math.max(0, Math.min(8, Number.isSafeInteger(attempts) ? attempts : 0))
  return Math.min(maxMs, baseMs * 2 ** safeAttempts)
}

function isTimeoutError(err) {
  return err?.name === 'TimeoutError' || err?.name === 'AbortError'
}

export async function flushOutbox({
  store,
  apiUrl,
  ingestSecret,
  fetchImpl = globalThis.fetch,
  batchSize = DEFAULT_OUTBOX_BATCH_SIZE,
  timeoutMs = DEFAULT_INGEST_TIMEOUT_MS,
  nowMs = Date.now(),
  logger = null,
}) {
  const nowIso = new Date(nowMs).toISOString()
  const pending = store.listPendingOutbox({ nowIso, limit: batchSize })
  if (pending.length === 0) {
    return { delivered: 0, failed: 0, pending: 0 }
  }
  if (!apiUrl || !ingestSecret || typeof fetchImpl !== 'function') {
    return { delivered: 0, failed: pending.length, pending: store.countPendingOutbox(), skipped: true }
  }

  const endpoint = `${String(apiUrl).replace(/\/+$/, '')}/runner/ingest`
  const items = pending.map((row) => ({
    event_key: row.event_key,
    ...JSON.parse(row.payload_json),
  }))

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ingestSecret}`,
      },
      body: JSON.stringify({ items }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response || !response.ok) {
      const code = response?.status === 401 ? 'ingest_unauthorized' : `ingest_http_${response?.status || 0}`
      const maxAttempts = Math.max(...pending.map((r) => r.attempts || 0))
      const nextAttemptAt = new Date(nowMs + computeBackoffMs(maxAttempts)).toISOString()
      store.markOutboxRetry(
        pending.map((r) => r.id),
        { nextAttemptAt, errorCode: code }
      )
      logger?.warn?.('OUTBOX_FLUSH_FAILED', {
        component: 'outbox',
        count: pending.length,
        code: 'INGEST_FAILED',
      })
      return { delivered: 0, failed: pending.length, pending: store.countPendingOutbox() }
    }
    const delivered = store.markOutboxDelivered(
      pending.map((r) => r.id),
      nowIso
    )
    logger?.info?.('OUTBOX_FLUSH_OK', { component: 'outbox', delivered })
    return { delivered, failed: 0, pending: store.countPendingOutbox() }
  } catch (err) {
    const timedOut = isTimeoutError(err)
    const maxAttempts = Math.max(...pending.map((r) => r.attempts || 0))
    const nextAttemptAt = new Date(nowMs + computeBackoffMs(maxAttempts)).toISOString()
    store.markOutboxRetry(
      pending.map((r) => r.id),
      { nextAttemptAt, errorCode: timedOut ? 'ingest_timeout' : 'ingest_network_error' }
    )
    logger?.warn?.(timedOut ? 'OUTBOX_FLUSH_TIMEOUT' : 'OUTBOX_FLUSH_ERROR', {
      component: 'outbox',
      count: pending.length,
    })
    return {
      delivered: 0,
      failed: pending.length,
      pending: store.countPendingOutbox(),
      ...(timedOut ? { timedOut: true } : {}),
    }
  }
}

export async function fetchActiveSubscriptions({
  apiUrl,
  ingestSecret,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_SUBSCRIPTIONS_TIMEOUT_MS,
}) {
  if (!apiUrl || !ingestSecret || typeof fetchImpl !== 'function') return []
  const endpoint = `${String(apiUrl).replace(/\/+$/, '')}/runner/subscriptions`
  const response = await fetchImpl(endpoint, {
    method: 'GET',
    headers: { Authorization: `Bearer ${ingestSecret}` },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response || !response.ok) {
    throw new Error(`subscriptions fetch failed: ${response?.status || 0}`)
  }
  const body = await response.json()
  return Array.isArray(body?.subscriptions) ? body.subscriptions : []
}
