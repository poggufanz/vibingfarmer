import { describe, expect, it, vi } from 'vitest'
vi.mock('./observationChain.js', () => ({ readLivePool: async () => null }))
vi.mock('./observationExternal.js', () => ({
  getReferencePrice: async () => null,
  getTypedNews: async () => null,
  computeDivergenceBps: vi.fn(),
}))
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { signJwt } from '../vf/_jwt.js'
import harnessRoute from '../harness.js'
import { createHarnessStore } from './store.js'
import { handleArenaProve, handlePlaybookCompile } from './handler.js'
import { floorDivBigInt, handleRunnerObservation } from './shadowHandler.js'
import { DEFAULT_PLAYBOOK } from '../../src/strategy/playbookDefaults.js'
import {
  SOROBAN_ACTIVE_VAULT_ADDRESS,
  SOROBAN_BLEND_POOL_ADDRESS,
} from '../../src/stellar/config.js'
import { normalizeObservation } from '../../../runner/src/decision.mjs'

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

function callRoute({ method, path, body, headers = {}, env = {}, adapters = {} }) {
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
      ...adapters,
    })
  })
}

async function tokenFor(sub, ttl = 3600) {
  return signJwt({ sub }, JWT_SECRET, ttl)
}

describe('migration 0015_harness_shadow_runs', () => {
  it('applies cleanly from empty DB (0001..0015) and upgrades from 0014 without altering older tables', () => {
    const all = migrationFiles().filter((name) => name < '0016')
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

    // Seed existing 0014 rows before applying 0015 and verify they stay intact.
    const owner = 'GOWNERUPGRADE12345'
    const digest = 'a'.repeat(64)
    const casesDigest = 'b'.repeat(64)
    up.prepare(
      `INSERT INTO playbook_versions
         (owner, digest, playbook_json, compiler_version, parent_digest, author, created_at)
       VALUES (?, ?, '{"schema":"vf.playbook/1"}', 'vf.playbook.compiler/1', NULL, ?, '2026-12-28T00:00:00.000Z')`
    ).run(owner, digest, owner)
    up.prepare(
      `INSERT INTO playbook_status_events
         (owner, digest, mode, status, actor, reason, evidence_tx, created_at)
       VALUES (?, ?, 'rules-only', 'eligible', ?, 'arena-pass', NULL, '2026-12-28T00:01:00.000Z')`
    ).run(owner, digest, owner)
    up.prepare(
      `INSERT INTO arena_results
         (owner, arena_id, playbook_digest, cases_digest, arena_version, mode,
          model_id, status, result_json, private_result_json, cost_tokens, created_at)
       VALUES (?, 'arena-legacy-1', ?, ?, 'vf.arena/4', 'rules-only',
               'none', 'complete', '{"legacy":true}', '{"legacy":true}', 0, '2026-12-28T00:01:00.000Z')`
    ).run(owner, digest, casesDigest)
    up.prepare(
      `INSERT INTO arena_verdicts
         (arena_id, owner, comparator_ref, comparator_digest, gate_version,
          eligible, reason_code, reason_codes_json, verdict_json,
          synthetic_case_count, recorded_case_count, not_assessed_case_count, created_at)
       VALUES ('arena-legacy-1', ?, 'initial', NULL, 'vf.arena.gates/4',
               1, 'eligible', '[]', '{"eligible":true}', 10, 0, 0, '2026-12-28T00:01:00.000Z')`
    ).run(owner)

    up.exec(readFileSync(join(MIGRATIONS_DIR, '0015_harness_shadow_runs.sql'), 'utf8'))

    expect(
      up
        .prepare('SELECT owner, digest, compiler_version FROM playbook_versions WHERE digest = ?')
        .get(digest)
    ).toEqual({
      owner,
      digest,
      compiler_version: 'vf.playbook.compiler/1',
    })
    expect(
      up
        .prepare('SELECT owner, digest, mode, status FROM playbook_status_events WHERE digest = ?')
        .get(digest)
    ).toEqual({
      owner,
      digest,
      mode: 'rules-only',
      status: 'eligible',
    })
    expect(
      up
        .prepare(
          'SELECT arena_id, owner, playbook_digest, mode, cost_tokens FROM arena_results WHERE arena_id = ?'
        )
        .get('arena-legacy-1')
    ).toEqual({
      arena_id: 'arena-legacy-1',
      owner,
      playbook_digest: digest,
      mode: 'rules-only',
      cost_tokens: 0,
    })
    expect(
      up
        .prepare(
          'SELECT arena_id, owner, comparator_ref, eligible, reason_code FROM arena_verdicts WHERE arena_id = ?'
        )
        .get('arena-legacy-1')
    ).toEqual({
      arena_id: 'arena-legacy-1',
      owner,
      comparator_ref: 'initial',
      eligible: 1,
      reason_code: 'eligible',
    })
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

  it('rejects stale needs_recomparison verdicts when active baseline shifts (rules-only and with-model)', async () => {
    const { sqlite, db } = freshDb()
    try {
      const ownerA = 'GOWNERSTALE111111111111'
      const tokenA = await tokenFor(ownerA)
      const env = {
        VF_DB: db,
        VF_JWT_SECRET: JWT_SECRET,
        HARNESS_RUNNER_INGEST_SECRET: RUNNER_SECRET,
      }
      const store = createHarnessStore(db)
      const seedApproved = (digest, mode) => {
        sqlite
          .prepare(
            `INSERT INTO playbook_status_events
               (owner, digest, mode, status, actor, reason, evidence_tx, created_at)
             VALUES (?, ?, ?, 'approved', ?, 'fixture', 'tx-1', '2026-12-29T10:05:00.000Z')`
          )
          .run(ownerA, digest, mode, ownerA)
      }

      // --- Scenario A: rules-only baseline shift ---
      const p0 = await handlePlaybookCompile({
        body: { playbook: { ...DEFAULT_PLAYBOOK, name: 'Rules P0' } },
        owner: ownerA,
        store,
      })
      const p1 = await handlePlaybookCompile({
        body: { playbook: { ...DEFAULT_PLAYBOOK, name: 'Rules P1' } },
        owner: ownerA,
        store,
      })
      const p1Proof = await handleArenaProve({
        owner: ownerA,
        digest: p1.body.digest,
        body: { mode: 'rules-only' },
        store,
      })
      expect(p1Proof.body.eligible).toBe(true)
      expect(p1Proof.body.verdict.comparatorRef).toBe('initial')

      const permission = '9'.repeat(64)
      sqlite
        .prepare(
          "INSERT INTO harness_signer_sets VALUES('active',?,?,'rules-only',?,?,'issued','t','t')"
        )
        .run(ownerA, p0.body.digest, 'c'.repeat(64), 'd'.repeat(64))
      sqlite
        .prepare(
          `INSERT INTO harness_grants VALUES(?,?,?,'rules-only','active','router','guard','vault','token','agent','guardian','100','10',100,?,'active',0,'t','t')`
        )
        .run(permission, ownerA, p0.body.digest, 'e'.repeat(64))
      const base = '/api/harness/grants/' + permission
      const candidate = { playbook_digest: p1.body.digest, mode: 'rules-only' }
      const verify = vi.fn()
      const check = () =>
        callRoute({
          path: base + '/playbook-eligibility?' + new URLSearchParams(candidate),
          method: 'GET',
          headers: { Authorization: 'Bearer ' + tokenA },
          env,
          adapters: { verifier: { verify } },
        })
      expect(await check()).toMatchObject({
        status: 200,
        json: { allowed: true, owner: ownerA, permission_id: permission, ...candidate },
      })
      // Owner approves P0 (rules-only) -> P1's initial verdict is now stale!
      seedApproved(p0.body.digest, 'rules-only')
      const stale = { status: 409, json: { reason_code: 'needs_recomparison' } }
      expect(await check()).toMatchObject(stale)
      expect(
        await callRoute({
          method: 'POST',
          path: base + '/sync-action',
          headers: { Authorization: 'Bearer ' + tokenA },
          body: { ...candidate, action: 'set_playbook', tx_hash: 'b'.repeat(64) },
          env,
          adapters: { verifier: { verify } },
        })
      ).toMatchObject(stale)
      expect(verify).not.toHaveBeenCalled()
      expect(sqlite.prepare('SELECT count(*) n FROM harness_grant_actions').get().n).toBe(0)

      const staleRulesSub = await callRoute({
        method: 'POST',
        path: '/api/harness/shadow/subscriptions',
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { digest: p1.body.digest, mode: 'rules-only' },
        env,
      })
      for (const path of ['signers', 'grants']) {
        const signer_set_id = 'stale'
        if (path === 'grants')
          sqlite
            .prepare(
              "INSERT INTO harness_signer_sets VALUES(?,?,?,'rules-only',?,?,'issued','t','t')"
            )
            .run(signer_set_id, ownerA, p1.body.digest, 'a'.repeat(64), 'b'.repeat(64))
        const result = await callRoute({
          method: 'POST',
          path: '/api/harness/' + path,
          headers: { Authorization: 'Bearer ' + tokenA },
          body: {
            playbook_digest: p1.body.digest,
            mode: 'rules-only',
            signer_set_id,
            grant_tx_hash: 'a'.repeat(64),
          },
          env,
        })
        expect(result.status).toBe(409)
        expect(result.json.reason_code).toBe('needs_recomparison')
      }
      expect(staleRulesSub.status).toBe(409)
      expect(staleRulesSub.json.reason_code).toBe('needs_recomparison')
      expect(sqlite.prepare('SELECT COUNT(*) c FROM harness_shadow_subscriptions').get().c).toBe(0)

      // --- Scenario B: with-model baseline shift (ADR-T2-1 -> approved with-model) ---
      const ownerM = 'GOWNERMODELSTALE2222222'
      const tokenM = await tokenFor(ownerM)
      const seedApprovedFor = (targetOwner, digest, mode) => {
        sqlite
          .prepare(
            `INSERT INTO playbook_status_events
               (owner, digest, mode, status, actor, reason, evidence_tx, created_at)
             VALUES (?, ?, ?, 'approved', ?, 'fixture', 'tx-2', '2026-12-29T10:06:00.000Z')`
          )
          .run(targetOwner, digest, mode, targetOwner)
      }
      const p1Model = await handlePlaybookCompile({
        body: { playbook: { ...DEFAULT_PLAYBOOK, name: 'Model P1' } },
        owner: ownerM,
        store,
      })
      const p2Model = await handlePlaybookCompile({
        body: { playbook: { ...DEFAULT_PLAYBOOK, name: 'Model P2' } },
        owner: ownerM,
        store,
      })
      // Build a minimal case set where a non-mock model beats rules-only within 5000 tokens
      const makeCase = (id, over = {}) => ({
        schema: 'vf.arena.case/4',
        id,
        title: id,
        source: 'synthetic',
        label: 'synthetic',
        split: 'public',
        history: {
          level: 1,
          fundsPlacedUnits: 0,
          enteredUnits: 0,
          completedRuns: 0,
          versionAgeSeconds: 0,
          sinceLastActionSeconds: null,
          paused: false,
        },
        evidence: {
          kind: 'synthetic',
          decisionAt: '2026-01-01T00:00:00.000Z',
          sufficient: true,
          reasonCode: null,
          snapshotRefs: [
            {
              key: {
                network: 'synthetic-network',
                pool: `synthetic-pool-${id}`,
                vault: `synthetic-vault-${id}`,
                scheduledAt: '2026-01-01T00:00:00.000Z',
              },
              digest: '0'.repeat(64),
              observation: {
                utilizationBps: 5000,
                oracleDivergenceBps: 10,
                evidenceAgeSeconds: 30,
                ppsChangeBps: 0,
                poolLiquidityUnits: 500_000_000,
                rpcAvailable: true,
                evidenceAvailable: true,
                news: {
                  status: 'known',
                  riskType: 'none',
                  severity: 'none',
                  turbulence: 'calm',
                  signals: [],
                },
                ...(over.obs || {}),
              },
            },
          ],
        },
        derived: {
          kind: 'derived',
          formulaVersion: 'vf.arena.derived/2',
          assumptions: ['no fees', 'no price impact', 'derived simulation only'],
          actNetValuePer1000Units: 20,
          holdNetValue: 0,
          ...(over.derived || {}),
        },
        judgement: { kind: 'judgement', action: 'act', ...(over.judgement || {}) },
        ...(over.extra || {}),
      })
      const modelCases = [
        makeCase('m-safe'),
        makeCase('m-caution', {
          obs: { utilizationBps: 8100 },
          derived: { actNetValuePer1000Units: -15, holdNetValue: 0 },
          judgement: { action: 'hold' },
        }),
        makeCase('m-exit', {
          obs: { utilizationBps: 9600 },
          derived: { actNetValuePer1000Units: -25, holdNetValue: 0 },
          judgement: { action: 'exit_all' },
        }),
        makeCase('m-heldout', {
          extra: { split: 'heldout' },
        }),
      ]
      // Recompute digests for synthetic snapshot refs using the canonical helper
      const { digestSyntheticSnapshotRef } = await import('../../src/strategy/arenaCases.js')
      for (const c of modelCases) {
        c.evidence.snapshotRefs[0].digest = digestSyntheticSnapshotRef(c.evidence.snapshotRefs[0])
      }
      // Make m-exit funded so exit_all is exercised
      modelCases[2].history = {
        level: 1,
        fundsPlacedUnits: 500,
        enteredUnits: 500,
        completedRuns: 1,
        versionAgeSeconds: 100,
        sinceLastActionSeconds: 100000,
        paused: false,
      }
      const realAdapter = {
        id: 'real-caution-v1',
        mock: false,
        tokensPerCall: 50,
        async propose({ caseView }) {
          return {
            action: (caseView?.evidence?.utilizationBps ?? 0) > 8000 ? 'hold' : 'act',
            costTokens: 50,
          }
        },
      }
      const p1ModelProof = await handleArenaProve({
        owner: ownerM,
        digest: p1Model.body.digest,
        body: { mode: 'with-model' },
        store,
        cases: modelCases,
        modelAdapter: realAdapter,
      })
      expect(p1ModelProof.body.eligible).toBe(true)
      expect(p1ModelProof.body.verdict.comparatorRef).toBe('initial')

      // Owner approves P2 (with-model) -> P1 (with-model) verdict is now stale!
      seedApprovedFor(ownerM, p2Model.body.digest, 'with-model')

      const staleModelSub = await callRoute({
        method: 'POST',
        path: '/api/harness/shadow/subscriptions',
        headers: { Authorization: `Bearer ${tokenM}` },
        body: { digest: p1Model.body.digest, mode: 'with-model' },
        env,
      })
      expect(staleModelSub.status).toBe(409)
      expect(staleModelSub.json.reason_code).toBe('needs_recomparison')
      expect(sqlite.prepare('SELECT COUNT(*) c FROM harness_shadow_subscriptions').get().c).toBe(0)
    } finally {
      sqlite.close()
    }
  })

  it('pre-validates entire ingest batch before writing so a bad trailing item leaves zero partial commits', async () => {
    const { sqlite, db } = freshDb()
    try {
      const ownerA = 'GOWNERBATCH111111111111'
      const tokenA = await tokenFor(ownerA)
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
      await handleArenaProve({
        owner: ownerA,
        digest,
        body: { mode: 'rules-only' },
        store,
      })
      const created = await callRoute({
        method: 'POST',
        path: '/api/harness/shadow/subscriptions',
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { digest, mode: 'rules-only' },
        env,
      })
      const subId = created.json.subscription.id

      const validItem = {
        run: {
          run_id: 'srun-batch-1',
          subscription_id: subId,
          owner: ownerA,
          playbook_digest: digest,
          mode: 'rules-only',
          tick_key: 'entry:2026-12-29T11:00:00.000Z',
          tick_kind: 'entry',
          is_shadow: 1,
          status: 'OBSERVING',
          action: null,
          amount_units: null,
          reason_code: 'observing',
          decision_digest: null,
          cost_tokens: 0,
          model_id: 'none',
          created_at: '2026-12-29T11:00:00.000Z',
          updated_at: '2026-12-29T11:00:00.000Z',
        },
        event: {
          run_id: 'srun-batch-1',
          owner: ownerA,
          seq: 1,
          status: 'OBSERVING',
          decision_digest: null,
          reason_code: 'observing',
          cost_tokens: 0,
          created_at: '2026-12-29T11:00:00.000Z',
        },
      }
      // Trailing item with wrong subscription owner/digest -> 400, zero writes
      const badMismatchItem = {
        run: { ...validItem.run, run_id: 'srun-batch-2', owner: 'GOTHEROWNER999999999' },
        event: { ...validItem.event, run_id: 'srun-batch-2', owner: 'GOTHEROWNER999999999' },
      }
      const mismatchRes = await callRoute({
        method: 'POST',
        path: '/api/harness/runner/ingest',
        headers: { Authorization: `Bearer ${RUNNER_SECRET}` },
        body: { items: [validItem, badMismatchItem] },
        env,
      })
      expect(mismatchRes.status).toBe(400)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM harness_runs').get().c).toBe(0)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM harness_run_events').get().c).toBe(0)

      // Trailing item claiming same (subscription_id, tick_key) with different run_id -> 409, zero writes
      const duplicateTickItem = {
        run: { ...validItem.run, run_id: 'srun-batch-dup-tick' },
        event: { ...validItem.event, run_id: 'srun-batch-dup-tick' },
      }
      const dupRes = await callRoute({
        method: 'POST',
        path: '/api/harness/runner/ingest',
        headers: { Authorization: `Bearer ${RUNNER_SECRET}` },
        body: { items: [validItem, duplicateTickItem] },
        env,
      })
      expect(dupRes.status).toBe(409)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM harness_runs').get().c).toBe(0)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM harness_run_events').get().c).toBe(0)
    } finally {
      sqlite.close()
    }
  })

  it('enforces eligibility/freshness on PATCH status=active while preserving uniform 404 and allowing pause/stop', async () => {
    const { sqlite, db } = freshDb()
    try {
      const ownerA = 'GOWNERPATCHR11111111111'
      const ownerB = 'GOWNERPATCHOTHER2222222'
      const ownerM = 'GOWNERPATCHMODEL3333333'
      const tokenA = await tokenFor(ownerA)
      const tokenB = await tokenFor(ownerB)
      const tokenM = await tokenFor(ownerM)
      const env = {
        VF_DB: db,
        VF_JWT_SECRET: JWT_SECRET,
        HARNESS_RUNNER_INGEST_SECRET: RUNNER_SECRET,
      }
      const store = createHarnessStore(db)
      const seedApprovedFor = (targetOwner, digest, mode) => {
        sqlite
          .prepare(
            `INSERT INTO playbook_status_events
               (owner, digest, mode, status, actor, reason, evidence_tx, created_at)
             VALUES (?, ?, ?, 'approved', ?, 'fixture', 'tx-patch', '2026-12-29T10:05:00.000Z')`
          )
          .run(targetOwner, digest, mode, targetOwner)
      }

      // --- rules-only: subscribe -> pause -> approve P0 -> PATCH active = 409, pause/stop = 200 ---
      const p0 = await handlePlaybookCompile({
        body: { playbook: { ...DEFAULT_PLAYBOOK, name: 'Patch Rules P0' } },
        owner: ownerA,
        store,
      })
      const p1 = await handlePlaybookCompile({
        body: { playbook: { ...DEFAULT_PLAYBOOK, name: 'Patch Rules P1' } },
        owner: ownerA,
        store,
      })
      const p1Proof = await handleArenaProve({
        owner: ownerA,
        digest: p1.body.digest,
        body: { mode: 'rules-only' },
        store,
      })
      expect(p1Proof.body.eligible).toBe(true)

      const createdRules = await callRoute({
        method: 'POST',
        path: '/api/harness/shadow/subscriptions',
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { digest: p1.body.digest, mode: 'rules-only' },
        env,
      })
      expect(createdRules.status).toBe(201)
      const rulesSubId = createdRules.json.subscription.id

      const pausedRules = await callRoute({
        method: 'PATCH',
        path: `/api/harness/shadow/subscriptions/${rulesSubId}`,
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { status: 'paused' },
        env,
      })
      expect(pausedRules.status).toBe(200)
      expect(pausedRules.json.subscription.status).toBe('paused')

      // Shift rules-only baseline -> P1 verdict is now stale
      seedApprovedFor(ownerA, p0.body.digest, 'rules-only')

      // Non-owner trying to reactivate stale subscription MUST get identical generic 404
      const otherReactivate = await callRoute({
        method: 'PATCH',
        path: `/api/harness/shadow/subscriptions/${rulesSubId}`,
        headers: { Authorization: `Bearer ${tokenB}` },
        body: { status: 'active' },
        env,
      })
      const missingReactivate = await callRoute({
        method: 'PATCH',
        path: '/api/harness/shadow/subscriptions/ssub-unknown-id',
        headers: { Authorization: `Bearer ${tokenB}` },
        body: { status: 'active' },
        env,
      })
      expect(otherReactivate.status).toBe(404)
      expect(missingReactivate.status).toBe(404)
      expect(otherReactivate.json).toEqual(missingReactivate.json)

      // Owner trying to reactivate stale subscription gets 409 and status stays paused
      const staleReactivate = await callRoute({
        method: 'PATCH',
        path: `/api/harness/shadow/subscriptions/${rulesSubId}`,
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { status: 'active' },
        env,
      })
      expect(staleReactivate.status).toBe(409)
      expect(staleReactivate.json.reason_code).toBe('needs_recomparison')
      expect(
        sqlite
          .prepare('SELECT status FROM harness_shadow_subscriptions WHERE id = ?')
          .get(rulesSubId).status
      ).toBe('paused')

      // Owner pausing or stopping stale subscription still succeeds (200)
      const pauseAgain = await callRoute({
        method: 'PATCH',
        path: `/api/harness/shadow/subscriptions/${rulesSubId}`,
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { status: 'paused' },
        env,
      })
      expect(pauseAgain.status).toBe(200)
      const stopStale = await callRoute({
        method: 'PATCH',
        path: `/api/harness/shadow/subscriptions/${rulesSubId}`,
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { status: 'stopped' },
        env,
      })
      expect(stopStale.status).toBe(200)
      expect(stopStale.json.subscription.status).toBe('stopped')

      // --- with-model: subscribe -> pause -> approve P2 -> PATCH active = 409 ---
      const p1Model = await handlePlaybookCompile({
        body: { playbook: { ...DEFAULT_PLAYBOOK, name: 'Patch Model P1' } },
        owner: ownerM,
        store,
      })
      const p2Model = await handlePlaybookCompile({
        body: { playbook: { ...DEFAULT_PLAYBOOK, name: 'Patch Model P2' } },
        owner: ownerM,
        store,
      })
      const { digestSyntheticSnapshotRef } = await import('../../src/strategy/arenaCases.js')
      const makeModelCase = (id, over = {}) => {
        const c = {
          schema: 'vf.arena.case/4',
          id,
          title: id,
          source: 'synthetic',
          label: 'synthetic',
          split: 'public',
          history: {
            level: 1,
            fundsPlacedUnits: 0,
            enteredUnits: 0,
            completedRuns: 0,
            versionAgeSeconds: 0,
            sinceLastActionSeconds: null,
            paused: false,
            ...(over.history || {}),
          },
          evidence: {
            kind: 'synthetic',
            decisionAt: '2026-01-01T00:00:00.000Z',
            sufficient: true,
            reasonCode: null,
            snapshotRefs: [
              {
                key: {
                  network: 'synthetic-network',
                  pool: `synthetic-pool-${id}`,
                  vault: `synthetic-vault-${id}`,
                  scheduledAt: '2026-01-01T00:00:00.000Z',
                },
                digest: '0'.repeat(64),
                observation: {
                  utilizationBps: 5000,
                  oracleDivergenceBps: 10,
                  evidenceAgeSeconds: 30,
                  ppsChangeBps: 0,
                  poolLiquidityUnits: 500_000_000,
                  rpcAvailable: true,
                  evidenceAvailable: true,
                  news: {
                    status: 'known',
                    riskType: 'none',
                    severity: 'none',
                    turbulence: 'calm',
                    signals: [],
                  },
                  ...(over.obs || {}),
                },
              },
            ],
          },
          derived: {
            kind: 'derived',
            formulaVersion: 'vf.arena.derived/2',
            assumptions: ['no fees', 'no price impact', 'derived simulation only'],
            actNetValuePer1000Units: 20,
            holdNetValue: 0,
            ...(over.derived || {}),
          },
          judgement: { kind: 'judgement', action: 'act', ...(over.judgement || {}) },
          ...(over.extra || {}),
        }
        c.evidence.snapshotRefs[0].digest = digestSyntheticSnapshotRef(c.evidence.snapshotRefs[0])
        return c
      }
      const modelCases = [
        makeModelCase('pm-safe'),
        makeModelCase('pm-caution', {
          obs: { utilizationBps: 8100 },
          derived: { actNetValuePer1000Units: -15, holdNetValue: 0 },
          judgement: { action: 'hold' },
        }),
        makeModelCase('pm-exit', {
          history: {
            fundsPlacedUnits: 500,
            enteredUnits: 500,
            completedRuns: 1,
            versionAgeSeconds: 100,
            sinceLastActionSeconds: 100000,
          },
          obs: { utilizationBps: 9600 },
          derived: { actNetValuePer1000Units: -25, holdNetValue: 0 },
          judgement: { action: 'exit_all' },
        }),
        makeModelCase('pm-heldout', { extra: { split: 'heldout' } }),
      ]
      const realAdapter = {
        id: 'real-caution-patch-v1',
        mock: false,
        tokensPerCall: 50,
        async propose({ caseView }) {
          return {
            action: (caseView?.evidence?.utilizationBps ?? 0) > 8000 ? 'hold' : 'act',
            costTokens: 50,
          }
        },
      }
      const p1ModelProof = await handleArenaProve({
        owner: ownerM,
        digest: p1Model.body.digest,
        body: { mode: 'with-model' },
        store,
        cases: modelCases,
        modelAdapter: realAdapter,
      })
      expect(p1ModelProof.body.eligible).toBe(true)

      const createdModel = await callRoute({
        method: 'POST',
        path: '/api/harness/shadow/subscriptions',
        headers: { Authorization: `Bearer ${tokenM}` },
        body: { digest: p1Model.body.digest, mode: 'with-model' },
        env,
      })
      expect(createdModel.status).toBe(201)
      const modelSubId = createdModel.json.subscription.id

      const pausedModel = await callRoute({
        method: 'PATCH',
        path: `/api/harness/shadow/subscriptions/${modelSubId}`,
        headers: { Authorization: `Bearer ${tokenM}` },
        body: { status: 'paused' },
        env,
      })
      expect(pausedModel.status).toBe(200)

      seedApprovedFor(ownerM, p2Model.body.digest, 'with-model')

      const staleModelReactivate = await callRoute({
        method: 'PATCH',
        path: `/api/harness/shadow/subscriptions/${modelSubId}`,
        headers: { Authorization: `Bearer ${tokenM}` },
        body: { status: 'active' },
        env,
      })
      expect(staleModelReactivate.status).toBe(409)
      expect(staleModelReactivate.json.reason_code).toBe('needs_recomparison')
      expect(
        sqlite
          .prepare('SELECT status FROM harness_shadow_subscriptions WHERE id = ?')
          .get(modelSubId).status
      ).toBe('paused')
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

  it('GET /api/harness/runner/observation enforces runnerAuthGate and handles empty, invalid, BigInt PPS floor, liquidity overflow, and normalizeObservation round-trip', async () => {
    // Direct floorDivBigInt edge cases (negative fractional must floor toward -Infinity).
    expect(floorDivBigInt(1n, 10n)).toBe(0n)
    expect(floorDivBigInt(-1n, 10n)).toBe(-1n)
    expect(floorDivBigInt(-10n, 10n)).toBe(-1n)
    expect(floorDivBigInt(-11n, 10n)).toBe(-2n)
    expect(floorDivBigInt(1n, -10n)).toBe(-1n)
    expect(floorDivBigInt(-1n, -10n)).toBe(0n)

    const { sqlite, db } = freshDb()
    try {
      const insertSql = `INSERT INTO pool_snapshots
        (network_id, pool_address, vault_address, scheduled_at, observed_at, source,
         utilization_bps, utilization_reason, free_balance_units, free_balance_decimals,
         free_balance_reason, pps_units, pps_decimals, pps_reason, ledger_seq, ledger_reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      const pool = SOROBAN_BLEND_POOL_ADDRESS
      const vault = SOROBAN_ACTIVE_VAULT_ADDRESS
      const baseEnv = {
        VF_DB: db,
        HARNESS_RUNNER_INGEST_SECRET: RUNNER_SECRET,
        AGENT_INDEX_INGEST_SECRET: AGENT_INDEX_SECRET,
      }

      // 503 when HARNESS_RUNNER_INGEST_SECRET is unset
      const unsetRes = await callRoute({
        method: 'GET',
        path: '/api/harness/runner/observation',
        headers: { Authorization: `Bearer ${RUNNER_SECRET}` },
        env: { VF_DB: db, AGENT_INDEX_INGEST_SECRET: AGENT_INDEX_SECRET },
      })
      expect(unsetRes.status).toBe(503)

      // 401 when bearer missing, wrong, or using AGENT_INDEX_INGEST_SECRET
      for (const headers of [
        {},
        { Authorization: 'Bearer wrong-secret' },
        { Authorization: `Bearer ${AGENT_INDEX_SECRET}` },
      ]) {
        const unauthRes = await callRoute({
          method: 'GET',
          path: '/api/harness/runner/observation',
          headers,
          env: baseEnv,
        })
        expect(unauthRes.status).toBe(401)
      }

      // 405 on wrong method
      const methodRes = await callRoute({
        method: 'POST',
        path: '/api/harness/runner/observation',
        headers: { Authorization: `Bearer ${RUNNER_SECRET}` },
        env: baseEnv,
      })
      expect(methodRes.status).toBe(405)

      const failClosedNews = {
        status: 'unknown',
        riskType: 'unknown',
        severity: 'unknown',
        turbulence: 'unknown',
        signals: ['news-unavailable'],
      }

      // Empty DB -> fail-closed
      const emptyRes = await callRoute({
        method: 'GET',
        path: '/api/harness/runner/observation',
        headers: { Authorization: `Bearer ${RUNNER_SECRET}` },
        env: baseEnv,
      })
      expect(emptyRes.status).toBe(200)
      expect(emptyRes.json).toEqual({
        rpcAvailable: false,
        evidenceAvailable: false,
        observedAt: null,
        evidenceAgeSeconds: null,
        utilizationBps: null,
        ppsChangeBps: null,
        poolLiquidityUnits: null,
        oracleDivergenceBps: null,
        source: 'snapshot',
        oracleReason: 'oracle-unavailable',
        newsReason: 'news-unavailable',
        news: failClosedNews,
      })
      const emptyNorm = normalizeObservation(emptyRes.json, Date.parse('2026-12-29T10:00:00.000Z'))
      expect(emptyNorm.rpcAvailable).toBe(false)
      expect(emptyNorm.evidenceAvailable).toBe(false)
      expect(emptyNorm.news).toEqual(failClosedNews)

      // Snapshot for another pool must be ignored
      sqlite
        .prepare(insertSql)
        .run(
          'stellar-testnet',
          'COTHERPOOL',
          vault,
          '2026-12-29T09:59:00.000Z',
          '2026-12-29T09:59:05.000Z',
          'keeper-cron',
          9999,
          null,
          '12345',
          7,
          null,
          '100000',
          7,
          null,
          100,
          null,
          '2026-12-29T09:59:06.000Z'
        )

      const store = createHarnessStore(db)
      const nowMs = Date.parse('2026-12-29T10:01:05.000Z')

      // 1 snapshot -> valid utilization & liquidity, ppsChangeBps null
      sqlite
        .prepare(insertSql)
        .run(
          'stellar-testnet',
          pool,
          vault,
          '2026-12-29T09:45:00.000Z',
          '2026-12-29T09:45:05.000Z',
          'keeper-cron',
          4200,
          null,
          String(Number.MAX_SAFE_INTEGER),
          7,
          null,
          '100000',
          7,
          null,
          200,
          null,
          '2026-12-29T09:45:06.000Z'
        )
      const oneOut = await handleRunnerObservation({
        secret: RUNNER_SECRET,
        providedSecret: RUNNER_SECRET,
        store,
        now: nowMs,
      })
      expect(oneOut.status).toBe(200)
      expect(oneOut.body).toEqual({
        rpcAvailable: true,
        evidenceAvailable: true,
        observedAt: '2026-12-29T09:45:05.000Z',
        evidenceAgeSeconds: 960,
        utilizationBps: 4200,
        ppsChangeBps: null,
        poolLiquidityUnits: Number.MAX_SAFE_INTEGER,
        oracleDivergenceBps: null,
        source: 'snapshot',
        oracleReason: 'oracle-unavailable',
        newsReason: 'news-unavailable',
        news: failClosedNews,
      })

      // 2nd snapshot: negative fractional PPS change (-1n / 10n -> -1, NOT 0) + safe-int overflow liquidity
      sqlite
        .prepare(insertSql)
        .run(
          'stellar-testnet',
          pool,
          vault,
          '2026-12-29T10:00:00.000Z',
          '2026-12-29T10:00:05.000Z',
          'keeper-cron',
          5100,
          null,
          String(BigInt(Number.MAX_SAFE_INTEGER) + 1n),
          7,
          null,
          '99999',
          7,
          null,
          201,
          null,
          '2026-12-29T10:00:06.000Z'
        )
      const negFloorRes = await callRoute({
        method: 'GET',
        path: '/api/harness/runner/observation',
        headers: { Authorization: `Bearer ${RUNNER_SECRET}` },
        env: baseEnv,
      })
      expect(negFloorRes.status).toBe(200)
      expect(negFloorRes.json.rpcAvailable).toBe(true)
      expect(negFloorRes.json.evidenceAvailable).toBe(true)
      expect(negFloorRes.json.utilizationBps).toBe(5100)
      expect(negFloorRes.json.ppsChangeBps).toBe(-1)
      expect(negFloorRes.json.poolLiquidityUnits).toBeNull()
      expect(negFloorRes.json.oracleDivergenceBps).toBeNull()
      expect(negFloorRes.json.news).toEqual(failClosedNews)

      // Round-trip directly into runner normalizeObservation
      const roundTrip = normalizeObservation(negFloorRes.json, nowMs)
      expect(roundTrip).toEqual({
        utilizationBps: 5100,
        oracleDivergenceBps: null,
        evidenceAgeSeconds: negFloorRes.json.evidenceAgeSeconds,
        ppsChangeBps: -1,
        poolLiquidityUnits: null,
        rpcAvailable: true,
        evidenceAvailable: true,
        observedAt: '2026-12-29T10:00:05.000Z',
        news: failClosedNews,
      })

      // Ignore the future row until its observation time, then check positive PPS floor.
      sqlite
        .prepare(insertSql)
        .run(
          'stellar-testnet',
          pool,
          vault,
          '2026-12-29T10:15:00.000Z',
          '2026-12-29T10:15:05.000Z',
          'keeper-cron',
          5300,
          null,
          '25000000',
          7,
          null,
          '100020',
          7,
          null,
          202,
          null,
          '2026-12-29T10:15:06.000Z'
        )
      const before = await handleRunnerObservation({
        secret: RUNNER_SECRET,
        providedSecret: RUNNER_SECRET,
        store,
        now: Date.parse('2026-12-29T10:10:00.000Z'),
      })
      expect(before.body).toMatchObject({
        observedAt: '2026-12-29T10:00:05.000Z',
        evidenceAgeSeconds: 595,
        ppsChangeBps: null,
      })
      const posOut = await handleRunnerObservation({
        secret: RUNNER_SECRET,
        providedSecret: RUNNER_SECRET,
        store,
        now: Date.parse('2026-12-29T10:15:05.000Z'),
      })
      // (100020 - 99999) * 10000 / 99999 = 210000 / 99999 = 2 (floor)
      expect(posOut.body.ppsChangeBps).toBe(2)
      expect(posOut.body.poolLiquidityUnits).toBe(25_000_000)
      expect(posOut.body.evidenceAgeSeconds).toBe(0)

      // Different pps_decimals -> ppsChangeBps: null
      sqlite
        .prepare(insertSql)
        .run(
          'stellar-testnet',
          pool,
          vault,
          '2026-12-29T10:30:00.000Z',
          '2026-12-29T10:30:05.000Z',
          'keeper-cron',
          5400,
          null,
          '26000000',
          7,
          null,
          '100030',
          6,
          null,
          203,
          null,
          '2026-12-29T10:30:06.000Z'
        )
      const diffDecOut = await handleRunnerObservation({
        secret: RUNNER_SECRET,
        providedSecret: RUNNER_SECRET,
        store,
        now: Date.parse('2026-12-29T10:31:05.000Z'),
      })
      expect(diffDecOut.body.ppsChangeBps).toBeNull()
      expect(diffDecOut.body.evidenceAgeSeconds).toBe(60)

      // prev pps_units = 0 -> ppsChangeBps: null
      sqlite
        .prepare(insertSql)
        .run(
          'stellar-testnet',
          pool,
          vault,
          '2026-12-29T10:45:00.000Z',
          '2026-12-29T10:45:05.000Z',
          'keeper-cron',
          5500,
          null,
          '27000000',
          7,
          null,
          '0',
          7,
          null,
          204,
          null,
          '2026-12-29T10:45:06.000Z'
        )
      sqlite
        .prepare(insertSql)
        .run(
          'stellar-testnet',
          pool,
          vault,
          '2026-12-29T11:00:00.000Z',
          '2026-12-29T11:00:05.000Z',
          'keeper-cron',
          5600,
          null,
          '28000000',
          7,
          null,
          '100000',
          7,
          null,
          205,
          null,
          '2026-12-29T11:00:06.000Z'
        )
      const zeroPrevOut = await handleRunnerObservation({
        secret: RUNNER_SECRET,
        providedSecret: RUNNER_SECRET,
        store,
        now: Date.parse('2026-12-29T11:00:15.000Z'),
      })
      expect(zeroPrevOut.body.ppsChangeBps).toBeNull()
      expect(zeroPrevOut.body.utilizationBps).toBe(5600)

      // Latest row utilization_bps = null -> fail-closed (do NOT fall back to older snapshot)
      sqlite
        .prepare(insertSql)
        .run(
          'stellar-testnet',
          pool,
          vault,
          '2026-12-29T11:15:00.000Z',
          '2026-12-29T11:15:05.000Z',
          'keeper-cron',
          null,
          'rpc-error',
          '29000000',
          7,
          null,
          '100010',
          7,
          null,
          206,
          null,
          '2026-12-29T11:15:06.000Z'
        )
      const nullUtilOut = await handleRunnerObservation({
        secret: RUNNER_SECRET,
        providedSecret: RUNNER_SECRET,
        store,
        now: Date.parse('2026-12-29T11:15:15.000Z'),
      })
      expect(nullUtilOut.body).toEqual({
        rpcAvailable: false,
        evidenceAvailable: false,
        observedAt: '2026-12-29T11:15:05.000Z',
        evidenceAgeSeconds: 10,
        utilizationBps: null,
        ppsChangeBps: null,
        poolLiquidityUnits: 29_000_000,
        oracleDivergenceBps: null,
        source: 'snapshot',
        oracleReason: 'oracle-unavailable',
        newsReason: 'news-unavailable',
        news: failClosedNews,
      })

      // Invalid observed_at string -> fail-closed with evidenceAgeSeconds: null
      const invalidTimeOut = await handleRunnerObservation({
        secret: RUNNER_SECRET,
        providedSecret: RUNNER_SECRET,
        store: {
          async getLatestPoolSnapshots() {
            return [
              {
                observed_at: 'not-a-timestamp',
                utilization_bps: 5000,
                free_balance_units: '100',
                pps_units: '100',
                pps_decimals: 7,
              },
            ]
          },
        },
        now: Date.parse('2026-12-29T11:15:15.000Z'),
      })
      expect(invalidTimeOut.body).toEqual({
        rpcAvailable: false,
        evidenceAvailable: false,
        observedAt: 'not-a-timestamp',
        evidenceAgeSeconds: null,
        utilizationBps: null,
        ppsChangeBps: null,
        poolLiquidityUnits: 100,
        oracleDivergenceBps: null,
        source: 'snapshot',
        oracleReason: 'oracle-unavailable',
        newsReason: 'news-unavailable',
        news: failClosedNews,
      })
    } finally {
      sqlite.close()
    }
  })
})

describe('live routes on migrated SQLite', () => {
  it('checks auth, stale eligibility, public response, binding races, replay and ingest atomicity', async () => {
    const { sqlite, db } = freshDb()
    try {
      const owner = 'GOWNER',
        mode = 'rules-only',
        digest = '1'.repeat(64),
        permission = '2'.repeat(64)
      const env = {
        VF_DB: db,
        VF_JWT_SECRET: JWT_SECRET,
        HARNESS_RUNNER_INGEST_SECRET: RUNNER_SECRET,
      }
      const signer_set_id = '12345678-1234-1234-1234-123456789012'
      const metadata = {
        signer_set_id,
        entry_public_key_hex: '3'.repeat(64),
        exit_public_key_hex: '4'.repeat(64),
      }
      const proof = {
        permission_id: permission,
        router_address: 'router',
        guard_address: 'guard',
        vault_address: 'vault',
        token_address: 'token',
        agent_address: 'agent',
        guardian_address: owner,
        mandate_ceiling_units: '10000',
        initial_per_execution_max_units: '1000',
        live_until_ledger: 200,
        ledger_seq: 101,
        tx_index: 1,
        status: 'active',
      }
      const adapters = {
        fetchImpl: vi.fn(async () => Response.json({ ...metadata, secret: 'PRIVATE_SENTINEL' })),
        verifier: {
          verify: async ({ hash }) => {
            if (hash === 'f'.repeat(64)) throw Error('invalid proof')
            return { ...proof }
          },
          authority: async () => {
            throw Error('offline')
          },
        },
      }
      const call = async (path, body, subject = owner) =>
        callRoute({
          path: '/api/harness/' + path,
          method: body ? 'POST' : 'GET',
          body,
          env,
          adapters,
          headers: subject
            ? {
                Authorization:
                  'Bearer ' + (subject === RUNNER_SECRET ? subject : await tokenFor(subject)),
              }
            : {},
        })
      const input = { playbook_digest: digest, mode }
      const register = { ...input, signer_set_id, grant_tx_hash: '5'.repeat(64) }
      const sync = 'grants/' + permission + '/sync-action'
      expect((await call('grants', null, null)).status).toBe(401)
      expect((await call('grants', null, 'COWNER')).status).toBe(403)
      expect((await call('runner/grants')).status).toBe(401)
      sqlite
        .prepare(
          "INSERT INTO playbook_versions(owner,digest,playbook_json,compiler_version,author,created_at) VALUES(?,?,?,'1',?,'t')"
        )
        .run(owner, digest, JSON.stringify(DEFAULT_PLAYBOOK), owner)
      expect((await call('signers', input)).status).toBe(409)
      const approve = (who, m) =>
        sqlite
          .prepare(
            "INSERT INTO playbook_status_events(owner,digest,mode,status,actor,created_at) VALUES(?,?,?,'approved',?,'t')"
          )
          .run(who, digest, m, who)
      approve('GOTHER', mode)
      approve(owner, 'with-model')
      expect((await call('signers', input)).status).toBe(409)
      approve(owner, mode)
      expect((await call('signers', input)).status).toBe(503)
      Object.assign(env, {
        RUNNER_SIGNER_URL: 'http://localhost/internal/signers',
      })
      for (const key of ['', '   ', ' synthetic-proxy', 'synthetic-proxy ']) {
        env.RUNNER_PROXY_KEY = key
        expect((await call('signers', input)).status).toBe(503)
      }
      env.RUNNER_PROXY_KEY = 'synthetic-proxy'
      env.AGENT_INDEX_INGEST_SECRET = '  synthetic-proxy  '
      expect((await call('signers', input)).status).toBe(503)
      delete env.AGENT_INDEX_INGEST_SECRET
      expect(adapters.fetchImpl).not.toHaveBeenCalled()
      expect((await call('signers', input)).json).toEqual(metadata)
      expect(
        JSON.stringify(sqlite.prepare('SELECT * FROM harness_signer_sets').all())
      ).not.toContain('PRIVATE_SENTINEL')
      expect((await call('grants', register, 'GOTHER')).json).toEqual({ error: 'Not found' })
      expect((await call('grants', { ...register, grant_tx_hash: 'f'.repeat(64) })).status).toBe(
        409
      )
      const race = await Promise.all([call('grants', register), call('grants', register)])
      expect(race.map((x) => x.status).sort()).toEqual([200, 409])
      expect(sqlite.prepare('SELECT count(*) n FROM harness_grant_actions').get().n).toBe(1)
      for (const path of ['grants/' + permission, 'grants/missing', sync])
        expect((await call(path, path === sync ? {} : null, 'GOTHER')).json).toEqual({
          error: 'Not found',
        })
      expect((await call('grants/' + permission)).json.grant.authority).toBeNull()
      for (const action of ['pause', 'unpause', 'lower', 'revoke_h', 'set_playbook'])
        expect((await call(sync, { ...input, action, tx_hash: 'f'.repeat(64) })).status).toBe(409)
      proof.tx_index = 3
      proof.status = 'paused'
      const pause = { action: 'pause', tx_hash: '6'.repeat(64) }
      for (let i = 0; i < 2; i++) expect((await call(sync, pause)).status).toBe(200)
      proof.tx_index = 2
      proof.status = 'active'
      expect((await call(sync, { action: 'unpause', tx_hash: '7'.repeat(64) })).status).toBe(409)
      expect((await call('runner/grants', null, RUNNER_SECRET)).json.grants[0].status).toBe(
        'paused'
      )
      expect(() => sqlite.exec("UPDATE harness_grants SET guard_address='evil'")).toThrow()
      expect(() => sqlite.exec("UPDATE harness_grants SET guardian_address='evil'")).toThrow()
      Object.assign(proof, { tx_index: 4, guard_address: 'rotated', guardian_address: 'Gnew' })
      expect(
        (await call(sync, { ...input, action: 'set_playbook', tx_hash: 'a'.repeat(64) })).status
      ).toBe(200)
      expect(sqlite.prepare('SELECT * FROM harness_grants').get()).toMatchObject({
        guard_address: 'rotated',
        guardian_address: 'Gnew',
      })
      const previous = 'e'.repeat(64)
      sqlite
        .prepare(
          "INSERT INTO playbook_versions(owner,digest,playbook_json,compiler_version,author,created_at) VALUES(?,?,?,'1',?,'t')"
        )
        .run(owner, previous, JSON.stringify(DEFAULT_PLAYBOOK), owner)
      const priorApproval = (subject, approvedMode) =>
        sqlite
          .prepare(
            "INSERT INTO playbook_status_events(owner,digest,mode,status,actor,created_at) VALUES(?,?,?,'approved',?,'t')"
          )
          .run(subject, previous, approvedMode, subject)
      priorApproval('GOTHER', mode)
      priorApproval(owner, 'with-model')
      const rollback = {
        playbook_digest: previous,
        action: 'set_playbook',
        tx_hash: 'c'.repeat(64),
      }
      const eligibility = (params = { playbook_digest: previous, mode }) =>
        'grants/' + permission + '/playbook-eligibility?' + new URLSearchParams(params)
      expect((await call(eligibility(), null, null)).status).toBe(401)
      expect((await call(eligibility(), null, 'GOTHER')).status).toBe(404)
      expect((await call(eligibility({ mode, playbook_digest: 'f'.repeat(64) }))).status).toBe(404)
      expect((await call(eligibility({ mode, playbook_digest: 'broken' }))).status).toBe(400)
      expect((await call(eligibility({ playbook_digest: previous }))).status).toBe(409)
      expect(
        (await call(eligibility({ mode: 'with-model', playbook_digest: previous }))).status
      ).toBe(409)
      expect((await call(eligibility())).status).toBe(409)
      proof.tx_index = 5
      expect((await call(sync, rollback)).status).toBe(409)
      priorApproval(owner, mode)
      const beforeCheck = sqlite.prepare('SELECT total_changes() n').get().n
      expect(await call(eligibility())).toMatchObject({
        status: 200,
        headers: { 'cache-control': 'no-store' },
        json: { allowed: true, owner, mode, permission_id: permission, playbook_digest: previous },
      })
      expect(sqlite.prepare('SELECT total_changes() n').get().n).toBe(beforeCheck)
      expect(adapters.fetchImpl).toHaveBeenCalledOnce()
      expect((await call(sync, { ...rollback, mode: 'with-model' })).status).toBe(409)
      // Both handlers must miss the first receipt lookup before one commits.
      const originalVerify = adapters.verifier.verify
      let arrivals = 0,
        release
      const bothReading = new Promise((resolve) => {
        release = resolve
      })
      adapters.verifier.verify = async (request) => {
        if (++arrivals === 2) release()
        await bothReading
        return originalVerify(request)
      }
      const concurrent = await Promise.all([call(sync, rollback), call(sync, rollback)])
      adapters.verifier.verify = originalVerify
      expect(arrivals).toBe(2)
      expect(concurrent.map((r) => r.status)).toEqual([200, 200])
      expect(
        sqlite
          .prepare('SELECT COUNT(*) n FROM playbook_status_events WHERE evidence_tx=?')
          .get(rollback.tx_hash).n
      ).toBe(1)
      expect((await call(sync, pause)).status).toBe(200)
      expect((await call(sync, { ...pause, action: 'unpause' })).status).toBe(409)
      expect((await call(sync, { ...rollback, playbook_digest: digest })).status).toBe(409)
      expect((await call(sync, { ...rollback, tx_hash: '9'.repeat(64) })).status).toBe(409)
      expect(sqlite.prepare('SELECT status FROM harness_grants').get().status).toBe('active')
      expect(
        sqlite.prepare('SELECT playbook_digest FROM harness_grants').get().playbook_digest
      ).toBe(previous)
      proof.ledger_seq = 103
      proof.tx_index = 6
      // Rotate while a DIFFERENT transaction is being verified. The stale
      // handler must not restore the old digest or return duplicate success.
      const staleAction = { action: 'pause', tx_hash: '0'.repeat(64) }
      adapters.verifier.verify = async (request) => {
        if (request.hash === staleAction.tx_hash) {
          const rotation = await call(sync, {
            ...input,
            action: 'set_playbook',
            tx_hash: 'd'.repeat(64),
          })
          expect(rotation.status).toBe(200)
          return { ...proof, tx_index: 7, status: 'paused' }
        }
        return originalVerify(request)
      }
      expect((await call(sync, staleAction)).status).toBe(409)
      adapters.verifier.verify = originalVerify
      expect(
        sqlite.prepare('SELECT status,playbook_digest FROM harness_grants').get()
      ).toMatchObject({ status: 'active', playbook_digest: digest })
      expect(
        sqlite
          .prepare('SELECT count(*) n FROM harness_grant_actions WHERE tx_hash=?')
          .get(staleAction.tx_hash).n
      ).toBe(0)
      expect(
        (await call(sync, { ...input, action: 'set_playbook', tx_hash: 'd'.repeat(64) })).status
      ).toBe(200)
      // The agent withdrawal predates the rotation but reaches Pages later.
      Object.assign(proof, { ledger_seq: 102, tx_index: 2, status: 'revoked' })
      const withdrawal = {
        action: 'owner_withdraw',
        tx_hash: 'b'.repeat(64),
        swept_amount_units: '5',
      }
      const receipt = () =>
        sqlite
          .prepare('SELECT * FROM harness_grant_actions WHERE tx_hash=?')
          .get(withdrawal.tx_hash)
      for (const value of [undefined, null, '0', '-1', '01', '1.25', 1, 1n, String(1n << 127n)]) {
        proof.swept_amount_units = value
        expect((await call(sync, withdrawal)).status).toBe(409)
        expect(receipt()).toBeUndefined()
      }
      const amount = '100000000000000000000000000000000000007'
      proof.swept_amount_units = amount
      sqlite.exec(`CREATE TRIGGER abort_withdrawal AFTER UPDATE OF agent_revoked ON harness_grants
        BEGIN SELECT RAISE(ABORT,'simulated write failure'); END;`)
      expect((await call(sync, withdrawal)).status).toBe(409)
      expect(receipt()).toBeUndefined()
      expect(sqlite.prepare('SELECT agent_revoked FROM harness_grants').get().agent_revoked).toBe(0)
      sqlite.exec('DROP TRIGGER abort_withdrawal')
      const synced = {
        status: 200,
        json: {
          permission_id: permission,
          tx_hash: withdrawal.tx_hash,
          swept_amount_units: amount,
        },
      }
      expect(await call(sync, withdrawal)).toMatchObject(synced)
      expect(receipt()).toMatchObject({ action: withdrawal.action, swept_amount_units: amount })
      delete proof.swept_amount_units
      expect(await call(sync, withdrawal)).toMatchObject(synced)
      expect((await call(sync, { ...withdrawal, action: 'pause' })).status).toBe(409)
      expect(
        sqlite
          .prepare(
            'SELECT count(*) n FROM harness_grant_actions WHERE swept_amount_units IS NOT NULL'
          )
          .get().n
      ).toBe(1)
      expect((await call(eligibility())).status).toBe(409)
      expect(sqlite.prepare('SELECT * FROM harness_grants').get()).toMatchObject({
        router_status: 'active',
        agent_revoked: 1,
        status: 'revoked',
        playbook_digest: digest,
      })
      expect((await call('runner/grants', null, RUNNER_SECRET)).json.grants[0].status).toBe(
        'revoked'
      )
      proof.ledger_seq = 104
      proof.tx_index = 8
      expect((await call(sync, { action: 'revoke_h', tx_hash: '7'.repeat(64) })).status).toBe(200)
      for (const [action, hash] of [
        ['owner_withdraw', 'b'],
        ['revoke_h', '7'],
      ])
        expect((await call(sync, { action, tx_hash: hash.repeat(64) })).status).toBe(200)
      expect(sqlite.prepare('SELECT * FROM harness_grants').get()).toMatchObject({
        router_status: 'revoked',
        agent_revoked: 1,
        status: 'revoked',
      })
      expect(() => sqlite.exec('UPDATE harness_grants SET agent_revoked=0')).toThrow()
      expect(
        sqlite.prepare("SELECT count(*) n FROM playbook_status_events WHERE status='revoked'").get()
          .n
      ).toBe(0)
      const row = {
        ...input,
        owner,
        permission_id: permission,
        run_id: '8'.repeat(64),
        tick_key: 'k',
        tick_kind: 'entry',
        step: 0,
        seq: 0,
        status: 'OBSERVING',
        cost_tokens: 0,
        created_at: 't',
        updated_at: 't',
      }
      const ingest = async (items) =>
        (await call('runner/live-ingest', { items }, RUNNER_SECRET)).status
      for (const patch of [
        { owner: 'GOTHER' },
        { permission_id: '9'.repeat(64) },
        { step: 1 },
        { status: 'COMMITTED' },
      ])
        expect(await ingest([row, { ...row, ...patch, seq: 1 }])).toBe(409)
      expect(sqlite.prepare('SELECT count(*) n FROM harness_live_runs').get().n).toBe(0)
      expect(await ingest([{ ...row, playbook_digest: '0'.repeat(64) }])).toBe(409)
      row.playbook_digest = previous
      expect(await ingest([row])).toBe(200)
      const held = { ...row, seq: 1, status: 'HELD' }
      expect(await ingest([held])).toBe(200)
      expect(await ingest([row, held])).toBe(200)
      expect(await ingest([{ ...row, run_id: '9'.repeat(64) }])).toBe(409)
      expect(sqlite.prepare('SELECT count(*) n FROM harness_live_run_events').get().n).toBe(2)
    } finally {
      sqlite.close()
    }
  })
})

it.each(['success', 'prepare', 'changed', 'lost', 'lateFailure'])(
  'ingests actual exit journal across every batch boundary: %s',
  async (scenario) => {
    const { createLiveEngine } = await import('../../../runner/src/liveEngine.mjs')
    const { compilePlaybook } = await import('../../src/strategy/playbookCompiler.js')
    const { ingestLive } = await import('./liveIngest.js')
    const local = new DatabaseSync(':memory:')
    const permission = 'a'.repeat(64),
      digest = (await compilePlaybook(DEFAULT_PLAYBOOK)).digest
    const g = {
      permission_id: permission,
      owner: 'Gtest',
      playbook_digest: digest,
      playbook: DEFAULT_PLAYBOOK,
      mode: 'rules-only',
      status: 'paused',
    }
    const chain = {
      balance: async () => 100n,
      ledger: async () => 50,
      revalidate: async () => ({ safe: scenario !== 'changed', amount: 100n }),
      prepare: async (_, r) => {
        if (scenario === 'prepare' && r.leg === 1) throw Error('failed')
        return { hash: (r.leg ? 'e' : 'd').repeat(64) }
      },
      submit: async (p) => {
        if (scenario === 'lost' || scenario === 'lateFailure') throw Error('lost')
        return p
      },
      confirm: async (r) =>
        scenario === 'lateFailure'
          ? { status: 'FAILED', tx_hash: r.inner_hash, ledger: 56 }
          : 'SUCCESS',
    }
    const e = createLiveEngine({ db: local, chain })
    const raw = {
      utilizationBps: 9900,
      oracleDivergenceBps: 20,
      evidenceAgeSeconds: 30,
      rpcAvailable: true,
      evidenceAvailable: true,
    }
    for (let i = 0; i < 3; i++) await e.executeTick(g, 'exit', 'exit', raw)
    let items
    await e.flush(async (rows) => {
      items = rows
      return true
    })
    expect(items.at(-1).status).toBe(
      scenario === 'lateFailure'
        ? 'FAILED'
        : ['success', 'lost'].includes(scenario)
          ? 'COMMITTED'
          : 'HELD'
    )
    for (let split = 0; split <= items.length; split++) {
      const { sqlite, db } = freshDb()
      try {
        sqlite.exec(`INSERT INTO harness_signer_sets VALUES('s','Gtest','${digest}','rules-only','${permission}','${'c'.repeat(64)}','issued','t','t');
 INSERT INTO harness_grants VALUES('${permission}','Gtest','${digest}','rules-only','s','router','guard','vault','token','agent','guardian','100','10',100,'${digest}','paused',0,'t','t');`)
        const skipped = { ...items[3], status: 'COMMITTED', seq: 4, tx_hash: null }
        expect((await ingestLive(db, [...items.slice(0, 4), skipped])).status).toBe(409)
        expect(sqlite.prepare('SELECT count(*) n FROM harness_live_runs').get().n).toBe(0)
        const mutate = (patch) =>
          ingestLive(db, [...items.slice(0, -1), { ...items.at(-1), ...patch }])
        for (const patch of [
          { amount_units: '300' },
          ...(scenario === 'lateFailure'
            ? [{}]
            : scenario === 'success' || scenario === 'lost'
              ? [{ tx_hash: 'd'.repeat(64) }]
              : [
                  { reason_code: ' ' },
                  { kernel_decision_json: '{}' },
                  { kernel_decision_json: 'invalid' },
                ]),
        ]) {
          expect((await mutate(patch)).status).toBe(409)
          expect(sqlite.prepare('SELECT count(*) n FROM harness_live_runs').get().n).toBe(0)
        }
        if (scenario === 'prepare' && split === items.length - 1) {
          expect((await ingestLive(db, items.slice(0, split))).status).toBe(200)
          expect(() =>
            sqlite.exec(
              "UPDATE harness_live_runs SET status='HELD',reason_code='failed',kernel_decision_json=NULL,tx_hash=NULL"
            )
          ).toThrow()
        }
        for (const batch of [items.slice(0, split), items.slice(split), items])
          if (batch.length)
            expect((await ingestLive(db, batch, async () => true)).status, 'split ' + split).toBe(
              200
            )
        expect((await mutate({ leg_attempts: 9 })).status).toBe(409)
        expect(sqlite.prepare('SELECT count(*) n FROM harness_live_run_events').get().n).toBe(
          items.length
        )
      } finally {
        sqlite.close()
      }
    }
    local.close()
  }
)
