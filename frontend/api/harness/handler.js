// Pure DI route logic for /api/harness. Owner always comes from the verified
// SEP-10 JWT subject; request bodies never supply an owner or assessment.
import { randomUUID } from 'node:crypto'
import {
  ARENA_DEFAULT_REPETITIONS,
  ARENA_MIN_REPETITIONS,
} from '../../src/strategy/playbookDefaults.js'
import { canonicalJson, compilePlaybook } from '../../src/strategy/playbookCompiler.js'
import {
  ARENA_VERSION,
  computeCasesDigest,
  createFakeModelAdapter,
  digestArenaCase,
  evaluateArena,
} from '../../src/strategy/arena.js'
import { loadArenaCases } from '../../src/strategy/arenaCases.js'

const DIGEST_RE = /^[0-9a-f]{64}$/
const MODES = new Set(['rules-only', 'with-model'])
const NOT_FOUND = Object.freeze({ error: 'Not found' })
const MAX_CLIENT_BODY_BYTES = 64 * 1024

function validOwner(owner) {
  return typeof owner === 'string' && owner.startsWith('G') && owner.length > 1
}

function parseStoredPlaybook(row) {
  try {
    const parsed = JSON.parse(row.playbook_json)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  } catch {
    return null
  }
}

function parseResult(row) {
  try {
    return JSON.parse(row.result_json)
  } catch {
    return null
  }
}

function tooLarge(body) {
  if (body === undefined) return false
  try {
    return new TextEncoder().encode(JSON.stringify(body)).length > MAX_CLIENT_BODY_BYTES
  } catch {
    return true
  }
}

function compileInputFromBody(body) {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    if (Object.prototype.hasOwnProperty.call(body, 'playbook')) {
      const keys = Object.keys(body)
      if (keys.length !== 1) return { ok: false, error: 'Compile body must contain only playbook' }
      return { ok: true, input: body.playbook }
    }
  }
  return { ok: true, input: body }
}

function proveModeFromBody(body) {
  if (body === undefined || body === null) return { ok: true, mode: 'rules-only' }
  if (typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Invalid prove body' }
  }
  const keys = Object.keys(body)
  if (keys.some((k) => k !== 'mode')) {
    return { ok: false, error: 'Prove body accepts only mode; results are computed on the server' }
  }
  const mode = body.mode ?? 'rules-only'
  if (!MODES.has(mode)) return { ok: false, error: 'Invalid arena mode' }
  return { ok: true, mode }
}

export async function handlePlaybookCompile({ body, owner, store, now = Date.now() }) {
  if (!validOwner(owner)) return { status: 403, body: { error: 'Unsupported account type' } }
  if (tooLarge(body)) return { status: 413, body: { error: 'Request body too large' } }
  const parsedBody = compileInputFromBody(body)
  if (!parsedBody.ok) return { status: 400, body: { error: parsedBody.error } }
  const compiled = await compilePlaybook(parsedBody.input)
  if (!compiled.ok) {
    return {
      status: 400,
      body: {
        ok: false,
        error: 'Invalid playbook',
        errors: compiled.errors,
        warnings: compiled.warnings || [],
      },
    }
  }
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }
  try {
    const saved = await store.savePlaybookDraft({
      owner,
      digest: compiled.digest,
      playbookJson: canonicalJson(compiled.playbook),
      compilerVersion: compiled.compilerVersion,
      parentDigest: null,
      author: owner,
      createdAt: new Date(now).toISOString(),
    })
    return {
      status: 200,
      body: {
        ok: true,
        digest: compiled.digest,
        compilerVersion: compiled.compilerVersion,
        playbook: compiled.playbook,
        limits: compiled.limits,
        ladder: compiled.ladder,
        exitRules: compiled.exitRules,
        guidance: compiled.guidance,
        failurePolicy: compiled.failurePolicy,
        warnings: compiled.warnings,
        status: 'draft',
        saved: true,
        inserted: saved.inserted,
      },
    }
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
}

export async function handleArenaProve({
  owner,
  digest,
  body,
  store,
  cases,
  externalCases,
  recordedObservations,
  modelAdapter = createFakeModelAdapter(),
  repetitions = ARENA_DEFAULT_REPETITIONS,
  now = Date.now(),
}) {
  if (!validOwner(owner)) return { status: 403, body: { error: 'Unsupported account type' } }
  if (tooLarge(body)) return { status: 413, body: { error: 'Request body too large' } }
  if (!DIGEST_RE.test(String(digest || ''))) return { status: 404, body: NOT_FOUND }
  const parsedMode = proveModeFromBody(body)
  if (!parsedMode.ok) return { status: 400, body: { error: parsedMode.error } }
  const { mode } = parsedMode
  if (!Number.isSafeInteger(repetitions) || repetitions < ARENA_MIN_REPETITIONS) {
    return { status: 400, body: { error: 'Invalid repetition count' } }
  }
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }

  let version
  try {
    version = await store.getPlaybookVersion({ owner, digest })
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
  if (!version) return { status: 404, body: NOT_FOUND }
  const storedPlaybook = parseStoredPlaybook(version)
  if (!storedPlaybook) return { status: 409, body: { error: 'Stored playbook is invalid' } }
  const recompiled = await compilePlaybook(storedPlaybook, {
    compilerVersion: version.compiler_version,
  })
  if (!recompiled.ok || recompiled.digest !== digest) {
    return { status: 409, body: { error: 'Stored playbook digest mismatch' } }
  }

  let casesList
  try {
    casesList =
      cases ??
      loadArenaCases({
        extraCases: externalCases,
        recordedObservations,
      })
  } catch {
    return { status: 500, body: { error: 'Arena cases unavailable' } }
  }
  const casesDigest = await computeCasesDigest(casesList)

  try {
    const existing = await store.getArenaResultByKey({
      owner,
      playbookDigest: digest,
      casesDigest,
      arenaVersion: ARENA_VERSION,
      mode,
    })
    if (existing) {
      return {
        status: 202,
        body: {
          arena_id: existing.arena_id,
          status: existing.status,
          mode: existing.mode,
          eligible: existing.eligible === 1,
          result: parseResult(existing),
          idempotent: true,
        },
      }
    }
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }

  let activeBaseline = null
  try {
    activeBaseline = await store.getLatestApprovedBaseline({ owner, mode })
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }

  let result
  try {
    result = await evaluateArena({
      playbook: storedPlaybook,
      compilerVersion: version.compiler_version,
      mode,
      cases: casesList,
      activeBaseline,
      modelAdapter,
      repetitions,
      now,
    })
  } catch {
    return { status: 500, body: { error: 'Arena evaluation failed' } }
  }
  if (result.playbookDigest !== digest) {
    return { status: 409, body: { error: 'Playbook digest mismatch' } }
  }

  let caseRows
  try {
    caseRows = await Promise.all(
      casesList.map(async (arenaCase) => ({
        caseDigest: await digestArenaCase(arenaCase),
        caseJson: canonicalJson(arenaCase),
        source: arenaCase.source,
        label: arenaCase.label,
        split: arenaCase.split,
      }))
    )
  } catch {
    return { status: 500, body: { error: 'Arena cases unavailable' } }
  }
  const arenaId = randomUUID()
  const createdAt = new Date(now).toISOString()
  const costTokens =
    mode === 'with-model' ? result.cost.withModelTokens : result.cost.rulesOnlyTokens
  let saved
  try {
    saved = await store.saveArenaRun({
      owner,
      arenaId,
      playbookDigest: digest,
      casesDigest,
      arenaVersion: ARENA_VERSION,
      mode,
      status: 'complete',
      eligible: result.eligible,
      resultJson: JSON.stringify(result),
      costTokens,
      casesRows: caseRows,
      eligibleEvent: result.eligible
        ? { mode, actor: 'arena', reason: `arena gates passed (${result.chosen})` }
        : null,
      createdAt,
    })
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }

  if (!saved.inserted) {
    try {
      const existing = await store.getArenaResultByKey({
        owner,
        playbookDigest: digest,
        casesDigest,
        arenaVersion: ARENA_VERSION,
        mode,
      })
      if (existing) {
        return {
          status: 202,
          body: {
            arena_id: existing.arena_id,
            status: existing.status,
            mode: existing.mode,
            eligible: existing.eligible === 1,
            result: parseResult(existing),
            idempotent: true,
          },
        }
      }
    } catch {
      return { status: 503, body: { error: 'Harness store unavailable' } }
    }
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }

  return {
    status: 202,
    body: {
      arena_id: arenaId,
      status: 'complete',
      mode,
      eligible: result.eligible,
      result,
      idempotent: false,
    },
  }
}

export async function handleArenaRead({ owner, arenaId, store }) {
  if (!validOwner(owner)) return { status: 403, body: { error: 'Unsupported account type' } }
  if (typeof arenaId !== 'string' || !arenaId) return { status: 404, body: NOT_FOUND }
  if (!store) return { status: 503, body: { error: 'Harness store unavailable' } }
  let row
  try {
    row = await store.getArenaResult({ owner, arenaId })
  } catch {
    return { status: 503, body: { error: 'Harness store unavailable' } }
  }
  if (!row) return { status: 404, body: NOT_FOUND }
  const result = parseResult(row)
  if (!result) return { status: 500, body: { error: 'Stored arena result is invalid' } }
  return {
    status: 200,
    body: {
      arena_id: row.arena_id,
      status: row.status,
      mode: row.mode,
      eligible: row.eligible === 1,
      created_at: row.created_at,
      result,
    },
  }
}
