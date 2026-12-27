import { describe, it, expect, beforeEach } from 'vitest'
import { memoryStore, d1Store } from './_db.js'
import { issueKey } from './_keystore.js'
import { signJwt } from './_jwt.js'
import { requireVfKey, requireJwt, parseFiniteSafeInt } from './_vfauth.js'

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(k, v) {
      this.headers[k] = v
    },
    end(s) {
      this.body = s ?? ''
      return this
    },
  }
}
const reqWith = (auth) => ({ method: 'POST', headers: auth ? { authorization: auth } : {} })

let store, key, now
beforeEach(async () => {
  store = memoryStore()
  now = Date.now()
  process.env.VF_JWT_SECRET = 'test-jwt-secret-0000'
  process.env.VF_GLOBAL_DAILY_CAP = '5000'
  process.env.VF_OWNER_DAILY_CAP = '1000'
  ;({ key } = await issueKey(store, {
    owner: 'GAAA',
    scopes: ['market'],
    rateLimit: 3,
    env: 'test',
    expiresAt: null,
  }))
})

describe('parseFiniteSafeInt', () => {
  it('rejects non-numeric, non-finite, and unsafe env values with the default', () => {
    for (const raw of ['5,000', '5000x', 'Infinity', '-1', '1.5', '1e3', '', null, NaN, Infinity]) {
      expect(parseFiniteSafeInt(raw, 5000), String(raw)).toBe(5000)
    }
    expect(parseFiniteSafeInt('250', 5000)).toBe(250)
    expect(parseFiniteSafeInt(0, 5000)).toBe(0)
    expect(parseFiniteSafeInt('0', 5000)).toBe(0)
    expect(parseFiniteSafeInt('9007199254740992', 5000)).toBe(5000)
  })
})

describe('requireVfKey', () => {
  it('accepts a valid key with the right scope', async () => {
    const res = mockRes()
    const ctx = await requireVfKey(reqWith(`Bearer ${key}`), res, store, {
      scope: 'market',
      nowMs: now,
    })
    expect(ctx).toMatchObject({ scopes: ['market'] })
    expect(res.statusCode).toBe(200)
  })
  it('401 without / with unknown key; 403 wrong scope', async () => {
    let res = mockRes()
    expect(
      await requireVfKey(reqWith(null), res, store, { scope: 'market', nowMs: now })
    ).toBeNull()
    expect(res.statusCode).toBe(401)
    res = mockRes()
    expect(
      await requireVfKey(reqWith('Bearer vf_test_' + 'a'.repeat(43)), res, store, {
        scope: 'market',
        nowMs: now,
      })
    ).toBeNull()
    expect(res.statusCode).toBe(401)
    res = mockRes()
    expect(
      await requireVfKey(reqWith(`Bearer ${key}`), res, store, { scope: 'submit', nowMs: now })
    ).toBeNull()
    expect(res.statusCode).toBe(403)
  })
  it('429 past the per-key limit, with Retry-After', async () => {
    for (let i = 0; i < 3; i++) {
      expect(
        await requireVfKey(reqWith(`Bearer ${key}`), mockRes(), store, {
          scope: 'market',
          nowMs: now,
        })
      ).not.toBeNull()
    }
    const res = mockRes()
    expect(
      await requireVfKey(reqWith(`Bearer ${key}`), res, store, { scope: 'market', nowMs: now })
    ).toBeNull()
    expect(res.statusCode).toBe(429)
    expect(Number(res.headers['Retry-After'])).toBeGreaterThan(0)
  })
  it('still enforces the default owner cap when VF_OWNER_DAILY_CAP is non-numeric', async () => {
    process.env.VF_OWNER_DAILY_CAP = '5,000'
    try {
      const k = (
        await issueKey(store, {
          owner: 'GBADCAP',
          scopes: ['market'],
          rateLimit: 2000,
          env: 'test',
          expiresAt: null,
        })
      ).key
      for (let i = 0; i < 1000; i += 1) {
        expect(
          await requireVfKey(reqWith(`Bearer ${k}`), mockRes(), store, {
            scope: 'market',
            nowMs: now,
          })
        ).not.toBeNull()
      }
      const res = mockRes()
      expect(
        await requireVfKey(reqWith(`Bearer ${k}`), res, store, { scope: 'market', nowMs: now })
      ).toBeNull()
      expect(res.statusCode).toBe(503)
    } finally {
      process.env.VF_OWNER_DAILY_CAP = '1000'
    }
  })

  it('503 when the global daily budget for the scope is spent', async () => {
    process.env.VF_GLOBAL_DAILY_CAP = '2'
    const k2 = (
      await issueKey(store, {
        owner: 'GBBB',
        scopes: ['market'],
        rateLimit: 100,
        env: 'test',
        expiresAt: null,
      })
    ).key
    expect(
      await requireVfKey(reqWith(`Bearer ${k2}`), mockRes(), store, { scope: 'market', nowMs: now })
    ).not.toBeNull()
    expect(
      await requireVfKey(reqWith(`Bearer ${k2}`), mockRes(), store, { scope: 'market', nowMs: now })
    ).not.toBeNull()
    const res = mockRes()
    expect(
      await requireVfKey(reqWith(`Bearer ${k2}`), res, store, { scope: 'market', nowMs: now })
    ).toBeNull()
    expect(res.statusCode).toBe(503)
    expect(Number(res.headers['Retry-After'])).toBeGreaterThan(0)
  })
})

describe('D1 round-trip budget', () => {
  function fakeD1() {
    const apiKeys = new Map()
    const counters = new Map()
    const usage = new Map()
    const ops = []
    const rows = []
    const db = {
      roundTrips: 0,
      ops,
      rows,
      counters,
      usage,
      apiKeys,
      prepare(sql) {
        const stmt = {
          sql,
          binds: [],
          bind(...args) {
            this.binds = args
            return this
          },
          async first() {
            db.roundTrips++
            db.ops.push({ kind: 'first', sql, binds: this.binds })
            return executeFirst(sql, this.binds)
          },
          async run() {
            db.roundTrips++
            db.ops.push({ kind: 'run', sql, binds: this.binds })
            return execute(sql, this.binds)
          },
          async all() {
            db.roundTrips++
            db.ops.push({ kind: 'all', sql, binds: this.binds })
            return { results: [] }
          },
        }
        return stmt
      },
      async batch(stmts) {
        db.roundTrips++
        const results = []
        for (const stmt of stmts) {
          db.ops.push({ kind: 'batch', sql: stmt.sql, binds: stmt.binds })
          results.push(execute(stmt.sql, stmt.binds))
        }
        return results
      },
    }
    function executeFirst(sql, binds) {
      if (sql.includes('SELECT * FROM api_keys WHERE key_hash = ?')) {
        for (const r of apiKeys.values()) if (r.key_hash === binds[0]) return { ...r }
        return null
      }
      if (sql.includes('INSERT INTO usage_counters')) {
        const key = `${binds[0]}|${binds[1]}`
        const n = (counters.get(key) || 0) + 1
        counters.set(key, n)
        return { count: n }
      }
      throw new Error('unhandled first: ' + sql)
    }
    function execute(sql, binds) {
      if (sql.startsWith('INSERT INTO api_keys')) {
        const [
          id,
          key_hash,
          key_hint,
          owner,
          scopes,
          rate_limit,
          expires_at,
          enabled,
          created_at,
          last_used_at,
        ] = binds
        apiKeys.set(id, {
          id,
          key_hash,
          key_hint,
          owner,
          scopes,
          rate_limit,
          expires_at,
          enabled,
          created_at,
          last_used_at,
        })
        rows.push(sql)
        return { success: true, meta: { changes: 1 }, results: [] }
      }
      if (sql.startsWith('INSERT INTO usage_counters') && sql.includes('SELECT ?, ?, 1')) {
        const [ownerKey, dayStart, keyId, windowStart] = binds
        const keyCount = counters.get(`${keyId}|${windowStart}`) || 0
        const keyRow = apiKeys.get(keyId)
        if (!keyRow || keyCount > keyRow.rate_limit) {
          return { success: true, results: [] }
        }
        const ownerCounterKey = `${ownerKey}|${dayStart}`
        const n = (counters.get(ownerCounterKey) || 0) + 1
        counters.set(ownerCounterKey, n)
        return { success: true, results: [{ count: n }] }
      }
      if (sql.includes('INSERT INTO usage_counters')) {
        const key = `${binds[0]}|${binds[1]}`
        const n = (counters.get(key) || 0) + 1
        counters.set(key, n)
        return { success: true, results: [{ count: n }] }
      }
      if (sql.startsWith('INSERT INTO usage_log')) {
        const key = `${binds[0]}|${binds[1]}|${binds[2]}`
        usage.set(key, (usage.get(key) || 0) + 1)
        return { success: true, meta: { changes: 1 }, results: [] }
      }
      if (sql.startsWith('UPDATE api_keys SET last_used_at')) {
        const row = apiKeys.get(binds[1])
        if (row) row.last_used_at = binds[0]
        return { success: true, meta: { changes: row ? 1 : 0 }, results: [] }
      }
      if (sql.startsWith('DELETE FROM usage_counters')) {
        return { success: true, meta: { changes: 0 }, results: [] }
      }
      throw new Error('unhandled run: ' + sql)
    }
    return db
  }

  async function seededFakeD1(overrides = {}) {
    const db = fakeD1()
    const store = d1Store(db)
    const { key, id } = await issueKey(store, {
      owner: 'GAAA',
      scopes: ['market'],
      rateLimit: overrides.rateLimit ?? 100,
      env: 'test',
      expiresAt: overrides.expiresAt ?? null,
    })
    db.roundTrips = 0
    db.ops.length = 0
    return { db, store, key, id }
  }

  it('accepted request uses 4 D1 round-trips and batches independent writes', async () => {
    process.env.VF_GLOBAL_DAILY_CAP = '5000'
    process.env.VF_OWNER_DAILY_CAP = '1000'
    const { db, store, key } = await seededFakeD1()
    const nowMs = 4_100_000_000_000
    const res = mockRes()
    const ctx = await requireVfKey(reqWith(`Bearer ${key}`), res, store, {
      scope: 'market',
      nowMs,
    })
    expect(ctx).not.toBeNull()
    expect(res.statusCode).toBe(200)
    expect(db.roundTrips).toBe(4)
    const batchOps = db.ops.filter((o) => o.kind === 'batch')
    expect(batchOps.length).toBeGreaterThanOrEqual(1)
    expect(batchOps.some((o) => o.sql.includes('INSERT INTO usage_log'))).toBe(true)
    expect(batchOps.some((o) => o.sql.includes('UPDATE api_keys SET last_used_at'))).toBe(true)
    const counterOps = db.ops.filter((o) => o.sql.includes('INSERT INTO usage_counters'))
    expect(counterOps.length).toBe(3)
    expect(counterOps.filter((o) => o.kind === 'batch').length).toBe(2)
    expect(Array.from(db.usage.values())).toContain(1)
  })

  it('denied requests do not bypass limits or revocation because of batching', async () => {
    process.env.VF_GLOBAL_DAILY_CAP = '5000'
    process.env.VF_OWNER_DAILY_CAP = '1000'
    const { db, store, key, id } = await seededFakeD1({ rateLimit: 1 })
    const nowMs = 4_200_000_000_000
    expect(
      await requireVfKey(reqWith(`Bearer ${key}`), mockRes(), store, { scope: 'market', nowMs })
    ).not.toBeNull()
    const limited = mockRes()
    expect(
      await requireVfKey(reqWith(`Bearer ${key}`), limited, store, { scope: 'market', nowMs })
    ).toBeNull()
    expect(limited.statusCode).toBe(429)
    expect(db.usage.get(`${id}|${new Date(nowMs).toISOString().slice(0, 10)}|market`)).toBe(1)

    db.apiKeys.get(id).enabled = 0
    const revoked = mockRes()
    expect(
      await requireVfKey(reqWith(`Bearer ${key}`), revoked, store, { scope: 'market', nowMs })
    ).toBeNull()
    expect(revoked.statusCode).toBe(401)
  })

  it('expired keys are rejected before any counter write', async () => {
    process.env.VF_GLOBAL_DAILY_CAP = '5000'
    process.env.VF_OWNER_DAILY_CAP = '1000'
    const { db, store, key } = await seededFakeD1({ expiresAt: 1 })
    const res = mockRes()
    expect(
      await requireVfKey(reqWith(`Bearer ${key}`), res, store, {
        scope: 'market',
        nowMs: 4_200_000_000_000,
      })
    ).toBeNull()
    expect(res.statusCode).toBe(401)
    expect(db.ops.some((o) => o.sql.includes('usage_counters'))).toBe(false)
  })

  it('a rate-limited request does not consume the owner daily counter', async () => {
    process.env.VF_GLOBAL_DAILY_CAP = '5000'
    process.env.VF_OWNER_DAILY_CAP = '2'
    const { db, store, key, id } = await seededFakeD1({ rateLimit: 1 })
    const nowMs = 4_400_000_000_000
    expect(
      await requireVfKey(reqWith(`Bearer ${key}`), mockRes(), store, { scope: 'market', nowMs })
    ).not.toBeNull()
    const limited = mockRes()
    expect(
      await requireVfKey(reqWith(`Bearer ${key}`), limited, store, { scope: 'market', nowMs })
    ).toBeNull()
    expect(limited.statusCode).toBe(429)
    const dayStart = Date.parse(new Date(nowMs).toISOString().slice(0, 10))
    expect(db.counters.get(`__owner:market:GAAA|${dayStart}`)).toBe(1)
    // Next window: key limit resets; owner has one slot left if 429 didn't burn it.
    const res = mockRes()
    expect(
      await requireVfKey(reqWith(`Bearer ${key}`), res, store, {
        scope: 'market',
        nowMs: nowMs + 60_000,
      })
    ).not.toBeNull()
    expect(res.statusCode).toBe(200)
    expect(db.counters.get(`__owner:market:GAAA|${dayStart}`)).toBe(2)
    expect(id).toBeTruthy()
  })

  it('runs bounded counter pruning at most once per interval, never on every request', async () => {
    process.env.VF_GLOBAL_DAILY_CAP = '5000'
    process.env.VF_OWNER_DAILY_CAP = '1000'
    const { db, store, key } = await seededFakeD1()
    const nowMs = 4_300_000_000_000
    await requireVfKey(reqWith(`Bearer ${key}`), mockRes(), store, { scope: 'market', nowMs })
    await requireVfKey(reqWith(`Bearer ${key}`), mockRes(), store, { scope: 'market', nowMs })
    const deletes = db.ops.filter((o) => o.sql.startsWith('DELETE FROM usage_counters'))
    expect(deletes.length).toBe(1)
    expect(deletes[0].sql).toMatch(/LIMIT \?/)
    expect(deletes[0].binds.length).toBe(3)
    expect(deletes[0].binds[2]).toBeGreaterThan(0)
  })
})

describe('counter pruning retention', () => {
  const DAY_MS = 86_400_000
  const WINDOW_MS = 60_000

  it('prunes today old minute rows after 00:02 UTC while retaining today daily budget rows', async () => {
    const dayStart = Date.UTC(2026, 0, 1)
    const nowMs = dayStart + 5 * WINDOW_MS
    const s = memoryStore()
    const { key, id } = await issueKey(s, {
      owner: 'GPRUNE',
      scopes: ['market'],
      rateLimit: 100,
      env: 'test',
      expiresAt: null,
    })
    await s.counters.bump(id, dayStart + WINDOW_MS) // old minute row from today
    await s.counters.bump('__global:market', dayStart) // today daily row
    await s.counters.bump('__global:market', dayStart - DAY_MS) // previous-day daily row
    await s.counters.bump(id, dayStart - WINDOW_MS) // previous-day minute row

    const res = mockRes()
    expect(
      await requireVfKey(reqWith(`Bearer ${key}`), res, s, { scope: 'market', nowMs })
    ).not.toBeNull()
    expect(res.statusCode).toBe(200)

    expect(await s.counters.bump(id, dayStart + WINDOW_MS)).toBe(1)
    expect(await s.counters.bump('__global:market', dayStart)).toBe(3)
    expect(await s.counters.bump('__global:market', dayStart - DAY_MS)).toBe(1)
  })
})

describe('requireJwt', () => {
  it('accepts a valid JWT and returns claims; 401 otherwise', async () => {
    const jwt = await signJwt({ sub: 'GAAA' }, 'test-jwt-secret-0000', 3600)
    const ok = await requireJwt(reqWith(`Bearer ${jwt}`), mockRes())
    expect(ok.sub).toBe('GAAA')
    const res = mockRes()
    expect(await requireJwt(reqWith('Bearer nope'), res)).toBeNull()
    expect(res.statusCode).toBe(401)
  })
})

describe('daily-budget fairness', () => {
  it('503 carries Retry-After and the per-owner cap shelters other owners', async () => {
    process.env.VF_GLOBAL_DAILY_CAP = '5000'
    process.env.VF_OWNER_DAILY_CAP = '2'
    const a = (
      await issueKey(store, {
        owner: 'GAAA',
        scopes: ['market'],
        rateLimit: 100,
        env: 'test',
        expiresAt: null,
      })
    ).key
    const b = (
      await issueKey(store, {
        owner: 'GBBB',
        scopes: ['market'],
        rateLimit: 100,
        env: 'test',
        expiresAt: null,
      })
    ).key
    expect(
      await requireVfKey(reqWith('Bearer ' + a), mockRes(), store, { scope: 'market', nowMs: now })
    ).not.toBeNull()
    expect(
      await requireVfKey(reqWith('Bearer ' + a), mockRes(), store, { scope: 'market', nowMs: now })
    ).not.toBeNull()
    const res = mockRes()
    expect(
      await requireVfKey(reqWith('Bearer ' + a), res, store, { scope: 'market', nowMs: now })
    ).toBeNull()
    expect(res.statusCode).toBe(503)
    expect(Number(res.headers['Retry-After'])).toBeGreaterThan(0)
    expect(
      await requireVfKey(reqWith('Bearer ' + b), mockRes(), store, { scope: 'market', nowMs: now })
    ).not.toBeNull()
  })
  it('owner over cap returns 503 without consuming the shared global budget', async () => {
    process.env.VF_GLOBAL_DAILY_CAP = '5000'
    process.env.VF_OWNER_DAILY_CAP = '1'
    const a = (
      await issueKey(store, {
        owner: 'GAAA',
        scopes: ['market'],
        rateLimit: 100,
        env: 'test',
        expiresAt: null,
      })
    ).key
    expect(
      await requireVfKey(reqWith('Bearer ' + a), mockRes(), store, { scope: 'market', nowMs: now })
    ).not.toBeNull()
    let globalBumps = 0
    const origBump = store.counters.bump.bind(store.counters)
    store.counters.bump = async (k, w) => {
      if (String(k).startsWith('__global:')) globalBumps++
      return origBump(k, w)
    }
    const res = mockRes()
    expect(
      await requireVfKey(reqWith('Bearer ' + a), res, store, { scope: 'market', nowMs: now })
    ).toBeNull()
    expect(res.statusCode).toBe(503)
    expect(Number(res.headers['Retry-After'])).toBeGreaterThan(0)
    expect(globalBumps).toBe(0)
  })
})

describe('requireJwt throttle', () => {
  it('429 + Retry-After past the per-session limit', async () => {
    const token = await signJwt({ sub: 'GAAA' }, 'test-jwt-secret-0000', 3600)
    const opts = { max: 2, bucket: 'test-jwt-throttle' }
    expect(await requireJwt(reqWith('Bearer ' + token), mockRes(), opts)).not.toBeNull()
    expect(await requireJwt(reqWith('Bearer ' + token), mockRes(), opts)).not.toBeNull()
    const res = mockRes()
    expect(await requireJwt(reqWith('Bearer ' + token), res, opts)).toBeNull()
    expect(res.statusCode).toBe(429)
    expect(Number(res.headers['Retry-After'])).toBeGreaterThan(0)
  })
})
