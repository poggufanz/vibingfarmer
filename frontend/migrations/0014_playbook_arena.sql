-- 0014: Playbook registry + arena cases, canonical measurements, and verdicts (Tahap 1).
-- Additive only — never alters 0001..0013. Every table is append-only.
CREATE TABLE playbook_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL CHECK (length(owner) > 0),
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  playbook_json TEXT NOT NULL CHECK (length(playbook_json) > 0),
  compiler_version TEXT NOT NULL CHECK (length(compiler_version) > 0),
  parent_digest TEXT CHECK (parent_digest IS NULL OR length(parent_digest) = 64),
  author TEXT NOT NULL CHECK (length(author) > 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  UNIQUE (owner, digest)
);

CREATE INDEX idx_playbook_versions_owner
  ON playbook_versions (owner, created_at DESC);

CREATE TRIGGER playbook_versions_no_update
BEFORE UPDATE ON playbook_versions
BEGIN
  SELECT RAISE(ABORT, 'playbook_versions is append-only');
END;

CREATE TRIGGER playbook_versions_no_delete
BEFORE DELETE ON playbook_versions
BEGIN
  SELECT RAISE(ABORT, 'playbook_versions is append-only');
END;

CREATE TABLE playbook_status_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL CHECK (length(owner) > 0),
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  mode TEXT CHECK (mode IS NULL OR mode IN ('rules-only', 'with-model')),
  status TEXT NOT NULL CHECK (status IN ('draft', 'eligible', 'approved', 'deprecated', 'revoked')),
  actor TEXT NOT NULL CHECK (length(actor) > 0),
  reason TEXT,
  evidence_tx TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  CHECK (status NOT IN ('eligible', 'approved') OR mode IS NOT NULL)
);

CREATE INDEX idx_playbook_status_events_owner_digest
  ON playbook_status_events (owner, digest, id DESC);

CREATE UNIQUE INDEX idx_playbook_status_draft
  ON playbook_status_events (owner, digest)
  WHERE status = 'draft';

CREATE UNIQUE INDEX idx_playbook_status_eligible
  ON playbook_status_events (owner, digest, mode)
  WHERE status = 'eligible';

CREATE TRIGGER playbook_status_events_no_update
BEFORE UPDATE ON playbook_status_events
BEGIN
  SELECT RAISE(ABORT, 'playbook_status_events is append-only');
END;

CREATE TRIGGER playbook_status_events_no_delete
BEFORE DELETE ON playbook_status_events
BEGIN
  SELECT RAISE(ABORT, 'playbook_status_events is append-only');
END;

CREATE TABLE arena_cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_digest TEXT NOT NULL UNIQUE CHECK (length(case_digest) = 64),
  case_json TEXT NOT NULL CHECK (length(case_json) > 0),
  source TEXT NOT NULL CHECK (source IN ('synthetic', 'recorded', 'external')),
  label TEXT NOT NULL CHECK (label IN ('synthetic', 'recorded', 'external')),
  split TEXT NOT NULL CHECK (split IN ('public', 'heldout')),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0)
);

CREATE TRIGGER arena_cases_no_update
BEFORE UPDATE ON arena_cases
BEGIN
  SELECT RAISE(ABORT, 'arena_cases is append-only');
END;

CREATE TRIGGER arena_cases_no_delete
BEFORE DELETE ON arena_cases
BEGIN
  SELECT RAISE(ABORT, 'arena_cases is append-only');
END;

-- Canonical immutable measurements: comparator-independent, keyed by the
-- executor tuple including model_id. Verdicts live in a separate append-only table.
CREATE TABLE arena_results (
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

CREATE INDEX idx_arena_results_owner
  ON arena_results (owner, created_at DESC);

CREATE TRIGGER arena_results_no_update
BEFORE UPDATE ON arena_results
BEGIN
  SELECT RAISE(ABORT, 'arena_results is append-only');
END;

CREATE TRIGGER arena_results_no_delete
BEFORE DELETE ON arena_results
BEGIN
  SELECT RAISE(ABORT, 'arena_results is append-only');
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
