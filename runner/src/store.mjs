// Real SQLite store + transactional outbox for the shadow runner.
// Uses Node built-in node:sqlite (DatabaseSync). Every state transition, append-only
// event, and outbox message is committed atomically in a single transaction before
// the runner advances to the next step.
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')

export const SHADOW_STATUSES = Object.freeze([
  'OBSERVING',
  'PROPOSED',
  'VALIDATED',
  'SHADOW_RECORDED',
  'HELD',
  'FAILED',
])
export const FORBIDDEN_SHADOW_STATUSES = Object.freeze(['SUBMITTED', 'COMMITTED', 'RESERVED', 'UNKNOWN'])
export const TERMINAL_SHADOW_STATUSES = Object.freeze(['SHADOW_RECORDED', 'HELD', 'FAILED'])
const SHADOW_STATUS_SET = new Set(SHADOW_STATUSES)
const TERMINAL_SET = new Set(TERMINAL_SHADOW_STATUSES)
const STATUS_RANK = Object.freeze({
  OBSERVING: 1,
  PROPOSED: 2,
  VALIDATED: 3,
  SHADOW_RECORDED: 4,
  HELD: 4,
  FAILED: 4,
})

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS shadow_runs (
  run_id TEXT PRIMARY KEY CHECK (length(run_id) > 0),
  subscription_id TEXT NOT NULL CHECK (length(subscription_id) > 0),
  owner TEXT NOT NULL CHECK (length(owner) > 1 AND owner GLOB 'G*'),
  playbook_digest TEXT NOT NULL CHECK (length(playbook_digest) = 64 AND playbook_digest NOT GLOB '*[^0-9a-f]*'),
  mode TEXT NOT NULL CHECK (mode IN ('rules-only', 'with-model')),
  tick_key TEXT NOT NULL CHECK (length(tick_key) > 0),
  tick_kind TEXT NOT NULL CHECK (tick_kind IN ('entry', 'exit')),
  is_shadow INTEGER NOT NULL CHECK (is_shadow = 1),
  status TEXT NOT NULL CHECK (status IN ('OBSERVING', 'PROPOSED', 'VALIDATED', 'SHADOW_RECORDED', 'HELD', 'FAILED')),
  action TEXT CHECK (action IS NULL OR action IN ('act', 'hold', 'exit_all')),
  amount_units INTEGER CHECK (amount_units IS NULL OR amount_units >= 0),
  reason_code TEXT,
  decision_digest TEXT CHECK (decision_digest IS NULL OR (length(decision_digest) = 64 AND decision_digest NOT GLOB '*[^0-9a-f]*')),
  cost_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cost_tokens >= 0),
  model_id TEXT NOT NULL CHECK (length(model_id) > 0),
  evidence_summary_json TEXT,
  proposal_json TEXT,
  kernel_decision_json TEXT,
  arena_ref_id TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  UNIQUE (subscription_id, tick_key)
);

CREATE INDEX IF NOT EXISTS idx_shadow_runs_status
  ON shadow_runs (status, updated_at ASC);

CREATE TRIGGER IF NOT EXISTS shadow_runs_immutable_identity
BEFORE UPDATE ON shadow_runs
WHEN NEW.run_id <> OLD.run_id
  OR NEW.subscription_id <> OLD.subscription_id
  OR NEW.owner <> OLD.owner
  OR NEW.playbook_digest <> OLD.playbook_digest
  OR NEW.mode <> OLD.mode
  OR NEW.tick_key <> OLD.tick_key
  OR NEW.tick_kind <> OLD.tick_kind
  OR NEW.is_shadow <> OLD.is_shadow
  OR NEW.created_at <> OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'shadow_runs identity fields are immutable');
END;

CREATE TRIGGER IF NOT EXISTS shadow_runs_monotonic_status
BEFORE UPDATE ON shadow_runs
WHEN (
  CASE OLD.status
    WHEN 'OBSERVING' THEN 1
    WHEN 'PROPOSED' THEN 2
    WHEN 'VALIDATED' THEN 3
    WHEN 'SHADOW_RECORDED' THEN 4
    WHEN 'HELD' THEN 4
    WHEN 'FAILED' THEN 4
  END >
  CASE NEW.status
    WHEN 'OBSERVING' THEN 1
    WHEN 'PROPOSED' THEN 2
    WHEN 'VALIDATED' THEN 3
    WHEN 'SHADOW_RECORDED' THEN 4
    WHEN 'HELD' THEN 4
    WHEN 'FAILED' THEN 4
  END
) OR (
  OLD.status IN ('SHADOW_RECORDED', 'HELD', 'FAILED') AND NEW.status <> OLD.status
)
BEGIN
  SELECT RAISE(ABORT, 'shadow_runs status transition must be monotonic');
END;

CREATE TRIGGER IF NOT EXISTS shadow_runs_no_delete
BEFORE DELETE ON shadow_runs
BEGIN
  SELECT RAISE(ABORT, 'shadow_runs cannot be deleted');
END;

CREATE TABLE IF NOT EXISTS shadow_run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL CHECK (length(run_id) > 0) REFERENCES shadow_runs(run_id),
  owner TEXT NOT NULL CHECK (length(owner) > 1 AND owner GLOB 'G*'),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  status TEXT NOT NULL CHECK (status IN ('OBSERVING', 'PROPOSED', 'VALIDATED', 'SHADOW_RECORDED', 'HELD', 'FAILED')),
  evidence_summary_json TEXT,
  proposal_json TEXT,
  kernel_decision_json TEXT,
  decision_digest TEXT CHECK (decision_digest IS NULL OR (length(decision_digest) = 64 AND decision_digest NOT GLOB '*[^0-9a-f]*')),
  reason_code TEXT,
  cost_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cost_tokens >= 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  UNIQUE (run_id, seq)
);

CREATE TRIGGER IF NOT EXISTS shadow_run_events_no_update
BEFORE UPDATE ON shadow_run_events
BEGIN
  SELECT RAISE(ABORT, 'shadow_run_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS shadow_run_events_no_delete
BEFORE DELETE ON shadow_run_events
BEGIN
  SELECT RAISE(ABORT, 'shadow_run_events is append-only');
END;

CREATE TABLE IF NOT EXISTS shadow_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE CHECK (length(event_key) > 0),
  run_id TEXT NOT NULL CHECK (length(run_id) > 0) REFERENCES shadow_runs(run_id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  payload_json TEXT NOT NULL CHECK (length(payload_json) > 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TEXT NOT NULL CHECK (length(next_attempt_at) > 0),
  delivered_at TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0)
);

CREATE INDEX IF NOT EXISTS idx_shadow_outbox_pending
  ON shadow_outbox (delivered_at, next_attempt_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS owner_quota_usage (
  owner TEXT NOT NULL CHECK (length(owner) > 1 AND owner GLOB 'G*'),
  day_utc TEXT NOT NULL CHECK (length(day_utc) = 10),
  tokens_used INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  PRIMARY KEY (owner, day_utc)
);
`

export function assertValidShadowStatus(status) {
  if (typeof status !== 'string' || !SHADOW_STATUS_SET.has(status)) {
    throw new Error(`Invalid shadow status: ${String(status)}`)
  }
}

export function isMonotonicTransition(fromStatus, toStatus) {
  if (!SHADOW_STATUS_SET.has(fromStatus) || !SHADOW_STATUS_SET.has(toStatus)) return false
  if (TERMINAL_SET.has(fromStatus)) return fromStatus === toStatus
  return STATUS_RANK[toStatus] >= STATUS_RANK[fromStatus]
}

export function isTerminalShadowStatus(status) {
  return TERMINAL_SET.has(status)
}

function buildOutboxPayload(run, event) {
  return {
    run: {
      run_id: run.run_id,
      subscription_id: run.subscription_id,
      owner: run.owner,
      playbook_digest: run.playbook_digest,
      mode: run.mode,
      tick_key: run.tick_key,
      tick_kind: run.tick_kind,
      is_shadow: 1,
      status: run.status,
      action: run.action ?? null,
      amount_units: run.amount_units ?? null,
      reason_code: run.reason_code ?? null,
      decision_digest: run.decision_digest ?? null,
      cost_tokens: run.cost_tokens ?? 0,
      model_id: run.model_id,
      evidence_summary_json: run.evidence_summary_json ?? null,
      proposal_json: run.proposal_json ?? null,
      kernel_decision_json: run.kernel_decision_json ?? null,
      arena_ref_id: run.arena_ref_id ?? null,
      created_at: run.created_at,
      updated_at: run.updated_at,
    },
    event: {
      run_id: run.run_id,
      owner: run.owner,
      seq: event.seq,
      status: event.status,
      evidence_summary_json: event.evidence_summary_json ?? null,
      proposal_json: event.proposal_json ?? null,
      kernel_decision_json: event.kernel_decision_json ?? null,
      decision_digest: event.decision_digest ?? null,
      reason_code: event.reason_code ?? null,
      cost_tokens: event.cost_tokens ?? 0,
      created_at: event.created_at,
    },
  }
}

export function createShadowStore(dbPath = ':memory:') {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('PRAGMA busy_timeout = 5000;')
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA synchronous = FULL;')
  }
  db.exec(SCHEMA_SQL)

  function withTransaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      db.exec('COMMIT')
      return out
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  function getRunById(runId) {
    return db.prepare('SELECT * FROM shadow_runs WHERE run_id = ? LIMIT 1').get(runId) || null
  }

  function getRunByTick(subscriptionId, tickKey) {
    return (
      db
        .prepare('SELECT * FROM shadow_runs WHERE subscription_id = ? AND tick_key = ? LIMIT 1')
        .get(subscriptionId, tickKey) || null
    )
  }

  function getRunEvents(runId) {
    return db
      .prepare('SELECT * FROM shadow_run_events WHERE run_id = ? ORDER BY seq ASC')
      .all(runId)
  }

  return {
    dbPath,
    raw: db,
    close() {
      db.close()
    },
    getRunById,
    getRunByTick,
    getRunEvents,

    listIncompleteRuns(limit = 100) {
      return db
        .prepare(
          `SELECT * FROM shadow_runs
            WHERE status IN ('OBSERVING', 'PROPOSED', 'VALIDATED')
            ORDER BY updated_at ASC
            LIMIT ?`
        )
        .all(Math.max(1, Math.min(500, limit)))
    },

    listRuns({ subscriptionId = null, limit = 100 } = {}) {
      if (subscriptionId) {
        return db
          .prepare(
            'SELECT * FROM shadow_runs WHERE subscription_id = ? ORDER BY created_at DESC LIMIT ?'
          )
          .all(subscriptionId, Math.max(1, Math.min(500, limit)))
      }
      return db
        .prepare('SELECT * FROM shadow_runs ORDER BY created_at DESC LIMIT ?')
        .all(Math.max(1, Math.min(500, limit)))
    },

    /** Deterministically derive Arena-compatible history from SHADOW_RECORDED
     * runs in SQLite for a subscription. Matches Arena semantics: exit_all resets
     * fundsPlacedUnits to 0 WITHOUT resetting enteredUnits or completedRuns. */
    deriveShadowHistory({
      subscriptionId,
      playbook = null,
      createdAtIso = null,
      nowMs = Date.now(),
      paused = false,
      maxLevel = null,
    }) {
      const rows = db
        .prepare(
          `SELECT action, amount_units, created_at, updated_at
             FROM shadow_runs
            WHERE subscription_id = ? AND status = 'SHADOW_RECORDED'
            ORDER BY created_at ASC, rowid ASC`
        )
        .all(subscriptionId)
      let completedRuns = 0
      let enteredUnits = 0
      let fundsPlacedUnits = 0
      let lastActionMs = null
      let firstRunMs = null
      for (const row of rows) {
        const ts = Date.parse(row.updated_at || row.created_at)
        if (firstRunMs === null && Number.isFinite(ts)) {
          firstRunMs = ts
        }
        if (row.action === 'act') {
          const amount =
            Number.isSafeInteger(row.amount_units) && row.amount_units > 0 ? row.amount_units : 0
          completedRuns += 1
          enteredUnits += amount
          fundsPlacedUnits += amount
          if (Number.isFinite(ts)) lastActionMs = ts
        } else if (row.action === 'exit_all') {
          fundsPlacedUnits = 0
          if (Number.isFinite(ts)) lastActionMs = ts
        }
      }
      const createdMs = createdAtIso ? Date.parse(createdAtIso) : Number.NaN
      const versionStartMs = Number.isFinite(createdMs)
        ? createdMs
        : firstRunMs !== null
          ? firstRunMs
          : nowMs
      const versionAgeSeconds = Math.max(0, Math.floor((nowMs - versionStartMs) / 1000))
      const sinceLastActionSeconds =
        lastActionMs === null ? null : Math.max(0, Math.floor((nowMs - lastActionMs) / 1000))
      let level = 1
      const ladder = Array.isArray(playbook?.ladder) ? playbook.ladder : null
      if (ladder && ladder.length > 0) {
        let highestSatisfied = 0
        for (let i = 0; i < ladder.length; i += 1) {
          const step = ladder[i]
          if (completedRuns >= step.minRuns && versionAgeSeconds >= step.minAgeSeconds) {
            highestSatisfied = i + 1
          }
        }
        level = Math.max(1, highestSatisfied)
      }
      if (Number.isSafeInteger(maxLevel) && maxLevel >= 1) {
        level = Math.min(level, maxLevel)
      }
      return {
        level,
        completedRuns,
        enteredUnits,
        fundsPlacedUnits,
        versionAgeSeconds,
        sinceLastActionSeconds,
        paused: paused === true,
      }
    },

    startOrGetRun({
      runId,
      subscriptionId,
      owner,
      playbookDigest,
      mode,
      tickKey,
      tickKind,
      modelId,
      evidenceSummaryJson = null,
      arenaRefId = null,
      nowIso = new Date().toISOString(),
    }) {
      return withTransaction(() => {
        const existing = getRunByTick(subscriptionId, tickKey)
        if (existing) {
          return { created: false, run: existing }
        }
        const seq = 1
        db.prepare(
          `INSERT INTO shadow_runs
             (run_id, subscription_id, owner, playbook_digest, mode, tick_key, tick_kind,
              is_shadow, status, action, amount_units, reason_code, decision_digest,
              cost_tokens, model_id, evidence_summary_json, proposal_json,
              kernel_decision_json, arena_ref_id, last_seq, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'OBSERVING', NULL, NULL, 'observing', NULL,
                   0, ?, ?, NULL, NULL, ?, ?, ?, ?)`
        ).run(
          runId,
          subscriptionId,
          owner,
          playbookDigest,
          mode,
          tickKey,
          tickKind,
          modelId,
          evidenceSummaryJson,
          arenaRefId,
          seq,
          nowIso,
          nowIso
        )
        db.prepare(
          `INSERT INTO shadow_run_events
             (run_id, owner, seq, status, evidence_summary_json, proposal_json,
              kernel_decision_json, decision_digest, reason_code, cost_tokens, created_at)
           VALUES (?, ?, ?, 'OBSERVING', ?, NULL, NULL, NULL, 'observing', 0, ?)`
        ).run(runId, owner, seq, evidenceSummaryJson, nowIso)
        const run = getRunById(runId)
        const event = {
          seq,
          status: 'OBSERVING',
          evidence_summary_json: evidenceSummaryJson,
          proposal_json: null,
          kernel_decision_json: null,
          decision_digest: null,
          reason_code: 'observing',
          cost_tokens: 0,
          created_at: nowIso,
        }
        db.prepare(
          `INSERT OR IGNORE INTO shadow_outbox
             (event_key, run_id, seq, payload_json, attempts, next_attempt_at, created_at)
           VALUES (?, ?, ?, ?, 0, ?, ?)`
        ).run(
          `${runId}:${seq}`,
          runId,
          seq,
          JSON.stringify(buildOutboxPayload(run, event)),
          nowIso,
          nowIso
        )
        return { created: true, run }
      })
    },

    transitionRun({
      runId,
      status,
      action,
      amountUnits,
      reasonCode = null,
      decisionDigest,
      costTokens = 0,
      evidenceSummaryJson,
      proposalJson,
      kernelDecisionJson,
      nowIso = new Date().toISOString(),
    }) {
      assertValidShadowStatus(status)
      if (!Number.isSafeInteger(costTokens) || costTokens < 0) {
        throw new Error('costTokens must be a non-negative safe integer')
      }
      return withTransaction(() => {
        const current = getRunById(runId)
        if (!current) throw new Error(`Shadow run not found: ${runId}`)
        if (current.status === status && TERMINAL_SET.has(current.status)) {
          return { transitioned: false, run: current }
        }
        if (!isMonotonicTransition(current.status, status)) {
          throw new Error(`Non-monotonic shadow transition: ${current.status} -> ${status}`)
        }
        const nextSeq = current.last_seq + 1
        const nextAction = action !== undefined ? action : current.action
        const nextAmountUnits = amountUnits !== undefined ? amountUnits : current.amount_units
        const nextDecisionDigest =
          decisionDigest !== undefined ? decisionDigest : current.decision_digest
        const nextCostTokens = current.cost_tokens + costTokens
        const nextEvidence =
          evidenceSummaryJson !== undefined ? evidenceSummaryJson : current.evidence_summary_json
        const nextProposal = proposalJson !== undefined ? proposalJson : current.proposal_json
        const nextKernel =
          kernelDecisionJson !== undefined ? kernelDecisionJson : current.kernel_decision_json

        db.prepare(
          `UPDATE shadow_runs
              SET status = ?,
                  action = ?,
                  amount_units = ?,
                  reason_code = ?,
                  decision_digest = ?,
                  cost_tokens = ?,
                  evidence_summary_json = ?,
                  proposal_json = ?,
                  kernel_decision_json = ?,
                  last_seq = ?,
                  updated_at = ?
            WHERE run_id = ?`
        ).run(
          status,
          nextAction,
          nextAmountUnits,
          reasonCode,
          nextDecisionDigest,
          nextCostTokens,
          nextEvidence,
          nextProposal,
          nextKernel,
          nextSeq,
          nowIso,
          runId
        )

        db.prepare(
          `INSERT INTO shadow_run_events
             (run_id, owner, seq, status, evidence_summary_json, proposal_json,
              kernel_decision_json, decision_digest, reason_code, cost_tokens, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          runId,
          current.owner,
          nextSeq,
          status,
          nextEvidence,
          nextProposal,
          nextKernel,
          nextDecisionDigest,
          reasonCode,
          costTokens,
          nowIso
        )

        const updated = getRunById(runId)
        const event = {
          seq: nextSeq,
          status,
          evidence_summary_json: nextEvidence,
          proposal_json: nextProposal,
          kernel_decision_json: nextKernel,
          decision_digest: nextDecisionDigest,
          reason_code: reasonCode,
          cost_tokens: costTokens,
          created_at: nowIso,
        }
        db.prepare(
          `INSERT OR IGNORE INTO shadow_outbox
             (event_key, run_id, seq, payload_json, attempts, next_attempt_at, created_at)
           VALUES (?, ?, ?, ?, 0, ?, ?)`
        ).run(
          `${runId}:${nextSeq}`,
          runId,
          nextSeq,
          JSON.stringify(buildOutboxPayload(updated, event)),
          nowIso,
          nowIso
        )
        return { transitioned: true, run: updated }
      })
    },

    getOwnerQuotaUsage(owner, dayUtc) {
      const row = db
        .prepare('SELECT tokens_used FROM owner_quota_usage WHERE owner = ? AND day_utc = ? LIMIT 1')
        .get(owner, dayUtc)
      return row ? Number(row.tokens_used) : 0
    },

    checkAndReserveQuota({ owner, dayUtc, maxTokens, reserveTokens = 0, nowIso = new Date().toISOString() }) {
      return withTransaction(() => {
        const used =
          db
            .prepare(
              'SELECT tokens_used FROM owner_quota_usage WHERE owner = ? AND day_utc = ? LIMIT 1'
            )
            .get(owner, dayUtc)?.tokens_used ?? 0
        if (used >= maxTokens || used + reserveTokens > maxTokens) {
          return { allowed: false, used, remaining: Math.max(0, maxTokens - used) }
        }
        if (reserveTokens > 0) {
          db.prepare(
            `INSERT INTO owner_quota_usage (owner, day_utc, tokens_used, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(owner, day_utc) DO UPDATE SET
               tokens_used = tokens_used + excluded.tokens_used,
               updated_at = excluded.updated_at`
          ).run(owner, dayUtc, reserveTokens, nowIso)
        }
        return {
          allowed: true,
          used: used + reserveTokens,
          remaining: Math.max(0, maxTokens - (used + reserveTokens)),
        }
      })
    },

    recordOwnerQuotaTokens({ owner, dayUtc, tokens, nowIso = new Date().toISOString() }) {
      if (!Number.isSafeInteger(tokens) || tokens <= 0) return
      withTransaction(() => {
        db.prepare(
          `INSERT INTO owner_quota_usage (owner, day_utc, tokens_used, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(owner, day_utc) DO UPDATE SET
             tokens_used = tokens_used + excluded.tokens_used,
             updated_at = excluded.updated_at`
        ).run(owner, dayUtc, tokens, nowIso)
      })
    },

    listPendingOutbox({ nowIso = new Date().toISOString(), limit = 25 } = {}) {
      return db
        .prepare(
          `SELECT * FROM shadow_outbox
            WHERE delivered_at IS NULL AND next_attempt_at <= ?
            ORDER BY id ASC
            LIMIT ?`
        )
        .all(nowIso, Math.max(1, Math.min(100, limit)))
    },

    countPendingOutbox() {
      return Number(
        db.prepare('SELECT COUNT(*) c FROM shadow_outbox WHERE delivered_at IS NULL').get().c
      )
    },

    markOutboxDelivered(ids, deliveredAt = new Date().toISOString()) {
      if (!Array.isArray(ids) || ids.length === 0) return 0
      return withTransaction(() => {
        const stmt = db.prepare(
          'UPDATE shadow_outbox SET delivered_at = ?, last_error_code = NULL WHERE id = ? AND delivered_at IS NULL'
        )
        let count = 0
        for (const id of ids) {
          count += Number(stmt.run(deliveredAt, id).changes || 0)
        }
        return count
      })
    },

    markOutboxRetry(ids, { nextAttemptAt, errorCode = 'ingest_failed' }) {
      if (!Array.isArray(ids) || ids.length === 0) return 0
      return withTransaction(() => {
        const stmt = db.prepare(
          `UPDATE shadow_outbox
              SET attempts = attempts + 1,
                  next_attempt_at = ?,
                  last_error_code = ?
            WHERE id = ? AND delivered_at IS NULL`
        )
        let count = 0
        for (const id of ids) {
          count += Number(stmt.run(nextAttemptAt, errorCode, id).changes || 0)
        }
        return count
      })
    },
  }
}
