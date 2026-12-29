// ACE living playbook — single source of truth. Each rule is one record holding
// its text AND its helpful/harmful evidence. Seeds (origin:'seed') are protected:
// the deterministic council still cites them, so they can only be RETIRED
// (weight-floored), never deleted. AI-proposed rules (origin:'grown') are
// CANDIDATES only: they never enter the council catalog, never carry positive
// council weight, and legacy grown records saved as active are normalized to
// candidate on every read without dropping their history.
//
// Evidence epoch 2 (Tahap 0 correction): every helpful/harmful counter written
// before this epoch came from "transaction confirmed = success", not from a
// measured decision value. On read those counters are archived in
// `legacyEvidence`, effective counters reset to 0, and seeds retired solely by
// the old counters are reactivated. History is kept; council weight is neutral.
// Pure localStorage I/O; never throws across a public boundary.
import { SEED_RULES, roleToCategory } from './seeds.js'
import { PRUNE_CFG } from './prune.js'

const KEY = 'yv_playbook_v2'
const LEGACY_KEY = 'yv_playbook'
const W_MIN = 0.5
const W_MAX = 1.5

export const CANDIDATE_STATUS = 'candidate'
export const EVIDENCE_EPOCH = 2

function isSeed(r) {
  return r?.origin === 'seed'
}

/** AI-proposed rules may never be active, even when hand-edited or legacy-stored. */
export function normalizeRule(r) {
  if (!r || typeof r !== 'object') return r
  if (!isSeed(r) && r.status !== CANDIDATE_STATUS) return { ...r, status: CANDIDATE_STATUS }
  return r
}

function evidenceSnapshot(r) {
  const helpful = Number(r.helpful) || 0
  const harmful = Number(r.harmful) || 0
  const evals = Number(r.evals) || helpful + harmful
  if (!helpful && !harmful && !evals) return null
  const reason =
    typeof r.retirementReason === 'string' && r.retirementReason
      ? r.retirementReason
      : typeof r.retiredReason === 'string' && r.retiredReason
        ? r.retiredReason
        : null
  return {
    helpful,
    harmful,
    evals,
    status: r.status ?? null,
    evidenceEpoch: r.evidenceEpoch ?? 1,
    ...(reason ? { retirementReason: reason } : {}),
  }
}

const METRIC_RETIREMENT_REASONS = new Set(['underperform', 'underperforming', 'prune', 'pruned'])

function explicitRetirementReason(rule) {
  const raw =
    typeof rule?.retirementReason === 'string'
      ? rule.retirementReason
      : typeof rule?.retiredReason === 'string'
        ? rule.retiredReason
        : ''
  return raw.trim().toLowerCase() || null
}

function explicitMetricRetirement(rule) {
  const reason = explicitRetirementReason(rule)
  return Boolean(reason && METRIC_RETIREMENT_REASONS.has(reason))
}

function explicitNonMetricRetirement(rule) {
  const reason = explicitRetirementReason(rule)
  return Boolean(reason && !METRIC_RETIREMENT_REASONS.has(reason))
}

function retiredByOldMetric(snapshot, rule) {
  // An explicit non-metric reason (e.g. manual) always wins over old counters.
  if (explicitNonMetricRetirement(rule)) return false
  if (explicitMetricRetirement(rule)) return true
  const metricProof =
    snapshot &&
    snapshot.evals >= PRUNE_CFG.MIN_EVALS &&
    snapshot.harmful >= snapshot.helpful * PRUNE_CFG.HARM_RATIO
  return Boolean(metricProof)
}

function archiveSeedEvidence(r, snapshotOverride = undefined) {
  const snapshot = snapshotOverride === undefined ? evidenceSnapshot(r) : snapshotOverride
  const history = Array.isArray(r.legacyEvidence) ? [...r.legacyEvidence] : []
  if (snapshot) history.push(snapshot)
  const out = {
    ...r,
    helpful: 0,
    harmful: 0,
    evals: 0,
    evidenceEpoch: EVIDENCE_EPOCH,
  }
  const { retirementReason: _rr, retiredReason: _dr, ...rest } = out
  const next = { ...rest }
  if (history.length) next.legacyEvidence = history
  return next
}

function migrateRule(raw) {
  if (!raw || typeof raw !== 'object') return raw
  let r = raw
  if (r.evidenceEpoch !== EVIDENCE_EPOCH) {
    if (isSeed(r)) {
      const wasRetired = r.status === 'retired'
      const snapshot = evidenceSnapshot(r)
      const retireProof = retiredByOldMetric(snapshot, r)
      const archivedSnapshot =
        snapshot ||
        (wasRetired
          ? {
              helpful: 0,
              harmful: 0,
              evals: 0,
              status: 'retired',
              evidenceEpoch: r.evidenceEpoch ?? 1,
              ...(typeof r.retirementReason === 'string'
                ? { retirementReason: r.retirementReason }
                : typeof r.retiredReason === 'string'
                  ? { retirementReason: r.retiredReason }
                  : {}),
            }
          : null)
      r = archiveSeedEvidence(r, archivedSnapshot)
      if (wasRetired && retireProof) {
        r = { ...r, status: 'active' }
      } else if (wasRetired) {
        r = { ...r, status: 'retired' }
      }
    } else {
      // Candidates are neutral in council weight regardless of counters. Keep
      // the recorded numbers as history and copy them into legacyEvidence too.
      const snapshot = evidenceSnapshot(r)
      const history = Array.isArray(r.legacyEvidence) ? [...r.legacyEvidence] : []
      if (snapshot) history.push(snapshot)
      r = {
        ...r,
        evidenceEpoch: EVIDENCE_EPOCH,
        ...(history.length ? { legacyEvidence: history } : {}),
      }
    }
  }
  return normalizeRule(r)
}

function migrateDoc(doc) {
  let changed = false
  const rules = doc.rules.map((raw) => {
    const next = migrateRule(raw)
    if (next !== raw) changed = true
    return next
  })
  const out = { ...doc, rules }
  if (doc.evidenceVersion !== EVIDENCE_EPOCH) {
    out.evidenceVersion = EVIDENCE_EPOCH
    changed = true
  }
  return { doc: out, changed }
}

function read() {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return { rules: [], legacyFolded: false, evidenceVersion: EVIDENCE_EPOCH }
    const v = JSON.parse(raw)
    if (v && typeof v === 'object' && Array.isArray(v.rules)) {
      const migrated = migrateDoc(v)
      if (migrated.changed) {
        try {
          localStorage.setItem(KEY, JSON.stringify(migrated.doc))
        } catch {
          /* storage full — in-memory normalization still holds */
        }
      }
      return migrated.doc
    }
  } catch {
    /* fall through */
  }
  return { rules: [], legacyFolded: false, evidenceVersion: EVIDENCE_EPOCH }
}

function write(doc) {
  try {
    localStorage.setItem(KEY, JSON.stringify(doc))
  } catch (err) {
    console.warn('[RuleStore] write failed:', err.message)
  }
}

function newRecord(partial) {
  const role = partial.role || 'yield'
  const origin = partial.origin || 'grown'
  const requestedStatus = partial.status || (origin === 'seed' ? 'active' : CANDIDATE_STATUS)
  const status = origin === 'seed' ? requestedStatus : CANDIDATE_STATUS
  return {
    id: partial.id,
    role,
    category: partial.category || roleToCategory(role),
    text: partial.text || '',
    helpful: partial.helpful || 0,
    harmful: partial.harmful || 0,
    evals: (partial.helpful || 0) + (partial.harmful || 0),
    status,
    origin,
    createdAt: partial.createdAt || Date.now(),
    evidenceEpoch: EVIDENCE_EPOCH,
  }
}

/** Read rules, optionally filtered. */
export function getRules({ role, status } = {}) {
  let rules = read().rules
  if (role) rules = rules.filter((r) => r.role === role)
  if (status) rules = rules.filter((r) => r.status === status)
  return rules
}

/** Append a rule. Ignores a duplicate id. Never throws. */
export function addRule(partial) {
  try {
    if (!partial || !partial.id) return
    const doc = read()
    if (doc.rules.some((r) => r.id === partial.id)) return
    doc.rules = [...doc.rules, newRecord(partial)]
    write(doc)
  } catch (err) {
    console.warn('[RuleStore] addRule failed:', err.message)
  }
}

/** Idempotent seed install. Adds any missing SEED_RULES; folds legacy counters once. */
export function upsertSeeds(seeds = SEED_RULES) {
  try {
    const doc = read()
    const have = new Set(doc.rules.map((r) => r.id))
    for (const s of seeds) {
      if (!have.has(s.id))
        doc.rules.push(newRecord({ ...s, status: 'active', helpful: 0, harmful: 0 }))
    }
    if (!doc.legacyFolded) foldLegacy(doc)
    write(doc)
  } catch (err) {
    console.warn('[RuleStore] upsertSeeds failed:', err.message)
  }
}

/** One-time fold of the old {id:{helpful,harmful}} counter map into rule history.
 * It is archived evidence only: the old measure was wrong, so it cannot change weight. */
function foldLegacy(doc) {
  let legacy
  try {
    legacy = JSON.parse(localStorage.getItem(LEGACY_KEY) || '{}')
  } catch {
    return
  }
  if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) return
  for (const r of doc.rules) {
    const c = legacy[r.id]
    if (c) {
      const helpful = Number(c.helpful) || 0
      const harmful = Number(c.harmful) || 0
      if (helpful || harmful) {
        r.legacyEvidence = [
          ...(Array.isArray(r.legacyEvidence) ? r.legacyEvidence : []),
          { helpful, harmful, evals: helpful + harmful, status: 'legacy-counter' },
        ]
      }
    }
  }
  doc.legacyFolded = true
}

export function retireRule(id, reason = 'manual') {
  const doc = read()
  const r = doc.rules.find((x) => x.id === id)
  if (r && isSeed(r)) {
    r.status = 'retired'
    r.retirementReason = typeof reason === 'string' && reason ? reason : 'manual'
    write(doc)
  }
}

export function deleteRule(id) {
  const doc = read()
  const next = doc.rules.filter((r) => r.id !== id || isSeed(r))
  if (next.length !== doc.rules.length) {
    doc.rules = next
    write(doc)
  }
}

export function replaceAll(rules) {
  const doc = read()
  doc.rules = Array.isArray(rules)
    ? rules.map((raw) => {
        const normalized = normalizeRule(raw)
        if (!normalized || typeof normalized !== 'object') return normalized
        if (normalized.origin === 'seed') return normalized
        return {
          ...normalized,
          status: CANDIDATE_STATUS,
          evidenceEpoch: normalized.evidenceEpoch ?? EVIDENCE_EPOCH,
        }
      })
    : []
  write(doc)
}

export function clearPlaybook() {
  try {
    localStorage.removeItem(KEY)
  } catch {
    /* ignore */
  }
}

/** Bump a rule's counter. kind = 'helpful' | 'harmful'. Bumps evals. Never throws. */
export function increment(id, kind) {
  if (!id || (kind !== 'helpful' && kind !== 'harmful')) return
  try {
    const doc = read()
    const r = doc.rules.find((x) => x.id === id)
    if (!r) return
    r[kind] = (r[kind] || 0) + 1
    r.evals = (r.helpful || 0) + (r.harmful || 0)
    write(doc)
  } catch (err) {
    console.warn('[RuleStore] increment failed:', err.message)
  }
}

/**
 * Confidence multiplier in [0.5, 1.5] from the helpful/harmful ratio (Laplace-smoothed).
 * Unknown id → 1.0 (neutral, council always safe). Retired seed → 0.5 (de-emphasized).
 * Candidates / non-seed AI rules are always neutral and never influence council.
 */
export function weight(id) {
  const r = read().rules.find((x) => x.id === id)
  if (!r) return 1.0
  if (!isSeed(r)) return 1.0
  if (r.status === 'retired') return W_MIN
  if (r.status !== 'active') return 1.0
  const h = r.helpful || 0
  const x = r.harmful || 0
  if (h + x === 0) return 1.0
  const ratio = (h + 1) / (h + x + 2)
  return +(W_MIN + (W_MAX - W_MIN) * ratio).toFixed(3)
}

/** Back-compat counter shape: { id: { helpful, harmful } }. */
export function getCounters() {
  const out = {}
  for (const r of read().rules) out[r.id] = { helpful: r.helpful || 0, harmful: r.harmful || 0 }
  return out
}
