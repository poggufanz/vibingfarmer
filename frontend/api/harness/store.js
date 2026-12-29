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
  }
}
