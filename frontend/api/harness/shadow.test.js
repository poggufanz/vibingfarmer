import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { signJwt } from '../vf/_jwt.js'
import harnessRoute from '../harness.js'
import { createHarnessStore } from './store.js'
import { handleArenaProve, handlePlaybookCompile } from './handler.js'
import { DEFAULT_PLAYBOOK } from '../../src/strategy/playbookDefaults.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations')
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const JWT_SECRET = 'shadow-test-jwt-secret-32-bytes-minimum'
const RUNNER_SECRET = 'shadow-runner-ingest-secret-dedicated'
const AGENT_INDEX_SECRET = 'agent-index-ingest-secret-must-not-work'

function sqliteD1(sqlite) {
  const bound = (sql, args) => ({
    run() {
      const info = sqlite.prepare(sql).run(...args)
      return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } }
    },
    first(column) {
      const row = sqlite.prepare(sql).get(...args)
      if (!row) return null
      return column ? row[column] : row
    },
    all() {
      return { success: true, results: sqlite.prepare(sql).all(...args) }
    },
  })
  return {
    prepare: (sql) => ({ bind: (...args) => bound(sql, args) }),
    batch(statements) {
      sqlite.exec('BEGIN')
      try {
        const res = statements.map((s) => s.run())
        sqlite.exec('COMMIT')
        return res
      } catch (err) {
        sqlite.exec('ROLLBACK')
        throw err
      }
    },
  }
}

function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()
}

function freshDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON;')
  for (const file of migrationFiles()) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'))
  }
  return { sqlite, db: sqliteD1(sqlite) }
}

function callRoute({ method, path, body, headers = {}, env = {} }) {
  return new Promise((resolve) => {
    const resHeaders = {}
    let statusCode = 200
    const res = {
      get statusCode() {
        return statusCode
      },
      set statusCode(v) {
        statusCode = v
      },
      setHeader(k, v) {
        resHeaders[k.toLowerCase()] = v
      },
      end(chunk) {
        let json = null
        try {
          json = chunk ? JSON.parse(chunk) : null
        } catch {}
        resolve({ status: statusCode, headers: resHeaders, body: chunk, json })
      },
    }
    const lowerHeaders = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
    )
    harnessRoute({ method, url: `http://local${path}`, body, headers: lowerHeaders, env }, res, {
      rateLimitImpl: async () => true,
    })
  })
}

async function tokenFor(sub, ttl = 3600) {
  return signJwt({ sub }, JWT_SECRET, ttl)
}

describe('migration 0015_harness_shadow_runs', () => {
  it('applies cleanly from empty DB (0001..0015) and upgrades from 0014 without altering older tables', () => {
    const all = migrationFiles()
    expect(all[0]).toMatch(/^0001_/)
    expect(all[all.length - 1]).toBe('0015_harness_shadow_runs.sql')

    // Fresh 0001..0015
    const empty = freshDb()
    empty.sqlite.close()

    // Upgrade from 0014
    const up = new DatabaseSync(':memory:')
    up.exec('PRAGMA foreign_keys = ON;')
    for (const file of all.filter((f) => f !== '0015_harness_shadow_runs.sql')) {
      up.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'))
    }
    up.exec(readFileSync(join(MIGRATIONS_DIR, '0015_harness_shadow_runs.sql'), 'utf8'))

    const owner = 'GOWNERUPGRADE12345'
    const digest = 'a'.repeat(64)
    up.prepare(
      `INSERT INTO harness_shadow_subscriptions (id, owner, playbook_digest, mode, status, created_at, updated_at)
       VALUES ('sub-1', ?, ?, 'rules-only', 'active', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')`
    ).run(owner, digest)

    // C-account owner rejected
    expect(() =>
      up
        .prepare(
          `INSERT INTO harness_shadow_subscriptions (id, owner, playbook_digest, mode, status, created_at, updated_at)
           VALUES ('sub-c', 'COWNER12345', ?, 'rules-only', 'active', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')`
        )
        .run(digest)
    ).toThrow()

    // Non-shadow and on-chain status rejected
    expect(() =>
      up
        .prepare(
          `INSERT INTO harness_runs (run_id, subscription_id, owner, playbook_digest, mode, tick_key, tick_kind, is_shadow, status, model_id, created_at, updated_at)
           VALUES ('r-live', 'sub-1', ?, ?, 'rules-only', 't1', 'entry', 0, 'OBSERVING', 'none', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')`
        )
        .run(owner, digest)
    ).toThrow()
    expect(() =>
      up
        .prepare(
          `INSERT INTO harness_runs (run_id, subscription_id, owner, playbook_digest, mode, tick_key, tick_kind, is_shadow, status, model_id, created_at, updated_at)
           VALUES ('r-sub', 'sub-1', ?, ?, 'rules-only', 't1', 'entry', 1, 'SUBMITTED', 'none', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')`
        )
        .run(owner, digest)
    ).toThrow()

    up.prepare(
      `INSERT INTO harness_runs (run_id, subscription_id, owner, playbook_digest, mode, tick_key, tick_kind, is_shadow, status, model_id, created_at, updated_at)
       VALUES ('r-1', 'sub-1', ?, ?, 'rules-only', 't1', 'entry', 1, 'PROPOSED', 'none', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')`
    ).run(owner, digest)
    // Backwards transition rejected
    expect(() =>
      up.prepare("UPDATE harness_runs SET status = 'OBSERVING' WHERE run_id = 'r-1'").run()
    ).toThrow(/monotonic/)
    // Events are append-only
    up.prepare(
      `INSERT INTO harness_run_events (run_id, owner, seq, status, reason_code, cost_tokens, created_at)
       VALUES ('r-1', ?, 1, 'OBSERVING', 'observing', 0, '2026-12-29T00:00:00.000Z')`
    ).run(owner)
    expect(() =>
      up.prepare("UPDATE harness_run_events SET status = 'HELD' WHERE run_id = 'r-1'").run()
    ).toThrow(/append-only/)
    expect(() => up.prepare("DELETE FROM harness_run_events WHERE run_id = 'r-1'").run()).toThrow(
      /append-only/
    )
    up.close()
  })
})

describe('/api/harness shadow endpoints, bearer auth separation, and owner isolation', () => {
  it('enforces dedicated HARNESS_RUNNER_INGEST_SECRET (503 unset, 401 wrong or AGENT_INDEX_INGEST_SECRET)', async () => {
    const { sqlite, db } = freshDb()
    try {
      const noSecret = await callRoute({
        method: 'GET',
        path: '/api/harness/runner/subscriptions',
        headers: { Authorization: `Bearer ${RUNNER_SECRET}` },
        env: { VF_DB: db, AGENT_INDEX_INGEST_SECRET: AGENT_INDEX_SECRET },
      })
      expect(noSecret.status).toBe(503)

      const wrongSecret = await callRoute({
        method: 'GET',
        path: '/api/harness/runner/subscriptions',
        headers: { Authorization: `Bearer ${AGENT_INDEX_SECRET}` },
        env: {
          VF_DB: db,
          HARNESS_RUNNER_INGEST_SECRET: RUNNER_SECRET,
          AGENT_INDEX_INGEST_SECRET: AGENT_INDEX_SECRET,
        },
      })
      expect(wrongSecret.status).toBe(401)

      const ok = await callRoute({
        method: 'GET',
        path: '/api/harness/runner/subscriptions',
        headers: { Authorization: `Bearer ${RUNNER_SECRET}` },
        env: { VF_DB: db, HARNESS_RUNNER_INGEST_SECRET: RUNNER_SECRET },
      })
      expect(ok.status).toBe(200)
      expect(ok.json.subscriptions).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  it('requires eligible/approved playbook, isolates subscriptions and runs across owners with identical 404s, and rejects on-chain ingest statuses', async () => {
    const { sqlite, db } = freshDb()
    try {
      const ownerA = 'GOWNERA1111111111111111'
      const ownerB = 'GOWNERB2222222222222222'
      const tokenA = await tokenFor(ownerA)
      const tokenB = await tokenFor(ownerB)
      const env = {
        VF_DB: db,
        VF_JWT_SECRET: JWT_SECRET,
        HARNESS_RUNNER_INGEST_SECRET: RUNNER_SECRET,
      }
      const store = createHarnessStore(db)

      const compiled = await handlePlaybookCompile({
        body: { playbook: DEFAULT_PLAYBOOK },
        owner: ownerA,
        store,
      })
      const digest = compiled.body.digest

      // Cannot subscribe before eligible/approved
      const beforeProve = await callRoute({
        method: 'POST',
        path: '/api/harness/shadow/subscriptions',
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { digest, mode: 'rules-only' },
        env,
      })
      expect(beforeProve.status).toBe(409)

      // Prove rules-only -> eligible
      const proved = await handleArenaProve({
        owner: ownerA,
        digest,
        body: { mode: 'rules-only' },
        store,
      })
      expect(proved.body.eligible).toBe(true)

      // Enable shadow subscription
      const created = await callRoute({
        method: 'POST',
        path: '/api/harness/shadow/subscriptions',
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { digest, mode: 'rules-only' },
        env,
      })
      expect(created.status).toBe(201)
      const subId = created.json.subscription.id

      // Cross-owner PATCH gets identical generic 404 as unknown id
      const otherPatch = await callRoute({
        method: 'PATCH',
        path: `/api/harness/shadow/subscriptions/${subId}`,
        headers: { Authorization: `Bearer ${tokenB}` },
        body: { status: 'paused' },
        env,
      })
      const missingPatch = await callRoute({
        method: 'PATCH',
        path: '/api/harness/shadow/subscriptions/ssub-does-not-exist',
        headers: { Authorization: `Bearer ${tokenB}` },
        body: { status: 'paused' },
        env,
      })
      expect(otherPatch.status).toBe(404)
      expect(missingPatch.status).toBe(404)
      expect(otherPatch.json).toEqual(missingPatch.json)

      // Runner feed lists active subscription + playbook JSON without secrets
      const feed = await callRoute({
        method: 'GET',
        path: '/api/harness/runner/subscriptions',
        headers: { Authorization: `Bearer ${RUNNER_SECRET}` },
        env,
      })
      expect(feed.status).toBe(200)
      expect(feed.json.subscriptions).toHaveLength(1)
      expect(feed.json.subscriptions[0].playbook).toBeTruthy()
      expect(JSON.stringify(feed.json)).not.toContain(RUNNER_SECRET)

      // Reject SUBMITTED / COMMITTED and is_shadow != 1
      const baseRun = {
        run_id: 'srun-owner-a-1',
        subscription_id: subId,
        owner: ownerA,
        playbook_digest: digest,
        mode: 'rules-only',
        tick_key: 'entry:2026-12-29T10:00:00.000Z',
        tick_kind: 'entry',
        is_shadow: 1,
        status: 'SHADOW_RECORDED',
        action: 'act',
        amount_units: 1000,
        reason_code: 'rules_allow',
        decision_digest: 'b'.repeat(64),
        cost_tokens: 0,
        model_id: 'none',
        created_at: '2026-12-29T10:00:00.000Z',
        updated_at: '2026-12-29T10:00:01.000Z',
      }
      const baseEvent = {
        run_id: baseRun.run_id,
        owner: ownerA,
        seq: 1,
        status: 'SHADOW_RECORDED',
        decision_digest: 'b'.repeat(64),
        reason_code: 'rules_allow',
        cost_tokens: 0,
        created_at: '2026-12-29T10:00:01.000Z',
      }
      for (const badRun of [
        { ...baseRun, status: 'SUBMITTED' },
        { ...baseRun, status: 'COMMITTED' },
        { ...baseRun, is_shadow: 0 },
      ]) {
        const res = await callRoute({
          method: 'POST',
          path: '/api/harness/runner/ingest',
          headers: { Authorization: `Bearer ${RUNNER_SECRET}` },
          body: { items: [{ run: badRun, event: baseEvent }] },
          env,
        })
        expect(res.status).toBe(400)
      }

      // Valid idempotent ingest
      const ingest1 = await callRoute({
        method: 'POST',
        path: '/api/harness/runner/ingest',
        headers: { Authorization: `Bearer ${RUNNER_SECRET}` },
        body: { items: [{ run: baseRun, event: baseEvent }] },
        env,
      })
      expect(ingest1.status).toBe(200)
      expect(ingest1.json).toEqual({ ok: true, accepted: 1, duplicates: 0 })

      const ingest2 = await callRoute({
        method: 'POST',
        path: '/api/harness/runner/ingest',
        headers: { Authorization: `Bearer ${RUNNER_SECRET}` },
        body: { items: [{ run: baseRun, event: baseEvent }] },
        env,
      })
      expect(ingest2.status).toBe(200)
      expect(ingest2.json).toEqual({ ok: true, accepted: 0, duplicates: 1 })

      // Owner A reads run + events
      const listA = await callRoute({
        method: 'GET',
        path: `/api/harness/runs?subscription_id=${subId}&limit=10`,
        headers: { Authorization: `Bearer ${tokenA}` },
        env,
      })
      expect(listA.status).toBe(200)
      expect(listA.json.runs).toHaveLength(1)
      expect(listA.json.runs[0].arena_comparison?.eligible).toBe(true)

      const detailA = await callRoute({
        method: 'GET',
        path: `/api/harness/runs/${baseRun.run_id}`,
        headers: { Authorization: `Bearer ${tokenA}` },
        env,
      })
      expect(detailA.status).toBe(200)
      expect(detailA.json.events).toHaveLength(1)

      // Owner B knowing exact run_id gets identical generic 404
      const otherRead = await callRoute({
        method: 'GET',
        path: `/api/harness/runs/${baseRun.run_id}`,
        headers: { Authorization: `Bearer ${tokenB}` },
        env,
      })
      const missingRead = await callRoute({
        method: 'GET',
        path: '/api/harness/runs/srun-missing',
        headers: { Authorization: `Bearer ${tokenB}` },
        env,
      })
      expect(otherRead.status).toBe(404)
      expect(missingRead.status).toBe(404)
      expect(otherRead.json).toEqual(missingRead.json)
    } finally {
      sqlite.close()
    }
  })

  it('rejects C-account JWTs explicitly on shadow endpoints', async () => {
    const { sqlite, db } = freshDb()
    try {
      const cToken = await tokenFor('CACCOUNT1234567890')
      const res = await callRoute({
        method: 'GET',
        path: '/api/harness/runs',
        headers: { Authorization: `Bearer ${cToken}` },
        env: { VF_DB: db, VF_JWT_SECRET: JWT_SECRET },
      })
      expect(res.status).toBe(403)
    } finally {
      sqlite.close()
    }
  })
})
