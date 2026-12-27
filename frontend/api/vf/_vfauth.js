// Gateway auth. The Bearer vf_ key IS the authentication — no Origin requirement
// (third-party servers send no Origin). CORS allow-all on vf endpoints is set by
// the router; abuse is bounded per-key + per-scope-global + per-owner-fairness here.
import { runtimeValue } from '../_guard.js'
import { verifyKey } from './_keystore.js'
import { verifyJwt } from './_jwt.js'

export const WINDOW_MS = 60_000
const DAY_MS = 86_400_000

const send = (res, status, obj, headers = {}) => {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v)
  res.end(JSON.stringify(obj))
  return null
}

const bearer = (req) => {
  const h = req.headers?.authorization || ''
  return h.startsWith('Bearer ') ? h.slice(7).trim() : ''
}

// Sentinel log for gateway gate hits. Attributes public routing facts only
// (gate kind, scope, bucket, key id, portal owner address) - NEVER the Bearer
// token, JWT claims, or any secret payload.
const gateEvent = (kind, detail) => {
  try {
    console.warn('[vf-gateway] ' + kind + ' ' + detail)
  } catch {}
}

/** Parse a finite safe-integer env setting, falling back to the conservative default. */
export function parseFiniteSafeInt(value, fallback, { min = 0 } = {}) {
  let parsed
  if (typeof value === 'number') parsed = value
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) parsed = Number(value.trim())
  else return fallback
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : fallback
}

// Seconds until the next UTC midnight - the Retry-After for daily-budget 503s.
const retryAfterDay = (nowMs, dayStart) =>
  String(Math.max(1, Math.ceil((dayStart + DAY_MS - nowMs) / 1000)))

export async function requireVfKey(
  req,
  res,
  store,
  { scope, endpoint = scope, nowMs = Date.now() }
) {
  const token = bearer(req)
  if (!token) return send(res, 401, { error: 'Missing API key' })
  const v = await verifyKey(store, token, nowMs)
  if (!v.ok) return send(res, 401, { error: 'Invalid API key' }) // reason not echoed
  if (!v.scopes.includes(scope)) return send(res, 403, { error: 'Out of scope' })

  const day = new Date(nowMs).toISOString().slice(0, 10)
  const dayStart = Date.parse(day)

  const windowStart = Math.floor(nowMs / WINDOW_MS) * WINDOW_MS
  const ownerKey = `__owner:${scope}:${v.owner}`
  let count
  let ownerCount
  if (typeof store.counters.bumpRequestCounters === 'function') {
    // Key and owner counters are independent writes; one D1 batch returns both counts while the
    // checks below still run in the original per-key -> owner -> global rejection order (and a
    // rate-limited request does not consume the owner daily counter).
    ;({ count, ownerCount } = await store.counters.bumpRequestCounters({
      keyId: v.keyId,
      windowStart,
      ownerKey,
      dayStart,
    }))
  } else {
    count = await store.counters.bump(v.keyId, windowStart)
  }
  if (count > v.rateLimit) {
    const retry = Math.ceil((windowStart + WINDOW_MS - nowMs) / 1000)
    gateEvent('429', 'per-key scope=' + scope + ' keyId=' + v.keyId)
    return send(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(retry) })
  }

  // Owner-first: the per-owner check runs BEFORE the shared global bump, so a
  // request already over its owner cap returns 503 without burning the budget
  // shared with all other owners. Owner here is the portal identity (public
  // Stellar address) - not a secret. Default 1000 reqs/owner/scope/day via
  // VF_OWNER_DAILY_CAP.
  const ownerCap = parseFiniteSafeInt(runtimeValue(req, 'VF_OWNER_DAILY_CAP', 1000), 1000)
  if (ownerCount === undefined) ownerCount = await store.counters.bump(ownerKey, dayStart)
  if (ownerCount > ownerCap) {
    gateEvent('503', 'owner-budget scope=' + scope + ' owner=' + v.owner)
    return send(
      res,
      503,
      { error: 'Daily budget exhausted' },
      { 'Retry-After': retryAfterDay(nowMs, dayStart) }
    )
  }

  // Tradeoff: once the global cap below is exhausted, requests still consume owner budget first — harmless since both counters reset at the same dayStart.
  const cap = parseFiniteSafeInt(runtimeValue(req, 'VF_GLOBAL_DAILY_CAP', 5000), 5000)
  const globalCount = await store.counters.bump(`__global:${scope}`, dayStart)
  if (globalCount > cap) {
    gateEvent('503', 'daily-budget scope=' + scope)
    return send(
      res,
      503,
      { error: 'Daily budget exhausted' },
      { 'Retry-After': retryAfterDay(nowMs, dayStart) }
    )
  }

  const touchTs = Math.floor(nowMs / 1000)
  // lazy prune: drop minute windows older than 2 windows and previous-day rows while keeping
  // today's daily __global/__owner rows; the store runs this bounded DELETE at most once per
  // interval, never on every request.
  const pruneCutoff = windowStart - 2 * WINDOW_MS
  if (typeof store.recordRequest === 'function') {
    await store.recordRequest({
      keyId: v.keyId,
      day,
      endpoint,
      touchTs,
      nowMs,
      pruneCutoff,
      pruneDayStart: dayStart,
    })
  } else {
    await store.usage.log(v.keyId, day, endpoint)
    await store.keys.touch(v.keyId, touchTs)
    await store.counters.pruneBefore(pruneCutoff, undefined, dayStart)
  }
  return { keyId: v.keyId, scopes: v.scopes }
}

// Per-session (JWT sub) in-memory fixed-window throttle for portal key-management
// and usage reads. Deliberately in-memory rather than durable: portal traffic is
// low-volume and human-driven; the durable tiers stay reserved for gateway/data
// paths. Callers opt in via { max, windowMs, bucket }; omitted max = no throttle
// (backwards compatible with existing callers).
const JWT_WINDOW_MS = 60_000
const _jwtBuckets = new Map()
const MAX_JWT_BUCKETS = 5000

function jwtThrottle(res, sub, { max, windowMs, bucket }, nowMs) {
  if (_jwtBuckets.size > MAX_JWT_BUCKETS) {
    for (const [k, v] of _jwtBuckets) if (nowMs >= v.resetAt) _jwtBuckets.delete(k)
  }
  const key = bucket + ':' + sub
  const entry = _jwtBuckets.get(key)
  if (!entry || nowMs >= entry.resetAt) {
    _jwtBuckets.set(key, { count: 1, resetAt: nowMs + windowMs })
    return true
  }
  if (entry.count >= max) {
    const retry = Math.max(1, Math.ceil((entry.resetAt - nowMs) / 1000))
    gateEvent('429', 'jwt-session bucket=' + bucket + ' sub=' + sub)
    send(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(retry) })
    return false
  }
  entry.count += 1
  return true
}

export async function requireJwt(
  req,
  res,
  { max, windowMs = JWT_WINDOW_MS, bucket = 'vf-jwt' } = {}
) {
  const secret = runtimeValue(req, 'VF_JWT_SECRET')
  if (!secret) return send(res, 503, { configured: false, error: 'Portal auth not configured' })
  const payload = await verifyJwt(bearer(req), secret)
  if (!payload?.sub) return send(res, 401, { error: 'Invalid session' })
  if (max != null && !jwtThrottle(res, payload.sub, { max, windowMs, bucket }, Date.now()))
    return null
  return payload
}
