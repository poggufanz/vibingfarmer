// VF gate store. One interface, two backends:
//  - d1Store(db): Cloudflare D1 binding (prod/preview; schema in migrations/0001_vf_gate.sql)
//  - memoryStore(): Maps (vitest + vite dev, non-persistent)
// Import-only (underscore prefix — never routed).

// Bounded, amortized counter retention: at most one bounded DELETE per database per interval,
// never an unbounded scan on every request. usage_counters has no index on window_start (schema
// change deliberately out of scope), so the rowid subquery caps rows removed per run and the
// interval caps how often the scan happens at all.
export const COUNTER_PRUNE_INTERVAL_MS = 10 * 60_000
export const COUNTER_PRUNE_LIMIT = 500

const DAY_MS = 86_400_000
const shouldPruneCounter = (windowStart, cutoff, dayStart) =>
  windowStart < cutoff && (dayStart == null || windowStart < dayStart || windowStart % DAY_MS !== 0)

const d1PruneState = new WeakMap()

export function memoryStore() {
  const rows = new Map() // id -> row
  const counters = new Map() // `${keyId}|${window}` -> count
  const usage = new Map() // `${keyId}|${day}|${endpoint}` -> count
  const pruneState = { lastPruneAt: -Infinity }
  const pub = ({ key_hash: _omit, ...rest }) => rest // strip the hash from public rows
  const bump = (keyId, windowStart) => {
    const k = `${keyId}|${windowStart}`
    const n = (counters.get(k) || 0) + 1
    counters.set(k, n)
    return n
  }
  return {
    _usage: usage,
    keys: {
      async insert(row) {
        rows.set(row.id, { ...row })
      },
      async getByHash(hash) {
        for (const r of rows.values()) if (r.key_hash === hash) return { ...r }
        return null
      },
      async list(owner) {
        return [...rows.values()].filter((r) => r.owner === owner).map(pub)
      },
      async revoke(id, owner) {
        const r = rows.get(id)
        if (!r || r.owner !== owner) return false
        r.enabled = 0
        return true
      },
      async touch(id, ts) {
        const r = rows.get(id)
        if (r) r.last_used_at = ts
      },
    },
    counters: {
      async bump(keyId, windowStart) {
        return bump(keyId, windowStart)
      },
      // Per-key bump plus conditional owner bump: if the per-key count exceeded its rate_limit
      // the owner counter is NOT consumed (the caller will return 429). Mirrors the D1 batch SQL.
      async bumpRequestCounters({ keyId, windowStart, ownerKey, dayStart }) {
        const count = bump(keyId, windowStart)
        const row = rows.get(keyId)
        const ownerCount = row && count > row.rate_limit ? 0 : bump(ownerKey, dayStart)
        return { count, ownerCount }
      },
      async pruneBefore(ts, limit = COUNTER_PRUNE_LIMIT, dayStart = null) {
        let removed = 0
        for (const k of counters.keys()) {
          if (removed >= limit) break
          if (shouldPruneCounter(Number(k.split('|')[1]), ts, dayStart)) {
            counters.delete(k)
            removed++
          }
        }
      },
    },
    usage: {
      async log(keyId, day, endpoint) {
        const k = `${keyId}|${day}|${endpoint}`
        usage.set(k, (usage.get(k) || 0) + 1)
      },
      async listForOwner(owner, sinceDay) {
        const own = new Set([...rows.values()].filter((r) => r.owner === owner).map((r) => r.id))
        const out = []
        for (const [k, count] of usage) {
          const [keyId, day, ...ep] = k.split('|')
          if (!own.has(keyId) || day < sinceDay) continue
          out.push({ key_id: keyId, day, endpoint: ep.join('|'), count })
        }
        return out.sort((a, b) =>
          a.day === b.day ? (a.endpoint < b.endpoint ? -1 : 1) : a.day < b.day ? 1 : -1
        )
      },
    },
    async recordRequest({ keyId, day, endpoint, touchTs, nowMs, pruneCutoff, pruneDayStart }) {
      usage.set(`${keyId}|${day}|${endpoint}`, (usage.get(`${keyId}|${day}|${endpoint}`) || 0) + 1)
      const r = rows.get(keyId)
      if (r) r.last_used_at = touchTs
      if (pruneCutoff != null && nowMs - pruneState.lastPruneAt >= COUNTER_PRUNE_INTERVAL_MS) {
        let removed = 0
        for (const k of counters.keys()) {
          if (removed >= COUNTER_PRUNE_LIMIT) break
          if (shouldPruneCounter(Number(k.split('|')[1]), pruneCutoff, pruneDayStart)) {
            counters.delete(k)
            removed++
          }
        }
        pruneState.lastPruneAt = nowMs
      }
    },
  }
}

export function d1Store(db) {
  return {
    keys: {
      async insert(r) {
        await db
          .prepare(
            `INSERT INTO api_keys (id, key_hash, key_hint, owner, scopes, rate_limit, expires_at, enabled, created_at, last_used_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)`
          )
          .bind(
            r.id,
            r.key_hash,
            r.key_hint,
            r.owner,
            r.scopes,
            r.rate_limit,
            r.expires_at,
            r.enabled,
            r.created_at,
            r.last_used_at
          )
          .run()
      },
      async getByHash(hash) {
        return (
          (await db.prepare(`SELECT * FROM api_keys WHERE key_hash = ?`).bind(hash).first()) ?? null
        )
      },
      async list(owner) {
        const { results } = await db
          .prepare(
            `SELECT id, key_hint, owner, scopes, rate_limit, expires_at, enabled, created_at, last_used_at
             FROM api_keys WHERE owner = ? ORDER BY created_at DESC`
          )
          .bind(owner)
          .all()
        return results ?? []
      },
      async revoke(id, owner) {
        const r = await db
          .prepare(`UPDATE api_keys SET enabled = 0 WHERE id = ? AND owner = ?`)
          .bind(id, owner)
          .run()
        return (r.meta?.changes ?? 0) > 0
      },
      async touch(id, ts) {
        await db.prepare(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`).bind(ts, id).run()
      },
    },
    counters: {
      async bump(keyId, windowStart) {
        const row = await db
          .prepare(
            `INSERT INTO usage_counters (key_id, window_start, count) VALUES (?,?,1)
             ON CONFLICT(key_id, window_start) DO UPDATE SET count = count + 1
             RETURNING count`
          )
          .bind(keyId, windowStart)
          .first()
        return row?.count ?? 1
      },
      // The key and owner counters are independent writes; one D1 batch returns both counts while
      // still preserving the old side effect: a request past the per-key limit returns 429 before
      // the owner daily counter is touched (the conditional INSERT skips it).
      async bumpRequestCounters({ keyId, windowStart, ownerKey, dayStart }) {
        const keyStmt = db
          .prepare(
            `INSERT INTO usage_counters (key_id, window_start, count) VALUES (?,?,1)
             ON CONFLICT(key_id, window_start) DO UPDATE SET count = count + 1
             RETURNING count`
          )
          .bind(keyId, windowStart)
        const ownerStmt = db
          .prepare(
            `INSERT INTO usage_counters (key_id, window_start, count)
             SELECT ?, ?, 1
             WHERE (
               SELECT count FROM usage_counters WHERE key_id = ? AND window_start = ?
             ) <= (
               SELECT rate_limit FROM api_keys WHERE id = ?
             )
             ON CONFLICT(key_id, window_start) DO UPDATE SET count = count + 1
             RETURNING count`
          )
          .bind(ownerKey, dayStart, keyId, windowStart, keyId)
        const countOf = (result) => {
          const row = result?.results?.[0]
          const count = row?.count ?? row?.COUNT
          return count == null ? 0 : Number(count)
        }
        if (typeof db.batch === 'function') {
          const results = await db.batch([keyStmt, ownerStmt])
          return { count: countOf(results?.[0]) || 1, ownerCount: countOf(results?.[1]) }
        }
        const keyRow = await keyStmt.first()
        const count = keyRow?.count ?? 1
        const ownerRow = await ownerStmt.first()
        return { count, ownerCount: ownerRow?.count ?? 0 }
      },
      async pruneBefore(ts, limit = COUNTER_PRUNE_LIMIT, dayStart = null) {
        if (dayStart == null) {
          await db
            .prepare(
              `DELETE FROM usage_counters WHERE rowid IN (
                 SELECT rowid FROM usage_counters WHERE window_start < ? LIMIT ?
               )`
            )
            .bind(ts, limit)
            .run()
          return
        }
        await db
          .prepare(
            `DELETE FROM usage_counters WHERE rowid IN (
               SELECT rowid FROM usage_counters
               WHERE window_start < ? AND (window_start < ? OR window_start % ${DAY_MS} != 0)
               LIMIT ?
             )`
          )
          .bind(ts, dayStart, limit)
          .run()
      },
    },
    usage: {
      async log(keyId, day, endpoint) {
        await db
          .prepare(
            `INSERT INTO usage_log (key_id, day, endpoint, count) VALUES (?,?,?,1)
             ON CONFLICT(key_id, day, endpoint) DO UPDATE SET count = count + 1`
          )
          .bind(keyId, day, endpoint)
          .run()
      },
      async listForOwner(owner, sinceDay) {
        const { results } = await db
          .prepare(
            `SELECT u.key_id, u.day, u.endpoint, u.count
             FROM usage_log u JOIN api_keys k ON k.id = u.key_id
             WHERE k.owner = ? AND u.day >= ?
             ORDER BY u.day DESC, u.endpoint ASC`
          )
          .bind(owner, sinceDay)
          .all()
        return results ?? []
      },
    },
    // The accepted-request writes (usage row, last-used timestamp, optional bounded prune) do not
    // depend on each other; one db.batch commits them in a single round-trip. Pruning is amortized
    // per database binding and bounded, never a full-table DELETE on every request.
    async recordRequest({ keyId, day, endpoint, touchTs, nowMs, pruneCutoff, pruneDayStart }) {
      const stmts = [
        db
          .prepare(
            `INSERT INTO usage_log (key_id, day, endpoint, count) VALUES (?,?,?,1)
             ON CONFLICT(key_id, day, endpoint) DO UPDATE SET count = count + 1`
          )
          .bind(keyId, day, endpoint),
        db.prepare(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`).bind(touchTs, keyId),
      ]
      let pruned = false
      const state = d1PruneState.get(db) || { lastPruneAt: -Infinity }
      if (pruneCutoff != null && nowMs - state.lastPruneAt >= COUNTER_PRUNE_INTERVAL_MS) {
        if (pruneDayStart == null) {
          stmts.push(
            db
              .prepare(
                `DELETE FROM usage_counters WHERE rowid IN (
                   SELECT rowid FROM usage_counters WHERE window_start < ? LIMIT ?
                 )`
              )
              .bind(pruneCutoff, COUNTER_PRUNE_LIMIT)
          )
        } else {
          stmts.push(
            db
              .prepare(
                `DELETE FROM usage_counters WHERE rowid IN (
                   SELECT rowid FROM usage_counters
                   WHERE window_start < ? AND (window_start < ? OR window_start % ${DAY_MS} != 0)
                   LIMIT ?
                 )`
              )
              .bind(pruneCutoff, pruneDayStart, COUNTER_PRUNE_LIMIT)
          )
        }
        pruned = true
      }
      if (typeof db.batch === 'function') {
        await db.batch(stmts)
      } else {
        for (const stmt of stmts) await stmt.run()
      }
      if (pruned) {
        state.lastPruneAt = nowMs
        d1PruneState.set(db, state)
      }
    },
  }
}

export class VfStoreUnavailableError extends Error {
  constructor() {
    super('VF store unavailable')
    this.name = 'VfStoreUnavailableError'
    this.code = 'VF_STORE_UNAVAILABLE'
  }
}

function hasPagesEnv(req) {
  return req?.env !== undefined && req?.env !== null && typeof req.env === 'object'
}

function productionRuntime(req) {
  const env = hasPagesEnv(req) ? req.env : process.env
  const nodeEnv = String(env?.NODE_ENV ?? '').toLowerCase()
  const vercelEnv = String(env?.VERCEL_ENV ?? '').toLowerCase()
  return nodeEnv === 'production' || nodeEnv === 'staging' || vercelEnv === 'production'
}

let _devStore = null
export function storeFrom(req) {
  const db = hasPagesEnv(req) ? req.env?.VF_DB : process.env.VF_DB
  if (db) return d1Store(db)
  if (hasPagesEnv(req) || productionRuntime(req)) throw new VfStoreUnavailableError()
  if (!_devStore) _devStore = memoryStore()
  return _devStore
}
