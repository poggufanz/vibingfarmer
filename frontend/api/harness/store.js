// D1 repository for /api/harness (migration 0014). Measurements and
// verdicts are separate append-only tables; compile/prove writes use db.batch
// so a failure leaves no partial rows.
export function createHarnessStore(db) {
  if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') return null

  const bound = (sql, args = []) => db.prepare(sql).bind(...args)

  const measurementColumns = `owner, arena_id, playbook_digest, cases_digest, arena_version, mode,
    model_id, status, result_json, private_result_json, cost_tokens, created_at`

  function verdictStatement(verdict, owner, arenaId, createdAt, { onlyAfterInsert = false } = {}) {
    const args = [
      arenaId,
      owner,
      verdict.comparatorRef,
      verdict.comparatorDigest ?? null,
      verdict.gateVersion,
      verdict.eligible ? 1 : 0,
      verdict.reasonCode,
      JSON.stringify(verdict.reasonCodes || []),
      JSON.stringify(verdict),
      verdict.syntheticCaseCount || 0,
      verdict.recordedCaseCount || 0,
      verdict.notAssessedCaseCount || 0,
      createdAt,
    ]
    if (onlyAfterInsert) {
      // Same D1 batch/transaction: SQLite changes() is 1 only when the immediately
      // preceding arena_results INSERT OR IGNORE won the immutable measurement race.
      // A losing request therefore cannot persist a verdict from its local data.
      return bound(
        `INSERT OR IGNORE INTO arena_verdicts
           (arena_id, owner, comparator_ref, comparator_digest, gate_version,
            eligible, reason_code, reason_codes_json, verdict_json,
            synthetic_case_count, recorded_case_count, not_assessed_case_count, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE changes() = 1`,
        args
      )
    }
    return bound(
      `INSERT OR IGNORE INTO arena_verdicts
         (arena_id, owner, comparator_ref, comparator_digest, gate_version,
          eligible, reason_code, reason_codes_json, verdict_json,
          synthetic_case_count, recorded_case_count, not_assessed_case_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args
    )
  }

  return {
    async savePlaybookDraft({
      owner,
      digest,
      playbookJson,
      compilerVersion,
      parentDigest = null,
      author,
      createdAt,
    }) {
      const results = await db.batch([
        bound(
          `INSERT OR IGNORE INTO playbook_versions
             (owner, digest, playbook_json, compiler_version, parent_digest, author, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [owner, digest, playbookJson, compilerVersion, parentDigest, author, createdAt]
        ),
        bound(
          `INSERT OR IGNORE INTO playbook_status_events
             (owner, digest, mode, status, actor, reason, evidence_tx, created_at)
           VALUES (?, ?, NULL, 'draft', ?, ?, NULL, ?)`,
          [owner, digest, author, 'compile', createdAt]
        ),
      ])
      return { inserted: Number(results?.[0]?.meta?.changes || 0) === 1 }
    },

    async getPlaybookVersion({ owner, digest }) {
      return db
        .prepare(
          `SELECT owner, digest, playbook_json, compiler_version, parent_digest, author, created_at
             FROM playbook_versions WHERE owner = ? AND digest = ? LIMIT 1`
        )
        .bind(owner, digest)
        .first()
    },

    async getActiveApprovedBaseline({ owner, mode }) {
      // Active approved baseline = latest approved event for this owner+mode,
      // unless that same digest has since been revoked/deprecated. Older
      // approvals superseded by a newer approval are not considered active;
      // draft/eligible events never satisfy the approved gate.
      const approved = await db
        .prepare(
          `SELECT id, digest FROM playbook_status_events
            WHERE owner = ? AND mode = ? AND status = 'approved'
            ORDER BY id DESC LIMIT 1`
        )
        .bind(owner, mode)
        .first()
      if (!approved?.digest) return null
      const inactive = await db
        .prepare(
          `SELECT id FROM playbook_status_events
            WHERE owner = ? AND mode = ? AND digest = ? AND id > ?
              AND status IN ('revoked', 'deprecated')
            ORDER BY id DESC LIMIT 1`
        )
        .bind(owner, mode, approved.digest, approved.id)
        .first()
      if (inactive) return null
      const version = await db
        .prepare(
          `SELECT digest, playbook_json, compiler_version
             FROM playbook_versions WHERE owner = ? AND digest = ? LIMIT 1`
        )
        .bind(owner, approved.digest)
        .first()
      if (!version) return null
      if (version.digest !== approved.digest) return null
      let playbook
      try {
        playbook = JSON.parse(version.playbook_json)
      } catch {
        return null
      }
      return {
        digest: approved.digest,
        playbook,
        compilerVersion: version.compiler_version,
      }
    },

    async getPoolSnapshotByKey({ network, pool, vault, scheduledAt }) {
      return db
        .prepare(
          `SELECT id, network_id, pool_address, vault_address, scheduled_at, observed_at, source,
                  utilization_bps, utilization_reason, free_balance_units, free_balance_decimals,
                  free_balance_reason, pps_units, pps_decimals, pps_reason, ledger_seq,
                  ledger_reason, created_at
             FROM pool_snapshots
            WHERE network_id = ? AND pool_address = ? AND vault_address = ? AND scheduled_at = ?
            LIMIT 1`
        )
        .bind(network, pool, vault, scheduledAt)
        .first()
    },

    async getLatestPoolSnapshots({ network, pool, vault, limit = 2 }) {
      const safeLimit = Math.max(1, Math.min(10, Number.isSafeInteger(limit) ? limit : 2))
      const res = await db
        .prepare(
          `SELECT id, network_id, pool_address, vault_address, scheduled_at, observed_at, source,
                  utilization_bps, utilization_reason, free_balance_units, free_balance_decimals,
                  free_balance_reason, pps_units, pps_decimals, pps_reason, ledger_seq,
                  ledger_reason, created_at
             FROM pool_snapshots
            WHERE network_id = ? AND pool_address = ? AND vault_address = ?
            ORDER BY observed_at DESC, scheduled_at DESC, id DESC
            LIMIT ?`
        )
        .bind(network, pool, vault, safeLimit)
        .all()
      return Array.isArray(res?.results) ? res.results : []
    },

    async getMeasurementMetadataById({ owner, arenaId }) {
      // Owner-scoped metadata projection: never selects or parses JSON blobs.
      return db
        .prepare(
          `SELECT arena_id, status, mode, model_id, playbook_digest, arena_version, created_at
             FROM arena_results
            WHERE owner = ? AND arena_id = ? LIMIT 1`
        )
        .bind(owner, arenaId)
        .first()
    },

    async getMeasurementById({ owner, arenaId }) {
      return db
        .prepare(
          `SELECT ${measurementColumns} FROM arena_results
            WHERE owner = ? AND arena_id = ? LIMIT 1`
        )
        .bind(owner, arenaId)
        .first()
    },

    async getMeasurementByKey({ owner, playbookDigest, casesDigest, arenaVersion, mode, modelId }) {
      return db
        .prepare(
          `SELECT ${measurementColumns} FROM arena_results
            WHERE owner = ? AND playbook_digest = ? AND cases_digest = ?
              AND arena_version = ? AND mode = ? AND model_id = ?
            LIMIT 1`
        )
        .bind(owner, playbookDigest, casesDigest, arenaVersion, mode, modelId)
        .first()
    },

    async getVerdictByKey({ arenaId, comparatorRef, gateVersion }) {
      return db
        .prepare(
          `SELECT arena_id, owner, comparator_ref, comparator_digest, gate_version,
                  eligible, reason_code, reason_codes_json, verdict_json,
                  synthetic_case_count, recorded_case_count, not_assessed_case_count, created_at
             FROM arena_verdicts
            WHERE arena_id = ? AND comparator_ref = ? AND gate_version = ?
            LIMIT 1`
        )
        .bind(arenaId, comparatorRef, gateVersion)
        .first()
    },

    async getLatestVerdict({ arenaId, owner }) {
      return db
        .prepare(
          `SELECT arena_id, owner, comparator_ref, comparator_digest, gate_version,
                  eligible, reason_code, reason_codes_json, verdict_json,
                  synthetic_case_count, recorded_case_count, not_assessed_case_count, created_at
             FROM arena_verdicts
            WHERE arena_id = ? AND owner = ?
            ORDER BY id DESC LIMIT 1`
        )
        .bind(arenaId, owner)
        .first()
    },

    async saveMeasurementAndVerdict({
      owner,
      arenaId,
      playbookDigest,
      casesDigest,
      arenaVersion,
      mode,
      modelId,
      resultJson,
      privateResultJson,
      costTokens,
      casesRows,
      verdict,
      createdAt,
    }) {
      const statements = []
      for (const row of casesRows) {
        statements.push(
          bound(
            `INSERT OR IGNORE INTO arena_cases
               (case_digest, case_json, source, label, split, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [row.caseDigest, row.caseJson, row.source, row.label, row.split, createdAt]
          )
        )
      }
      const measurementIndex = statements.length
      statements.push(
        bound(
          `INSERT OR IGNORE INTO arena_results
             (owner, arena_id, playbook_digest, cases_digest, arena_version, mode,
              model_id, status, result_json, private_result_json, cost_tokens, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'complete', ?, ?, ?, ?)`,
          [
            owner,
            arenaId,
            playbookDigest,
            casesDigest,
            arenaVersion,
            mode,
            modelId,
            resultJson,
            privateResultJson,
            costTokens,
            createdAt,
          ]
        )
      )
      const verdictIndex = statements.length
      statements.push(
        verdictStatement(verdict, owner, arenaId, createdAt, { onlyAfterInsert: true })
      )
      const results = await db.batch(statements)
      return {
        measurementInserted: Number(results?.[measurementIndex]?.meta?.changes || 0) === 1,
        verdictInserted: Number(results?.[verdictIndex]?.meta?.changes || 0) === 1,
      }
    },

    async saveVerdict({ owner, arenaId, verdict, createdAt }) {
      const result = await db.batch([verdictStatement(verdict, owner, arenaId, createdAt)])
      return { verdictInserted: Number(result?.[0]?.meta?.changes || 0) === 1 }
    },

    async isPlaybookApprovedForMode({ owner, digest, mode }) {
      const approved = await db
        .prepare(
          `SELECT id FROM playbook_status_events
            WHERE owner = ? AND digest = ? AND mode = ? AND status = 'approved'
            ORDER BY id DESC LIMIT 1`
        )
        .bind(owner, digest, mode)
        .first()
      if (!approved?.id) return false
      const inactive = await db
        .prepare(
          `SELECT id FROM playbook_status_events
            WHERE owner = ? AND digest = ? AND mode = ? AND id > ?
              AND status IN ('revoked', 'deprecated')
            ORDER BY id DESC LIMIT 1`
        )
        .bind(owner, digest, mode, approved.id)
        .first()
      return !inactive
    },

    async getLatestVerdictForPlaybook({ owner, digest, mode, arenaVersion, gateVersion }) {
      return db
        .prepare(
          `SELECT v.arena_id, v.eligible, v.reason_code, v.comparator_ref, v.gate_version,
                  v.created_at, r.arena_version, r.model_id, r.cost_tokens
             FROM arena_verdicts v
             INNER JOIN arena_results r
               ON r.arena_id = v.arena_id AND r.owner = v.owner
            WHERE v.owner = ? AND r.playbook_digest = ? AND r.mode = ?
              AND r.arena_version = ? AND v.gate_version = ?
            ORDER BY v.id DESC LIMIT 1`
        )
        .bind(owner, digest, mode, arenaVersion, gateVersion)
        .first()
    },

    async getLatestArenaSummaryForPlaybook({ owner, digest, mode }) {
      return db
        .prepare(
          `SELECT r.arena_id, r.arena_version, r.mode, r.model_id, r.cost_tokens,
                  v.eligible, v.reason_code, v.gate_version, v.comparator_ref,
                  v.synthetic_case_count, v.recorded_case_count, v.not_assessed_case_count,
                  v.created_at
             FROM arena_results r
             LEFT JOIN arena_verdicts v
               ON v.arena_id = r.arena_id AND v.owner = r.owner
            WHERE r.owner = ? AND r.playbook_digest = ? AND r.mode = ?
            ORDER BY v.id DESC, r.id DESC LIMIT 1`
        )
        .bind(owner, digest, mode)
        .first()
    },

    async getShadowSubscriptionByKey({ owner, playbookDigest, mode }) {
      return db
        .prepare(
          `SELECT id, owner, playbook_digest, mode, status, created_at, updated_at
             FROM harness_shadow_subscriptions
            WHERE owner = ? AND playbook_digest = ? AND mode = ? LIMIT 1`
        )
        .bind(owner, playbookDigest, mode)
        .first()
    },

    async getShadowSubscriptionById(id) {
      return db
        .prepare(
          `SELECT id, owner, playbook_digest, mode, status, created_at, updated_at
             FROM harness_shadow_subscriptions
            WHERE id = ? LIMIT 1`
        )
        .bind(id)
        .first()
    },

    async getShadowSubscriptionByIdForOwner({ owner, id }) {
      return db
        .prepare(
          `SELECT id, owner, playbook_digest, mode, status, created_at, updated_at
             FROM harness_shadow_subscriptions
            WHERE owner = ? AND id = ? LIMIT 1`
        )
        .bind(owner, id)
        .first()
    },

    async createOrActivateShadowSubscription({ id, owner, playbookDigest, mode, nowIso }) {
      const existing = await this.getShadowSubscriptionByKey({ owner, playbookDigest, mode })
      if (existing) {
        if (existing.status !== 'active') {
          await db
            .prepare(
              `UPDATE harness_shadow_subscriptions
                  SET status = 'active', updated_at = ?
                WHERE id = ? AND owner = ?`
            )
            .bind(nowIso, existing.id, owner)
            .run()
        }
        return {
          created: false,
          subscription: await this.getShadowSubscriptionByIdForOwner({ owner, id: existing.id }),
        }
      }
      await db
        .prepare(
          `INSERT OR IGNORE INTO harness_shadow_subscriptions
             (id, owner, playbook_digest, mode, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?)`
        )
        .bind(id, owner, playbookDigest, mode, nowIso, nowIso)
        .run()
      const saved = await this.getShadowSubscriptionByKey({ owner, playbookDigest, mode })
      return { created: saved?.id === id, subscription: saved }
    },

    async updateShadowSubscriptionStatus({ owner, id, status, nowIso }) {
      const result = await db
        .prepare(
          `UPDATE harness_shadow_subscriptions
              SET status = ?, updated_at = ?
            WHERE id = ? AND owner = ?`
        )
        .bind(status, nowIso, id, owner)
        .run()
      if (Number(result?.meta?.changes || 0) === 0) return null
      return this.getShadowSubscriptionByIdForOwner({ owner, id })
    },

    async listShadowSubscriptionsByOwner({ owner, limit = 50 }) {
      const safeLimit = Math.max(1, Math.min(100, limit))
      const res = await db
        .prepare(
          `SELECT id, owner, playbook_digest, mode, status, created_at, updated_at
             FROM harness_shadow_subscriptions
            WHERE owner = ?
            ORDER BY updated_at DESC, created_at DESC
            LIMIT ?`
        )
        .bind(owner, safeLimit)
        .all()
      return Array.isArray(res?.results) ? res.results : []
    },

    async listActiveShadowSubscriptionsForRunner({ limit = 200 } = {}) {
      const safeLimit = Math.max(1, Math.min(500, limit))
      const res = await db
        .prepare(
          `SELECT s.id, s.owner, s.playbook_digest, s.mode, s.status,
                  s.created_at, s.updated_at,
                  p.playbook_json, p.compiler_version
             FROM harness_shadow_subscriptions s
             INNER JOIN playbook_versions p
               ON p.owner = s.owner AND p.digest = s.playbook_digest
            WHERE s.status = 'active'
            ORDER BY s.updated_at DESC
            LIMIT ?`
        )
        .bind(safeLimit)
        .all()
      return Array.isArray(res?.results) ? res.results : []
    },

    async getShadowRunByTick({ subscriptionId, tickKey }) {
      return db
        .prepare(
          `SELECT run_id, subscription_id, owner, playbook_digest, mode, tick_key, tick_kind,
                  is_shadow, status, action, amount_units, reason_code, decision_digest,
                  cost_tokens, model_id, arena_ref_id, created_at, updated_at
             FROM harness_runs
            WHERE subscription_id = ? AND tick_key = ? LIMIT 1`
        )
        .bind(subscriptionId, tickKey)
        .first()
    },

    async getShadowRunByIdForOwner({ owner, runId }) {
      return db
        .prepare(
          `SELECT run_id, subscription_id, owner, playbook_digest, mode, tick_key, tick_kind,
                  is_shadow, status, action, amount_units, reason_code, decision_digest,
                  cost_tokens, model_id, evidence_summary_json, proposal_json,
                  kernel_decision_json, arena_ref_id, created_at, updated_at
             FROM harness_runs
            WHERE owner = ? AND run_id = ? LIMIT 1`
        )
        .bind(owner, runId)
        .first()
    },

    async listShadowRunEventsForOwner({ owner, runId }) {
      const res = await db
        .prepare(
          `SELECT run_id, owner, seq, status, evidence_summary_json, proposal_json,
                  kernel_decision_json, decision_digest, reason_code, cost_tokens, created_at
             FROM harness_run_events
            WHERE owner = ? AND run_id = ?
            ORDER BY seq ASC`
        )
        .bind(owner, runId)
        .all()
      return Array.isArray(res?.results) ? res.results : []
    },

    async listShadowRunsForOwner({
      owner,
      subscriptionId = null,
      digest = null,
      limit = 25,
      offset = 0,
    }) {
      const safeLimit = Math.max(1, Math.min(100, limit))
      const safeOffset = Math.max(0, offset)
      const clauses = ['owner = ?']
      const args = [owner]
      if (subscriptionId) {
        clauses.push('subscription_id = ?')
        args.push(subscriptionId)
      }
      if (digest) {
        clauses.push('playbook_digest = ?')
        args.push(digest)
      }
      args.push(safeLimit, safeOffset)
      const res = await db
        .prepare(
          `SELECT run_id, subscription_id, owner, playbook_digest, mode, tick_key, tick_kind,
                  is_shadow, status, action, amount_units, reason_code, decision_digest,
                  cost_tokens, model_id, arena_ref_id, created_at, updated_at
             FROM harness_runs
            WHERE ${clauses.join(' AND ')}
            ORDER BY updated_at DESC, id DESC
            LIMIT ? OFFSET ?`
        )
        .bind(...args)
        .all()
      return Array.isArray(res?.results) ? res.results : []
    },

    async ingestShadowRunEvent({ run, event }) {
      const results = await db.batch([
        bound(
          `INSERT INTO harness_runs
             (run_id, subscription_id, owner, playbook_digest, mode, tick_key, tick_kind,
              is_shadow, status, action, amount_units, reason_code, decision_digest,
              cost_tokens, model_id, evidence_summary_json, proposal_json,
              kernel_decision_json, arena_ref_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET
             status = excluded.status,
             action = COALESCE(excluded.action, harness_runs.action),
             amount_units = COALESCE(excluded.amount_units, harness_runs.amount_units),
             reason_code = COALESCE(excluded.reason_code, harness_runs.reason_code),
             decision_digest = COALESCE(excluded.decision_digest, harness_runs.decision_digest),
             cost_tokens = MAX(harness_runs.cost_tokens, excluded.cost_tokens),
             evidence_summary_json = COALESCE(excluded.evidence_summary_json, harness_runs.evidence_summary_json),
             proposal_json = COALESCE(excluded.proposal_json, harness_runs.proposal_json),
             kernel_decision_json = COALESCE(excluded.kernel_decision_json, harness_runs.kernel_decision_json),
             arena_ref_id = COALESCE(excluded.arena_ref_id, harness_runs.arena_ref_id),
             updated_at = CASE
               WHEN excluded.updated_at > harness_runs.updated_at THEN excluded.updated_at
               ELSE harness_runs.updated_at
             END
           WHERE (
             CASE excluded.status
               WHEN 'OBSERVING' THEN 1
               WHEN 'PROPOSED' THEN 2
               WHEN 'VALIDATED' THEN 3
               WHEN 'SHADOW_RECORDED' THEN 4
               WHEN 'HELD' THEN 4
               WHEN 'FAILED' THEN 4
             END >
             CASE harness_runs.status
               WHEN 'OBSERVING' THEN 1
               WHEN 'PROPOSED' THEN 2
               WHEN 'VALIDATED' THEN 3
               WHEN 'SHADOW_RECORDED' THEN 4
               WHEN 'HELD' THEN 4
               WHEN 'FAILED' THEN 4
             END
           ) OR (
             harness_runs.status = excluded.status
             AND harness_runs.updated_at < excluded.updated_at
           )`,
          [
            run.run_id,
            run.subscription_id,
            run.owner,
            run.playbook_digest,
            run.mode,
            run.tick_key,
            run.tick_kind,
            run.status,
            run.action ?? null,
            run.amount_units ?? null,
            run.reason_code ?? null,
            run.decision_digest ?? null,
            run.cost_tokens ?? 0,
            run.model_id,
            run.evidence_summary_json ?? null,
            run.proposal_json ?? null,
            run.kernel_decision_json ?? null,
            run.arena_ref_id ?? null,
            run.created_at,
            run.updated_at,
          ]
        ),
        bound(
          `INSERT OR IGNORE INTO harness_run_events
             (run_id, owner, seq, status, evidence_summary_json, proposal_json,
              kernel_decision_json, decision_digest, reason_code, cost_tokens, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            event.run_id,
            event.owner,
            event.seq,
            event.status,
            event.evidence_summary_json ?? null,
            event.proposal_json ?? null,
            event.kernel_decision_json ?? null,
            event.decision_digest ?? null,
            event.reason_code ?? null,
            event.cost_tokens ?? 0,
            event.created_at,
          ]
        ),
      ])
      return {
        runChanged: Number(results?.[0]?.meta?.changes || 0) > 0,
        eventInserted: Number(results?.[1]?.meta?.changes || 0) === 1,
      }
    },
  }
}
