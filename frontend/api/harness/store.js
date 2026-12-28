// D1 repository for /api/harness (migration 0014). Every table is append-only;
// compile/prove writes use db.batch so a failure leaves no partial rows.
export function createHarnessStore(db) {
  if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') return null

  const bound = (sql, args = []) => db.prepare(sql).bind(...args)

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

    async getArenaResult({ owner, arenaId }) {
      return db
        .prepare(
          `SELECT owner, arena_id, playbook_digest, cases_digest, arena_version, mode,
                  status, eligible, result_json, cost_tokens, created_at
             FROM arena_results WHERE owner = ? AND arena_id = ? LIMIT 1`
        )
        .bind(owner, arenaId)
        .first()
    },

    async getArenaResultByKey({
      owner,
      playbookDigest,
      casesDigest,
      arenaVersion,
      mode,
    }) {
      return db
        .prepare(
          `SELECT owner, arena_id, playbook_digest, cases_digest, arena_version, mode,
                  status, eligible, result_json, cost_tokens, created_at
             FROM arena_results
            WHERE owner = ? AND playbook_digest = ? AND cases_digest = ?
              AND arena_version = ? AND mode = ?
            LIMIT 1`
        )
        .bind(owner, playbookDigest, casesDigest, arenaVersion, mode)
        .first()
    },

    async saveArenaRun({
      owner,
      arenaId,
      playbookDigest,
      casesDigest,
      arenaVersion,
      mode,
      status = 'complete',
      eligible,
      resultJson,
      costTokens,
      casesRows,
      eligibleEvent,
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
      const resultIndex = statements.length
      statements.push(
        bound(
          `INSERT OR IGNORE INTO arena_results
             (owner, arena_id, playbook_digest, cases_digest, arena_version, mode,
              status, eligible, result_json, cost_tokens, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            owner,
            arenaId,
            playbookDigest,
            casesDigest,
            arenaVersion,
            mode,
            status,
            eligible ? 1 : 0,
            resultJson,
            costTokens,
            createdAt,
          ]
        )
      )
      if (eligibleEvent) {
        statements.push(
          bound(
            `INSERT OR IGNORE INTO playbook_status_events
               (owner, digest, mode, status, actor, reason, evidence_tx, created_at)
             VALUES (?, ?, ?, 'eligible', ?, ?, NULL, ?)`,
            [
              owner,
              playbookDigest,
              eligibleEvent.mode,
              eligibleEvent.actor,
              eligibleEvent.reason,
              createdAt,
            ]
          )
        )
      }
      const results = await db.batch(statements)
      const changes = Number(results?.[resultIndex]?.meta?.changes || 0)
      return { inserted: changes === 1 }
    },

    async getLatestApprovedBaseline({ owner, mode }) {
      const approved = await db
        .prepare(
          `SELECT digest FROM playbook_status_events
            WHERE owner = ? AND mode = ? AND status = 'approved'
            ORDER BY id DESC LIMIT 1`
        )
        .bind(owner, mode)
        .first()
      if (!approved?.digest) return null
      const version = await db
        .prepare(
          `SELECT digest, playbook_json, compiler_version
             FROM playbook_versions WHERE owner = ? AND digest = ? LIMIT 1`
        )
        .bind(owner, approved.digest)
        .first()
      if (!version) return null
      let playbook
      try {
        playbook = JSON.parse(version.playbook_json)
      } catch {
        return null
      }
      const result = await db
        .prepare(
          `SELECT arena_id, cost_tokens FROM arena_results
            WHERE owner = ? AND playbook_digest = ? AND mode = ?
            ORDER BY id DESC LIMIT 1`
        )
        .bind(owner, approved.digest, mode)
        .first()
      return {
        digest: approved.digest,
        playbook,
        compilerVersion: version.compiler_version,
        costTokens: result ? Number(result.cost_tokens) : null,
        arenaId: result?.arena_id ?? null,
      }
    },
  }
}
