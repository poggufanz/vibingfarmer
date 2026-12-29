// frontend/src/strategy/merge.js
// ACE bulletpoint analyzer — lexical variant. Pure: takes rules, returns a new
// array with near-duplicate rules merged. Similarity is char-trigram cosine on
// the text, computed WITHIN A ROLE ONLY (cross-role merge would corrupt the
// council partition). A cluster collapses to the OLDEST id (lowest createdAt,
// usually a seed), with distinct text concatenated and helpful/harmful/evals
// SUMMED. Candidate (AI-grown) rules form a separate partition: a candidate can
// never merge into a seed, alter its text/counters, or become active. No
// embeddings, no network — demo-safe and deterministic.

export const MERGE_CFG = { THRESHOLD: 0.8 }

function isSeed(r) {
  return r?.origin === 'seed'
}

function asCandidate(r) {
  if (isSeed(r)) return r
  return r.status === 'candidate' ? r : { ...r, status: 'candidate' }
}

function trigrams(text) {
  const s = `  ${String(text).toLowerCase().replace(/\s+/g, ' ').trim()}  `
  const m = new Map()
  for (let i = 0; i < s.length - 2; i++) {
    const g = s.slice(i, i + 3)
    m.set(g, (m.get(g) || 0) + 1)
  }
  return m
}

export function trigramCosine(a, b) {
  const ta = trigrams(a)
  const tb = trigrams(b)
  let dot = 0
  for (const [g, x] of ta) if (tb.has(g)) dot += x * tb.get(g)
  const mag = (m) => Math.sqrt([...m.values()].reduce((s, v) => s + v * v, 0))
  const denom = mag(ta) * mag(tb)
  return denom === 0 ? 0 : dot / denom
}

function stableValueKey(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableValueKey).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableValueKey(value[k])}`).join(',')}}`
}

function collectLegacyEvidence(ordered) {
  const evidence = []
  const seen = new Set()
  for (const rule of ordered) {
    if (!Array.isArray(rule.legacyEvidence)) continue
    for (const snapshot of rule.legacyEvidence) {
      const key = stableValueKey(snapshot)
      if (seen.has(key)) continue
      seen.add(key)
      evidence.push(snapshot)
    }
  }
  return evidence
}

function combine(cluster) {
  const ordered = [...cluster].sort((x, y) => x.createdAt - y.createdAt)
  const base = ordered[0]
  const seed = ordered.find((r) => r.origin === 'seed')
  const texts = [...new Set(ordered.map((r) => r.text))]
  const sum = (k) => ordered.reduce((s, r) => s + (r[k] || 0), 0)
  const evidence = collectLegacyEvidence(ordered)
  const { legacyEvidence: _baseLegacy, ...baseWithoutLegacy } = base
  const combined = {
    ...baseWithoutLegacy,
    id: (seed || base).id,
    origin: seed ? 'seed' : base.origin,
    status: seed ? base.status : 'candidate',
    text: texts.join(' '),
    helpful: sum('helpful'),
    harmful: sum('harmful'),
    evals: sum('helpful') + sum('harmful'),
  }
  if (evidence.length) combined.legacyEvidence = evidence
  return combined
}

function mergePartition(items, cfg) {
  const used = new Array(items.length).fill(false)
  const out = []
  for (let i = 0; i < items.length; i++) {
    if (used[i]) continue
    const cluster = [items[i].rule]
    used[i] = true
    for (let j = i + 1; j < items.length; j++) {
      if (used[j]) continue
      if (
        items[j].rule.role === items[i].rule.role &&
        trigramCosine(items[i].rule.text, items[j].rule.text) >= cfg.THRESHOLD
      ) {
        cluster.push(items[j].rule)
        used[j] = true
      }
    }
    out.push({
      index: items[i].index,
      rule: cluster.length === 1 ? items[i].rule : combine(cluster),
    })
  }
  return out
}

export function mergePass(rules, cfg = MERGE_CFG) {
  const active = []
  const candidates = []
  rules.forEach((r, index) => {
    if (isSeed(r)) active.push({ rule: r, index })
    else candidates.push({ rule: asCandidate(r), index })
  })
  const merged = [...mergePartition(active, cfg), ...mergePartition(candidates, cfg)]
  merged.sort((a, b) => a.index - b.index)
  return merged.map((entry) => entry.rule)
}
