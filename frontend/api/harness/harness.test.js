import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { signJwt } from '../vf/_jwt.js'
import harnessRoute from '../harness.js'
import { onRequest as harnessPagesOnRequest } from '../../functions/api/harness/[[path]].js'
import { createHarnessStore } from './store.js'
import { handleArenaProve, handlePlaybookCompile } from './handler.js'
import { DEFAULT_PLAYBOOK } from '../../src/strategy/playbookDefaults.js'
import { compilePlaybook } from '../../src/strategy/playbookCompiler.js'
import { loadArenaCases } from '../../src/strategy/arenaCases.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations')
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const MIGRATION_FILES = ['0013_pool_snapshots.sql', '0014_playbook_arena.sql']

function applyMigrations(sqlite) {
  for (const f of MIGRATION_FILES) sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'))
}

function sqliteD1(sqlite) {
  function bound(sql, args) {
    return {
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
    }
  }
  return {
    prepare(sql) {
      return { bind: (...args) => bound(sql, args) }
    },
    batch(statements) {
      sqlite.exec('BEGIN')
      try {
        const results = statements.map((s) => s.run())
        sqlite.exec('COMMIT')
        return results
      } catch (err) {
        sqlite.exec('ROLLBACK')
        throw err
      }
    },
    _raw: sqlite,
  }
}

function freshDb() {
  const sqlite = new DatabaseSync(':memory:')
  applyMigrations(sqlite)
  return { sqlite, db: sqliteD1(sqlite) }
}

const SECRET = 'harness-test-jwt-secret-32-bytes-min'
let ownerSeq = 0
const owner = () => `GOWNER${++ownerSeq}`

async function tokenFor(sub, ttl = 3600) {
  return signJwt({ sub }, SECRET, ttl)
}

function recorder() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v
    },
    getHeader(k) {
      return this.headers[k.toLowerCase()]
    },
    end(chunk) {
      this.body += chunk || ''
    },
  }
}

async function callRoute({
  method = 'POST',
  url = '/api/harness/playbooks/compile',
  body,
  token,
  db,
  headers = {},
}) {
  const res = recorder()
  const env = { VF_JWT_SECRET: SECRET, ...(db ? { VF_DB: db } : {}) }
  await harnessRoute(
    {
      method,
      url: `https://app.example${url}`,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body,
      env,
    },
    res
  )
  let json = null
  try {
    json = res.body ? JSON.parse(res.body) : null
  } catch {
    json = null
  }
  return { status: res.statusCode, json, raw: res.body, headers: res.headers }
}

function playbook(over = {}) {
  return { ...JSON.parse(JSON.stringify(DEFAULT_PLAYBOOK)), ...over }
}

async function compileFor(sub, db, over) {
  const token = await tokenFor(sub)
  const out = await callRoute({
    method: 'POST',
    url: '/api/harness/playbooks/compile',
    body: { playbook: playbook(over) },
    token,
    db,
  })
  expect(out.status).toBe(200)
  return { digest: out.json.digest, token, out }
}

async function proveFor(sub, token, db, digest, mode = 'rules-only', extra = {}) {
  return callRoute({
    method: 'POST',
    url: `/api/harness/playbooks/${digest}/prove`,
    body: { mode, ...extra },
    token,
    db,
  })
}

describe('harness auth, isolation, and body limits', () => {
  it('requires valid SEP-10 JWT on compile, prove, and GET; rejects C accounts', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const { digest } = await compileFor(sub, db)
      for (const attempt of [
        { token: null },
        { token: 'not-a-jwt' },
        { token: (await tokenFor(sub)).slice(0, -2) + 'xx' },
        { token: await tokenFor(sub, -10) },
      ]) {
        expect(
          (
            await callRoute({
              method: 'POST',
              url: '/api/harness/playbooks/compile',
              body: { playbook: playbook() },
              token: attempt.token,
              db,
            })
          ).status
        ).toBe(401)
        expect(
          (
            await callRoute({
              method: 'POST',
              url: `/api/harness/playbooks/${digest}/prove`,
              body: { mode: 'rules-only' },
              token: attempt.token,
              db,
            })
          ).status
        ).toBe(401)
        expect(
          (
            await callRoute({
              method: 'GET',
              url: `/api/harness/arena/anything`,
              token: attempt.token,
              db,
            })
          ).status
        ).toBe(401)
      }
      const cToken = await tokenFor('CACCOUNTNOTSUPPORTED')
      expect(
        (
          await callRoute({
            method: 'POST',
            url: '/api/harness/playbooks/compile',
            body: { playbook: playbook() },
            token: cToken,
            db,
          })
        ).status
      ).toBe(403)
    } finally {
      sqlite.close()
    }
  })

  it('ignores client-supplied owner/status/assessment and rejects extra prove fields', async () => {
    const { sqlite, db } = freshDb()
    try {
      const a = owner()
      const b = owner()
      const tokenA = await tokenFor(a)
      const out = await callRoute({
        method: 'POST',
        url: '/api/harness/playbooks/compile',
        body: { playbook: playbook(), owner: b, status: 'approved', eligible: true },
        token: tokenA,
        db,
      })
      // Extra wrapper field is rejected, never trusted.
      expect(out.status).toBe(400)
      const { digest } = await compileFor(a, db)
      const rows = sqlite.prepare('SELECT owner FROM playbook_versions').all()
      expect(rows.map((r) => r.owner)).toEqual([a])
      expect(
        sqlite
          .prepare("SELECT COUNT(*) c FROM playbook_status_events WHERE status='approved'")
          .get().c
      ).toBe(0)
      const badProve = await callRoute({
        method: 'POST',
        url: `/api/harness/playbooks/${digest}/prove`,
        body: { mode: 'rules-only', eligible: true, result: { eligible: true } },
        token: tokenA,
        db,
      })
      expect(badProve.status).toBe(400)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(0)
    } finally {
      sqlite.close()
    }
  })

  it('enforces body size limits', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const tooLarge = await callRoute({
        method: 'POST',
        url: '/api/harness/playbooks/compile',
        body: { playbook: playbook(), padding: 'x'.repeat(70_000) },
        token,
        db,
      })
      expect(tooLarge.status).toBe(413)
      const headerTooLarge = await callRoute({
        method: 'POST',
        url: '/api/harness/playbooks/compile',
        body: { playbook: playbook() },
        token,
        db,
        headers: { 'content-length': '70000' },
      })
      expect(headerTooLarge.status).toBe(413)
    } finally {
      sqlite.close()
    }
  })

  it('rate limits repeated requests per JWT subject', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      let last
      for (let i = 0; i < 61; i++) {
        last = await callRoute({
          method: 'GET',
          url: '/api/harness/arena/missing',
          token,
          db,
        })
      }
      expect(last.status).toBe(429)
      expect(last.headers['retry-after']).toMatch(/\d+/)
    } finally {
      sqlite.close()
    }
  })
})

describe('playbook compile storage', () => {
  it('validates, stores a draft only, and is idempotent per owner/digest', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const bad = await callRoute({
        method: 'POST',
        url: '/api/harness/playbooks/compile',
        body: { playbook: { ...playbook(), extra: 1 } },
        token,
        db,
      })
      expect(bad.status).toBe(400)
      expect(bad.json.errors.join(' ')).toMatch(/unknown field/)

      const first = await callRoute({
        method: 'POST',
        url: '/api/harness/playbooks/compile',
        body: { playbook: playbook() },
        token,
        db,
      })
      expect(first.status).toBe(200)
      expect(first.json).toMatchObject({
        ok: true,
        status: 'draft',
        saved: true,
        inserted: true,
      })
      expect(first.json.digest).toBe((await compilePlaybook(playbook())).digest)
      expect(first.json).toHaveProperty('limits')
      expect(first.json).toHaveProperty('ladder')
      expect(first.json).toHaveProperty('exitRules')
      const second = await callRoute({
        method: 'POST',
        url: '/api/harness/playbooks/compile',
        body: playbook(), // bare playbook body also accepted
        token,
        db,
      })
      expect(second.status).toBe(200)
      expect(second.json.digest).toBe(first.json.digest)
      expect(second.json.inserted).toBe(false)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM playbook_versions').get().c).toBe(1)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM playbook_status_events').get().c).toBe(1)
      const statuses = sqlite.prepare('SELECT status, mode FROM playbook_status_events').all()
      expect(statuses).toEqual([{ status: 'draft', mode: null }])
      expect(() => sqlite.prepare('UPDATE playbook_versions SET author=?').run('x')).toThrow(
        /append-only/
      )
      expect(() => sqlite.prepare('DELETE FROM playbook_status_events').run()).toThrow(
        /append-only/
      )
    } finally {
      sqlite.close()
    }
  })

  it('isolates the same digest across owners', async () => {
    const { sqlite, db } = freshDb()
    try {
      const a = owner()
      const b = owner()
      const ca = await compileFor(a, db)
      const cb = await compileFor(b, db)
      expect(ca.digest).toBe(cb.digest)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM playbook_versions').get().c).toBe(2)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM playbook_status_events').get().c).toBe(2)
      const tokenA = await tokenFor(a)
      const proveA = await proveFor(a, tokenA, db, ca.digest)
      expect(proveA.status).toBe(202)
      // B has not proved yet; A's arena is invisible to B and A's digest cannot be proved by B
      // without B's own compiled version.
      const tokenB = await tokenFor(b)
      const readByB = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${proveA.json.arena_id}`,
        token: tokenB,
        db,
      })
      const missingByB = await callRoute({
        method: 'GET',
        url: '/api/harness/arena/does-not-exist',
        token: tokenB,
        db,
      })
      expect(readByB.status).toBe(404)
      expect(readByB.json).toEqual(missingByB.json)
      expect(readByB.json).toEqual({ error: 'Not found' })
    } finally {
      sqlite.close()
    }
  })
})

describe('arena prove + read', () => {
  it('proves rules-only eligible, with-model ineligible, idempotent, and never pending/approved', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const { digest } = await compileFor(sub, db)
      const rules = await proveFor(sub, token, db, digest, 'rules-only')
      expect(rules.status).toBe(202)
      expect(rules.json).toMatchObject({
        status: 'complete',
        mode: 'rules-only',
        eligible: true,
        idempotent: false,
      })
      expect(rules.json.arena_id).toEqual(expect.any(String))
      expect(rules.json.result.cases.length).toBeGreaterThanOrEqual(6)
      expect(rules.json.result.heldoutSummary.label).toBe('heldout')
      expect(JSON.stringify(rules.json.result)).not.toContain('synthetic-heldout-oracle')
      expect(rules.json.result.participants.initialComparator.initialComparator).toBe(true)
      expect(rules.json.result.cost.withModelTokens).toBeGreaterThan(0)
      expect(rules.json.result.cost.rulesOnlyTokens).toBe(0)

      const repeat = await proveFor(sub, token, db, digest, 'rules-only')
      expect(repeat.status).toBe(202)
      expect(repeat.json.arena_id).toBe(rules.json.arena_id)
      expect(repeat.json.idempotent).toBe(true)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(1)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_cases').get().c).toBeGreaterThanOrEqual(6)

      const model = await proveFor(sub, token, db, digest, 'with-model')
      expect(model.status).toBe(202)
      expect(model.json.arena_id).not.toBe(rules.json.arena_id)
      expect(model.json.eligible).toBe(false)
      expect(model.json.result.gates.find((g) => g.id === 'mock-model').passed).toBe(false)
      expect(model.json.result.cost.withModelTokens).toBeGreaterThan(0)
      expect(model.json.result.gates.find((g) => g.id === 'approved-baseline').passed).toBe(false)

      const rows = sqlite
        .prepare('SELECT status, mode, eligible FROM arena_results ORDER BY id')
        .all()
      expect(rows).toEqual([
        { status: 'complete', mode: 'rules-only', eligible: 1 },
        { status: 'complete', mode: 'with-model', eligible: 0 },
      ])
      expect(
        sqlite
          .prepare("SELECT COUNT(*) c FROM playbook_status_events WHERE status='approved'")
          .get().c
      ).toBe(0)
      expect(
        sqlite
          .prepare("SELECT COUNT(*) c FROM playbook_status_events WHERE status='eligible'")
          .get().c
      ).toBe(1)
      expect(
        sqlite.prepare("SELECT COUNT(*) c FROM arena_results WHERE status='failed'").get().c
      ).toBe(0)

      const read = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${rules.json.arena_id}`,
        token,
        db,
      })
      expect(read.status).toBe(200)
      expect(read.json).toMatchObject({
        arena_id: rules.json.arena_id,
        status: 'complete',
        mode: 'rules-only',
        eligible: true,
      })
      expect(read.json.result.gates.every((g) => g.passed)).toBe(true)
      expect(() => sqlite.prepare('UPDATE arena_results SET eligible=1').run()).toThrow(
        /append-only/
      )
      expect(() => sqlite.prepare('DELETE FROM arena_cases').run()).toThrow(/append-only/)
    } finally {
      sqlite.close()
    }
  })

  it('returns 404 for missing or corrupted/missing version proofs and 409 for stored digest mismatch', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const missing = await proveFor(sub, token, db, 'a'.repeat(64), 'rules-only')
      expect(missing.status).toBe(404)
      expect(missing.json).toEqual({ error: 'Not found' })
      const { digest } = await compileFor(sub, db)
      // Corrupt the stored playbook directly in the test DB (append-only still blocks UPDATE;
      // simulate corruption on another row inserted before truncation? Instead insert a row
      // with corrupt JSON via direct SQL for a different digest).
      const badDigest = 'b'.repeat(64)
      sqlite
        .prepare(
          `INSERT INTO playbook_versions (owner,digest,playbook_json,compiler_version,author,created_at)
           VALUES (?,?,?,?,?,?)`
        )
        .run(sub, badDigest, '{not json', 'vf.playbook.compiler/1', sub, '2026-01-01T00:00:00.000Z')
      const corrupt = await proveFor(sub, token, db, badDigest, 'rules-only')
      expect(corrupt.status).toBe(409)
      // Stored JSON valid but digest belongs to a different playbook -> mismatch.
      const otherDigest = 'c'.repeat(64)
      sqlite
        .prepare(
          `INSERT INTO playbook_versions (owner,digest,playbook_json,compiler_version,author,created_at)
           VALUES (?,?,?,?,?,?)`
        )
        .run(
          sub,
          otherDigest,
          JSON.stringify(playbook()),
          'vf.playbook.compiler/1',
          sub,
          '2026-01-02T00:00:00.000Z'
        )
      const mismatch = await proveFor(sub, token, db, otherDigest, 'rules-only')
      expect(mismatch.status).toBe(409)
      // Sanity: real digest still proves after these rows.
      expect((await proveFor(sub, token, db, digest, 'rules-only')).status).toBe(202)
    } finally {
      sqlite.close()
    }
  })

  it('uses approved same-owner same-mode baseline for regression and cost ratio, without creating approved', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const { digest: baseDigest } = await compileFor(sub, db)
      const baseRules = await proveFor(sub, token, db, baseDigest, 'rules-only')
      expect(baseRules.status).toBe(202)
      const baseModel = await proveFor(sub, token, db, baseDigest, 'with-model')
      expect(baseModel.status).toBe(202)
      // The API never creates approved; seed owner approval events via DB for the gate test.
      for (const mode of ['rules-only', 'with-model']) {
        sqlite
          .prepare(
            `INSERT INTO playbook_status_events
               (owner,digest,mode,status,actor,reason,evidence_tx,created_at)
             VALUES (?,?,?,?,?,?,?,?)`
          )
          .run(
            sub,
            baseDigest,
            mode,
            'approved',
            sub,
            'test-approved',
            'tx-test',
            '2026-01-03T00:00:00.000Z'
          )
      }

      const candidate = await compileFor(sub, db, { name: 'Kandidat v2' })
      const proved = await proveFor(sub, token, db, candidate.digest, 'rules-only')
      expect(proved.status).toBe(202)
      expect(proved.json.result.cost.applied).toBe(true)
      expect(proved.json.result.cost.approvedBaselineTokens).toBe(0)
      expect(proved.json.result.gates.find((g) => g.id === 'cost-ratio').passed).toBe(true)
      expect(proved.json.result.comparison.approvedBaselineDigest).toBe(baseDigest)
      expect(proved.json.result.eligible).toBe(true)
      expect(
        sqlite
          .prepare("SELECT COUNT(*) c FROM playbook_status_events WHERE status='approved'")
          .get().c
      ).toBe(2)

      const model = await proveFor(sub, token, db, candidate.digest, 'with-model')
      expect(model.status).toBe(202)
      expect(model.json.eligible).toBe(false)
      expect(model.json.result.cost.applied).toBe(true)
      expect(model.json.result.comparison.approvedBaselineDigest).toBe(baseDigest)
      expect(model.json.result.cost.ratio).toBeCloseTo(1, 3)
    } finally {
      sqlite.close()
    }
  })

  it('rolls back the whole prove batch atomically when a later table insert fails', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const { digest } = await compileFor(sub, db)
      sqlite.exec(
        "CREATE TRIGGER test_fail_result BEFORE INSERT ON arena_results BEGIN SELECT RAISE(ABORT, 'boom'); END"
      )
      const out = await proveFor(sub, token, db, digest, 'rules-only')
      expect(out.status).toBe(503)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(0)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_cases').get().c).toBe(0)
      expect(
        sqlite
          .prepare("SELECT COUNT(*) c FROM playbook_status_events WHERE status='eligible'")
          .get().c
      ).toBe(0)
    } finally {
      sqlite.close()
    }
  })

  it('resolves concurrent proves with the same idempotency key to one row and one arena_id', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'vf-harness-race-'))
    const sqliteA = new DatabaseSync(join(directory, 'harness.sqlite'))
    const sqliteB = new DatabaseSync(join(directory, 'harness.sqlite'))
    try {
      sqliteA.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;')
      applyMigrations(sqliteA)
      sqliteB.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;')
      const storeA = createHarnessStore(sqliteD1(sqliteA))
      const storeB = createHarnessStore(sqliteD1(sqliteB))
      const sub = 'GRACEOWNER'
      const compiled = await compilePlaybook(playbook())
      await handlePlaybookCompile({
        body: { playbook: playbook() },
        owner: sub,
        store: storeA,
      })
      const results = await Promise.all([
        handleArenaProve({
          owner: sub,
          digest: compiled.digest,
          body: { mode: 'rules-only' },
          store: storeA,
        }),
        handleArenaProve({
          owner: sub,
          digest: compiled.digest,
          body: { mode: 'rules-only' },
          store: storeB,
        }),
      ])
      expect(results.map((r) => r.status)).toEqual([202, 202])
      expect(results[0].body.arena_id).toBe(results[1].body.arena_id)
      expect(results.filter((r) => r.body.idempotent)).toHaveLength(1)
      const count = sqliteA.prepare('SELECT COUNT(*) c FROM arena_results').get().c
      expect(count).toBe(1)
      const casesCount = sqliteA.prepare('SELECT COUNT(*) c FROM arena_cases').get().c
      expect(casesCount).toBe(loadArenaCases().length)
    } finally {
      sqliteB.close()
      sqliteA.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('GET returns the same 404 for unknown vs other-owner arena and rejects bad ids', async () => {
    const { sqlite, db } = freshDb()
    try {
      const a = owner()
      const b = owner()
      const tokenA = await tokenFor(a)
      const tokenB = await tokenFor(b)
      const { digest } = await compileFor(a, db)
      await compileFor(b, db)
      const proveA = await proveFor(a, tokenA, db, digest)
      expect(proveA.status).toBe(202)
      const byB = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${proveA.json.arena_id}`,
        token: tokenB,
        db,
      })
      const missing = await callRoute({
        method: 'GET',
        url: '/api/harness/arena/nope',
        token: tokenB,
        db,
      })
      expect(byB.status).toBe(404)
      expect(byB.raw).toBe(missing.raw)
      expect(byB.json).toEqual({ error: 'Not found' })
      const badPath = await callRoute({
        method: 'GET',
        url: '/api/harness/arena/%E0%A4%A',
        token: tokenA,
        db,
      })
      expect(badPath.status).toBe(404)
    } finally {
      sqlite.close()
    }
  })
})

describe('Pages and Vite routing for /api/harness', () => {
  it('routes the Pages Function wrapper and Vite mount-stripped path to the same handlers', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const payload = JSON.stringify({ playbook: playbook() })
      const pagesRes = await harnessPagesOnRequest({
        request: new Request('https://app.example/api/harness/playbooks/compile', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: payload,
        }),
        env: { VF_JWT_SECRET: SECRET, VF_DB: db },
      })
      expect(pagesRes.status).toBe(200)
      const compiled = await pagesRes.json()
      expect(compiled.ok).toBe(true)
      expect(compiled.digest).toMatch(/^[0-9a-f]{64}$/)

      // Vite's Connect mount strips `/api/harness`, leaving the sub-path.
      const viteRes = await callRoute({
        method: 'POST',
        url: '/playbooks/compile',
        body: { playbook: playbook() },
        token,
        db,
      })
      expect(viteRes.status).toBe(200)
      expect(viteRes.json.digest).toBe(compiled.digest)

      const bigRes = await harnessPagesOnRequest({
        request: new Request('https://app.example/api/harness/playbooks/compile', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ playbook: playbook(), pad: 'x'.repeat(70_000) }),
        }),
        env: { VF_JWT_SECRET: SECRET, VF_DB: db },
      })
      expect(bigRes.status).toBe(413)
    } finally {
      sqlite.close()
    }
  })
})
