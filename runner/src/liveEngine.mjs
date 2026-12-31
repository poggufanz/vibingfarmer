import { createHash } from 'node:crypto'
import { compilePlaybook } from '../../frontend/src/strategy/playbookCompiler.js'
import { liveAmount } from '../../frontend/src/strategy/liveLimits.js'
import {
  normalizeObservation,
  evaluatePreModelDecision,
  evaluateExitOnlyDecision,
  checkShadowInvariants,
  validateProposalWithKernel,
  callPlannerWithTimeout,
  buildPlannerInput,
  summarizeEvidence,
  DEFAULT_DAILY_OWNER_TOKEN_QUOTA,
} from './decision.mjs'
const digest = (s) => createHash('sha256').update(s).digest('hex')
const measured = (cost) => Number.isSafeInteger(cost) && cost > 0
const terminal = ['COMMITTED', 'FAILED', 'HELD']
export function createLiveEngine({
  db,
  chain,
  modelAdapter,
  quota = DEFAULT_DAILY_OWNER_TOKEN_QUOTA,
  afterTransition,
  clock = Date.now,
}) {
  db.exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS relay_receipts(inner_hash TEXT PRIMARY KEY,outer_hash TEXT NOT NULL);

 CREATE TABLE IF NOT EXISTS live_runs(run_id TEXT PRIMARY KEY,permission_id TEXT,status TEXT,seq INTEGER,snapshot TEXT);
 CREATE UNIQUE INDEX IF NOT EXISTS single_pending ON live_runs(permission_id) WHERE status NOT IN ('HELD','COMMITTED','FAILED');
 CREATE TABLE IF NOT EXISTS live_journal(run_id TEXT,seq INTEGER,step INTEGER,snapshot TEXT,delivered INTEGER DEFAULT 0,PRIMARY KEY(run_id,seq));
 CREATE TRIGGER IF NOT EXISTS live_failure_guard BEFORE UPDATE ON live_runs
 WHEN OLD.status='UNKNOWN' AND NEW.status='FAILED' AND NOT (
 json_extract(NEW.snapshot,'$.reason_code') IS 'rpc_failed' AND
 json_extract(NEW.snapshot,'$.inner_hash') IS json_extract(OLD.snapshot,'$.inner_hash') AND
 length(json_extract(NEW.snapshot,'$.inner_hash')) IS 64 AND
 length(json_extract(NEW.snapshot,'$.tx_hash')) IS 64 AND
 (json_extract(OLD.snapshot,'$.tx_hash') IS json_extract(NEW.snapshot,'$.tx_hash') OR
  json_extract(OLD.snapshot,'$.tx_hash') IS json_extract(OLD.snapshot,'$.inner_hash')) AND
 json_type(NEW.snapshot,'$.failure_ledger') IS 'integer' AND
 json_extract(NEW.snapshot,'$.failure_ledger')>0 AND
 (json_extract(OLD.snapshot,'$.action') IS 'exit_all' OR json_extract(NEW.snapshot,'$.step_unused') IS 1))
 BEGIN SELECT RAISE(ABORT,'missing failure evidence'); END;
 CREATE TRIGGER IF NOT EXISTS live_hold_guard BEFORE UPDATE ON live_runs
 WHEN NEW.status='HELD' AND OLD.status IN ('SUBMITTED','UNKNOWN') AND NOT (
  OLD.status='SUBMITTED' AND json_extract(OLD.snapshot,'$.action') IS 'exit_all'
  AND json_extract(OLD.snapshot,'$.leg') IS 1 AND json_extract(OLD.snapshot,'$.leg_status') IS 'RESERVED'
  AND json_extract(OLD.snapshot,'$.leg_attempts') IS 0 AND json_extract(OLD.snapshot,'$.tx_hash') IS NULL
  AND EXISTS (SELECT 1 FROM live_journal WHERE run_id=OLD.run_id AND seq=OLD.seq-1
    AND step=0 AND json_extract(snapshot,'$.leg_status')='COMMITTED' AND json_extract(snapshot,'$.tx_hash') IS NOT NULL)
 )
 BEGIN SELECT RAISE(ABORT,'already dispatched'); END;`)
  const now = () => new Date(clock()).toISOString()
  const load = (id) =>
    JSON.parse(
      db.prepare('SELECT snapshot FROM live_runs WHERE run_id=?').get(id)?.snapshot ?? 'null'
    )
  const spent = db.prepare(`SELECT COALESCE(SUM(json_extract(snapshot,'$.cost_tokens')),0) AS total
    FROM live_runs WHERE json_extract(snapshot,'$.owner')=?
    AND COALESCE(json_extract(snapshot,'$.quota_day'),substr(json_extract(snapshot,'$.created_at'),1,10))=?`)
  function persist(prev, patch) {
    const r = { ...prev, ...patch, seq: (prev?.seq ?? -1) + 1, updated_at: now() }
    db.exec('BEGIN IMMEDIATE')
    try {
      // Model calls can overlap across grants. Serialize the admission decision
      // with the charge and the proposal, including the cost of a denied call.
      if (r.status === 'PROPOSED' && r.mode === 'with-model') {
        r.quota_day = r.updated_at.slice(0, 10)
        const { total } = spent.get(r.owner, r.quota_day)
        r.quota_allowed =
          Number.isSafeInteger(quota) && total < quota && r.cost_tokens <= quota - total
      }
      const json = JSON.stringify(r)
      if (!prev)
        db.prepare('INSERT INTO live_runs VALUES(?,?,?,?,?)').run(
          r.run_id,
          r.permission_id,
          r.status,
          r.seq,
          json
        )
      else if (
        !db
          .prepare('UPDATE live_runs SET status=?,seq=?,snapshot=? WHERE run_id=? AND seq=?')
          .run(r.status, r.seq, json, r.run_id, prev.seq).changes
      )
        throw new Error('Concurrent tick')
      db.prepare('INSERT INTO live_journal(run_id,seq,step,snapshot) VALUES(?,?,?,?)').run(
        r.run_id,
        r.seq,
        r.leg ?? 0,
        json
      )
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    afterTransition?.(r)
    return r
  }
  async function executeTick(g, tick_key, tick_kind, raw) {
    const run_id = digest(g.permission_id + '|' + tick_key)
    let r = load(run_id)
    if (
      !r &&
      db
        .prepare(
          "SELECT 1 FROM live_runs WHERE permission_id=? AND status NOT IN ('HELD','COMMITTED','FAILED')"
        )
        .get(g.permission_id)
    )
      return null
    const move = (status, patch = {}) => (r = persist(r, { status, leg_status: null, ...patch }))
    if (!r)
      move('OBSERVING', {
        owner: g.owner,
        permission_id: g.permission_id,
        run_id,
        tick_key,
        tick_kind,
        step: 0,
        playbook_digest: g.playbook_digest,
        mode: g.mode,
        created_at: now(),
        cost_tokens: 0,
      })
    if (r.tick_kind !== tick_kind || r.owner !== g.owner || r.mode !== g.mode)
      throw Error('Live run identity mismatch')
    if (terminal.includes(r.status)) return r
    const exit = tick_kind === 'exit'
    const hold = (reason_code) =>
      move('HELD', { reason_code, action: r.action ?? 'hold', amount_units: r.amount_units ?? '0' })
    const stopSweep = (reason_code, balance = null) => {
      if (r.leg !== 1 || r.leg_status !== 'RESERVED' || r.tx_hash || r.leg_attempts !== 0)
        throw Error('Transfer may have been sent')
      return move('HELD', {
        reason_code,
        kernel_decision_json: JSON.stringify({
          remaining_shares: '0',
          reserved_units: r.amount_units,
          remaining_balance: balance == null ? null : String(balance),
        }),
      })
    }
    const receipt = () =>
      db.prepare('SELECT outer_hash FROM relay_receipts WHERE inner_hash=?').get(r.inner_hash)
        ?.outer_hash ?? r.tx_hash
    const finalFailure = (result) =>
      move('FAILED', {
        reason_code: 'rpc_failed',
        tx_hash: result.tx_hash,
        failure_ledger: result.ledger,
        step_unused: !exit,
      })
    if (r.status === 'SUBMITTED' && !['COMMITTED', 'RESERVED'].includes(r.leg_status))
      move('UNKNOWN', { tx_hash: receipt() })
    if (r.status === 'UNKNOWN' && !['COMMITTED', 'RESERVED'].includes(r.leg_status)) {
      if (exit) {
        let result
        try {
          result = await chain.confirm(r)
        } catch {
          return r
        }
        if (result?.tx_hash && r.tx_hash !== r.inner_hash && r.tx_hash !== result.tx_hash) return r
        if (result?.status === 'FAILED') return finalFailure(result)
        if ((result?.status ?? result) !== 'SUCCESS') return r
        const tx_hash = result.tx_hash ?? r.tx_hash
        if (r.leg === 1) return move('COMMITTED', { tx_hash })
        move('RESERVED', { tx_hash, leg: 0, leg_status: 'COMMITTED' })
      } else {
        let proof
        try {
          proof = await chain.stepUsed(g, r)
        } catch {
          return r
        }
        if (proof.used === true) return move('COMMITTED')
        if (proof.used === false && Number.isSafeInteger(proof.ledger)) {
          try {
            const result = await chain.confirm(r)
            if (result?.status === 'FAILED')
              return proof.ledger >= result.ledger ? finalFailure(result) : r
            if (result?.status === 'SUCCESS') return r
          } catch {
            return r
          }
        }
        if (
          proof.used !== false ||
          !Number.isSafeInteger(proof.ledger) ||
          proof.ledger <= r.tx_max_ledger
        )
          return r
        move('RESERVED', { tx_hash: null, tx_max_ledger: proof.ledger + 20 })
      }
    }
    const compiled = await compilePlaybook(g.playbook)
    const observation = normalizeObservation(raw, clock())
    const inputs = { playbook: compiled.playbook, observation, history: {}, decisionAtIso: now() }
    const reason =
      !compiled.ok ||
      compiled.digest !== r.playbook_digest ||
      g.playbook_digest !== r.playbook_digest
        ? 'invalid_playbook'
        : !exit && g.status !== 'active'
          ? 'permission_' + g.status
          : null
    const reserve = async () => move('RESERVED', { tx_max_ledger: (await chain.ledger()) + 20 })
    if (r.status === 'VALIDATED') await reserve()
    if (!exit && r.mode === 'with-model' && r.status !== 'OBSERVING') {
      if (!measured(r.cost_tokens)) return hold('model_unavailable')
      if (r.quota_allowed !== true) return hold('quota_exhausted')
    }
    if (!exit || !['COMMITTED', 'RESERVED'].includes(r.leg_status)) {
      if (chain.scope) {
        try {
          const scope = await chain.scope(g)
          if (scope.revoked) return hold('agent_revoked')
          if (scope.expiry <= clock() / 1000) return hold('agent_expired')
        } catch {
          return hold('missing_agent_scope')
        }
      }
      if (reason) return hold(reason)
      if (
        !exit &&
        'configuredGuard' in g &&
        (!g.configuredGuard || g.guard_address !== g.configuredGuard)
      )
        return hold('guard_binding_mismatch')
      let snapshot
      if (!exit && observation) {
        try {
          snapshot = await chain.snapshot(g)
          inputs.history = snapshot.history
          if (snapshot.paused || snapshot.revoked)
            return hold(snapshot.revoked ? 'permission_revoked' : 'permission_paused')
          if (snapshot.next_enter_ts > clock() / 1000) return hold('cooldown')
        } catch {
          return hold('missing_evidence')
        }
      }
      const pre = exit ? evaluateExitOnlyDecision(inputs) : evaluatePreModelDecision(inputs)
      if (pre.stage === 'hold' || (!exit && pre.stage === 'exit')) return hold(pre.reasonCode)
      if (!exit && r.status === 'OBSERVING') {
        let proposal = { action: 'act', costTokens: 0 }
        if (g.mode === 'with-model') {
          // An early check avoids unnecessary calls. Only persist() can admit a proposal.
          if (spent.get(g.owner, now().slice(0, 10)).total >= quota) return hold('quota_exhausted')
          const result = await callPlannerWithTimeout({
            modelAdapter,
            caseView: buildPlannerInput(
              inputs.playbook,
              observation,
              inputs.history,
              inputs.decisionAtIso
            ),
          })
          if (!result.ok) return hold(result.reasonCode)
          // The shared shadow adapter normalizes missing or invalid usage to zero.
          if (!measured(result.proposal.costTokens)) return hold('model_unavailable')
          proposal = result.proposal
          move('PROPOSED', {
            proposal_json: JSON.stringify(proposal),
            cost_tokens: proposal.costTokens,
            model_id: modelAdapter.id,
          })
          if (r.quota_allowed !== true) return hold('quota_exhausted')
        } else move('PROPOSED', { proposal_json: JSON.stringify(proposal) })
      }
      const checked = exit
        ? pre
        : validateProposalWithKernel({ ...inputs, proposal: JSON.parse(r.proposal_json) })
      if (
        checked.action !== (exit ? 'exit_all' : 'act') ||
        checkShadowInvariants({
          ...inputs,
          finalAction: checked.action,
          amountUnits: checked.amountUnits,
        }).length
      )
        return hold('kernel_rejected')
      const amount = exit
        ? await chain.balance(g.vault_address, g.agent_address)
        : liveAmount(g, checked.amountUnits, snapshot, snapshot.harness)
      if (amount <= 0n) return hold(exit ? 'no_position' : 'below_min_tranche')
      if (r.status === 'RESERVED' && String(amount) !== r.amount_units)
        return hold('decision_changed')
      if (r.status !== 'RESERVED') {
        const evidence_summary_json = JSON.stringify(summarizeEvidence(observation))
        move('VALIDATED', {
          action: checked.action,
          amount_units: String(amount),
          evidence_summary_json,
          kernel_decision_json: JSON.stringify(checked),
          decision_digest: digest(
            JSON.stringify([
              r.playbook_digest,
              run_id,
              evidence_summary_json,
              checked.action,
              String(amount),
            ])
          ),
        })
        await reserve()
      }
    }
    while (true) {
      if (exit && r.leg_status === 'COMMITTED') {
        const amount = await chain.balance(g.token_address, g.agent_address)
        move('SUBMITTED', {
          leg: 1,
          leg_status: 'RESERVED',
          leg_attempts: 0,
          amount_units: String(amount),
          tx_hash: null,
          inner_hash: null,
          tx_max_ledger: (await chain.ledger()) + 20,
        })
      }
      const sweep = exit && r.leg === 1
      let verifiedBalance = null
      const failed = (reason) => (sweep ? stopSweep(reason, verifiedBalance) : hold(reason))
      let prepared
      try {
        const current = await chain.ledger()
        if (!Number.isSafeInteger(current) || current <= 0 || current >= r.tx_max_ledger)
          return failed('expired')
        if (sweep) {
          const fresh = await chain.revalidate(g, r)
          if (!fresh?.safe || String(fresh.amount) !== r.amount_units)
            return stopSweep(fresh?.reason_code ?? 'recovery_revalidation_failed', fresh?.amount)
          const amount = await chain.balance(g.token_address, g.agent_address)
          verifiedBalance = amount
          if (amount <= 0n || String(amount) !== r.amount_units)
            return stopSweep('balance_changed', amount)
        }
        prepared = await chain.prepare(g, r)
      } catch {
        return failed('prepare_failed')
      }
      if (!prepared?.hash) return failed('signing_failed')
      // Persist dispatch intent before crossing the network boundary.
      move(sweep ? r.status : 'SUBMITTED', {
        leg_attempts: 1,
        leg_status: sweep ? 'SUBMITTED' : null,
        attempts: (r.attempts ?? 0) + 1,
        inner_hash: prepared.hash,
        tx_hash: prepared.hash,
      })
      const uncertain = (patch = {}) => move('UNKNOWN', patch)
      let reply
      try {
        reply = await chain.submit(prepared)
      } catch (error) {
        if (error?.refused) return move('FAILED', { reason_code: 'relay_refused' })
        return uncertain(error?.relayHash ? { tx_hash: error.relayHash } : {})
      }
      const tx_hash = reply?.hash ?? prepared.hash
      if (tx_hash !== prepared.hash)
        db.prepare(
          'INSERT INTO relay_receipts VALUES(?,?) ON CONFLICT(inner_hash) DO UPDATE SET outer_hash=excluded.outer_hash'
        ).run(prepared.hash, tx_hash)
      let outcome
      try {
        outcome = await chain.confirm({ ...r, tx_hash }, prepared)
      } catch {
        return uncertain({ tx_hash })
      }
      if (outcome?.status === 'FAILED') {
        if (!exit) {
          try {
            const proof = await chain.stepUsed(g, r)
            if (proof.used === true) return move('COMMITTED', { tx_hash })
            if (proof.used !== false || !(proof.ledger >= outcome.ledger))
              return uncertain({ tx_hash })
          } catch {
            return uncertain({ tx_hash })
          }
        }
        return finalFailure(outcome)
      }
      outcome = outcome?.status ?? outcome
      if (outcome !== 'SUCCESS') return uncertain({ tx_hash })
      if (!exit || r.leg === 1) return move('COMMITTED', { tx_hash })
      move('SUBMITTED', { leg: 0, leg_status: 'COMMITTED', tx_hash })
    }
  }
  async function recoverIncompleteLiveRuns(grants, observe) {
    for (const { snapshot } of db
      .prepare("SELECT snapshot FROM live_runs WHERE status NOT IN ('HELD','COMMITTED','FAILED')")
      .all()) {
      const r = JSON.parse(snapshot),
        g = grants.find((x) => x.permission_id === r.permission_id)
      if (g) {
        try {
          await executeTick(g, r.tick_key, r.tick_kind, await observe())
        } catch {
          /* One unavailable permission must not block other recoveries. */
        }
      }
    }
  }
  async function flush(send) {
    const rows = db
      .prepare('SELECT rowid,snapshot FROM live_journal WHERE delivered=0 ORDER BY rowid LIMIT 10')
      .all()
    if (rows.length && (await send(rows.map((x) => JSON.parse(x.snapshot)))))
      db.prepare('UPDATE live_journal SET delivered=1 WHERE rowid<=?').run(rows.at(-1).rowid)
  }
  return { executeTick, recoverIncompleteLiveRuns, flush, load }
}
