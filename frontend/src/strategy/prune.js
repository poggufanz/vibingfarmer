// frontend/src/strategy/prune.js
// ACE grow-and-refine — the prune half. Pure: takes rules, returns a new array.
// A rule underperforms when, past a minimum number of evaluations, harmful counts
// dominate helpful ones. Seed rules are RETIRED instead of deleted — the
// deterministic council still cites them, so we floor their weight rather than
// break a citation. A retired seed that recovers (helpful >= harmful) is
// reactivated. AI-grown rules are candidates: prune never deletes their history,
// never promotes them to active, and never lets them affect seed pruning.

export const PRUNE_CFG = { MIN_EVALS: 5, HARM_RATIO: 2 }

const METRIC_RETIREMENT_REASONS = new Set(['underperform', 'underperforming', 'prune', 'pruned'])

function manualRetirement(r) {
  if (r?.status !== 'retired') return false
  const raw =
    typeof r.retirementReason === 'string'
      ? r.retirementReason
      : typeof r.retiredReason === 'string'
        ? r.retiredReason
        : ''
  const reason = raw.trim().toLowerCase()
  return Boolean(reason && !METRIC_RETIREMENT_REASONS.has(reason))
}

function underperforms(r, cfg) {
  return r.evals >= cfg.MIN_EVALS && r.harmful >= r.helpful * cfg.HARM_RATIO
}

function isSeed(r) {
  return r?.origin === 'seed'
}

function normalizeCandidate(r) {
  if (isSeed(r)) return r
  return r.status === 'candidate' ? r : { ...r, status: 'candidate' }
}

export function prunePass(rules, cfg = PRUNE_CFG) {
  const out = []
  for (const r of rules) {
    if (!isSeed(r)) {
      // Candidate history is preserved; candidates are never active or reactivated.
      out.push(normalizeCandidate(r))
    } else if (manualRetirement(r)) {
      // Explicit manual retirement wins over counters: never overwrite the reason
      // or reactivate the seed from recovered/underperforming metrics.
      out.push(r)
    } else if (underperforms(r, cfg)) {
      out.push({ ...r, status: 'retired', retirementReason: 'underperform' }) // seed → retire
    } else if (
      r.status === 'retired' &&
      (r.helpful > 0 || r.harmful > 0) &&
      r.helpful >= r.harmful
    ) {
      const { retirementReason: _reason, retiredReason: _retiredReason, ...rest } = r
      out.push({ ...rest, status: 'active' }) // recovered → reactivate
    } else {
      out.push(r)
    }
  }
  return out
}
