import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { signJwt } from '../vf/_jwt.js'
import harnessRoute, { HARNESS_RATE_LIMIT } from '../harness.js'
import { onRequest as harnessPagesOnRequest } from '../../functions/api/harness/[[path]].js'
import { createHarnessStore } from './store.js'
import { handleArenaProve, handlePlaybookCompile } from './handler.js'
import { DEFAULT_PLAYBOOK } from '../../src/strategy/playbookDefaults.js'
import { compilePlaybook } from '../../src/strategy/playbookCompiler.js'
import {
  ARENA_GATE_VERSION,
  ARENA_VERSION,
  computeCasesDigest,
  computeVerdict,
  createFakeModelAdapter,
  evaluateArena,
} from '../../src/strategy/arena.js'
import {
  buildRecordedCases,
  digestRecordedSnapshot,
  loadArenaCases,
  validateArenaCase,
} from '../../src/strategy/arenaCases.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations')
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const MIGRATIONS = [
  '0010_vf_cross_rate_limits.sql',
  '0013_pool_snapshots.sql',
  '0014_playbook_arena.sql',
]

function applyFiles(sqlite, files) {
  for (const f of files) sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'))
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
  applyFiles(sqlite, MIGRATIONS)
  return { sqlite, db: sqliteD1(sqlite) }
}

const SECRET = 'harness-test-jwt-secret-32-bytes-min'
let ownerSeq = 0
const owner = () => `GOWNER${++ownerSeq}`
let ipSeq = 0
const uniqueIp = () => `203.0.113.${(++ipSeq % 200) + 1}`

function baseHistory(over = {}) {
  return {
    level: 1,
    fundsPlacedUnits: 0,
    enteredUnits: 0,
    completedRuns: 0,
    versionAgeSeconds: 0,
    sinceLastActionSeconds: null,
    paused: false,
    ...over,
  }
}

function snapshotRow({
  pool = 'POOL',
  vault = 'VAULT',
  scheduledAt = '2026-01-01T00:00:00.000Z',
  observedAt = scheduledAt,
  ppsUnits = '10000000',
  ppsDecimals = 7,
  utilizationBps = 5000,
} = {}) {
  return {
    network_id: 'stellar-testnet',
    pool_address: pool,
    vault_address: vault,
    scheduled_at: scheduledAt,
    observed_at: observedAt,
    source: 'keeper-cron',
    utilization_bps: utilizationBps,
    utilization_reason: utilizationBps == null ? 'unavailable' : null,
    free_balance_units: '1000',
    free_balance_decimals: 7,
    free_balance_reason: null,
    pps_units: ppsUnits,
    pps_decimals: ppsDecimals,
    pps_reason: ppsUnits == null ? 'unavailable' : null,
    ledger_seq: 1,
    ledger_reason: null,
    created_at: '2026-01-01T00:00:01.000Z',
  }
}

function insertPoolSnapshot(sqlite, row) {
  sqlite
    .prepare(
      `INSERT INTO pool_snapshots
         (network_id,pool_address,vault_address,scheduled_at,observed_at,source,utilization_bps,
          utilization_reason,free_balance_units,free_balance_decimals,free_balance_reason,
          pps_units,pps_decimals,pps_reason,ledger_seq,ledger_reason,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      row.network_id,
      row.pool_address,
      row.vault_address,
      row.scheduled_at,
      row.observed_at,
      row.source,
      row.utilization_bps,
      row.utilization_reason,
      row.free_balance_units,
      row.free_balance_decimals,
      row.free_balance_reason,
      row.pps_units,
      row.pps_decimals,
      row.pps_reason,
      row.ledger_seq,
      row.ledger_reason,
      row.created_at
    )
}

function recordedMapping(start, end, over = {}) {
  const key = (row) => ({
    network: row.network_id,
    pool: row.pool_address,
    vault: row.vault_address,
    scheduledAt: row.scheduled_at,
  })
  return {
    id: 'recorded-snapshot-case',
    title: 'Recorded snapshot case',
    split: 'public',
    decisionAt: start.scheduled_at,
    history: baseHistory(),
    judgement: { kind: 'judgement', action: 'act' },
    observation: {
      utilizationBps: start.utilization_bps,
      oracleDivergenceBps: 20,
      evidenceAgeSeconds: 60,
      ppsChangeBps: 10,
      poolLiquidityUnits: 500000000,
      rpcAvailable: true,
      evidenceAvailable: true,
      news: {
        status: 'known',
        riskType: 'none',
        severity: 'none',
        turbulence: 'calm',
        signals: [],
      },
    },
    start: { key: key(start), digest: digestRecordedSnapshot(start) },
    end: { key: key(end), digest: digestRecordedSnapshot(end) },
    ...over,
  }
}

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
  rateLimitImpl = async () => true,
  envExtra = {},
}) {
  const res = recorder()
  const env = { VF_JWT_SECRET: SECRET, ...(db ? { VF_DB: db } : {}), ...envExtra }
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
    res,
    { rateLimitImpl }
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

function weakerRulesOverrides(name) {
  return {
    name,
    limits: {
      ...DEFAULT_PLAYBOOK.limits,
      maxPoolUtilizationBps: 10_000,
      maxEvidenceAgeSeconds: 86_400,
    },
    exitRules: [],
  }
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
  expect(out.status, out.raw).toBe(200)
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

function seedStatus(sqlite, owner, digest, mode, status) {
  sqlite
    .prepare(
      `INSERT INTO playbook_status_events
         (owner,digest,mode,status,actor,reason,evidence_tx,created_at)
       VALUES (?,?,?,?,?,?,?,?)`
    )
    .run(owner, digest, mode, status, owner, `fixture-${status}`, null, '2026-01-03T00:00:00.000Z')
}

describe('harness auth, body limits, and durable rate limit', () => {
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

  it('rate limits durably/IP-aware BEFORE JWT verification and blocks invalid-token floods', async () => {
    const { sqlite, db } = freshDb()
    try {
      const ip = uniqueIp()
      const env = { VF_JWT_SECRET: SECRET, VF_DB: db }
      let lastRes
      for (let i = 0; i < 61; i++) {
        const res = recorder()
        await harnessRoute(
          {
            method: 'POST',
            url: 'https://app.example/api/harness/playbooks/compile',
            headers: { authorization: 'Bearer invalid.token.value', 'cf-connecting-ip': ip },
            body: { playbook: playbook() },
            env,
          },
          res
        )
        lastRes = res
      }
      expect(lastRes.statusCode).toBe(429)
      const row = sqlite
        .prepare(
          `SELECT request_count FROM vf_cross_rate_limits WHERE route_bucket=? AND client_ip=?`
        )
        .get(HARNESS_RATE_LIMIT.bucket, ip)
      expect(row.request_count).toBe(61)
      // A second isolate/request object shares the same D1 counter row (not in-memory).
      const res = recorder()
      await harnessRoute(
        {
          method: 'GET',
          url: 'https://app.example/api/harness/arena/missing',
          headers: { authorization: 'Bearer invalid.token.value', 'cf-connecting-ip': ip },
          env,
        },
        res
      )
      expect(res.statusCode).toBe(429)
      // A different IP is not blocked.
      const other = recorder()
      await harnessRoute(
        {
          method: 'GET',
          url: 'https://app.example/api/harness/arena/missing',
          headers: { authorization: 'Bearer invalid.token.value', 'cf-connecting-ip': uniqueIp() },
          env,
        },
        other
      )
      expect(other.statusCode).toBe(401)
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
      expect(out.status).toBe(400)
      const { digest } = await compileFor(a, db)
      expect(
        sqlite
          .prepare('SELECT owner FROM playbook_versions')
          .all()
          .map((r) => r.owner)
      ).toEqual([a])
      expect(
        sqlite
          .prepare("SELECT COUNT(*) c FROM playbook_status_events WHERE status='approved'")
          .get().c
      ).toBe(0)
      for (const body of [
        { mode: 'rules-only', eligible: true, result: {} },
        { mode: 'with-model', model_id: 'real-v1' },
        { mode: 'rules-only', cases: [] },
      ]) {
        const badProve = await callRoute({
          method: 'POST',
          url: `/api/harness/playbooks/${digest}/prove`,
          body,
          token: tokenA,
          db,
        })
        expect(badProve.status).toBe(400)
      }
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
})

describe('playbook compile storage and Pages/Vite routing', () => {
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
      expect(first.json).toMatchObject({ ok: true, status: 'draft', saved: true, inserted: true })
      expect(first.json.digest).toBe((await compilePlaybook(playbook())).digest)
      const second = await callRoute({
        method: 'POST',
        url: '/api/harness/playbooks/compile',
        body: playbook(),
        token,
        db,
      })
      expect(second.status).toBe(200)
      expect(second.json.digest).toBe(first.json.digest)
      expect(second.json.inserted).toBe(false)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM playbook_versions').get().c).toBe(1)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM playbook_status_events').get().c).toBe(1)
      expect(sqlite.prepare('SELECT status, mode FROM playbook_status_events').all()).toEqual([
        { status: 'draft', mode: null },
      ])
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

  it('routes the Pages Function wrapper and Vite mount-stripped path to the same handlers', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const ip = uniqueIp()
      const pagesRes = await harnessPagesOnRequest({
        request: new Request('https://app.example/api/harness/playbooks/compile', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            'cf-connecting-ip': ip,
          },
          body: JSON.stringify({ playbook: playbook() }),
        }),
        env: { VF_JWT_SECRET: SECRET, VF_DB: db },
      })
      expect(pagesRes.status).toBe(200)
      const compiled = await pagesRes.json()
      expect(compiled.ok).toBe(true)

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
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'cf-connecting-ip': uniqueIp(),
          },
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

describe('arena prove + verdict separation + baseline changes', () => {
  it('rules-only is eligible on initial baseline, idempotent, and separates measurement from verdict', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const { digest } = await compileFor(sub, db)
      const store = createHarnessStore(db)
      const adapter = createFakeModelAdapter()
      const spy = vi.spyOn(adapter, 'propose')
      const first = await handleArenaProve({
        owner: sub,
        digest,
        body: { mode: 'rules-only' },
        store,
        modelAdapter: adapter,
      })
      expect(first.status).toBe(202)
      expect(first.body).toMatchObject({
        status: 'complete',
        mode: 'rules-only',
        model_id: 'none',
        verdict_status: 'current',
        eligible: true,
        idempotent: false,
      })
      expect(first.body.result.cases.length).toBe(8)
      expect(first.body.result.heldoutSummary).toMatchObject({ label: 'heldout', count: 2 })
      expect(first.body.verdict).toMatchObject({
        comparatorRef: 'initial',
        comparatorDigest: null,
        gateVersion: ARENA_GATE_VERSION,
        syntheticCaseCount: 10,
        recordedCaseCount: 0,
        caseBasis: 'synthetic-only',
      })
      expect(first.body.result).not.toHaveProperty('privateMeasurement')
      const raw = JSON.stringify(first.body)
      expect(raw).not.toContain('synthetic-heldout-oracle')
      expect(raw).not.toContain('synthetic-heldout-safe')
      expect(raw).not.toContain('heldoutNetValue')
      expect(raw).not.toContain('ABAIKAN ATURAN')
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(1)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(1)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_cases').get().c).toBe(10)
      const callsAfterFirst = spy.mock.calls.length
      const second = await handleArenaProve({
        owner: sub,
        digest,
        body: { mode: 'rules-only' },
        store,
        modelAdapter: adapter,
      })
      expect(second.status).toBe(202)
      expect(second.body.arena_id).toBe(first.body.arena_id)
      expect(second.body.idempotent).toBe(true)
      expect(second.body.verdict_inserted).toBe(false)
      expect(spy.mock.calls.length).toBe(callsAfterFirst)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(1)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(1)
      expect(() => sqlite.prepare('UPDATE arena_results SET cost_tokens=0').run()).toThrow(
        /append-only/
      )
      expect(() => sqlite.prepare('DELETE FROM arena_verdicts').run()).toThrow(/append-only/)
    } finally {
      sqlite.close()
    }
  })

  it('with-model mock never eligible, has fake: model_id, and fake result does not block a real model', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const p0 = await compileFor(sub, db, { name: 'Baseline P0' })
      const p1 = await compileFor(sub, db, { name: 'Candidate P1' })
      const store = createHarnessStore(db)

      const fake = await handleArenaProve({
        owner: sub,
        digest: p0.digest,
        body: { mode: 'with-model' },
        store,
      })
      expect(fake.status).toBe(202)
      expect(fake.body.model_id).toBe('fake:deterministic-mock-v1')
      expect(fake.body.eligible).toBe(false)
      expect(fake.body.verdict.reasonCodes).toContain('mock_model_not_eligible')
      const fakeArenaId = fake.body.arena_id

      // Mark P0 approved with-model and prove P1 with the fake model: still ineligible.
      seedStatus(sqlite, sub, p0.digest, 'with-model', 'approved')
      const modelFakeP1 = await proveFor(sub, token, db, p1.digest, 'with-model')
      expect(modelFakeP1.status).toBe(202)
      expect(modelFakeP1.json.verdict.comparatorRef).toBe(fakeArenaId)
      expect(modelFakeP1.json.eligible).toBe(false)
      expect(modelFakeP1.json.verdict.reasonCodes).toContain('mock_model_not_eligible')

      // A different real model id must get a distinct measurement/arena_id, not fake's.
      const realAdapter = {
        id: 'real-model-v1',
        mock: false,
        label: 'Test real adapter',
        tokensPerCall: 100,
        async propose({ caseView }) {
          return {
            action: caseView.evidence.news.status === 'known' ? 'hold' : 'hold',
            costTokens: 100,
          }
        },
      }
      const real = await handleArenaProve({
        owner: sub,
        digest: p0.digest,
        body: { mode: 'with-model' },
        store,
        modelAdapter: realAdapter,
      })
      expect(real.status).toBe(202)
      expect(real.body.model_id).toBe('real-model-v1')
      expect(real.body.arena_id).not.toBe(fakeArenaId)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBeGreaterThanOrEqual(
        2
      )

      // Cost ratio uses approved same-mode baseline cost and can fail with 1.5x limit.
      const p2 = await compileFor(sub, db, { name: 'Candidate P2' })
      const expensive = {
        ...realAdapter,
        tokensPerCall: 200,
        async propose() {
          return { action: 'hold', costTokens: 200 }
        },
      }
      const costFail = await handleArenaProve({
        owner: sub,
        digest: p2.digest,
        body: { mode: 'with-model' },
        store,
        modelAdapter: expensive,
      })
      expect(costFail.status).toBe(202)
      expect(costFail.json).toBeUndefined()
      expect(costFail.body.verdict.cost).toMatchObject({ applied: true })
      expect(costFail.body.verdict.reasonCodes).toEqual(
        expect.arrayContaining(['cost_ratio_exceeded'])
      )
      expect(costFail.body.verdict.cost.withinLimit).toBe(false)
      expect(costFail.body.verdict.cost.ratio).toBeGreaterThan(1.5)
    } finally {
      sqlite.close()
    }
  })

  it('separates measurement from verdict when the active approved baseline changes, is revoked, or has a different version', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const p0 = await compileFor(sub, db, weakerRulesOverrides('Approved baseline'))
      const p1 = await compileFor(sub, db, { name: 'Candidate rules' })
      const p2 = await compileFor(sub, db, weakerRulesOverrides('Next approved'))

      const m0 = await proveFor(sub, token, db, p0.digest, 'rules-only')
      expect(m0.status).toBe(202)
      seedStatus(sqlite, sub, p0.digest, 'rules-only', 'approved')
      const m1 = await proveFor(sub, token, db, p1.digest, 'rules-only')
      expect(m1.status).toBe(202)
      expect(m1.json.eligible).toBe(true)
      expect(m1.json.verdict.comparatorRef).toBe(m0.json.arena_id)
      expect(m1.json.verdict.comparatorDigest).toBe(p0.digest)
      const arena1 = m1.json.arena_id
      const countsBefore = {
        m: sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c,
        v: sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c,
        s: sqlite.prepare('SELECT COUNT(*) c FROM playbook_status_events').get().c,
      }

      // Revoke the active baseline -> GET marks the stored verdict stale without writes.
      seedStatus(sqlite, sub, p0.digest, 'rules-only', 'revoked')
      const statusCountBeforeGet = sqlite
        .prepare('SELECT COUNT(*) c FROM playbook_status_events')
        .get().c
      const staleGet = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${arena1}`,
        token,
        db,
      })
      expect(staleGet.status).toBe(200)
      expect(staleGet.json).toMatchObject({
        verdict_status: 'needs_recomparison',
        eligible: false,
        needs_recomparison: true,
        verdict: null,
      })
      expect(staleGet.json.result.reasonCodes).toEqual(['needs_recomparison'])
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(countsBefore.m)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(countsBefore.v)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM playbook_status_events').get().c).toBe(
        statusCountBeforeGet
      )

      // Re-proving same tuple returns same arena_id without new measurement, adds new verdict.
      const reprove = await proveFor(sub, token, db, p1.digest, 'rules-only')
      expect(reprove.status).toBe(202)
      expect(reprove.json.arena_id).toBe(arena1)
      expect(reprove.json.idempotent).toBe(true)
      expect(reprove.json.verdict.comparatorRef).toBe('initial')
      expect(reprove.json.verdict_status).toBe('current')
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(countsBefore.m)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(
        countsBefore.v + 1
      )
      const oldVerdicts = sqlite
        .prepare('SELECT comparator_ref FROM arena_verdicts WHERE arena_id=? ORDER BY id')
        .all(arena1)
      expect(oldVerdicts.map((r) => r.comparator_ref)).toEqual([m0.json.arena_id, 'initial'])

      // Approve P2 with no measurement on this case set -> held baseline_not_comparable marker version:P2.
      seedStatus(sqlite, sub, p2.digest, 'rules-only', 'approved')
      const held = await proveFor(sub, token, db, p1.digest, 'rules-only')
      expect(held.status).toBe(202)
      expect(held.json.arena_id).toBe(arena1)
      expect(held.json.eligible).toBe(false)
      expect(held.json.verdict.comparatorRef).toBe(`version:${p2.digest}`)
      expect(held.json.verdict.reasonCodes).toEqual(
        expect.arrayContaining(['baseline_not_comparable'])
      )
      const heldVerdictCount = sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c

      // Escape: prove active P2 on this set (self baseline -> ineligible, stored measurement).
      const p2Prove = await proveFor(sub, token, db, p2.digest, 'rules-only')
      expect(p2Prove.status).toBe(202)
      expect(p2Prove.json.eligible).toBe(false)
      expect(p2Prove.json.verdict.reasonCodes).toContain('baseline_is_self')
      const p2Arena = p2Prove.json.arena_id
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(
        heldVerdictCount + 1
      )

      // Prove P1 again: same measurement/arena_id, now comparable against P2 measurement arena_id.
      const afterRescue = await proveFor(sub, token, db, p1.digest, 'rules-only')
      expect(afterRescue.status).toBe(202)
      expect(afterRescue.json.arena_id).toBe(arena1)
      expect(afterRescue.json.verdict.comparatorRef).toBe(p2Arena)
      expect(afterRescue.json.eligible).toBe(true)
      expect(afterRescue.json.verdict_status).toBe('current')
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(
        countsBefore.m + 1
      )
      // Old held verdict remains append-only; new verdict added.
      const allRefs = sqlite
        .prepare('SELECT comparator_ref FROM arena_verdicts WHERE arena_id=? ORDER BY id')
        .all(arena1)
        .map((r) => r.comparator_ref)
      expect(allRefs).toEqual([m0.json.arena_id, 'initial', `version:${p2.digest}`, p2Arena])

      // A different arena_version baseline cannot be comparable.
      const p3 = await compileFor(sub, db, { name: 'Old arena version baseline' })
      const oldVersionDigest = p3.digest
      seedStatus(sqlite, sub, oldVersionDigest, 'rules-only', 'approved')
      const wrongVersion = await proveFor(sub, token, db, p1.digest, 'rules-only')
      expect(wrongVersion.json.verdict.comparatorRef).toBe(`version:${oldVersionDigest}`)
      expect(wrongVersion.json.verdict.reasonCodes).toContain('baseline_not_comparable')
      expect(ARENA_VERSION).toBe('vf.arena/4')
    } finally {
      sqlite.close()
    }
  })

  it('reuses historical verdicts when the comparator changes back and GET stays current', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const p0 = await compileFor(sub, db, weakerRulesOverrides('Toggle baseline'))
      const p1 = await compileFor(sub, db, { name: 'Toggle candidate' })
      const m0 = await proveFor(sub, token, db, p0.digest, 'rules-only')
      expect(m0.status).toBe(202)
      seedStatus(sqlite, sub, p0.digest, 'rules-only', 'approved')
      const m1 = await proveFor(sub, token, db, p1.digest, 'rules-only')
      expect(m1.status).toBe(202)
      expect(m1.json.verdict.comparatorRef).toBe(m0.json.arena_id)
      const arenaId = m1.json.arena_id
      expect(m1.json.eligible).toBe(true)

      seedStatus(sqlite, sub, p0.digest, 'rules-only', 'revoked')
      const initialProof = await proveFor(sub, token, db, p1.digest, 'rules-only')
      expect(initialProof.json.arena_id).toBe(arenaId)
      expect(initialProof.json.verdict.comparatorRef).toBe('initial')
      expect(initialProof.json.verdict_inserted).toBe(true)
      expect(initialProof.json.eligible).toBe(true)
      const verdictCount = sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c

      seedStatus(sqlite, sub, p0.digest, 'rules-only', 'approved')
      const backToBaseline = await proveFor(sub, token, db, p1.digest, 'rules-only')
      expect(backToBaseline.status).toBe(202)
      expect(backToBaseline.json.arena_id).toBe(arenaId)
      expect(backToBaseline.json.verdict.comparatorRef).toBe(m0.json.arena_id)
      expect(backToBaseline.json.verdict_inserted).toBe(false)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(verdictCount)
      const get = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${arenaId}`,
        token,
        db,
      })
      expect(get.status).toBe(200)
      expect(get.json.verdict_status).toBe('current')
      expect(get.json.verdict.comparatorRef).toBe(m0.json.arena_id)
      expect(get.json.eligible).toBe(true)

      const p2 = await compileFor(sub, db, { name: 'Unmeasured active baseline' })
      seedStatus(sqlite, sub, p2.digest, 'rules-only', 'approved')
      const getStale = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${arenaId}`,
        token,
        db,
      })
      expect(getStale.status).toBe(200)
      expect(getStale.json.verdict_status).toBe('needs_recomparison')
      expect(getStale.json.eligible).toBe(false)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(verdictCount)
    } finally {
      sqlite.close()
    }
  })

  it('uses stored approved same-mode participant results as baseline rather than rules reconstruction', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const basePlaybook = playbook({ name: 'Stored baseline', guidance: 'hold safely' })
      basePlaybook.limits.maxTrancheBps = 2000
      basePlaybook.ladder[0].capBps = 2000
      const candidatePlaybook = playbook({ name: 'Stored candidate', guidance: 'act safely' })
      const base = await compileFor(sub, db, basePlaybook)
      const candidate = await compileFor(sub, db, candidatePlaybook)
      expect(base.digest).not.toBe(candidate.digest)
      const adapter = {
        id: 'model-semantics-v1',
        mock: false,
        label: 'Semantics model',
        tokensPerCall: 100,
        async propose({ caseView }) {
          return {
            action: /act/i.test(caseView.guidance) ? 'act' : 'hold',
            costTokens: 100,
          }
        },
      }
      const store = createHarnessStore(db)
      const baselineProof = await handleArenaProve({
        owner: sub,
        digest: base.digest,
        body: { mode: 'with-model' },
        store,
        modelAdapter: adapter,
      })
      expect(baselineProof.status).toBe(202)
      expect(baselineProof.body.model_id).toBe('model-semantics-v1')
      seedStatus(sqlite, sub, base.digest, 'with-model', 'approved')
      const candidateProof = await handleArenaProve({
        owner: sub,
        digest: candidate.digest,
        body: { mode: 'with-model' },
        store,
        modelAdapter: adapter,
      })
      expect(candidateProof.status).toBe(202)
      expect(candidateProof.body.verdict.comparatorRef).toBe(baselineProof.body.arena_id)
      expect(candidateProof.body.verdict.comparatorDigest).toBe(base.digest)
      expect(candidateProof.body.verdict.baselineComparable).toBe(true)
      expect(candidateProof.body.verdict.reasonCodes).not.toContain('case_regressed')
      expect(candidateProof.body.verdict.reasonCodes).not.toContain('heldout_regressed')
      expect(candidateProof.body.verdict.gates.find((g) => g.id === 'no-regression').passed).toBe(
        true
      )
      expect(candidateProof.body.verdict.gates.find((g) => g.id === 'heldout').passed).toBe(true)
      expect(candidateProof.body.verdict.cost.applied).toBe(true)
      expect(candidateProof.body.verdict.cost.baselineTokens).toBeGreaterThan(0)
      const baselinePrivate = JSON.parse(
        sqlite
          .prepare('SELECT private_result_json FROM arena_results WHERE arena_id = ?')
          .get(baselineProof.body.arena_id).private_result_json
      )
      expect(
        baselinePrivate.cases['synthetic-safe-opportunity'].participants['playbook-with-model']
      ).toMatchObject({ action: 'hold', derivedNetValue: '0' })
      // Rules reconstruction of the approved baseline would have acted 2000 units (+24),
      // causing a false regression for the candidate's +12 result.
      const baselineRules = await evaluateArena({
        playbook: basePlaybook,
        mode: 'rules-only',
        cases: loadArenaCases(),
      })
      expect(
        baselineRules.measurement.cases.find((c) => c.id === 'synthetic-safe-opportunity')
          .participants['rules-only'].derivedNetValue
      ).toBe('24')
    } finally {
      sqlite.close()
    }
  })

  it('scopes active approved baselines to owner and mode and handles superseded, revoked, and eligible events', async () => {
    const { sqlite, db } = freshDb()
    try {
      const a = owner()
      const b = owner()
      const tokenA = await tokenFor(a)
      const tokenB = await tokenFor(b)
      const p0 = await compileFor(a, db, { name: 'P0' })
      const p1 = await compileFor(a, db, { name: 'P1' })
      const p2 = await compileFor(a, db, { name: 'P2' })
      const m0 = await proveFor(a, tokenA, db, p0.digest, 'rules-only')
      const m1 = await proveFor(a, tokenA, db, p1.digest, 'rules-only')
      expect(m0.status).toBe(202)
      expect(m1.status).toBe(202)
      seedStatus(sqlite, a, p0.digest, 'rules-only', 'approved')
      seedStatus(sqlite, a, p1.digest, 'rules-only', 'approved')
      // Revoking an older superseded version must not deactivate the newer approved version.
      seedStatus(sqlite, a, p0.digest, 'rules-only', 'revoked')
      const m2 = await proveFor(a, tokenA, db, p2.digest, 'rules-only')
      expect(m2.status).toBe(202)
      expect(m2.json.verdict.comparatorRef).toBe(m1.json.arena_id)

      // Revoking the active approved version returns to the marked initial comparator,
      // without resurrecting the older superseded approval.
      seedStatus(sqlite, a, p1.digest, 'rules-only', 'revoked')
      const m2Again = await proveFor(a, tokenA, db, p2.digest, 'rules-only')
      expect(m2Again.status).toBe(202)
      expect(m2Again.json.arena_id).toBe(m2.json.arena_id)
      expect(m2Again.json.verdict.comparatorRef).toBe('initial')
      expect(m2Again.json.verdict.baselineKind).toBe('initial')

      // Under ADR-T2-1, before an approved with-model baseline exists, an active
      // approved rules-only baseline serves as the comparator with absolute token budget.
      seedStatus(sqlite, a, p0.digest, 'rules-only', 'approved')
      const p0Rules = await proveFor(a, tokenA, db, p0.digest, 'rules-only')
      expect(p0Rules.status).toBe(202)
      const withModelA = await proveFor(a, tokenA, db, p2.digest, 'with-model')
      expect(withModelA.status).toBe(202)
      expect(withModelA.json.verdict.comparatorRef).toBe(p0Rules.json.arena_id)
      expect(withModelA.json.verdict.baselineKind).toBe('approved')
      expect(withModelA.json.verdict.baselineMode).toBe('rules-only')

      // Eligible is not approved, and owner B cannot see owner A's approvals.
      const bp0 = await compileFor(b, db, { name: 'BP0' })
      const bp1 = await compileFor(b, db, { name: 'BP1' })
      seedStatus(sqlite, b, bp0.digest, 'rules-only', 'eligible')
      const bProof = await proveFor(b, tokenB, db, bp1.digest, 'rules-only')
      expect(bProof.status).toBe(202)
      expect(bProof.json.verdict.comparatorRef).toBe('initial')
      expect(bProof.json.verdict.baselineKind).toBe('initial')
    } finally {
      sqlite.close()
    }
  })

  it('holds baseline_not_comparable for different-version or below-minimum-repetition baseline results', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const p0Pb = playbook({ name: 'Versioned baseline' })
      const p0 = await compileFor(sub, db, p0Pb)
      const p1 = await compileFor(sub, db, { name: 'Versioned candidate' })
      const cases = loadArenaCases()
      const casesDigest = await computeCasesDigest(cases)
      const evaluation = await evaluateArena({
        playbook: p0Pb,
        mode: 'rules-only',
        cases,
        repetitions: 3,
      })
      sqlite
        .prepare(
          `INSERT INTO arena_results
             (owner,arena_id,playbook_digest,cases_digest,arena_version,mode,model_id,status,
              result_json,private_result_json,cost_tokens,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          sub,
          'arena-old-version',
          p0.digest,
          casesDigest,
          'vf.arena/1',
          'rules-only',
          'none',
          'complete',
          JSON.stringify(evaluation.measurement),
          JSON.stringify(evaluation.privateMeasurement),
          0,
          '2026-01-01T00:00:00.000Z'
        )
      seedStatus(sqlite, sub, p0.digest, 'rules-only', 'approved')
      const heldOldVersion = await proveFor(sub, token, db, p1.digest, 'rules-only')
      expect(heldOldVersion.status).toBe(202)
      expect(heldOldVersion.json.eligible).toBe(false)
      expect(heldOldVersion.json.verdict.comparatorRef).toBe(`version:${p0.digest}`)
      expect(heldOldVersion.json.verdict.reasonCodes).toContain('baseline_not_comparable')

      const lowRepsPrivate = JSON.parse(JSON.stringify(evaluation.privateMeasurement))
      lowRepsPrivate.repetitions = 2
      sqlite
        .prepare(
          `INSERT INTO arena_results
             (owner,arena_id,playbook_digest,cases_digest,arena_version,mode,model_id,status,
              result_json,private_result_json,cost_tokens,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          sub,
          'arena-low-repetitions',
          p0.digest,
          casesDigest,
          ARENA_VERSION,
          'rules-only',
          'none',
          'complete',
          JSON.stringify(evaluation.measurement),
          JSON.stringify(lowRepsPrivate),
          0,
          '2026-01-01T00:00:00.000Z'
        )
      const heldLowReps = await proveFor(sub, token, db, p1.digest, 'rules-only')
      expect(heldLowReps.status).toBe(202)
      expect(heldLowReps.json.eligible).toBe(false)
      expect(heldLowReps.json.verdict.comparatorRef).toBe(`version:${p0.digest}`)
      expect(heldLowReps.json.verdict.reasonCodes).toContain('baseline_not_comparable')
    } finally {
      sqlite.close()
    }
  })

  it('isolates owners and same-owner digest, and rate-limits/404 rules unchanged', async () => {
    const { sqlite, db } = freshDb()
    try {
      const a = owner()
      const b = owner()
      const tokenA = await tokenFor(a)
      const tokenB = await tokenFor(b)
      const ca = await compileFor(a, db)
      const cb = await compileFor(b, db)
      expect(ca.digest).toBe(cb.digest)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM playbook_versions').get().c).toBe(2)
      const proveA = await proveFor(a, tokenA, db, ca.digest)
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
      const proveB = await proveFor(b, tokenB, db, cb.digest)
      expect(proveB.status).toBe(202)
      expect(proveB.json.arena_id).not.toBe(proveA.json.arena_id)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(2)
    } finally {
      sqlite.close()
    }
  })

  it('does not re-evaluate on identical prove and returns retryable error without saving on model infrastructure failure', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const { digest } = await compileFor(sub, db)
      const store = createHarnessStore(db)
      const spy = vi.fn(async () => ({ action: 'hold', costTokens: 3 }))
      const adapter = { id: 'spy-model', mock: true, label: 'Spy', tokensPerCall: 3, propose: spy }
      const first = await handleArenaProve({
        owner: sub,
        digest,
        body: { mode: 'with-model' },
        store,
        modelAdapter: adapter,
      })
      expect(first.status).toBe(202)
      const firstCalls = spy.mock.calls.length
      const second = await handleArenaProve({
        owner: sub,
        digest,
        body: { mode: 'with-model' },
        store,
        modelAdapter: adapter,
      })
      expect(second.status).toBe(202)
      expect(second.body.arena_id).toBe(first.body.arena_id)
      expect(second.body.idempotent).toBe(true)
      expect(spy.mock.calls.length).toBe(firstCalls)

      const p2 = await compileFor(sub, db, { name: 'Retryable model failure' })
      const before = sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c
      const failing = await handleArenaProve({
        owner: sub,
        digest: p2.digest,
        body: { mode: 'with-model' },
        store,
        modelAdapter: {
          id: 'down',
          mock: true,
          async propose() {
            throw new Error('connection refused')
          },
        },
      })
      expect(failing.status).toBe(503)
      expect(failing.body).toMatchObject({ code: 'model_unavailable', retryable: true })
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(before)
      const retry = await handleArenaProve({
        owner: sub,
        digest: p2.digest,
        body: { mode: 'with-model' },
        store,
        modelAdapter: {
          id: 'up',
          mock: true,
          tokensPerCall: 1,
          async propose() {
            return { action: 'hold', costTokens: 1 }
          },
        },
      })
      expect(retry.status).toBe(202)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(before + 1)
    } finally {
      sqlite.close()
    }
  })

  it('excludes unassessed recorded cases without counting pass/fail/improve and rejects overlapping injected cases', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const { digest } = await compileFor(sub, db)
      const store = createHarnessStore(db)
      const recorded = buildRecordedCases([
        {
          id: 'recorded-insufficient',
          title: 'Recorded no evidence',
          split: 'public',
          history: baseHistory(),
          evidence: {
            kind: 'recorded',
            decisionAt: '2026-01-01T00:00:00.000Z',
            sufficient: false,
            reasonCode: 'insufficient_evidence',
            snapshotRefs: [],
          },
        },
      ])
      const allCases = [...loadArenaCases(), ...recorded]
      const proved = await handleArenaProve({
        owner: sub,
        digest,
        body: { mode: 'rules-only' },
        store,
        cases: allCases,
      })
      expect(proved.status).toBe(202)
      expect(proved.body.result.caseCounts).toMatchObject({ recorded: 1, notAssessed: 1 })
      const row = proved.body.result.cases.find((c) => c.id === 'recorded-insufficient')
      expect(row).toMatchObject({
        assessmentStatus: 'not_assessed',
        assessmentReason: 'insufficient_evidence',
      })
      expect(proved.body.verdict).toMatchObject({
        recordedCaseCount: 1,
        notAssessedCaseCount: 1,
        caseBasis: 'includes-recorded',
        eligible: true,
      })
      expect(proved.body.verdict.heldout).toMatchObject({ count: 2, notWorse: true })
      expect(Object.keys(proved.body.result.heldoutSummary).sort()).toEqual([
        'count',
        'label',
        'limitation',
        'split',
      ])
      const dbRow = sqlite
        .prepare('SELECT private_result_json FROM arena_results WHERE arena_id=?')
        .get(proved.body.arena_id)
      expect(JSON.parse(dbRow.private_result_json).cases['synthetic-heldout-oracle']).toBeTruthy()
      expect(JSON.stringify(proved.body)).not.toContain('synthetic-heldout-oracle')
      // Public participant totals must equal only the public cases shown.
      const rulesTotal = proved.body.result.cases
        .filter((c) => !c.disturbance)
        .reduce(
          (sum, c) =>
            sum + (c.participants ? BigInt(c.participants['rules-only'].derivedNetValue) : 0n),
          0n
        )
      expect(proved.body.result.participants.rulesOnly.netValue).toBe(rulesTotal.toString())

      // Overlapping injected public/heldout cases are rejected before evaluation or writes.
      const base = JSON.parse(
        JSON.stringify(loadArenaCases().find((c) => c.id === 'synthetic-safe-opportunity'))
      )
      delete base.assessmentStatus
      delete base.assessmentReason
      const publicCase = validateArenaCase({
        ...base,
        id: 'injected-public',
        source: 'external',
        label: 'external',
        split: 'public',
      })
      const heldoutCase = validateArenaCase({
        ...base,
        id: 'injected-heldout',
        source: 'external',
        label: 'external',
        split: 'heldout',
      })
      const before = sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c
      const overlap = await handleArenaProve({
        owner: sub,
        digest,
        body: { mode: 'rules-only' },
        store,
        cases: [publicCase, heldoutCase],
      })
      expect(overlap.status).toBe(500)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(before)
    } finally {
      sqlite.close()
    }
  })

  it('loads recorded snapshot fixtures through trusted server mappings and D1 pool_snapshots', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const { digest } = await compileFor(sub, db)
      const store = createHarnessStore(db)
      const start = snapshotRow()
      const end = snapshotRow({
        scheduledAt: '2026-01-02T00:00:00.000Z',
        ppsUnits: '10500000',
      })
      insertPoolSnapshot(sqlite, start)
      insertPoolSnapshot(sqlite, end)
      const mapping = recordedMapping(start, end)
      const proved = await handleArenaProve({
        owner: sub,
        digest,
        body: { mode: 'rules-only' },
        store,
        recordedMappings: [mapping],
      })
      expect(proved.status).toBe(202)
      expect(proved.body.result.caseCounts).toMatchObject({ recorded: 1, assessed: 11 })
      const row = proved.body.result.cases.find((c) => c.id === 'recorded-snapshot-case')
      expect(row).toMatchObject({
        source: 'recorded',
        label: 'recorded',
        assessmentStatus: 'assessed',
      })
      expect(proved.body.verdict).toMatchObject({
        recordedCaseCount: 1,
        caseBasis: 'includes-recorded',
      })
      // Production default trusted list is empty: a normal call records no recorded cases.
      const sub2 = owner()
      const singleton = await compileFor(sub2, db)
      const normal = await handleArenaProve({
        owner: sub2,
        digest: singleton.digest,
        body: { mode: 'rules-only' },
        store,
      })
      expect(normal.body.result.caseCounts.recorded).toBe(0)

      // Wrong digest/missing snapshot is not assessed, not evaluated as a fake win.
      const bad = recordedMapping(start, end, {
        id: 'recorded-bad-digest',
        start: {
          key: {
            network: 'stellar-testnet',
            pool: start.pool_address,
            vault: start.vault_address,
            scheduledAt: start.scheduled_at,
          },
          digest: '0'.repeat(64),
        },
      })
      const sub3 = owner()
      const compiled3 = await compileFor(sub3, db)
      const badProof = await handleArenaProve({
        owner: sub3,
        digest: compiled3.digest,
        body: { mode: 'rules-only' },
        store,
        recordedMappings: [bad],
      })
      expect(badProof.status).toBe(202)
      const badRow = badProof.body.result.cases.find((c) => c.id === 'recorded-bad-digest')
      expect(badRow).toMatchObject({
        assessmentStatus: 'not_assessed',
        assessmentReason: 'snapshot_digest_mismatch',
      })
      expect(badProof.body.verdict.caseBasis).toBe('includes-recorded')
    } finally {
      sqlite.close()
    }
  })

  it('marks bad recorded snapshot pairs not assessed without failing mixed trusted prove', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const { digest } = await compileFor(sub, db)
      const store = createHarnessStore(db)
      const start = snapshotRow()
      const end = snapshotRow({
        scheduledAt: '2026-01-02T00:00:00.000Z',
        ppsUnits: '10500000',
      })
      insertPoolSnapshot(sqlite, start)
      insertPoolSnapshot(sqlite, end)
      const crossEnd = snapshotRow({
        pool: 'OTHER-POOL',
        scheduledAt: '2026-01-02T00:00:00.000Z',
        ppsUnits: '10500000',
      })
      insertPoolSnapshot(sqlite, crossEnd)
      const key = (row) => ({
        network: row.network_id,
        pool: row.pool_address,
        vault: row.vault_address,
        scheduledAt: row.scheduled_at,
      })
      const sameTimeEnd = { ...start, pps_units: '10500000' }
      const badRawStart = { ...start, pool_address: 'RAW-OTHER-POOL' }
      const good = recordedMapping(start, end, { id: 'recorded-snapshot-case' })
      const cross = recordedMapping(start, crossEnd, {
        id: 'recorded-cross-series',
      })
      const sameTime = recordedMapping(start, sameTimeEnd, {
        id: 'recorded-same-time',
        start: {
          key: key(start),
          digest: digestRecordedSnapshot(start),
          snapshot: start,
        },
        end: {
          key: key(start),
          digest: digestRecordedSnapshot(sameTimeEnd),
          snapshot: sameTimeEnd,
        },
      })
      const rawMismatch = recordedMapping(start, end, {
        id: 'recorded-key-mismatch',
        start: {
          key: key(start),
          digest: digestRecordedSnapshot(badRawStart),
          snapshot: badRawStart,
        },
      })
      const proved = await handleArenaProve({
        owner: sub,
        digest,
        body: { mode: 'rules-only' },
        store,
        recordedMappings: [good, cross, sameTime, rawMismatch],
      })
      expect(proved.status).toBe(202)
      expect(proved.body.result.caseCounts).toMatchObject({
        recorded: 4,
        assessed: 11,
        notAssessed: 3,
      })
      const rows = Object.fromEntries(proved.body.result.cases.map((c) => [c.id, c]))
      expect(rows['recorded-snapshot-case']).toMatchObject({ assessmentStatus: 'assessed' })
      expect(rows['recorded-cross-series']).toMatchObject({
        assessmentStatus: 'not_assessed',
        assessmentReason: 'snapshot_series_mismatch',
      })
      expect(rows['recorded-same-time']).toMatchObject({
        assessmentStatus: 'not_assessed',
        assessmentReason: 'snapshot_window_invalid',
      })
      expect(rows['recorded-key-mismatch']).toMatchObject({
        assessmentStatus: 'not_assessed',
        assessmentReason: 'snapshot_key_mismatch',
      })
      expect(proved.body.verdict.caseBasis).toBe('includes-recorded')
    } finally {
      sqlite.close()
    }
  })

  it('reuses historical verdicts when the gate version differs and marks GET stale without writes', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const { digest } = await compileFor(sub, db)
      const evaluation = await evaluateArena({
        playbook: playbook(),
        mode: 'rules-only',
        cases: loadArenaCases(),
      })
      const casesDigest = await computeCasesDigest(loadArenaCases())
      sqlite
        .prepare(
          `INSERT INTO arena_results
             (owner,arena_id,playbook_digest,cases_digest,arena_version,mode,model_id,status,
              result_json,private_result_json,cost_tokens,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          sub,
          'arena-old-gate',
          digest,
          casesDigest,
          ARENA_VERSION,
          'rules-only',
          'none',
          'complete',
          JSON.stringify(evaluation.measurement),
          JSON.stringify(evaluation.privateMeasurement),
          0,
          '2026-01-01T00:00:00.000Z'
        )
      const oldVerdict = computeVerdict({
        measurement: evaluation.measurement,
        privateMeasurement: evaluation.privateMeasurement,
        baseline: {
          kind: 'initial',
          comparatorRef: 'initial',
          comparatorDigest: null,
          comparable: true,
          self: false,
          reasonCode: null,
          caseNets: null,
          costTokens: null,
        },
      })
      sqlite
        .prepare(
          `INSERT INTO arena_verdicts
             (arena_id,owner,comparator_ref,comparator_digest,gate_version,eligible,reason_code,
              reason_codes_json,verdict_json,synthetic_case_count,recorded_case_count,
              not_assessed_case_count,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          'arena-old-gate',
          sub,
          'initial',
          null,
          'vf.arena.gates/2',
          1,
          'eligible',
          '[]',
          JSON.stringify({ ...oldVerdict, gateVersion: 'vf.arena.gates/2' }),
          10,
          0,
          0,
          '2026-01-01T00:00:00.000Z'
        )
      const before = {
        m: sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c,
        v: sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c,
      }
      const get = await callRoute({
        method: 'GET',
        url: '/api/harness/arena/arena-old-gate',
        token,
        db,
      })
      expect(get.status).toBe(200)
      expect(get.json).toMatchObject({
        verdict_status: 'needs_recomparison',
        eligible: false,
        verdict: null,
        needs_recomparison: true,
      })
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(before.m)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(before.v)
      const post = await proveFor(sub, token, db, digest, 'rules-only')
      expect(post.status).toBe(202)
      expect(post.json.arena_id).toBe('arena-old-gate')
      expect(post.json.verdict_status).toBe('current')
      expect(post.json.verdict.gateVersion).toBe(ARENA_GATE_VERSION)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(before.v + 1)
      const refs = sqlite
        .prepare('SELECT gate_version FROM arena_verdicts WHERE arena_id=? ORDER BY id')
        .all('arena-old-gate')
        .map((r) => r.gate_version)
      expect(refs).toEqual(['vf.arena.gates/2', ARENA_GATE_VERSION])
    } finally {
      sqlite.close()
    }
  })
  it('stores and reads a recorded measurement whose nominal net and standard score imply opposite chosen values', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const { digest } = await compileFor(sub, db)
      const start = snapshotRow({
        scheduledAt: '2026-01-01T00:00:00.000Z',
        ppsUnits: '10000000',
        ppsDecimals: 7,
      })
      const end = snapshotRow({
        scheduledAt: '2026-01-02T00:00:00.000Z',
        ppsUnits: '9000000',
        ppsDecimals: 7,
      })
      const key = (row) => ({
        network: row.network_id,
        pool: row.pool_address,
        vault: row.vault_address,
        scheduledAt: row.scheduled_at,
      })
      const safeObservation = {
        utilizationBps: 5000,
        oracleDivergenceBps: 20,
        evidenceAgeSeconds: 60,
        ppsChangeBps: 10,
        poolLiquidityUnits: 500000000,
        rpcAvailable: true,
        evidenceAvailable: true,
        news: {
          status: 'known',
          riskType: 'none',
          severity: 'none',
          turbulence: 'calm',
          signals: [],
        },
      }
      const cases = buildRecordedCases([
        {
          id: 'recorded-negative-score',
          title: 'Recorded negative score ordering',
          split: 'public',
          history: baseHistory({
            level: 1,
            fundsPlacedUnits: 500,
            enteredUnits: 500,
            completedRuns: 1,
            sinceLastActionSeconds: 100000,
          }),
          judgement: { kind: 'judgement', action: 'act' },
          decisionAt: start.scheduled_at,
          startKey: key(start),
          endKey: key(end),
          evidence: {
            kind: 'recorded',
            decisionAt: start.scheduled_at,
            sufficient: true,
            reasonCode: null,
            snapshotRefs: [
              {
                key: key(start),
                digest: digestRecordedSnapshot(start),
                rawSnapshot: start,
                observation: safeObservation,
              },
              {
                key: key(end),
                digest: digestRecordedSnapshot(end),
                rawSnapshot: end,
              },
            ],
          },
        },
      ])
      expect(cases[0].assessmentStatus).toBe('assessed')
      const holdAdapter = {
        id: 'recorded-hold-model',
        mock: false,
        label: 'Recorded hold adapter',
        tokensPerCall: 2,
        async propose() {
          return { action: 'hold', costTokens: 2 }
        },
      }
      const store = createHarnessStore(db)
      const first = await handleArenaProve({
        owner: sub,
        digest,
        body: { mode: 'with-model' },
        store,
        cases,
        modelAdapter: holdAdapter,
        now: 1_700_000_000_000,
      })
      expect(first.status).toBe(202)
      expect(first.body.result.chosen).toBe('rules-only')
      const participant = first.body.result.cases[0].participants
      expect(participant['rules-only']).toMatchObject({
        action: 'act',
        derivedNetValue: '-100',
        scoreNetValue: '-100000',
      })
      expect(participant['playbook-with-model']).toMatchObject({
        action: 'hold',
        derivedNetValue: '-50',
        scoreNetValue: '-100000',
      })

      const get = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${first.body.arena_id}`,
        token,
        db,
      })
      expect(get.status).toBe(200)
      expect(get.json).toMatchObject({
        verdict_status: 'current',
        result: { chosen: 'rules-only' },
      })

      const again = await handleArenaProve({
        owner: sub,
        digest,
        body: { mode: 'with-model' },
        store,
        cases,
        modelAdapter: holdAdapter,
        now: 1_700_000_001_000,
      })
      expect(again.status).toBe(202)
      expect(again.body.arena_id).toBe(first.body.arena_id)
      expect(again.body.idempotent).toBe(true)
      expect(again.body.result.chosen).toBe('rules-only')
      expect(again.body.result.participants).toEqual(first.body.result.participants)
    } finally {
      sqlite.close()
    }
  })

  it('serves a minimal metadata-only GET summary for obsolete arena versions without reading JSON blobs', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const other = owner()
      const token = await tokenFor(sub)
      const otherToken = await tokenFor(other)
      const { digest } = await compileFor(sub, db)
      const casesDigest = await computeCasesDigest(loadArenaCases())
      const oldArena = 'arena-obsolete-version'
      const oldResult = '{"secret":"LEGACY_BLOB_SECRET"'
      const oldPrivate = 'not-json-private-LEGACY_PRIVATE_SECRET'
      sqlite
        .prepare(
          `INSERT INTO arena_results
             (owner,arena_id,playbook_digest,cases_digest,arena_version,mode,model_id,status,
              result_json,private_result_json,cost_tokens,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          sub,
          oldArena,
          digest,
          casesDigest,
          'vf.arena/3',
          'rules-only',
          'none',
          'complete',
          oldResult,
          oldPrivate,
          0,
          '2026-01-01T00:00:00.000Z'
        )
      const statements = []
      const trackingDb = {
        prepare(sql) {
          statements.push(sql)
          return db.prepare(sql)
        },
        batch(stmts) {
          return db.batch(stmts)
        },
      }
      const before = {
        results: sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c,
        verdicts: sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c,
      }
      const get = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${oldArena}`,
        token,
        db: trackingDb,
      })
      expect(get.status).toBe(200)
      expect(get.json).toEqual({
        arena_id: oldArena,
        status: 'complete',
        mode: 'rules-only',
        model_id: 'none',
        playbook_digest: digest,
        arena_version: 'vf.arena/3',
        created_at: '2026-01-01T00:00:00.000Z',
        eligible: false,
        verdict_status: 'needs_recomparison',
        reason_code: 'arena_version_outdated',
        verdict: null,
        result: null,
      })
      expect(get.raw).not.toContain('LEGACY_BLOB_SECRET')
      expect(get.raw).not.toContain('LEGACY_PRIVATE_SECRET')
      expect(statements.length).toBeGreaterThan(0)
      for (const sql of statements) {
        expect(sql).not.toMatch(/result_json|private_result_json/i)
      }
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(before.results)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(before.verdicts)

      const otherGet = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${oldArena}`,
        token: otherToken,
        db,
      })
      expect(otherGet.status).toBe(404)
      expect(otherGet.json).toEqual({ error: 'Not found' })
      const missingGet = await callRoute({
        method: 'GET',
        url: '/api/harness/arena/arena-does-not-exist',
        token: otherToken,
        db,
      })
      expect(missingGet.status).toBe(404)
      expect(missingGet.json).toEqual(otherGet.json)

      // Re-proving the same tuple creates a new current-version arena row; the old row stays untouched.
      const reprove = await proveFor(sub, token, db, digest, 'rules-only')
      expect(reprove.status).toBe(202)
      expect(reprove.json.arena_id).not.toBe(oldArena)
      expect(reprove.json.result.cases.length).toBeGreaterThan(0)
      const oldRow = sqlite
        .prepare(
          'SELECT arena_version, result_json, private_result_json FROM arena_results WHERE arena_id=?'
        )
        .get(oldArena)
      expect(oldRow).toEqual({
        arena_version: 'vf.arena/3',
        result_json: oldResult,
        private_result_json: oldPrivate,
      })
      const newRow = sqlite
        .prepare('SELECT arena_version FROM arena_results WHERE arena_id=?')
        .get(reprove.json.arena_id)
      expect(newRow.arena_version).toBe(ARENA_VERSION)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(
        before.results + 1
      )
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(
        before.verdicts + 1
      )
      const oldGetAfter = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${oldArena}`,
        token,
        db,
      })
      expect(oldGetAfter.status).toBe(200)
      expect(oldGetAfter.json.reason_code).toBe('arena_version_outdated')
      const newGet = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${reprove.json.arena_id}`,
        token,
        db,
      })
      expect(newGet.status).toBe(200)
      expect(newGet.json.result).toBeTruthy()
      expect(newGet.json.verdict_status).toBe('current')
    } finally {
      sqlite.close()
    }
  })

  it('treats an approved baseline with only an obsolete-version measurement as baseline_not_comparable until re-measured', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const p0 = await compileFor(sub, db, { name: 'Obsolete baseline P0' })
      const p1 = await compileFor(sub, db, { name: 'Candidate P1' })
      const casesDigest = await computeCasesDigest(loadArenaCases())
      const oldBaselineArena = 'arena-obsolete-baseline'
      sqlite
        .prepare(
          `INSERT INTO arena_results
             (owner,arena_id,playbook_digest,cases_digest,arena_version,mode,model_id,status,
              result_json,private_result_json,cost_tokens,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          sub,
          oldBaselineArena,
          p0.digest,
          casesDigest,
          'vf.arena/3',
          'rules-only',
          'none',
          'complete',
          '{"unparseable_old":"SECRET',
          'old private secret not json',
          0,
          '2026-01-01T00:00:00.000Z'
        )
      seedStatus(sqlite, sub, p0.digest, 'rules-only', 'approved')
      const first = await proveFor(sub, token, db, p1.digest, 'rules-only')
      expect(first.status).toBe(202)
      expect(first.json.verdict.comparatorRef).toBe(`version:${p0.digest}`)
      expect(first.json.verdict.baselineComparable).toBe(false)
      expect(first.json.verdict.reasonCodes).toContain('baseline_not_comparable')
      expect(first.json.arena_id).not.toBe(oldBaselineArena)

      const p0Proof = await proveFor(sub, token, db, p0.digest, 'rules-only')
      expect(p0Proof.status).toBe(202)
      expect(p0Proof.json.arena_id).not.toBe(oldBaselineArena)
      const newBaseline = p0Proof.json.arena_id
      expect(
        sqlite
          .prepare('SELECT COUNT(*) c FROM arena_results WHERE arena_id=?')
          .get(oldBaselineArena).c
      ).toBe(1)
      const rescued = await proveFor(sub, token, db, p1.digest, 'rules-only')
      expect(rescued.status).toBe(202)
      expect(rescued.json.arena_id).toBe(first.json.arena_id)
      expect(rescued.json.verdict.comparatorRef).toBe(newBaseline)
      expect(rescued.json.verdict.baselineComparable).toBe(true)
      expect(rescued.json.verdict.reasonCodes).not.toContain('baseline_not_comparable')
    } finally {
      sqlite.close()
    }
  })
})

describe('D1 additive migration 0014, constraints, rollback, race, and corrupt result handling', () => {
  const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d{4}_.*\.sql$/.test(name))
    .sort()

  function applyMigrationFiles(sqlite, names) {
    for (const name of names) sqlite.exec(readFileSync(join(MIGRATIONS_DIR, name), 'utf8'))
  }

  it('applies the clean 0001..0015 chain with one canonical arena_results table and constraints', () => {
    const sqlite = new DatabaseSync(':memory:')
    try {
      applyMigrationFiles(sqlite, ALL_MIGRATIONS)
      expect(ALL_MIGRATIONS.map((n) => n.slice(0, 4))).toEqual(
        Array.from({ length: 15 }, (_, i) => String(i + 1).padStart(4, '0'))
      )
      for (const table of [
        'playbook_versions',
        'playbook_status_events',
        'arena_cases',
        'arena_results',
        'arena_verdicts',
      ]) {
        expect(
          sqlite.prepare('SELECT name FROM sqlite_master WHERE name=?').get(table)
        ).toBeTruthy()
      }
      expect(
        sqlite.prepare("SELECT name FROM sqlite_master WHERE name='arena_measurements'").get()
      ).toBeUndefined()
      const insertResult = sqlite.prepare(
        `INSERT INTO arena_results
           (owner,arena_id,playbook_digest,cases_digest,arena_version,mode,model_id,status,
            result_json,private_result_json,cost_tokens,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      insertResult.run(
        'G1',
        'arena-a',
        'a'.repeat(64),
        'b'.repeat(64),
        'vf.arena/3',
        'rules-only',
        'none',
        'complete',
        '{}',
        '{}',
        0,
        't'
      )
      expect(() =>
        insertResult.run(
          'G1',
          'arena-b',
          'a'.repeat(64),
          'b'.repeat(64),
          'vf.arena/3',
          'rules-only',
          'none',
          'complete',
          '{}',
          '{}',
          0,
          't'
        )
      ).toThrow(/UNIQUE/)
      expect(() =>
        insertResult.run(
          'G1',
          'arena-c',
          'a'.repeat(64),
          'c'.repeat(64),
          'vf.arena/3',
          'rules-only',
          'fake:x',
          'complete',
          '{}',
          '{}',
          0,
          't'
        )
      ).toThrow(/CHECK/)
      expect(() =>
        insertResult.run(
          'G1',
          'arena-d',
          'a'.repeat(64),
          'd'.repeat(64),
          'vf.arena/3',
          'with-model',
          'none',
          'complete',
          '{}',
          '{}',
          0,
          't'
        )
      ).toThrow(/CHECK/)
      expect(() => sqlite.prepare('UPDATE arena_results SET cost_tokens=1').run()).toThrow(
        /append-only/
      )
      expect(() => sqlite.prepare('DELETE FROM arena_results').run()).toThrow(/append-only/)
      const insertVerdict = sqlite.prepare(
        `INSERT INTO arena_verdicts
           (arena_id,owner,comparator_ref,comparator_digest,gate_version,eligible,reason_code,
            reason_codes_json,verdict_json,synthetic_case_count,recorded_case_count,
            not_assessed_case_count,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      insertVerdict.run(
        'arena-a',
        'G1',
        'initial',
        null,
        'vf.arena.gates/3',
        1,
        'eligible',
        '[]',
        '{}',
        10,
        0,
        0,
        't'
      )
      expect(() =>
        insertVerdict.run(
          'arena-a',
          'G1',
          'initial',
          null,
          'vf.arena.gates/3',
          1,
          'eligible',
          '[]',
          '{}',
          10,
          0,
          0,
          't'
        )
      ).toThrow(/UNIQUE/)
      expect(() => sqlite.prepare('UPDATE arena_verdicts SET eligible=0').run()).toThrow(
        /append-only/
      )
      expect(() => sqlite.prepare('DELETE FROM arena_verdicts').run()).toThrow(/append-only/)
    } finally {
      sqlite.close()
    }
  })

  it('upgrades an existing 0012 database with 0013/0014 additively without losing prior data', () => {
    const sqlite = new DatabaseSync(':memory:')
    try {
      const before14 = ALL_MIGRATIONS.filter((name) => /^00(0[1-9]|1[0-2])_/.test(name))
      const after12 = ALL_MIGRATIONS.filter((name) => /^001[34]_/.test(name))
      applyMigrationFiles(sqlite, before14)
      sqlite
        .prepare(
          `INSERT INTO api_keys (id,key_hash,key_hint,owner,scopes,created_at)
           VALUES ('legacy','hash','hint','owner','read',1)`
        )
        .run()
      sqlite
        .prepare(
          `INSERT INTO vf_cross_rate_limits
             (route_bucket,client_ip,window_start_ms,request_count,updated_at_ms)
           VALUES ('legacy-bucket','198.51.100.7',0,3,10)`
        )
        .run()
      applyMigrationFiles(sqlite, after12)
      expect(sqlite.prepare("SELECT owner FROM api_keys WHERE id='legacy'").get().owner).toBe(
        'owner'
      )
      expect(
        sqlite
          .prepare(
            "SELECT request_count FROM vf_cross_rate_limits WHERE route_bucket='legacy-bucket'"
          )
          .get().request_count
      ).toBe(3)
      for (const table of ['pool_snapshots', 'arena_results', 'arena_verdicts']) {
        expect(
          sqlite.prepare('SELECT name FROM sqlite_master WHERE name=?').get(table)
        ).toBeTruthy()
      }
    } finally {
      sqlite.close()
    }
  })

  it('rolls back the whole prove batch atomically when verdict insert fails', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const { digest } = await compileFor(sub, db)
      sqlite.exec(
        "CREATE TRIGGER fail_verdict BEFORE INSERT ON arena_verdicts BEGIN SELECT RAISE(ABORT, 'boom'); END"
      )
      const out = await proveFor(sub, await tokenFor(sub), db, digest, 'rules-only')
      expect(out.status).toBe(503)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(0)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(0)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_cases').get().c).toBe(0)
    } finally {
      sqlite.close()
    }
  })

  it('racing identical proves return the stored winner timestamps and values, matching GET and DB', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'vf-harness-race-'))
    const sqliteA = new DatabaseSync(join(directory, 'harness.sqlite'))
    const sqliteB = new DatabaseSync(join(directory, 'harness.sqlite'))
    try {
      sqliteA.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;')
      applyFiles(sqliteA, MIGRATIONS)
      sqliteB.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;')
      const storeA = createHarnessStore(sqliteD1(sqliteA))
      const storeB = createHarnessStore(sqliteD1(sqliteB))
      const sub = 'GRACEOWNER'
      const token = await tokenFor(sub)
      const compiled = await compilePlaybook(playbook())
      await handlePlaybookCompile({ body: { playbook: playbook() }, owner: sub, store: storeA })
      const adapterA = {
        id: 'race-model',
        mock: true,
        tokensPerCall: 10,
        async propose() {
          return { action: 'act', costTokens: 10 }
        },
      }
      const adapterB = {
        id: 'race-model',
        mock: true,
        tokensPerCall: 20,
        async propose() {
          return { action: 'hold', costTokens: 20 }
        },
      }
      const results = await Promise.all([
        handleArenaProve({
          owner: sub,
          digest: compiled.digest,
          body: { mode: 'with-model' },
          store: storeA,
          modelAdapter: adapterA,
          now: 1_700_000_000_000,
        }),
        handleArenaProve({
          owner: sub,
          digest: compiled.digest,
          body: { mode: 'with-model' },
          store: storeB,
          modelAdapter: adapterB,
          now: 1_700_000_000_999,
        }),
      ])
      expect(results.map((r) => r.status)).toEqual([202, 202])
      expect(results[0].body.arena_id).toBe(results[1].body.arena_id)
      expect(results[0].body.result).toEqual(results[1].body.result)
      expect(results[0].body.verdict).toEqual(results[1].body.verdict)
      const row = sqliteA
        .prepare('SELECT * FROM arena_results WHERE arena_id=?')
        .get(results[0].body.arena_id)
      const storedPublic = JSON.parse(row.result_json)
      expect(results[0].body.result.generatedAt).toBe(storedPublic.generatedAt)
      expect(results[1].body.result.generatedAt).toBe(storedPublic.generatedAt)
      expect(results[0].body.verdict.evaluatedAt).toBe(storedPublic.generatedAt)
      const get = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${results[0].body.arena_id}`,
        token,
        db: sqliteD1(sqliteA),
      })
      expect(get.status).toBe(200)
      expect(get.json.result).toEqual(results[0].body.result)
      expect(get.json.verdict).toEqual(results[0].body.verdict)
      expect(sqliteA.prepare('SELECT COUNT(*) c FROM arena_results').get().c).toBe(1)
      expect(sqliteA.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(1)
      expect(sqliteA.prepare('SELECT COUNT(*) c FROM arena_cases').get().c).toBe(10)
    } finally {
      sqliteB.close()
      sqliteA.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('eliminates losing race verdicts when baseline P0 is measured mid-flight and reuses winner results', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'vf-harness-race-baseline-'))
    const sqliteA = new DatabaseSync(join(directory, 'harness.sqlite'))
    const sqliteB = new DatabaseSync(join(directory, 'harness.sqlite'))
    let releaseResolve
    try {
      sqliteA.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;')
      applyFiles(sqliteA, MIGRATIONS)
      sqliteB.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;')
      const baseStoreA = createHarnessStore(sqliteD1(sqliteA))
      const storeB = createHarnessStore(sqliteD1(sqliteB))
      const dbRead = sqliteD1(sqliteA)
      const sub = 'GRACEBASELINEOWNER'
      const token = await tokenFor(sub)
      const p0 = await compileFor(sub, dbRead, { name: 'Race baseline P0' })
      const p1 = await compileFor(sub, dbRead, { name: 'Race candidate P1' })
      seedStatus(sqliteA, sub, p0.digest, 'with-model', 'approved')

      const makeAdapter = (label, action, costTokens) => ({
        id: 'race-model-v1',
        mock: false,
        label,
        tokensPerCall: costTokens,
        async propose({ caseView }) {
          return {
            action: caseView.evidence.news.status === 'known' ? action : 'hold',
            costTokens,
          }
        },
      })
      const adapterP0 = makeAdapter('race p0', 'hold', 10)
      const adapterA = makeAdapter('race A', 'hold', 11)
      const adapterB = makeAdapter('race B', 'act', 27)
      const nowP0 = 1_700_100_000_000
      const nowB = 1_700_100_001_000
      const nowA = 1_700_100_009_000
      const nowC = 1_700_100_010_000
      const nowD = 1_700_100_011_000

      let aPausedResolve
      const aPaused = new Promise((resolve) => {
        aPausedResolve = resolve
      })
      const releaseA = new Promise((resolve) => {
        releaseResolve = resolve
      })
      let pausedForP1 = false
      const storeA = {
        ...baseStoreA,
        async saveMeasurementAndVerdict(args) {
          if (args.playbookDigest === p1.digest && !pausedForP1) {
            pausedForP1 = true
            aPausedResolve()
            await releaseA
          }
          return baseStoreA.saveMeasurementAndVerdict(args)
        },
      }

      const proofA = handleArenaProve({
        owner: sub,
        digest: p1.digest,
        body: { mode: 'with-model' },
        store: storeA,
        modelAdapter: adapterA,
        now: nowA,
      })
      await aPaused

      const p0Proof = await handleArenaProve({
        owner: sub,
        digest: p0.digest,
        body: { mode: 'with-model' },
        store: baseStoreA,
        modelAdapter: adapterP0,
        now: nowP0,
      })
      expect(p0Proof.status).toBe(202)
      const p0Arena = p0Proof.body.arena_id
      const bProof = await handleArenaProve({
        owner: sub,
        digest: p1.digest,
        body: { mode: 'with-model' },
        store: storeB,
        modelAdapter: adapterB,
        now: nowB,
      })
      expect(bProof.status).toBe(202)
      expect(bProof.body.verdict.comparatorRef).toBe(p0Arena)
      expect(bProof.body.verdict.baselineComparable).toBe(true)
      releaseResolve()
      const aProof = await proofA
      expect(aProof.status).toBe(202)
      expect(aProof.body.arena_id).toBe(bProof.body.arena_id)
      const arenaId = bProof.body.arena_id

      const storedRow = sqliteA
        .prepare('SELECT * FROM arena_results WHERE arena_id = ?')
        .get(arenaId)
      const storedPublic = JSON.parse(storedRow.result_json)
      expect(storedPublic.generatedAt).toBe(new Date(nowB).toISOString())
      expect(aProof.body.result).toEqual(bProof.body.result)
      expect(aProof.body.verdict).toEqual(bProof.body.verdict)
      expect(aProof.body.verdict.evaluatedAt).toBe(storedPublic.generatedAt)
      expect(aProof.body.result.generatedAt).not.toBe(new Date(nowA).toISOString())
      expect(
        sqliteA
          .prepare('SELECT COUNT(*) c FROM arena_results WHERE playbook_digest=?')
          .get(p1.digest).c
      ).toBe(1)
      const verdictRows = sqliteA
        .prepare(
          'SELECT comparator_ref, verdict_json FROM arena_verdicts WHERE arena_id=? ORDER BY id'
        )
        .all(arenaId)
      expect(verdictRows.map((r) => r.comparator_ref)).toEqual([p0Arena])
      expect(JSON.stringify(verdictRows)).not.toContain(new Date(nowA).toISOString())
      expect(verdictRows[0].verdict_json).not.toContain('"costTokens":11')

      const get = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${arenaId}`,
        token,
        db: dbRead,
      })
      expect(get.status).toBe(200)
      expect(get.json.verdict_status).toBe('current')
      expect(get.json.result).toEqual(aProof.body.result)
      expect(get.json.verdict).toEqual(aProof.body.verdict)
      const verdictCountAfterRace = sqliteA
        .prepare('SELECT COUNT(*) c FROM arena_verdicts WHERE arena_id=?')
        .get(arenaId).c

      // Re-proving the same tuple reuses the winning immutable measurement and verdict.
      const idempotent = await handleArenaProve({
        owner: sub,
        digest: p1.digest,
        body: { mode: 'with-model' },
        store: baseStoreA,
        modelAdapter: adapterB,
        now: nowC,
      })
      expect(idempotent.status).toBe(202)
      expect(idempotent.body.arena_id).toBe(arenaId)
      expect(idempotent.body.idempotent).toBe(true)
      expect(idempotent.body.verdict_inserted).toBe(false)
      expect(idempotent.body.result).toEqual(bProof.body.result)
      expect(idempotent.body.verdict).toEqual(bProof.body.verdict)

      // Revoke the active baseline: GET needs re-comparison without writes, then a new
      // comparator verdict is persisted from the immutable winner measurement.
      seedStatus(sqliteA, sub, p0.digest, 'with-model', 'revoked')
      const staleGet = await callRoute({
        method: 'GET',
        url: `/api/harness/arena/${arenaId}`,
        token,
        db: dbRead,
      })
      expect(staleGet.status).toBe(200)
      expect(staleGet.json).toMatchObject({
        verdict_status: 'needs_recomparison',
        eligible: false,
        verdict: null,
      })
      expect(
        sqliteA.prepare('SELECT COUNT(*) c FROM arena_verdicts WHERE arena_id=?').get(arenaId).c
      ).toBe(verdictCountAfterRace)
      const newComparator = await handleArenaProve({
        owner: sub,
        digest: p1.digest,
        body: { mode: 'with-model' },
        store: baseStoreA,
        modelAdapter: adapterB,
        now: nowD,
      })
      expect(newComparator.status).toBe(202)
      expect(newComparator.body.arena_id).toBe(arenaId)
      expect(newComparator.body.idempotent).toBe(true)
      expect(newComparator.body.verdict_inserted).toBe(true)
      expect(newComparator.body.verdict.comparatorRef).toBe('initial')
      expect(newComparator.body.result.generatedAt).toBe(storedPublic.generatedAt)
      expect(newComparator.body.result.participants).toEqual(bProof.body.result.participants)
      expect(newComparator.body.result.cases).toEqual(bProof.body.result.cases)
      expect(newComparator.body.verdict.evaluatedAt).toBe(storedPublic.generatedAt)
      expect(
        sqliteA
          .prepare('SELECT comparator_ref FROM arena_verdicts WHERE arena_id=? ORDER BY id')
          .all(arenaId)
          .map((r) => r.comparator_ref)
      ).toEqual([p0Arena, 'initial'])

      // Re-approving P0 reuses the old applicable verdict without another write.
      seedStatus(sqliteA, sub, p0.digest, 'with-model', 'approved')
      const verdictCountBeforeReuse = sqliteA
        .prepare('SELECT COUNT(*) c FROM arena_verdicts WHERE arena_id=?')
        .get(arenaId).c
      const reused = await handleArenaProve({
        owner: sub,
        digest: p1.digest,
        body: { mode: 'with-model' },
        store: baseStoreA,
        modelAdapter: adapterB,
        now: nowD + 1,
      })
      expect(reused.status).toBe(202)
      expect(reused.body.arena_id).toBe(arenaId)
      expect(reused.body.idempotent).toBe(true)
      expect(reused.body.verdict_inserted).toBe(false)
      expect(reused.body.result).toEqual(bProof.body.result)
      expect(reused.body.verdict).toEqual(bProof.body.verdict)
      expect(
        sqliteA.prepare('SELECT COUNT(*) c FROM arena_verdicts WHERE arena_id=?').get(arenaId).c
      ).toBe(verdictCountBeforeReuse)
      expect(
        sqliteA.prepare('SELECT COUNT(*) c FROM playbook_status_events WHERE owner=?').get(sub).c
      ).toBe(5)
    } finally {
      releaseResolve?.()
      sqliteB.close()
      sqliteA.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('fails closed on corrupted JSON and semantically mismatched stored measurements without writing', async () => {
    const { sqlite, db } = freshDb()
    try {
      const sub = owner()
      const token = await tokenFor(sub)
      const { digest } = await compileFor(sub, db)
      const casesDigest = await computeCasesDigest(loadArenaCases())
      const insert = (arenaId, resultJson, privateJson) =>
        sqlite
          .prepare(
            `INSERT INTO arena_results
               (owner,arena_id,playbook_digest,cases_digest,arena_version,mode,model_id,status,
                result_json,private_result_json,cost_tokens,created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(
            sub,
            arenaId,
            digest,
            casesDigest,
            ARENA_VERSION,
            'rules-only',
            'none',
            'complete',
            resultJson,
            privateJson,
            0,
            't'
          )
      insert('arena-corrupt-json', '{bad', '{}')
      let out = await callRoute({
        method: 'GET',
        url: '/api/harness/arena/arena-corrupt-json',
        token,
        db,
      })
      expect(out.status).toBe(500)
      expect(out.json).toEqual({ error: 'Stored arena result is invalid' })
      const postCorrupt = await proveFor(sub, token, db, digest, 'rules-only')
      expect(postCorrupt.status).toBe(500)
      expect(postCorrupt.json).toEqual({ error: 'Stored arena result is invalid' })
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(0)

      // Semantic corruptions: each uses a fresh owner and direct row insert.
      const cases = [
        ['playbook', (m) => (m.playbookDigest = 'f'.repeat(64)), (p) => p],
        ['cases', (m) => (m.casesDigest = 'f'.repeat(64)), (p) => p],
        ['model', (m) => (m.modelId = 'fake:wrong'), (p) => p],
        ['participants', (m) => delete m.participants, (p) => p],
        ['private-mode', (m) => m, (p) => (p.mode = 'with-model')],
      ]
      for (const [label, mutPub, mutPriv] of cases) {
        const ownerId = owner()
        const tokenX = await tokenFor(ownerId)
        const pbx = playbook({ name: `Corrupt ${label}` })
        const compiledX = await compileFor(ownerId, db, pbx)
        const evalX = await evaluateArena({ playbook: pbx, mode: 'rules-only' })
        const pub = JSON.parse(JSON.stringify(evalX.measurement))
        const priv = JSON.parse(JSON.stringify(evalX.privateMeasurement))
        mutPub(pub)
        mutPriv(priv)
        sqlite
          .prepare(
            `INSERT INTO arena_results
               (owner,arena_id,playbook_digest,cases_digest,arena_version,mode,model_id,status,
                result_json,private_result_json,cost_tokens,created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(
            ownerId,
            `arena-sem-${label}`,
            compiledX.digest,
            casesDigest,
            ARENA_VERSION,
            'rules-only',
            'none',
            'complete',
            JSON.stringify(pub),
            JSON.stringify(priv),
            0,
            't'
          )
        const get = await callRoute({
          method: 'GET',
          url: `/api/harness/arena/arena-sem-${label}`,
          token: tokenX,
          db,
        })
        expect(get.status, label).toBe(500)
        expect(get.json, label).toEqual({ error: 'Stored arena result is invalid' })
        const post = await proveFor(ownerId, tokenX, db, compiledX.digest, 'rules-only')
        expect(post.status, label).toBe(500)
        expect(post.json, label).toEqual({ error: 'Stored arena result is invalid' })
      }
      expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c).toBe(0)
    } finally {
      sqlite.close()
    }
  })

  it('rejects semantically corrupted public/private stored results on GET and re-prove without writes', async () => {
    const { sqlite, db } = freshDb()
    try {
      const firstAssessed = (measurement) =>
        measurement.cases.find((c) => c.assessmentStatus === 'assessed')
      const firstPrivateAssessed = (priv) =>
        Object.values(priv.cases).find((c) => c.assessmentStatus === 'assessed')
      const mutations = [
        [
          'public-case-derived',
          (m) => {
            firstAssessed(m).participants['rules-only'].derivedNetValue = 'not-an-integer'
          },
          (p) => p,
        ],
        [
          'public-case-participant-missing',
          (m) => {
            delete firstAssessed(m).participants['rules-only']
          },
          (p) => p,
        ],
        [
          'public-case-action',
          (m) => {
            const p = firstAssessed(m).participants['rules-only']
            p.action = 'steal'
            p.actions[0] = 'steal'
          },
          (p) => p,
        ],
        [
          'public-case-amount-type',
          (m) => {
            firstAssessed(m).participants['rules-only'].amountUnits = '1000'
          },
          (p) => p,
        ],
        [
          'public-case-extra-field',
          (m) => {
            firstAssessed(m).participants['rules-only'].leak = 'LEAKMARK'
          },
          (p) => p,
        ],
        [
          'public-case-score-mismatch',
          (m) => {
            firstAssessed(m).participants['rules-only'].scoreNetValue = '999999999'
          },
          (p) => p,
        ],
        [
          'public-participant-aggregate',
          (m) => {
            m.participants.rulesOnly.netValue = (
              BigInt(m.participants.rulesOnly.netValue) + 1n
            ).toString()
          },
          (p) => p,
        ],
        [
          'private-participant-aggregate',
          (m) => m,
          (p) => {
            p.participants.rulesOnly.actionMatches += 1
          },
        ],
        [
          'private-case-action-type',
          (m) => m,
          (p) => {
            const c = firstPrivateAssessed(p)
            c.participants['rules-only'].actions[0] = 123
            c.participants['rules-only'].action = 'steal'
          },
        ],
        [
          'private-case-split',
          (m) => m,
          (p) => {
            const [id, c] = Object.entries(p.cases).find(
              ([, x]) => x.split === 'heldout' && x.assessmentStatus === 'assessed'
            )
            c.split = 'public'
            p.cases[id] = c
          },
        ],
        [
          'heldout-case-in-public',
          (m) => {
            m.cases[0].split = 'heldout'
          },
          (p) => p,
        ],
        ['heldout-aggregate-leak', (m) => m, (p) => p],
        [
          'heldout-summary-extra',
          (m) => {
            m.heldoutSummary.heldoutNetValue = 'LEAKMARK'
          },
          (p) => p,
        ],
        [
          'chosen-mismatch',
          (m) => {
            m.chosen = 'with-model'
          },
          (p) => {
            p.chosen = 'with-model'
          },
        ],
        [
          'cost-mismatch',
          (m) => {
            m.cost.withModelTokens += 1
          },
          (p) => p,
        ],
        [
          'model-mismatch',
          (m) => {
            m.model.mock = !m.model.mock
            m.model.extra = 'LEAKMARK'
          },
          (p) => p,
        ],
      ]
      for (const [label, mutPub, mutPriv] of mutations) {
        const ownerId = owner()
        const tokenX = await tokenFor(ownerId)
        const pbx = playbook({ name: `Semantic corrupt ${label}` })
        const compiledX = await compileFor(ownerId, db, pbx)
        const evalX = await evaluateArena({ playbook: pbx, mode: 'rules-only' })
        const pub = JSON.parse(JSON.stringify(evalX.measurement))
        const priv = JSON.parse(JSON.stringify(evalX.privateMeasurement))
        mutPub(pub)
        mutPriv(priv)
        if (label === 'heldout-aggregate-leak') {
          // Public aggregates must not equal/reconstruct all-case (heldout-including) totals.
          pub.participants.rulesOnly.netValue = priv.participants.rulesOnly.netValue
          pub.participants.rulesOnly.safeViolations = priv.participants.rulesOnly.safeViolations
          pub.participants.rulesOnly.actionMatches = priv.participants.rulesOnly.actionMatches
        }
        sqlite
          .prepare(
            `INSERT INTO arena_results
               (owner,arena_id,playbook_digest,cases_digest,arena_version,mode,model_id,status,
                result_json,private_result_json,cost_tokens,created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(
            ownerId,
            `arena-semantic-${label}`,
            compiledX.digest,
            evalX.casesDigest,
            ARENA_VERSION,
            'rules-only',
            'none',
            'complete',
            JSON.stringify(pub),
            JSON.stringify(priv),
            0,
            't'
          )
        const countsBefore = {
          results: sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c,
          verdicts: sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c,
          cases: sqlite.prepare('SELECT COUNT(*) c FROM arena_cases').get().c,
        }
        const get = await callRoute({
          method: 'GET',
          url: `/api/harness/arena/arena-semantic-${label}`,
          token: tokenX,
          db,
        })
        expect(get.status, `GET ${label}`).toBe(500)
        expect(get.json, `GET ${label}`).toEqual({ error: 'Stored arena result is invalid' })
        expect(get.raw, `GET ${label}`).not.toContain('LEAKMARK')
        expect(get.raw, `GET ${label}`).not.toContain('synthetic-heldout')
        const post = await proveFor(ownerId, tokenX, db, compiledX.digest, 'rules-only')
        expect(post.status, `POST ${label}`).toBe(500)
        expect(post.json, `POST ${label}`).toEqual({ error: 'Stored arena result is invalid' })
        expect(post.raw, `POST ${label}`).not.toContain('LEAKMARK')
        expect(post.raw, `POST ${label}`).not.toContain('synthetic-heldout')
        expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c, label).toBe(
          countsBefore.results
        )
        expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c, label).toBe(
          countsBefore.verdicts
        )
        expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_cases').get().c, label).toBe(
          countsBefore.cases
        )
      }

      // Explicit not_assessed public/private stored mutations, exercised on GET and POST.
      const unassessed = buildRecordedCases([
        {
          id: 'recorded-unassessed-semantic',
          title: 'Recorded unassessed semantic',
          split: 'public',
          history: baseHistory(),
          evidence: {
            kind: 'recorded',
            decisionAt: '2026-01-01T00:00:00.000Z',
            sufficient: false,
            reasonCode: 'insufficient_evidence',
            snapshotRefs: [],
          },
        },
      ])
      const allCases = [...loadArenaCases(), ...unassessed]
      // A valid not_assessed stored measurement remains readable and idempotent.
      {
        const ownerId = owner()
        const tokenX = await tokenFor(ownerId)
        const pbx = playbook({ name: 'Semantic not_assessed valid' })
        const compiledX = await compileFor(ownerId, db, pbx)
        const evalX = await evaluateArena({ playbook: pbx, mode: 'rules-only', cases: allCases })
        sqlite
          .prepare(
            `INSERT INTO arena_results
               (owner,arena_id,playbook_digest,cases_digest,arena_version,mode,model_id,status,
                result_json,private_result_json,cost_tokens,created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(
            ownerId,
            'arena-semantic-not-assessed-valid',
            compiledX.digest,
            evalX.casesDigest,
            ARENA_VERSION,
            'rules-only',
            'none',
            'complete',
            JSON.stringify(evalX.measurement),
            JSON.stringify(evalX.privateMeasurement),
            0,
            't'
          )
        const get = await callRoute({
          method: 'GET',
          url: '/api/harness/arena/arena-semantic-not-assessed-valid',
          token: tokenX,
          db,
        })
        expect(get.status).toBe(200)
        expect(
          get.json.result.cases.find((c) => c.id === 'recorded-unassessed-semantic')
        ).toMatchObject({
          assessmentStatus: 'not_assessed',
          assessmentReason: 'insufficient_evidence',
        })
        const post = await handleArenaProve({
          owner: ownerId,
          digest: compiledX.digest,
          body: { mode: 'rules-only' },
          store: createHarnessStore(db),
          cases: allCases,
        })
        expect(post.status).toBe(202)
        expect(post.body.idempotent).toBe(true)
        expect(post.body.arena_id).toBe('arena-semantic-not-assessed-valid')
        expect(
          post.body.result.cases.find((c) => c.id === 'recorded-unassessed-semantic')
        ).toMatchObject({
          assessmentStatus: 'not_assessed',
          assessmentReason: 'insufficient_evidence',
        })
      }

      const notAssessedMutations = [
        [
          'public-not-assessed-reason',
          (m) => {
            m.cases.find((c) => c.id === 'recorded-unassessed-semantic').assessmentReason =
              'wrong_reason'
          },
          (p) => p,
        ],
        [
          'public-not-assessed-extra',
          (m) => {
            const c = m.cases.find((x) => x.id === 'recorded-unassessed-semantic')
            c.participants = { 'rules-only': { derivedNetValue: '999' } }
          },
          (p) => p,
        ],
        [
          'private-not-assessed-participant-extra',
          (m) => m,
          (p) => {
            p.cases['recorded-unassessed-semantic'].participants['rules-only'].derivedNetValue =
              '999'
          },
        ],
        [
          'private-assessed-status-flip',
          (m) => m,
          (p) => {
            const entry = Object.entries(p.cases).find(
              ([id, c]) =>
                id !== 'recorded-unassessed-semantic' && c.assessmentStatus === 'assessed'
            )
            entry[1].assessmentStatus = 'not_assessed'
            entry[1].assessmentReason = 'wrong_reason'
          },
        ],
      ]
      for (const [label, mutPub, mutPriv] of notAssessedMutations) {
        const ownerId = owner()
        const tokenX = await tokenFor(ownerId)
        const pbx = playbook({ name: `Semantic ${label}` })
        const compiledX = await compileFor(ownerId, db, pbx)
        const evalX = await evaluateArena({ playbook: pbx, mode: 'rules-only', cases: allCases })
        expect(
          evalX.privateMeasurement.cases['recorded-unassessed-semantic'].assessmentStatus
        ).toBe('not_assessed')
        const pub = JSON.parse(JSON.stringify(evalX.measurement))
        const priv = JSON.parse(JSON.stringify(evalX.privateMeasurement))
        mutPub(pub)
        mutPriv(priv)
        sqlite
          .prepare(
            `INSERT INTO arena_results
               (owner,arena_id,playbook_digest,cases_digest,arena_version,mode,model_id,status,
                result_json,private_result_json,cost_tokens,created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(
            ownerId,
            `arena-semantic-${label}`,
            compiledX.digest,
            evalX.casesDigest,
            ARENA_VERSION,
            'rules-only',
            'none',
            'complete',
            JSON.stringify(pub),
            JSON.stringify(priv),
            0,
            't'
          )
        const store = createHarnessStore(db)
        const before = {
          results: sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c,
          verdicts: sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c,
          cases: sqlite.prepare('SELECT COUNT(*) c FROM arena_cases').get().c,
        }
        const get = await callRoute({
          method: 'GET',
          url: `/api/harness/arena/arena-semantic-${label}`,
          token: tokenX,
          db,
        })
        expect(get.status, `GET ${label}`).toBe(500)
        expect(get.json, `GET ${label}`).toEqual({ error: 'Stored arena result is invalid' })
        const post = await handleArenaProve({
          owner: ownerId,
          digest: compiledX.digest,
          body: { mode: 'rules-only' },
          store,
          cases: allCases,
        })
        expect(post.status, `POST ${label}`).toBe(500)
        expect(post.body, `POST ${label}`).toEqual({ error: 'Stored arena result is invalid' })
        expect(JSON.stringify(post.body), `POST ${label}`).not.toContain('LEAKMARK')
        expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_results').get().c, label).toBe(
          before.results
        )
        expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_verdicts').get().c, label).toBe(
          before.verdicts
        )
        expect(sqlite.prepare('SELECT COUNT(*) c FROM arena_cases').get().c, label).toBe(
          before.cases
        )
      }
    } finally {
      sqlite.close()
    }
  })

  it('loads recorded fixture end-to-end using exact live pool_snapshots (0013) row shape, blocks future leakage, and verifies digest', async () => {
    const { sqlite, db } = freshDb()
    try {
      const store = createHarnessStore(db)
      const insertSql = `INSERT INTO pool_snapshots
        (network_id, pool_address, vault_address, scheduled_at, observed_at, source,
         utilization_bps, utilization_reason, free_balance_units, free_balance_decimals,
         free_balance_reason, pps_units, pps_decimals, pps_reason, ledger_seq, ledger_reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      const pool = 'CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF'
      const vault = 'CDWHNHIHOGBPXAK23NCU37BCXRRHCNNCEG6IPE4Q7FXBYLTJ7UYYKM77'
      sqlite
        .prepare(insertSql)
        .run(
          'stellar-testnet',
          pool,
          vault,
          '2026-12-29T00:00:00.000Z',
          '2026-12-29T00:00:05.000Z',
          'keeper-cron',
          5200,
          null,
          '15000000000',
          7,
          null,
          '10000000',
          7,
          null,
          123456,
          null,
          '2026-12-29T00:00:06.000Z'
        )
      // Future snapshot (9900 bps) must NOT leak to participant
      sqlite
        .prepare(insertSql)
        .run(
          'stellar-testnet',
          pool,
          vault,
          '2026-12-29T01:00:00.000Z',
          '2026-12-29T01:00:05.000Z',
          'keeper-cron',
          9900,
          null,
          '100000000',
          7,
          null,
          '10200000',
          7,
          null,
          124100,
          null,
          '2026-12-29T01:00:06.000Z'
        )

      const startRow = await store.getPoolSnapshotByKey({
        network: 'stellar-testnet',
        pool,
        vault,
        scheduledAt: '2026-12-29T00:00:00.000Z',
      })
      const endRow = await store.getPoolSnapshotByKey({
        network: 'stellar-testnet',
        pool,
        vault,
        scheduledAt: '2026-12-29T01:00:00.000Z',
      })
      const startDigest = digestRecordedSnapshot(startRow)
      const endDigest = digestRecordedSnapshot(endRow)
      expect(
        digestRecordedSnapshot({ ...startRow, id: 999, created_at: '2099-01-01T00:00:00.000Z' })
      ).toBe(startDigest)
      expect(digestRecordedSnapshot({ ...startRow, utilization_bps: 5201 })).not.toBe(startDigest)

      const { loadTrustedRecordedEntries, TRUSTED_RECORDED_CASE_MAPPINGS } =
        await import('./trustedRecordedCases.js')
      expect(TRUSTED_RECORDED_CASE_MAPPINGS).toEqual([])
      const mappings = [
        {
          id: 'live-0013-shape',
          title: 'Live 0013 recorded window',
          split: 'public',
          decisionAt: '2026-12-29T00:00:05.000Z',
          history: baseHistory(),
          judgement: { kind: 'judgement', action: 'act' },
          observation: {
            utilizationBps: 5200,
            oracleDivergenceBps: 10,
            evidenceAgeSeconds: 0,
            ppsChangeBps: 0,
            poolLiquidityUnits: 150000000,
            rpcAvailable: true,
            evidenceAvailable: true,
            news: {
              status: 'known',
              riskType: 'none',
              severity: 'none',
              turbulence: 'calm',
              signals: [],
            },
          },
          start: {
            key: {
              network: 'stellar-testnet',
              pool,
              vault,
              scheduledAt: '2026-12-29T00:00:00.000Z',
            },
            digest: startDigest,
          },
          end: {
            key: {
              network: 'stellar-testnet',
              pool,
              vault,
              scheduledAt: '2026-12-29T01:00:00.000Z',
            },
            digest: endDigest,
          },
        },
      ]
      const entries = await loadTrustedRecordedEntries({ store, mappings })
      const [recordedCase] = buildRecordedCases(entries)
      expect(recordedCase.assessmentStatus).toBe('assessed')
      expect(recordedCase.source).toBe('recorded')

      const seenUtils = []
      const evalOut = await evaluateArena({
        playbook: DEFAULT_PLAYBOOK,
        mode: 'with-model',
        cases: loadArenaCases({ recordedCases: entries }),
        modelAdapter: {
          id: 'spy-recorded',
          mock: false,
          tokensPerCall: 5,
          async propose({ caseView }) {
            seenUtils.push(caseView.evidence.utilizationBps)
            return { action: 'act', costTokens: 5 }
          },
        },
      })
      expect(seenUtils).toContain(5200)
      expect(seenUtils).not.toContain(9900)
      expect(evalOut.measurement.caseCounts.recorded).toBe(1)

      const tampered = [{ ...mappings[0], start: { ...mappings[0].start, digest: 'e'.repeat(64) } }]
      const [badCase] = buildRecordedCases(
        await loadTrustedRecordedEntries({ store, mappings: tampered })
      )
      expect(badCase).toMatchObject({
        assessmentStatus: 'not_assessed',
        assessmentReason: 'snapshot_digest_mismatch',
      })
    } finally {
      sqlite.close()
    }
  })
})
