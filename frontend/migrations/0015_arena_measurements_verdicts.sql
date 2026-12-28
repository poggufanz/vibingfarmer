-- 0015: Arena measurement/verdict separation + model identity tuple.
-- Additive only — preserves 0001..0014 tables untouched (including legacy arena_results).
-- Measurements are immutable and comparator-independent; verdicts are append-only and
-- unique per (arena_id, comparator_ref, gate_version).
CREATE TABLE arena_measurements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL CHECK (length(owner) > 0),
  arena_id TEXT NOT NULL UNIQUE CHECK (length(arena_id) > 0),
  playbook_digest TEXT NOT NULL CHECK (length(playbook_digest) = 64),
  cases_digest TEXT NOT NULL CHECK (length(cases_digest) = 64),
  arena_version TEXT NOT NULL CHECK (length(arena_version) > 0),
  mode TEXT NOT NULL CHECK (mode IN ('rules-only', 'with-model')),
  model_id TEXT NOT NULL CHECK (length(model_id) > 0),
  status TEXT NOT NULL CHECK (status = 'complete'),
  result_json TEXT NOT NULL CHECK (length(result_json) > 0),
  private_result_json TEXT NOT NULL CHECK (length(private_result_json) > 0),
  cost_tokens INTEGER NOT NULL CHECK (cost_tokens >= 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  CHECK (mode <> 'rules-only' OR model_id = 'none'),
  CHECK (mode <> 'with-model' OR model_id <> 'none'),
  UNIQUE (owner, playbook_digest, cases_digest, arena_version, mode, model_id)
);

CREATE INDEX idx_arena_measurements_owner
  ON arena_measurements (owner, created_at DESC);

CREATE TRIGGER arena_measurements_no_update
BEFORE UPDATE ON arena_measurements
BEGIN
  SELECT RAISE(ABORT, 'arena_measurements is append-only');
END;

CREATE TRIGGER arena_measurements_no_delete
BEFORE DELETE ON arena_measurements
BEGIN
  SELECT RAISE(ABORT, 'arena_measurements is append-only');
END;

CREATE TABLE arena_verdicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  arena_id TEXT NOT NULL CHECK (length(arena_id) > 0),
  owner TEXT NOT NULL CHECK (length(owner) > 0),
  comparator_ref TEXT NOT NULL CHECK (length(comparator_ref) > 0),
  comparator_digest TEXT CHECK (comparator_digest IS NULL OR length(comparator_digest) = 64),
  gate_version TEXT NOT NULL CHECK (length(gate_version) > 0),
  eligible INTEGER NOT NULL CHECK (eligible IN (0, 1)),
  reason_code TEXT NOT NULL CHECK (length(reason_code) > 0),
  reason_codes_json TEXT NOT NULL CHECK (length(reason_codes_json) > 0),
  verdict_json TEXT NOT NULL CHECK (length(verdict_json) > 0),
  synthetic_case_count INTEGER NOT NULL CHECK (synthetic_case_count >= 0),
  recorded_case_count INTEGER NOT NULL CHECK (recorded_case_count >= 0),
  not_assessed_case_count INTEGER NOT NULL CHECK (not_assessed_case_count >= 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  UNIQUE (arena_id, comparator_ref, gate_version)
);

CREATE INDEX idx_arena_verdicts_arena
  ON arena_verdicts (arena_id, id DESC);

CREATE TRIGGER arena_verdicts_no_update
BEFORE UPDATE ON arena_verdicts
BEGIN
  SELECT RAISE(ABORT, 'arena_verdicts is append-only');
END;

CREATE TRIGGER arena_verdicts_no_delete
BEFORE DELETE ON arena_verdicts
BEGIN
  SELECT RAISE(ABORT, 'arena_verdicts is append-only');
END;
