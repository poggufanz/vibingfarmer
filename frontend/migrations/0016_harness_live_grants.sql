-- Testnet execution is isolated from shadow snapshots. All amounts are base units.
-- REPLACE can bypass delete triggers with recursive_triggers off. Use the natural
-- keys as the only insert identities where possible, with no hidden rowid.
CREATE TABLE harness_signer_sets (
  id TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL CHECK(owner GLOB 'G*'),
  playbook_digest TEXT NOT NULL CHECK(length(playbook_digest)=64 AND playbook_digest NOT GLOB '*[^0-9a-f]*'),
  mode TEXT NOT NULL CHECK(mode IN ('rules-only','with-model')),
  entry_pubkey_hex TEXT NOT NULL CHECK(length(entry_pubkey_hex)=64 AND entry_pubkey_hex NOT GLOB '*[^0-9a-f]*'),
  exit_pubkey_hex TEXT NOT NULL CHECK(length(exit_pubkey_hex)=64 AND exit_pubkey_hex NOT GLOB '*[^0-9a-f]*'),
  status TEXT NOT NULL CHECK(status IN ('issued','bound','revoked')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(entry_pubkey_hex <> exit_pubkey_hex)
) WITHOUT ROWID;
CREATE TRIGGER harness_signer_sets_no_replace BEFORE INSERT ON harness_signer_sets
WHEN EXISTS (SELECT 1 FROM harness_signer_sets WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT,'protected history'); END;
CREATE TRIGGER harness_signer_sets_immutable BEFORE UPDATE ON harness_signer_sets
WHEN OLD.id IS NOT NEW.id
  OR OLD.owner IS NOT NEW.owner
  OR OLD.playbook_digest IS NOT NEW.playbook_digest
  OR OLD.mode IS NOT NEW.mode
  OR OLD.entry_pubkey_hex IS NOT NEW.entry_pubkey_hex
  OR OLD.exit_pubkey_hex IS NOT NEW.exit_pubkey_hex
  OR OLD.created_at IS NOT NEW.created_at
BEGIN SELECT RAISE(ABORT,'immutable identity'); END;

CREATE TABLE harness_grants (
  permission_id TEXT NOT NULL CHECK(length(permission_id)=64 AND permission_id NOT GLOB '*[^0-9a-f]*') PRIMARY KEY,
  owner TEXT NOT NULL CHECK(owner GLOB 'G*'),
  playbook_digest TEXT NOT NULL CHECK(length(playbook_digest)=64 AND playbook_digest NOT GLOB '*[^0-9a-f]*'),
  mode TEXT NOT NULL CHECK(mode IN ('rules-only','with-model')),
  signer_set_id TEXT NOT NULL UNIQUE REFERENCES harness_signer_sets(id),
  router_address TEXT NOT NULL,
  guard_address TEXT NOT NULL,
  vault_address TEXT NOT NULL,
  token_address TEXT NOT NULL,
  agent_address TEXT NOT NULL UNIQUE,
  guardian_address TEXT NOT NULL,
  mandate_ceiling_units TEXT NOT NULL CHECK(mandate_ceiling_units GLOB '[1-9]*' AND mandate_ceiling_units NOT GLOB '*[^0-9]*'),
  initial_per_execution_max_units TEXT NOT NULL CHECK(initial_per_execution_max_units GLOB '[1-9]*' AND initial_per_execution_max_units NOT GLOB '*[^0-9]*'),
  live_until_ledger INTEGER NOT NULL CHECK(live_until_ledger > 0),
  grant_tx_hash TEXT NOT NULL CHECK(length(grant_tx_hash)=64 AND grant_tx_hash NOT GLOB '*[^0-9a-f]*') UNIQUE,
  router_status TEXT NOT NULL CHECK(router_status IN ('active','paused','revoked')),
  agent_revoked INTEGER NOT NULL DEFAULT 0 CHECK(agent_revoked IN (0,1)),
  status TEXT GENERATED ALWAYS AS (CASE WHEN agent_revoked=1 THEN 'revoked' ELSE router_status END) STORED,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX harness_grant_owner ON harness_grants(owner,updated_at);
CREATE TRIGGER harness_grants_no_replace BEFORE INSERT ON harness_grants
WHEN EXISTS (SELECT 1 FROM harness_grants WHERE permission_id=NEW.permission_id
  OR signer_set_id=NEW.signer_set_id OR agent_address=NEW.agent_address OR grant_tx_hash=NEW.grant_tx_hash)
BEGIN SELECT RAISE(ABORT,'protected history'); END;
CREATE TRIGGER harness_grants_immutable BEFORE UPDATE ON harness_grants
WHEN OLD.permission_id IS NOT NEW.permission_id
  OR OLD.owner IS NOT NEW.owner
  OR OLD.signer_set_id IS NOT NEW.signer_set_id
  OR OLD.mode IS NOT NEW.mode
  OR OLD.router_address IS NOT NEW.router_address
  OR OLD.vault_address IS NOT NEW.vault_address
  OR OLD.token_address IS NOT NEW.token_address
  OR OLD.agent_address IS NOT NEW.agent_address
  OR OLD.mandate_ceiling_units IS NOT NEW.mandate_ceiling_units
  OR OLD.initial_per_execution_max_units IS NOT NEW.initial_per_execution_max_units
  OR OLD.live_until_ledger IS NOT NEW.live_until_ledger
  OR OLD.grant_tx_hash IS NOT NEW.grant_tx_hash
  OR OLD.created_at IS NOT NEW.created_at
BEGIN SELECT RAISE(ABORT,'immutable identity'); END;

CREATE TRIGGER harness_bind BEFORE INSERT ON harness_grants
BEGIN
  SELECT RAISE(ABORT,'invalid binding') WHERE NOT EXISTS (
    SELECT 1 FROM harness_signer_sets WHERE id=NEW.signer_set_id AND status='issued'
    AND owner=NEW.owner AND playbook_digest=NEW.playbook_digest AND mode=NEW.mode
  );
END;
CREATE TRIGGER harness_bound AFTER INSERT ON harness_grants
BEGIN
  UPDATE harness_signer_sets SET status='bound',updated_at=NEW.updated_at WHERE id=NEW.signer_set_id;
END;

CREATE TABLE harness_grant_actions (
  tx_hash TEXT NOT NULL CHECK(length(tx_hash)=64 AND tx_hash NOT GLOB '*[^0-9a-f]*') PRIMARY KEY,
  permission_id TEXT NOT NULL REFERENCES harness_grants(permission_id),
  playbook_digest TEXT NOT NULL CHECK(length(playbook_digest)=64 AND playbook_digest NOT GLOB '*[^0-9a-f]*'),
  action TEXT NOT NULL CHECK(action IN ('grant_h','set_playbook','pause','unpause','lower','revoke_h','owner_withdraw')),
  ledger_seq INTEGER NOT NULL CHECK(ledger_seq>0),
  tx_index INTEGER NOT NULL CHECK(tx_index>=0),
  created_at TEXT NOT NULL,
  guard_address TEXT,
  guardian_address TEXT,
  max_level INTEGER,
  swept_amount_units TEXT,
  -- Keep the full positive i128 as decimal text. SQLite integers are only 64 bits.
  CHECK((action='owner_withdraw' AND typeof(swept_amount_units)='text'
    AND swept_amount_units GLOB '[1-9]*' AND swept_amount_units NOT GLOB '*[^0-9]*'
    AND instr(swept_amount_units,char(0))=0
    AND (length(swept_amount_units)<39 OR
      (length(swept_amount_units)=39 AND swept_amount_units<='170141183460469231731687303715884105727')))
    OR (action!='owner_withdraw' AND swept_amount_units IS NULL)),
  CHECK((action='lower' AND max_level IS NOT NULL AND max_level>=0) OR (action!='lower' AND max_level IS NULL)),
  CHECK(action!='set_playbook' OR (guard_address IS NOT NULL AND guardian_address IS NOT NULL)),
  UNIQUE(permission_id,ledger_seq,tx_index)
) WITHOUT ROWID;
CREATE TRIGGER harness_grant_actions_no_replace BEFORE INSERT ON harness_grant_actions
WHEN EXISTS (SELECT 1 FROM harness_grant_actions WHERE tx_hash=NEW.tx_hash
  OR (permission_id,ledger_seq,tx_index)=(NEW.permission_id,NEW.ledger_seq,NEW.tx_index))
BEGIN SELECT RAISE(ABORT,'protected history'); END;
CREATE TRIGGER harness_action_digest BEFORE INSERT ON harness_grant_actions
WHEN NEW.action NOT IN ('set_playbook','owner_withdraw') AND NEW.playbook_digest IS NOT
  (SELECT playbook_digest FROM harness_grants WHERE permission_id=NEW.permission_id)
BEGIN SELECT RAISE(ABORT,'grant changed during verification'); END;

CREATE TRIGGER harness_order BEFORE INSERT ON harness_grant_actions
WHEN EXISTS (SELECT 1 FROM harness_grant_actions WHERE permission_id=NEW.permission_id
  AND ((action='owner_withdraw')=(NEW.action='owner_withdraw') OR action='grant_h')
  AND (ledger_seq,tx_index)>=(NEW.ledger_seq,NEW.tx_index))
BEGIN SELECT RAISE(ABORT,'stale action'); END;

CREATE TRIGGER guard_binding BEFORE UPDATE OF guard_address,guardian_address ON harness_grants
WHEN NOT EXISTS (SELECT 1 FROM harness_grant_actions a WHERE a.permission_id=OLD.permission_id
  AND a.action='set_playbook' AND a.guard_address=NEW.guard_address AND a.guardian_address=NEW.guardian_address
  AND a.tx_hash=(SELECT tx_hash FROM harness_grant_actions WHERE permission_id=OLD.permission_id AND action!='owner_withdraw' ORDER BY ledger_seq DESC,tx_index DESC LIMIT 1))
BEGIN SELECT RAISE(ABORT,'unaudited binding'); END;
CREATE TRIGGER apply_binding AFTER INSERT ON harness_grant_actions WHEN NEW.action='set_playbook'
BEGIN
  UPDATE harness_grants SET guard_address=NEW.guard_address,guardian_address=NEW.guardian_address WHERE permission_id=NEW.permission_id;
END;
-- Agent revocation is terminal, independent of router pause/version ordering.
CREATE TRIGGER record_agent_revocation AFTER INSERT ON harness_grant_actions
WHEN NEW.action='owner_withdraw'
BEGIN
  UPDATE harness_grants SET agent_revoked=1, updated_at=MAX(updated_at,NEW.created_at)
  WHERE permission_id=NEW.permission_id;
END;
CREATE TRIGGER keep_agent_revoked BEFORE UPDATE OF agent_revoked ON harness_grants
WHEN NEW.agent_revoked<OLD.agent_revoked OR NOT EXISTS
  (SELECT 1 FROM harness_grant_actions WHERE permission_id=OLD.permission_id AND action='owner_withdraw')
BEGIN SELECT RAISE(ABORT,'invalid agent revocation'); END;

CREATE TABLE harness_live_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL CHECK(length(run_id)=64 AND run_id NOT GLOB '*[^0-9a-f]*') UNIQUE,
  permission_id TEXT NOT NULL REFERENCES harness_grants(permission_id),
  owner TEXT NOT NULL CHECK(owner GLOB 'G*'),
  playbook_digest TEXT NOT NULL CHECK(length(playbook_digest)=64 AND playbook_digest NOT GLOB '*[^0-9a-f]*'),
  mode TEXT NOT NULL CHECK(mode IN ('rules-only','with-model')),
  tick_key TEXT NOT NULL CHECK(length(tick_key)>0),
  tick_kind TEXT NOT NULL CHECK(tick_kind IN ('entry','exit')),
  step INTEGER NOT NULL CHECK(step>=0),
  status TEXT NOT NULL CHECK(status IN ('OBSERVING','PROPOSED','VALIDATED','RESERVED','SUBMITTED','COMMITTED','HELD','FAILED','UNKNOWN')),
  action TEXT CHECK(action IN ('act','exit_all','hold')),
  amount_units TEXT CHECK(length(amount_units)>0 AND amount_units NOT GLOB '*[^0-9]*'),
  reason_code TEXT,
  decision_digest TEXT CHECK(length(decision_digest)=64 AND decision_digest NOT GLOB '*[^0-9a-f]*'),
  tx_hash TEXT CHECK(length(tx_hash)=64 AND tx_hash NOT GLOB '*[^0-9a-f]*'),
  tx_max_ledger INTEGER CHECK(tx_max_ledger>0),
  cost_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cost_tokens>=0),
  model_id TEXT,
  evidence_summary_json TEXT,
  proposal_json TEXT,
  kernel_decision_json TEXT,
  failure_ledger INTEGER CHECK(typeof(failure_ledger)='integer' AND failure_ledger>0 OR failure_ledger IS NULL),
  inner_hash TEXT CHECK(length(inner_hash)=64 AND inner_hash NOT GLOB '*[^0-9a-f]*'),
  step_unused INTEGER CHECK(step_unused IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner,run_id),
  UNIQUE(permission_id,tick_key),
  UNIQUE(permission_id,run_id,step)
);
CREATE TRIGGER harness_live_runs_no_replace BEFORE INSERT ON harness_live_runs
WHEN EXISTS (SELECT 1 FROM harness_live_runs WHERE run_id=NEW.run_id
  OR (permission_id,tick_key)=(NEW.permission_id,NEW.tick_key))
BEGIN SELECT RAISE(ABORT,'protected history'); END;
-- Runs retain their ordered AUTOINCREMENT id. It is only defined AFTER INSERT,
-- when an explicit replacement must still abort the entire statement.
CREATE TABLE harness_live_run_ids (id INTEGER PRIMARY KEY) WITHOUT ROWID;
CREATE TRIGGER harness_live_run_id_no_replace AFTER INSERT ON harness_live_runs
BEGIN
  SELECT RAISE(ABORT,'protected history') WHERE EXISTS (SELECT 1 FROM harness_live_run_ids WHERE id=NEW.id);
  INSERT INTO harness_live_run_ids(id) VALUES(NEW.id);
END;
CREATE TRIGGER harness_live_run_ids_no_update BEFORE UPDATE ON harness_live_run_ids
BEGIN SELECT RAISE(ABORT,'protected history'); END;
CREATE TRIGGER harness_live_run_ids_no_delete BEFORE DELETE ON harness_live_run_ids
BEGIN SELECT RAISE(ABORT,'protected history'); END;
CREATE TRIGGER harness_live_runs_immutable BEFORE UPDATE ON harness_live_runs
WHEN OLD.id IS NOT NEW.id
  OR OLD.run_id IS NOT NEW.run_id
  OR OLD.permission_id IS NOT NEW.permission_id
  OR OLD.owner IS NOT NEW.owner
  OR OLD.playbook_digest IS NOT NEW.playbook_digest
  OR OLD.mode IS NOT NEW.mode
  OR OLD.tick_key IS NOT NEW.tick_key
  OR OLD.tick_kind IS NOT NEW.tick_kind
  OR OLD.step IS NOT NEW.step
  OR (OLD.action IS NOT NEW.action AND
      (OLD.action IS NOT NULL OR OLD.status NOT IN ('OBSERVING','PROPOSED')))
  OR OLD.created_at IS NOT NEW.created_at
BEGIN SELECT RAISE(ABORT,'immutable identity'); END;
CREATE TRIGGER harness_live_transition BEFORE UPDATE ON harness_live_runs
WHEN (OLD.action IS NOT NEW.action AND
      (OLD.action IS NOT NULL OR OLD.status NOT IN ('OBSERVING','PROPOSED'))) OR NOT coalesce((
  (OLD.status='OBSERVING' AND NEW.status IN ('HELD','PROPOSED','VALIDATED')) OR
  (OLD.status='PROPOSED' AND NEW.status IN ('HELD','VALIDATED')) OR
  (OLD.status='VALIDATED' AND NEW.status='RESERVED') OR
  (OLD.status='RESERVED' AND NEW.status IN ('SUBMITTED','HELD')) OR
  (OLD.status='SUBMITTED' AND NEW.status IN ('COMMITTED','FAILED','UNKNOWN')) OR
  (OLD.status='SUBMITTED' AND OLD.action='exit_all' AND OLD.tick_kind='exit'
   AND NEW.status='HELD' AND NEW.tx_hash IS NULL AND length(trim(coalesce(NEW.reason_code,'')))>0 AND json_valid(NEW.kernel_decision_json) IS 1
   AND json_extract(NEW.kernel_decision_json,'$.remaining_shares') IS '0'
   AND json_extract(NEW.kernel_decision_json,'$.reserved_units') IS NEW.amount_units AND NEW.amount_units IS NOT NULL
   AND (json_type(NEW.kernel_decision_json,'$.remaining_balance') IS 'null' OR
     (json_type(NEW.kernel_decision_json,'$.remaining_balance') IS 'text'
      AND length(json_extract(NEW.kernel_decision_json,'$.remaining_balance'))>0
      AND json_extract(NEW.kernel_decision_json,'$.remaining_balance') NOT GLOB '*[^0-9]*'))
   AND EXISTS(SELECT 1 FROM harness_live_run_events e JOIN harness_live_run_events prior
     ON prior.run_id=e.run_id AND prior.seq=e.seq-1
     WHERE e.run_id=OLD.run_id AND e.seq=(SELECT MAX(seq) FROM harness_live_run_events WHERE run_id=e.run_id)
       AND e.step=1 AND e.leg_attempts=0 AND e.amount_units=NEW.amount_units AND e.status='RESERVED' AND e.tx_hash IS NULL
       AND prior.step=0 AND prior.status='COMMITTED' AND prior.tx_hash IS NOT NULL)) OR
  (OLD.status='UNKNOWN' AND NEW.status='FAILED' AND NEW.reason_code IS 'rpc_failed'
   AND coalesce(NEW.failure_ledger,0)>0 AND coalesce(length(NEW.tx_hash),0)=64 AND coalesce(length(NEW.inner_hash),0)=64
   AND NEW.inner_hash IS OLD.inner_hash AND (NEW.tx_hash IS OLD.tx_hash OR OLD.tx_hash IS OLD.inner_hash)
   AND (OLD.action IS 'exit_all' OR (OLD.action IS 'act' AND NEW.step_unused IS 1))) OR
  (OLD.status='UNKNOWN' AND NEW.status IN ('COMMITTED','RESERVED'))
),0)
BEGIN SELECT RAISE(ABORT,'illegal transition'); END;

CREATE TABLE harness_live_run_events (
  snapshot_digest TEXT CHECK(length(snapshot_digest)=64),
  run_id TEXT NOT NULL REFERENCES harness_live_runs(run_id),
  seq INTEGER NOT NULL CHECK(seq>=0),
  step INTEGER NOT NULL CHECK(step>=0),
  status TEXT NOT NULL CHECK(status IN ('OBSERVING','PROPOSED','VALIDATED','RESERVED','SUBMITTED','COMMITTED','HELD','FAILED','UNKNOWN')),
  tx_hash TEXT CHECK(length(tx_hash)=64 AND tx_hash NOT GLOB '*[^0-9a-f]*'),
  reason_code TEXT,
  created_at TEXT NOT NULL,
  amount_units TEXT, leg_attempts INTEGER NOT NULL, inner_hash TEXT, failure_ledger INTEGER,
  PRIMARY KEY(run_id,seq)
) WITHOUT ROWID;
CREATE TRIGGER harness_live_run_events_no_replace BEFORE INSERT ON harness_live_run_events
WHEN EXISTS (SELECT 1 FROM harness_live_run_events WHERE (run_id,seq)=(NEW.run_id,NEW.seq))
BEGIN SELECT RAISE(ABORT,'protected history'); END;
CREATE TRIGGER harness_live_runs_no_delete BEFORE delete ON harness_live_runs
BEGIN SELECT RAISE(ABORT,'protected history'); END;
CREATE TRIGGER harness_live_run_events_no_update BEFORE update ON harness_live_run_events
BEGIN SELECT RAISE(ABORT,'protected history'); END;
CREATE TRIGGER harness_live_run_events_no_delete BEFORE delete ON harness_live_run_events
BEGIN SELECT RAISE(ABORT,'protected history'); END;
CREATE TRIGGER harness_grant_actions_no_update BEFORE update ON harness_grant_actions
BEGIN SELECT RAISE(ABORT,'protected history'); END;
CREATE TRIGGER harness_grant_actions_no_delete BEFORE delete ON harness_grant_actions
BEGIN SELECT RAISE(ABORT,'protected history'); END;
