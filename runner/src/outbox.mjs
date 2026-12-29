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
  const safeCountPending = (fallback = 0) => {
    try {
      return store.countPendingOutbox()
    } catch {
      return fallback
    }
  }
  const safeMarkRetry = (ids, options) => {
    if (!ids.length) return
    try {
      store.markOutboxRetry(ids, options)
    } catch {
      logger?.warn?.('OUTBOX_RETRY_MARK_FAILED', { component: 'outbox', code: 'SQLITE_ERROR' })
    }
  }

  try {
    const nowIso = new Date(nowMs).toISOString()
    const pending = store.listPendingOutbox({ nowIso, limit: batchSize })
    if (pending.length === 0) {
      return { delivered: 0, failed: 0, pending: 0 }
    }
    if (!apiUrl || !ingestSecret || typeof fetchImpl !== 'function') {
      return {
        delivered: 0,
        failed: pending.length,
        pending: safeCountPending(pending.length),
        skipped: true,
      }
    }

    const validRows = []
    const items = []
    const corruptIds = []
    let corruptMaxAttempts = 0
    for (const row of pending) {
      try {
        const parsed = JSON.parse(row.payload_json)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('invalid_payload_shape')
        }
        items.push({ event_key: row.event_key, ...parsed })
        validRows.push(row)
      } catch {
        corruptIds.push(row.id)
        corruptMaxAttempts = Math.max(corruptMaxAttempts, row.attempts || 0)
      }
    }
    if (corruptIds.length > 0) {
      const nextAttemptAt = new Date(nowMs + computeBackoffMs(corruptMaxAttempts)).toISOString()
      safeMarkRetry(corruptIds, { nextAttemptAt, errorCode: 'outbox_payload_corrupt' })
      logger?.warn?.('OUTBOX_PAYLOAD_CORRUPT', {
        component: 'outbox',
        count: corruptIds.length,
        code: 'PAYLOAD_CORRUPT',
      })
    }
    if (validRows.length === 0) {
      return {
        delivered: 0,
        failed: corruptIds.length,
        pending: safeCountPending(corruptIds.length),
      }
    }

    const endpoint = `${String(apiUrl).replace(/\/+$/, '')}/runner/ingest`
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
        const code =
          response?.status === 401 ? 'ingest_unauthorized' : `ingest_http_${response?.status || 0}`
        const maxAttempts = Math.max(...validRows.map((r) => r.attempts || 0))
        const nextAttemptAt = new Date(nowMs + computeBackoffMs(maxAttempts)).toISOString()
        safeMarkRetry(
          validRows.map((r) => r.id),
          { nextAttemptAt, errorCode: code }
        )
        logger?.warn?.('OUTBOX_FLUSH_FAILED', {
          component: 'outbox',
          count: validRows.length,
          code: 'INGEST_FAILED',
        })
        return {
          delivered: 0,
          failed: corruptIds.length + validRows.length,
          pending: safeCountPending(corruptIds.length + validRows.length),
        }
      }
      const delivered = store.markOutboxDelivered(
        validRows.map((r) => r.id),
        nowIso
      )
      logger?.info?.('OUTBOX_FLUSH_OK', { component: 'outbox', delivered })
      return {
        delivered,
        failed: corruptIds.length,
        pending: safeCountPending(corruptIds.length),
      }
    } catch (err) {
      const timedOut = isTimeoutError(err)
      const maxAttempts = Math.max(...validRows.map((r) => r.attempts || 0))
      const nextAttemptAt = new Date(nowMs + computeBackoffMs(maxAttempts)).toISOString()
      safeMarkRetry(
        validRows.map((r) => r.id),
        { nextAttemptAt, errorCode: timedOut ? 'ingest_timeout' : 'ingest_network_error' }
      )
      logger?.warn?.(timedOut ? 'OUTBOX_FLUSH_TIMEOUT' : 'OUTBOX_FLUSH_ERROR', {
        component: 'outbox',
        count: validRows.length,
      })
      return {
        delivered: 0,
        failed: corruptIds.length + validRows.length,
        pending: safeCountPending(corruptIds.length + validRows.length),
        ...(timedOut ? { timedOut: true } : {}),
      }
    }
  } catch {
    logger?.warn?.('OUTBOX_FLUSH_ERROR', { component: 'outbox', code: 'SQLITE_ERROR' })
    return { delivered: 0, failed: 0, pending: safeCountPending(0), error: 'outbox_store_error' }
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
