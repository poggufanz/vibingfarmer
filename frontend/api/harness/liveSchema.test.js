import { it, expect } from 'vitest'
import { createRequire } from 'node:module'
import { readdirSync, readFileSync } from 'node:fs'
import { ingestLive } from './liveIngest.js'
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const digest = 'a'.repeat(64),
  permission = 'b'.repeat(64),
  run = 'c'.repeat(64)
it.each([false, true])('applies 0001–0016 with prior shadow data %s', (prior) => {
  const db = new DatabaseSync(':memory:')
  try {
    for (const file of readdirSync('migrations')
      .filter((f) => /^00(0\d|1[0-6])_/.test(f))
      .sort()) {
      if (prior && file.startsWith('0016'))
        db.exec(`INSERT INTO harness_shadow_subscriptions VALUES('s','Go','${digest}','rules-only','active','t','t');
 INSERT INTO harness_runs(run_id,subscription_id,owner,playbook_digest,mode,tick_key,tick_kind,is_shadow,status,model_id,created_at,updated_at)
 VALUES('shadow','s','Go','${digest}','rules-only','k','entry',1,'HELD','rules','t','t');`)
      db.exec(readFileSync('migrations/' + file, 'utf8'))
    }
    if (prior) expect(db.prepare('SELECT is_shadow FROM harness_runs').get().is_shadow).toBe(1)
    db.exec(`INSERT INTO harness_signer_sets VALUES('s','Go','${digest}','rules-only','${permission}','${run}','issued','t','t');
 INSERT INTO harness_grants VALUES('${permission}','Go','${digest}','rules-only','s','router','guard','vault','token','agent','guardian','100','10',100,'${digest}','active',0,'t','t');`)
    expect(db.prepare('SELECT status FROM harness_signer_sets').get().status).toBe('bound')
    expect(() =>
      db.exec("UPDATE harness_grants SET initial_per_execution_max_units='11'")
    ).toThrow()
    const audit = (hash, index) =>
      db
        .prepare(
          `INSERT INTO harness_grant_actions
          (tx_hash,permission_id,playbook_digest,action,ledger_seq,tx_index,created_at)
          VALUES(?,?,?,?,?,?,?)`
        )
        .run(hash, permission, digest, 'pause', 12, index, 't')
    audit(digest, 1)
    audit(run, 3)
    expect(() => audit(permission, 2)).toThrow()
    expect(() => audit(run, 4)).toThrow()
    db.exec(`INSERT INTO harness_live_runs(run_id,permission_id,owner,playbook_digest,mode,tick_key,tick_kind,step,status,created_at,updated_at)
 VALUES('${run}','${permission}','Go','${digest}','rules-only','k','entry',0,'OBSERVING','t','t');
 INSERT INTO harness_live_run_events VALUES(NULL,'${run}',0,0,'OBSERVING',NULL,NULL,'t',NULL,0,NULL,NULL);`)
    const advance = (status) => db.prepare('UPDATE harness_live_runs SET status=?').run(status)
    expect(() => advance('COMMITTED')).toThrow()
    for (const state of [
      'PROPOSED',
      'VALIDATED',
      'RESERVED',
      'SUBMITTED',
      'UNKNOWN',
      'RESERVED',
      'SUBMITTED',
      'UNKNOWN',
      'COMMITTED',
    ])
      advance(state)
    expect(() => advance('FAILED')).toThrow()
    for (const table of ['harness_live_runs', 'harness_live_run_events', 'harness_grant_actions']) {
      expect(() => db.exec('DELETE FROM ' + table)).toThrow()
      expect(() => db.exec('UPDATE ' + table + ' SET created_at=created_at')).toThrow()
    }
  } finally {
    db.close()
  }
})

it('requires exact positive i128 text only for withdrawal receipts and protects it from replacement', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(readFileSync('migrations/0016_harness_live_grants.sql', 'utf8'))
    db.exec(`INSERT INTO harness_signer_sets VALUES('s','Go','${digest}','rules-only','${permission}','${run}','issued','t','t');
      INSERT INTO harness_grants VALUES('${permission}','Go','${digest}','rules-only','s','router','guard','vault','token','agent','guardian','100','10',100,'${digest}','active',0,'t','t');`)
    const receipt = db.prepare(`INSERT OR REPLACE INTO harness_grant_actions
      (tx_hash,permission_id,playbook_digest,action,ledger_seq,tx_index,created_at,swept_amount_units)
      VALUES(?,?,?,?,?,1,'t',?)`)
    const write = (amount, action = 'owner_withdraw', ledger = 12) =>
      receipt.run(run, permission, digest, action, ledger, amount)
    const maximum = (1n << 127n) - 1n
    for (const amount of [
      null,
      '',
      '0',
      '-1',
      '01',
      '1.0',
      '1e5',
      '1\u0000',
      ' 1',
      String(maximum + 1n),
      '9'.repeat(40),
    ])
      expect(() => write(amount)).toThrow(/CHECK/)
    expect(() => write('1', 'pause')).toThrow(/CHECK/)
    expect(db.prepare('SELECT agent_revoked FROM harness_grants').get().agent_revoked).toBe(0)
    write(String(maximum))
    expect(() => write('123', 'owner_withdraw', 13)).toThrow(/protected history/)
    expect(() => db.exec("UPDATE harness_grant_actions SET swept_amount_units='1'")).toThrow()
    expect(() => db.exec('DELETE FROM harness_grant_actions')).toThrow()
    expect(
      db.prepare('SELECT swept_amount_units FROM harness_grant_actions').get().swept_amount_units
    ).toBe(String(maximum))
    expect(db.prepare('SELECT agent_revoked FROM harness_grants').get().agent_revoked).toBe(1)
  } finally {
    db.close()
  }
})

function liveFixture() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA recursive_triggers=OFF')
  db.exec(readFileSync('migrations/0016_harness_live_grants.sql', 'utf8'))
  db.exec(`INSERT INTO harness_signer_sets VALUES('s','Go','${digest}','rules-only','${permission}','${run}','issued','t','t');
 INSERT INTO harness_grants VALUES('${permission}','Go','${digest}','rules-only','s','router','guard','vault','token','agent','guardian','100','10',100,'${digest}','active',0,'t','t');`)
  const d1 = {
    prepare: (sql) => ({
      bind: (...args) => ({
        first: () => db.prepare(sql).get(...args),
        all: () => ({ results: db.prepare(sql).all(...args) }),
        run: () => db.prepare(sql).run(...args),
      }),
    }),
    batch: (statements) => {
      db.exec('BEGIN')
      try {
        for (const statement of statements) statement.run()
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
  const first = {
    run_id: run,
    permission_id: permission,
    owner: 'Go',
    playbook_digest: digest,
    mode: 'rules-only',
    tick_key: 'first',
    tick_kind: 'entry',
    step: 0,
    seq: 0,
    status: 'OBSERVING',
    cost_tokens: 0,
    created_at: 't',
    updated_at: 't',
  }
  return { db, d1, first }
}

it('protects every grant and signer identity from REPLACE while allowing new bindings and audited rotation', () => {
  const { db } = liveFixture()
  try {
    const signer = db.prepare(`INSERT OR REPLACE INTO harness_signer_sets
      VALUES(?,'Go',?,'rules-only',?,?,'issued','new','new')`)
    signer.run('s2', digest, run, permission)
    const grant = db.prepare(`INSERT OR REPLACE INTO harness_grants
      VALUES(?,'Go',?,'rules-only',?,'router','other-guard','vault','token',?,'other-guardian','100','10',100,?,'active',0,'new','new')`)
    const bindings = () => ({
      grants: db.prepare('SELECT * FROM harness_grants ORDER BY permission_id').all(),
      keys: db.prepare('SELECT * FROM harness_signer_sets ORDER BY id').all(),
    })
    const before = bindings()
    for (const [id, set, agent, tx] of [
      [permission, 's2', 'other-agent', run],
      [run, 's', 'other-agent', run],
      [run, 's2', 'agent', run],
      [run, 's2', 'other-agent', digest],
    ]) {
      expect(() => grant.run(id, digest, set, agent, tx)).toThrow(
        /protected history|invalid binding/
      )
      expect(bindings()).toEqual(before)
    }
    expect(() => signer.run('s', digest, run, permission)).toThrow(/protected history/)
    expect(bindings()).toEqual(before)
    grant.run(run, digest, 's2', 'other-agent', run)
    const bound = bindings()
    expect(bound.keys.map((s) => s.status)).toEqual(['bound', 'bound'])
    expect(() => signer.run('s2', digest, permission, run)).toThrow(/protected history/)
    expect(bindings()).toEqual(bound)
    db.prepare(
      `INSERT INTO harness_grant_actions
      (tx_hash,permission_id,playbook_digest,action,ledger_seq,tx_index,created_at,guard_address,guardian_address)
      VALUES(?,?,?,'set_playbook',10,1,'t','rotated','rotated-guardian')`
    ).run(permission, permission, digest)
    expect(
      db.prepare('SELECT * FROM harness_grants WHERE permission_id=?').get(permission)
    ).toMatchObject({
      guard_address: 'rotated',
      guardian_address: 'rotated-guardian',
      signer_set_id: 's',
    })
  } finally {
    db.close()
  }
})

it('exposes no hidden rowid for replacement of grants, keys, receipts or events', () => {
  const { db } = liveFixture()
  try {
    for (const table of [
      'harness_signer_sets',
      'harness_grants',
      'harness_grant_actions',
      'harness_live_run_events',
    ]) {
      expect(() => db.exec(`INSERT OR REPLACE INTO ${table}(rowid) VALUES(1)`)).toThrow(
        /no column named rowid/
      )
    }
  } finally {
    db.close()
  }
})

it('prevents REPLACE of terminal runs and journal events with recursive triggers off and preserves replay', async () => {
  const { db, d1, first } = liveFixture()
  try {
    const batch = [first, { ...first, seq: 1, status: 'HELD', action: 'hold', amount_units: '0' }]
    expect((await ingestLive(d1, batch)).status).toBe(200)
    const history = () => ({
      runs: db.prepare('SELECT * FROM harness_live_runs ORDER BY id').all(),
      events: db.prepare('SELECT * FROM harness_live_run_events ORDER BY seq').all(),
    })
    const before = history()
    expect(before.runs[0].status).toBe('HELD')
    expect(before.events[0].status).toBe('OBSERVING')
    const replaceRun = db.prepare(`INSERT OR REPLACE INTO harness_live_runs
      (id,run_id,permission_id,owner,playbook_digest,mode,tick_key,tick_kind,step,status,created_at,updated_at)
      VALUES(?,?,?,'Go',?,'rules-only',?,'entry',0,'COMMITTED','new','new')`)
    const otherRun = 'd'.repeat(64)
    for (const [id, runId, tick] of [
      [before.runs[0].id, otherRun, 'different'],
      [null, run, 'different'],
      [null, otherRun, first.tick_key],
    ]) {
      expect(() => replaceRun.run(id, runId, permission, digest, tick)).toThrow(/protected history/)
      expect(history()).toEqual(before)
    }
    const replaceEvent = db.prepare(`INSERT OR REPLACE INTO harness_live_run_events
      (run_id,seq,step,status,created_at,leg_attempts)
      VALUES(?,?,0,'COMMITTED','new',1)`)
    expect(() => replaceEvent.run(run, 0)).toThrow(/protected history/)
    expect(history()).toEqual(before)
    expect(() => db.exec('DELETE FROM harness_live_run_ids')).toThrow(/protected history/)
    expect(() => db.exec('UPDATE harness_live_run_ids SET id=5')).toThrow(/protected history/)
    expect((await ingestLive(d1, batch)).status).toBe(200)
    expect(history()).toEqual(before)
    expect(
      (await ingestLive(d1, [{ ...first, run_id: otherRun, tick_key: 'different' }])).status
    ).toBe(200)
  } finally {
    db.close()
  }
})

it('rejects live action mutations in SQLite and ingest, including UNKNOWN to FAILED', async () => {
  const { db, d1, first } = liveFixture()
  const unknownRunId = 'd'.repeat(64),
    firstTx = 'e'.repeat(64),
    innerHash = 'f'.repeat(64)
  try {
    expect((await ingestLive(d1, [{ ...first, action: 'act' }])).status).toBe(409)
    expect((await ingestLive(d1, [first])).status).toBe(200)
    expect(
      (await ingestLive(d1, [{ ...first, seq: 1, status: 'PROPOSED', action: 'hold' }])).status
    ).toBe(409)
    expect(
      db.prepare('SELECT action FROM harness_live_runs WHERE run_id=?').get(run).action
    ).toBeNull()

    db.exec(`INSERT INTO harness_live_runs(run_id,permission_id,owner,playbook_digest,mode,tick_key,tick_kind,step,status,action,amount_units,tx_hash,inner_hash,decision_digest,tx_max_ledger,created_at,updated_at)
 VALUES('${unknownRunId}','${permission}','Go','${digest}','rules-only','unknown','entry',0,'UNKNOWN','act','7','${firstTx}','${innerHash}','${digest}',45,'t','t');
 INSERT INTO harness_live_run_events VALUES(NULL,'${unknownRunId}',0,0,'UNKNOWN','${firstTx}',NULL,'t','7',1,'${innerHash}',NULL);`)
    const failed = {
      run_id: unknownRunId,
      permission_id: permission,
      owner: 'Go',
      playbook_digest: digest,
      mode: 'rules-only',
      tick_key: 'unknown',
      tick_kind: 'entry',
      step: 0,
      seq: 1,
      status: 'FAILED',
      action: 'exit_all',
      amount_units: '7',
      reason_code: 'rpc_failed',
      tx_hash: firstTx,
      inner_hash: innerHash,
      decision_digest: digest,
      tx_max_ledger: 45,
      evidence_summary_json: null,
      kernel_decision_json: null,
      leg_attempts: 1,
      failure_ledger: 42,
      step_unused: true,
      cost_tokens: 0,
      created_at: 't',
      updated_at: 't',
    }
    expect(() =>
      db
        .prepare(
          `UPDATE harness_live_runs SET status='FAILED',action='exit_all',
        reason_code='rpc_failed',step_unused=1,failure_ledger=42 WHERE run_id=?`
        )
        .run(unknownRunId)
    ).toThrow()
    expect((await ingestLive(d1, [failed], async () => true)).status).toBe(409)
    expect((await ingestLive(d1, [{ ...failed, action: 'act' }], async () => true)).status).toBe(
      200
    )
    expect(
      db.prepare('SELECT action,status FROM harness_live_runs WHERE run_id=?').get(unknownRunId)
    ).toMatchObject({ action: 'act', status: 'FAILED' })
    expect(() =>
      db.prepare("UPDATE harness_live_runs SET action='hold' WHERE run_id=?").run(unknownRunId)
    ).toThrow()
  } finally {
    db.close()
  }
})
