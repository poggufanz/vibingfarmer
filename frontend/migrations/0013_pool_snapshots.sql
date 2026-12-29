-- 0013: Append-only pool observations recorded by the keeper cron through the
-- protected Pages ingest endpoint (POST /api/agent-index?action=pool-snapshot).
-- Additive only — never alters or drops 0001..0012 tables.
-- Exact base-unit integers are TEXT so 128-bit values survive JS/JSON; decimals are
-- stored separately and NULL values always carry a reason code.
CREATE TABLE pool_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  network_id TEXT NOT NULL CHECK (length(network_id) > 0),
  pool_address TEXT NOT NULL CHECK (length(pool_address) > 0),
  vault_address TEXT NOT NULL CHECK (length(vault_address) > 0),
  scheduled_at TEXT NOT NULL CHECK (length(scheduled_at) > 0),
  observed_at TEXT NOT NULL CHECK (length(observed_at) > 0),
  source TEXT NOT NULL CHECK (length(source) > 0),
  utilization_bps INTEGER CHECK (utilization_bps IS NULL OR (utilization_bps BETWEEN 0 AND 10000)),
  utilization_reason TEXT,
  free_balance_units TEXT CHECK (
    free_balance_units IS NULL OR (length(free_balance_units) > 0 AND free_balance_units NOT GLOB '*[^0-9]*')
  ),
  free_balance_decimals INTEGER NOT NULL CHECK (free_balance_decimals >= 0),
  free_balance_reason TEXT,
  pps_units TEXT CHECK (
    pps_units IS NULL OR (length(pps_units) > 0 AND pps_units NOT GLOB '*[^0-9]*')
  ),
  pps_decimals INTEGER NOT NULL CHECK (pps_decimals >= 0),
  pps_reason TEXT,
  ledger_seq INTEGER CHECK (ledger_seq IS NULL OR ledger_seq >= 1),
  ledger_reason TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  CHECK (utilization_bps IS NOT NULL OR utilization_reason IS NOT NULL),
  CHECK (free_balance_units IS NOT NULL OR free_balance_reason IS NOT NULL),
  CHECK (pps_units IS NOT NULL OR pps_reason IS NOT NULL),
  CHECK (ledger_seq IS NOT NULL OR ledger_reason IS NOT NULL),
  UNIQUE (network_id, pool_address, vault_address, scheduled_at)
);

CREATE INDEX idx_pool_snapshots_pool_time
  ON pool_snapshots (network_id, pool_address, vault_address, scheduled_at DESC);

CREATE TRIGGER pool_snapshots_no_update
BEFORE UPDATE ON pool_snapshots
BEGIN
  SELECT RAISE(ABORT, 'pool_snapshots is append-only');
END;

CREATE TRIGGER pool_snapshots_no_delete
BEFORE DELETE ON pool_snapshots
BEGIN
  SELECT RAISE(ABORT, 'pool_snapshots is append-only');
END;
