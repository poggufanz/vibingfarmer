-- 0012: Persistent PnL & Principal Ledger (Stitch #39).
-- Additive only — never alters or drops 0001..0011 tables.
--
-- Append-only ledger of confirmed autofarm_vault `vault_deposit` and `vault_redeem`
-- contract events, plus dedicated vault-event indexer cursor & gap tables.
-- Vault cursors live in their own table (`vault_pnl_index_cursors`) rather than
-- `agent_index_sources` so that `coverageProof()` for AGENT_CREATORS (funding_router /
-- registry contracts) is never polluted by an unrecognized source_id.

CREATE TABLE vault_position_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  network_id TEXT NOT NULL,
  owner_address TEXT NOT NULL,
  agent_address TEXT NOT NULL,
  vault_address TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('deposit', 'redeem')),
  assets_units TEXT NOT NULL CHECK (
    length(assets_units) > 0 AND assets_units NOT GLOB '*[^0-9]*'
  ),
  shares_units TEXT NOT NULL CHECK (
    length(shares_units) > 0 AND shares_units NOT GLOB '*[^0-9]*'
  ),
  pps_units TEXT CHECK (
    pps_units IS NULL OR (length(pps_units) > 0 AND pps_units NOT GLOB '*[^0-9]*')
  ),
  ledger_seq INTEGER NOT NULL CHECK (ledger_seq >= 1),
  closed_at TEXT,
  tx_hash TEXT NOT NULL CHECK (length(tx_hash) > 0),
  event_index INTEGER NOT NULL CHECK (event_index >= 0),
  source TEXT NOT NULL CHECK (source IN ('chain-indexed', 'rpc-verified')),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  UNIQUE (network_id, tx_hash, event_index)
);

CREATE INDEX idx_vault_position_events_owner_ledger
  ON vault_position_events (network_id, owner_address, ledger_seq DESC);

CREATE INDEX idx_vault_position_events_agent_ledger
  ON vault_position_events (network_id, agent_address, ledger_seq DESC);

CREATE TRIGGER vault_position_events_no_update
BEFORE UPDATE ON vault_position_events
BEGIN
  SELECT RAISE(ABORT, 'vault_position_events is append-only');
END;

CREATE TRIGGER vault_position_events_no_delete
BEFORE DELETE ON vault_position_events
BEGIN
  SELECT RAISE(ABORT, 'vault_position_events is append-only');
END;

-- Dedicated vault-event indexer checkpoint per (network_id, vault_address).
-- Tracks exact indexed ledger range and provider bounds so GET /api/agent-index/pnl
-- can honestly report coverage.status ('complete' | 'partial' | 'unavailable') and
-- coverage.indexedThroughLedger without interfering with AGENT_CREATORS coverageProof.
CREATE TABLE vault_pnl_index_cursors (
  network_id TEXT NOT NULL,
  vault_address TEXT NOT NULL,
  indexed_from_ledger INTEGER NOT NULL CHECK (indexed_from_ledger >= 1),
  indexed_through_ledger INTEGER NOT NULL,
  finalized_through_ledger INTEGER NOT NULL,
  reported_oldest_ledger INTEGER,
  reported_latest_ledger INTEGER,
  cursor TEXT,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error')),
  last_success_at TEXT,
  last_error_at TEXT,
  last_error_message TEXT,
  PRIMARY KEY (network_id, vault_address),
  CHECK (indexed_through_ledger >= indexed_from_ledger - 1),
  CHECK (finalized_through_ledger <= indexed_through_ledger),
  CHECK (finalized_through_ledger >= indexed_from_ledger - 1)
);

-- Explicit inclusive missing ledger ranges for vault position event indexing
-- (e.g. RPC retention floor clamp or unmapped agent membership).
CREATE TABLE vault_pnl_index_gaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  network_id TEXT NOT NULL,
  vault_address TEXT NOT NULL,
  from_ledger INTEGER NOT NULL CHECK (from_ledger >= 1),
  through_ledger INTEGER NOT NULL CHECK (through_ledger >= from_ledger),
  reason TEXT NOT NULL CHECK (length(reason) > 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  opened_at TEXT NOT NULL CHECK (length(opened_at) > 0),
  closed_at TEXT,
  FOREIGN KEY (network_id, vault_address)
    REFERENCES vault_pnl_index_cursors (network_id, vault_address)
);

CREATE INDEX idx_vault_pnl_index_gaps_open
  ON vault_pnl_index_gaps (network_id, vault_address, status)
  WHERE status = 'open';
