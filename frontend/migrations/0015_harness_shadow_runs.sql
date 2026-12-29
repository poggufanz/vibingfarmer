-- 0015: Shadow runner subscriptions, monotonic shadow run snapshots, and
-- append-only run events (Tahap 2).
-- Additive only — never alters or drops 0001..0014.
-- Shadow runs are strictly non-custodial simulations (is_shadow = 1) and never
-- accept on-chain submission statuses (SUBMITTED/COMMITTED).

CREATE TABLE harness_shadow_subscriptions (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  owner TEXT NOT NULL CHECK (length(owner) > 1 AND owner GLOB 'G*'),
  playbook_digest TEXT NOT NULL CHECK (
    length(playbook_digest) = 64 AND playbook_digest NOT GLOB '*[^0-9a-f]*'
  ),
  mode TEXT NOT NULL CHECK (mode IN ('rules-only', 'with-model')),
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'stopped')),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  UNIQUE (owner, playbook_digest, mode)
);

CREATE INDEX idx_harness_shadow_subs_owner
  ON harness_shadow_subscriptions (owner, status, updated_at DESC);

CREATE INDEX idx_harness_shadow_subs_status
  ON harness_shadow_subscriptions (status, updated_at DESC);

CREATE TABLE harness_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL UNIQUE CHECK (length(run_id) > 0),
  subscription_id TEXT NOT NULL CHECK (length(subscription_id) > 0)
    REFERENCES harness_shadow_subscriptions(id),
  owner TEXT NOT NULL CHECK (length(owner) > 1 AND owner GLOB 'G*'),
  playbook_digest TEXT NOT NULL CHECK (
    length(playbook_digest) = 64 AND playbook_digest NOT GLOB '*[^0-9a-f]*'
  ),
  mode TEXT NOT NULL CHECK (mode IN ('rules-only', 'with-model')),
  tick_key TEXT NOT NULL CHECK (length(tick_key) > 0),
  tick_kind TEXT NOT NULL CHECK (tick_kind IN ('entry', 'exit')),
  is_shadow INTEGER NOT NULL CHECK (is_shadow = 1),
  status TEXT NOT NULL CHECK (
    status IN ('OBSERVING', 'PROPOSED', 'VALIDATED', 'SHADOW_RECORDED', 'HELD', 'FAILED')
  ),
  action TEXT CHECK (action IS NULL OR action IN ('act', 'hold', 'exit_all')),
  amount_units INTEGER CHECK (amount_units IS NULL OR amount_units >= 0),
  reason_code TEXT,
  decision_digest TEXT CHECK (
    decision_digest IS NULL OR (
      length(decision_digest) = 64 AND decision_digest NOT GLOB '*[^0-9a-f]*'
    )
  ),
  cost_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cost_tokens >= 0),
  model_id TEXT NOT NULL CHECK (length(model_id) > 0),
  evidence_summary_json TEXT,
  proposal_json TEXT,
  kernel_decision_json TEXT,
  arena_ref_id TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  UNIQUE (owner, run_id),
  UNIQUE (subscription_id, tick_key)
);

CREATE INDEX idx_harness_runs_owner_time
  ON harness_runs (owner, updated_at DESC, id DESC);

CREATE INDEX idx_harness_runs_sub_time
  ON harness_runs (subscription_id, updated_at DESC);

CREATE TRIGGER harness_runs_immutable_identity
BEFORE UPDATE ON harness_runs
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
  SELECT RAISE(ABORT, 'harness_runs identity fields are immutable');
END;

CREATE TRIGGER harness_runs_monotonic_status
BEFORE UPDATE ON harness_runs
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
  SELECT RAISE(ABORT, 'harness_runs status transition must be monotonic');
END;

CREATE TRIGGER harness_runs_no_delete
BEFORE DELETE ON harness_runs
BEGIN
  SELECT RAISE(ABORT, 'harness_runs cannot be deleted');
END;

CREATE TABLE harness_run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL CHECK (length(run_id) > 0) REFERENCES harness_runs(run_id),
  owner TEXT NOT NULL CHECK (length(owner) > 1 AND owner GLOB 'G*'),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  status TEXT NOT NULL CHECK (
    status IN ('OBSERVING', 'PROPOSED', 'VALIDATED', 'SHADOW_RECORDED', 'HELD', 'FAILED')
  ),
  evidence_summary_json TEXT,
  proposal_json TEXT,
  kernel_decision_json TEXT,
  decision_digest TEXT CHECK (
    decision_digest IS NULL OR (
      length(decision_digest) = 64 AND decision_digest NOT GLOB '*[^0-9a-f]*'
    )
  ),
  reason_code TEXT,
  cost_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cost_tokens >= 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  UNIQUE (run_id, seq)
);

CREATE INDEX idx_harness_run_events_owner_run
  ON harness_run_events (owner, run_id, seq ASC);

CREATE TRIGGER harness_run_events_no_update
BEFORE UPDATE ON harness_run_events
BEGIN
  SELECT RAISE(ABORT, 'harness_run_events is append-only');
END;

CREATE TRIGGER harness_run_events_no_delete
BEFORE DELETE ON harness_run_events
BEGIN
  SELECT RAISE(ABORT, 'harness_run_events is append-only');
END;
