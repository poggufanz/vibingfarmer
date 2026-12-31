import { createHash } from 'node:crypto'
const fields =
  'run_id permission_id owner playbook_digest mode tick_key tick_kind step created_at'.split(' ')
const mutable =
  'status action amount_units reason_code decision_digest tx_hash tx_max_ledger cost_tokens model_id evidence_summary_json proposal_json kernel_decision_json updated_at failure_ledger inner_hash step_unused'.split(
    ' '
  )
const reject = { status: 409, body: { error: 'Invalid live batch' } }
const hex = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
const next = {
  OBSERVING: ['PROPOSED', 'VALIDATED', 'HELD'],
  PROPOSED: ['VALIDATED', 'HELD'],
  VALIDATED: ['RESERVED'],
  RESERVED: ['SUBMITTED', 'HELD'],
  SUBMITTED: ['COMMITTED', 'UNKNOWN', 'FAILED'],
  UNKNOWN: ['RESERVED', 'COMMITTED', 'FAILED'],
}
const hasReceipt = (r) =>
  r.tx_hash != null ||
  r.inner_hash != null ||
  r.tx_max_ledger != null ||
  r.failure_ledger != null ||
  r.step_unused != null
const observationFields = new Set([...fields, 'seq', 'status', 'updated_at', 'cost_tokens'])
function validObservation(r) {
  return (
    r.status === 'OBSERVING' &&
    r.cost_tokens === 0 &&
    Object.entries(r).every(([k, v]) => v == null || observationFields.has(k))
  )
}

function validTransition(old, r) {
  const exit = r.tick_kind === 'exit'
  const sweep = exit && r.leg === 1 && r.leg_status === 'RESERVED'
  const retry = !exit && old.status === 'UNKNOWN' && r.status === 'RESERVED'
  const submitted =
    r.status === 'SUBMITTED' && (r.leg_status == null || r.leg_status === 'SUBMITTED')
  const attempts = (old.attempts ?? 0) + Number(submitted)
  if ((r.attempts ?? 0) !== attempts) return false
  if (
    (r.status !== 'FAILED' || r.reason_code === 'relay_refused') &&
    (r.failure_ledger != null || r.step_unused != null)
  )
    return false
  if (!['FAILED', 'HELD'].includes(r.status) && r.reason_code != null) return false
  if (
    r.status !== 'PROPOSED' &&
    ['proposal_json', 'model_id', 'cost_tokens'].some((k) => (old[k] ?? null) !== (r[k] ?? null))
  )
    return false
  if (r.status === 'PROPOSED' || (r.status === 'HELD' && old.action == null)) {
    if (
      hasReceipt(r) ||
      r.leg_attempts != null ||
      r.leg != null ||
      r.decision_digest != null ||
      r.evidence_summary_json != null ||
      r.kernel_decision_json != null
    )
      return false
    if (r.status === 'PROPOSED') {
      if (exit || r.action != null || r.amount_units != null || typeof r.proposal_json !== 'string')
        return false
      const proposal = JSON.parse(r.proposal_json)
      return (
        typeof proposal.action === 'string' &&
        proposal.costTokens === r.cost_tokens &&
        (r.mode === 'with-model' ||
          (proposal.action === 'act' && r.cost_tokens === 0 && r.model_id == null))
      )
    }
    return (
      (r.action == null && r.amount_units == null) ||
      (r.action === 'hold' && r.amount_units === '0')
    )
  }
  if (
    r.action !== (exit ? 'exit_all' : 'act') ||
    !hex(r.decision_digest) ||
    typeof r.amount_units !== 'string' ||
    !/^\d+$/.test(r.amount_units)
  )
    return false
  if (r.status === 'VALIDATED') {
    if (
      hasReceipt(r) ||
      r.leg != null ||
      r.leg_attempts != null ||
      old.status !== (exit ? 'OBSERVING' : 'PROPOSED') ||
      typeof r.evidence_summary_json !== 'string' ||
      typeof r.kernel_decision_json !== 'string' ||
      BigInt(r.amount_units) <= 0n
    )
      return false
    const decision = JSON.stringify([
      r.playbook_digest,
      r.run_id,
      r.evidence_summary_json,
      r.action,
      r.amount_units,
    ])
    return createHash('sha256').update(decision).digest('hex') === r.decision_digest
  }
  if (
    old.decision_digest !== r.decision_digest ||
    old.evidence_summary_json !== r.evidence_summary_json ||
    (!(r.leg === 1 && r.status === 'HELD') && old.kernel_decision_json !== r.kernel_decision_json)
  )
    return false
  if (!sweep && r.amount_units !== (old.leg_amount ?? old.amount_units)) return false
  if (!Number.isSafeInteger(r.tx_max_ledger) || r.tx_max_ledger <= 0) return false
  // A new entry lease is minted at proof.ledger + 20, strictly after expiry.
  if (retry)
    return (
      r.tx_hash == null &&
      r.inner_hash === old.inner_hash &&
      r.tx_max_ledger > old.tx_max_ledger + 20
    )
  if (old.status === 'VALIDATED')
    return r.tx_hash == null && r.inner_hash == null && r.leg_attempts == null
  if (!sweep && old.tx_max_ledger !== r.tx_max_ledger) return false
  if (sweep || r.status === 'HELD')
    return (
      r.tx_hash == null &&
      (r.inner_hash ?? null) === (sweep ? null : (old.inner_hash ?? null)) &&
      (r.leg_attempts ?? 0) === (sweep ? 0 : (old.leg_attempts ?? 0))
    )
  return hex(r.tx_hash) && hex(r.inner_hash) && (!submitted || r.inner_hash !== old.inner_hash)
}

function runValues(r) {
  return [...fields, ...mutable].map((k) =>
    k === 'step_unused' ? Number(r[k] === true) : (r[k] ?? null)
  )
}
function snapshotDigest(r, args = runValues(r)) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        ...args,
        r.leg ?? null,
        r.leg_status ?? null,
        r.leg_attempts ?? null,
        r.attempts ?? null,
      ])
    )
    .digest('hex')
}
async function previousSnapshot(q, r) {
  const old = await q(
    `SELECT r.*,e.seq,e.step leg,e.status leg_status,e.tx_hash last_hash,
      e.amount_units leg_amount,e.leg_attempts,e.inner_hash event_inner,e.created_at event_time,e.snapshot_digest,
      (SELECT COUNT(*) FROM harness_live_run_events a WHERE a.run_id=r.run_id AND a.status='SUBMITTED') attempts
    FROM harness_live_runs r JOIN harness_live_run_events e ON e.run_id=r.run_id
    WHERE r.run_id=? ORDER BY e.seq DESC LIMIT 1`,
    r.run_id
  ).first()
  // Before transfer confirmation the run still describes the redeem. Rebuild
  // the transfer event and check its ledger against the stored fingerprint.
  if (old?.leg === 1 && old.status === 'SUBMITTED') {
    Object.assign(old, {
      tx_max_ledger: r.tx_max_ledger,
      tx_hash: old.last_hash,
      inner_hash: old.event_inner,
      updated_at: old.event_time,
      amount_units: old.leg_amount,
    })
    if (snapshotDigest(old) !== old.snapshot_digest) throw Error('Transfer reservation mismatch')
  }
  return old
}
export async function ingestLive(db, items, verifyFailure) {
  if (!Array.isArray(items) || !items.length || items.length > 100) return reject
  const q = (sql, ...args) => db.prepare(sql).bind(...args)
  const statements = [],
    runs = new Map(),
    ticks = new Map(),
    seen = new Map()
  try {
    for (const r of items) {
      if (
        (r.leg != null && (![0, 1].includes(r.leg) || r.tick_kind !== 'exit')) ||
        (r.leg_status != null && !['COMMITTED', 'SUBMITTED', 'RESERVED'].includes(r.leg_status)) ||
        (r.seq === 0 && !validObservation(r)) ||
        (r.seq !== 0 && r.status === 'OBSERVING') ||
        !hex(r.run_id) ||
        !hex(r.permission_id) ||
        !Number.isSafeInteger(r.seq) ||
        r.seq < 0 ||
        r.step !== 0 ||
        !['entry', 'exit'].includes(r.tick_kind) ||
        typeof r.tick_key !== 'string' ||
        !r.tick_key.trim() ||
        !Number.isSafeInteger(r.cost_tokens) ||
        r.cost_tokens < 0
      )
        return reject
      const args = runValues(r)
      const fingerprint = snapshotDigest(r, args)
      const key = r.run_id + ':' + r.seq
      const prior =
        seen.get(key) ??
        (
          await q(
            'SELECT snapshot_digest FROM harness_live_run_events WHERE run_id=? AND seq=?',
            r.run_id,
            r.seq
          ).first()
        )?.snapshot_digest
      if (prior) {
        if (prior !== fingerprint) return reject
        continue
      }
      const tick = r.permission_id + ':' + r.tick_key
      if (ticks.has(tick) && ticks.get(tick) !== r.run_id) return reject
      ticks.set(tick, r.run_id)
      const g = await q(
        'SELECT * FROM harness_grants WHERE permission_id=?',
        r.permission_id
      ).first()
      if (!g || g.owner !== r.owner || g.mode !== r.mode) return reject
      const old = runs.get(r.run_id) ?? (await previousSnapshot(q, r))
      if (!old) {
        if (
          r.seq !== 0 ||
          r.status !== 'OBSERVING' ||
          (g.playbook_digest !== r.playbook_digest &&
            !(await q(
              "SELECT 1 FROM harness_grant_actions WHERE permission_id=? AND playbook_digest=? AND action IN ('grant_h','set_playbook') LIMIT 1",
              r.permission_id,
              r.playbook_digest
            ).first())) ||
          (await q(
            'SELECT id FROM harness_live_runs WHERE permission_id=? AND tick_key=?',
            r.permission_id,
            r.tick_key
          ).first())
        )
          return reject
        statements.push(
          q(
            'INSERT INTO harness_live_runs (' +
              [...fields, ...mutable].join(',') +
              ') VALUES (' +
              args.map(() => '?').join(',') +
              ')',
            ...args
          )
        )
      } else {
        if (!validTransition(old, r)) return reject
        if (
          (r.action ?? null) !== (old.action ?? null) &&
          (old.action != null || !['OBSERVING', 'PROPOSED'].includes(old.status))
        )
          return reject
        if (r.seq !== old.seq + 1 || fields.some((k) => r[k] !== old[k])) return reject
        const exit = r.tick_kind === 'exit'
        if (
          ['SUBMITTED', 'UNKNOWN'].includes(old.status) &&
          old.leg_status !== 'RESERVED' &&
          (r.leg ?? 0) === (old.leg ?? 0)
        ) {
          if (
            r.leg_attempts !== 1 ||
            old.leg_attempts !== 1 ||
            !hex(r.inner_hash) ||
            r.inner_hash !== old.inner_hash
          )
            return reject
          if (
            old.status === 'UNKNOWN' &&
            old.tx_hash !== old.inner_hash &&
            (exit || r.status !== 'RESERVED') &&
            r.tx_hash !== old.tx_hash
          )
            return reject
        }
        if (
          r.status === 'SUBMITTED' &&
          !r.leg_status &&
          (r.leg_attempts !== 1 || !hex(r.inner_hash) || r.inner_hash !== r.tx_hash)
        )
          return reject
        if (
          r.status === 'FAILED' &&
          (old.status === 'UNKNOWN' || r.reason_code !== 'relay_refused')
        ) {
          if (
            !hex(r.tx_hash) ||
            r.reason_code !== 'rpc_failed' ||
            !Number.isSafeInteger(r.failure_ledger) ||
            r.failure_ledger <= 0 ||
            (!exit && r.step_unused !== true) ||
            (await verifyFailure?.(g, r)) !== true
          )
            return reject
        }
        const previous = (old.leg ?? 0) + ':' + (old.leg_status ?? old.status)
        const event = (r.leg ?? 0) + ':' + (r.leg_status ?? r.status)
        const recovering =
          exit && old.status === 'UNKNOWN' && event === '0:COMMITTED' && r.status === 'RESERVED'
        const recovered =
          exit &&
          old.status === 'RESERVED' &&
          previous === '0:COMMITTED' &&
          event === '1:RESERVED' &&
          r.status === 'SUBMITTED'
        const active = ['SUBMITTED', 'UNKNOWN'].includes(old.status) || recovered
        if (exit && old.status === 'RESERVED' && previous === '0:COMMITTED' && !recovered)
          return reject
        if (exit && active) {
          const edges = {
            '0:SUBMITTED': ['0:COMMITTED', '0:UNKNOWN', '0:FAILED'],
            '0:UNKNOWN': ['0:COMMITTED', '0:FAILED'],
            '0:COMMITTED': ['1:RESERVED'],
            '1:RESERVED': ['1:SUBMITTED', '1:HELD'],
            '1:SUBMITTED': ['1:COMMITTED', '1:UNKNOWN', '1:FAILED'],
            '1:UNKNOWN': ['1:COMMITTED', '1:FAILED'],
          }
          if (
            old.action !== 'exit_all' ||
            r.action !== 'exit_all' ||
            !edges[previous]?.includes(event)
          )
            return reject
          if (
            event === '1:SUBMITTED' &&
            (r.leg_attempts !== 1 || !hex(r.inner_hash) || r.tx_hash !== r.inner_hash)
          )
            return reject
          if (previous === '1:RESERVED' && old.leg_attempts !== 0) return reject
          if (r.leg === 1 && r.tx_hash) {
            const redeem =
              items.find(
                (x) => x.run_id === r.run_id && x.leg === 0 && x.leg_status === 'COMMITTED'
              ) ??
              (await q(
                "SELECT tx_hash,inner_hash FROM harness_live_run_events WHERE run_id=? AND step=0 AND status='COMMITTED'",
                r.run_id
              ).first())
            if (
              !redeem ||
              [redeem.tx_hash, redeem.inner_hash].some((h) => h === r.tx_hash || h === r.inner_hash)
            )
              return reject
          }
          if (['1:HELD', '1:RESERVED'].includes(event)) {
            if (r.tx_hash != null || r.leg_attempts !== 0) return reject
          } else if (!hex(r.tx_hash)) return reject
          if (event === '1:HELD') {
            const k = JSON.parse(r.kernel_decision_json)
            if (
              !r.reason_code?.trim() ||
              k.remaining_shares !== '0' ||
              k.reserved_units !== r.amount_units ||
              !(
                k.remaining_balance === null ||
                (typeof k.remaining_balance === 'string' && /^\d+$/.test(k.remaining_balance))
              )
            )
              return reject
          }
          if (r.leg_status) {
            if (
              (r.status !== old.status && !recovering && !recovered) ||
              !['0:COMMITTED', '1:RESERVED', '1:SUBMITTED'].includes(event)
            )
              return reject
          } else if (
            !['1:COMMITTED', '1:HELD', '0:FAILED', '1:FAILED', '0:UNKNOWN', '1:UNKNOWN'].includes(
              event
            )
          )
            return reject
        } else if (r.leg_status || (r.leg ?? 0) !== 0) return reject
        if (
          exit &&
          r.status === 'SUBMITTED' &&
          !active &&
          (r.action !== 'exit_all' || !hex(r.tx_hash))
        )
          return reject
        if (!r.leg_status || recovering || recovered) {
          if (!next[old.status]?.includes(r.status) && !(exit && active && event === '1:HELD'))
            return reject
          statements.push(
            q(
              'UPDATE harness_live_runs SET ' +
                mutable.map((k) => k + '=?').join(',') +
                ' WHERE run_id=?',
              ...args.slice(fields.length),
              r.run_id
            )
          )
        }
      }
      statements.push(
        q(
          'INSERT INTO harness_live_run_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
          fingerprint,
          r.run_id,
          r.seq,
          r.leg ?? 0,
          r.leg_status ?? r.status,
          r.tx_hash ?? null,
          r.reason_code ?? null,
          r.updated_at,
          r.amount_units ?? null,
          r.leg_attempts ?? 0,
          r.inner_hash ?? null,
          r.failure_ledger ?? null
        )
      )
      seen.set(key, fingerprint)
      runs.set(r.run_id, r)
    }
    if (statements.length) await db.batch(statements)
    return { status: 200, body: { accepted: items.length } }
  } catch {
    return reject
  }
}
