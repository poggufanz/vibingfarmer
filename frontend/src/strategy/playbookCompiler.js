// Shared browser + server Playbook compiler (Tahap 0).
// One pure ESM module. Canonical JSON keeps every field, sorts object keys by
// UTF-16 code unit, normalizes strings to NFC, and preserves array order.
// Digest = SHA-256 over UTF-8 JSON of { compilerVersion, playbook }.
// No eval: exit rules are a closed structured grammar with an allowlisted field
// set and operator set.

export const PLAYBOOK_SCHEMA = 'vf.playbook/1'
export const COMPILER_VERSION = 'vf.playbook.compiler/1'

export const EXIT_ACTIONS = Object.freeze(['exit_all'])

export const EXIT_FIELDS = Object.freeze({
  utilizationBps: { kind: 'integer', min: 0, max: 10_000 },
  evidenceAgeSeconds: { kind: 'integer', min: 0, max: Number.MAX_SAFE_INTEGER },
  oracleDivergenceBps: { kind: 'integer', min: 0, max: Number.MAX_SAFE_INTEGER },
  ppsChangeBps: { kind: 'integer', min: -1_000_000, max: 1_000_000 },
  poolLiquidityUnits: { kind: 'integer', min: 0, max: Number.MAX_SAFE_INTEGER },
})

export const EXIT_OPS = Object.freeze(['>=', '<=', '>', '<', '==', '!='])

const TOP_KEYS = new Set([
  'schema',
  'name',
  'goal',
  'limits',
  'ladder',
  'exitRules',
  'guidance',
  'failurePolicy',
])
const LIMIT_KEYS = new Set([
  'maxTrancheBps',
  'minIntervalSeconds',
  'maxPoolUtilizationBps',
  'maxEvidenceAgeSeconds',
])
const LADDER_KEYS = new Set(['capBps', 'minRuns', 'minAgeSeconds'])
const EXIT_RULE_KEYS = new Set(['id', 'when', 'action'])
const WHEN_KEYS = new Set(['field', 'op', 'value'])
const FAILURE_KEYS = new Set(['missingEvidence', 'modelUnavailable'])

const isPlainObject = (v) =>
  Boolean(v) &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype
const isSafeInt = (v) => typeof v === 'number' && Number.isSafeInteger(v)
const nfc = (s) => String(s).normalize('NFC')

function checkKeys(obj, allowed, path, errors, { optional = new Set() } = {}) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) errors.push(`${path}.${key}: unknown field`)
  }
  for (const key of allowed) {
    if (!optional.has(key) && !(key in obj)) errors.push(`${path}.${key}: required`)
  }
}

/** RFC 8785-style canonical JSON with NFC-normalized strings/keys, code-unit
 * key ordering after NFC, duplicate-NFC-key rejection, and preserved arrays.
 * No field is dropped. */
export function canonicalJson(value) {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite number')
    return JSON.stringify(value)
  }
  if (typeof value === 'string') return JSON.stringify(nfc(value))
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`
  if (typeof value === 'object') {
    const normalizedKeys = []
    const seen = new Set()
    for (const rawKey of Object.keys(value)) {
      const key = nfc(rawKey)
      if (seen.has(key)) throw new Error('canonical JSON key collision after NFC normalization')
      seen.add(key)
      normalizedKeys.push([key, value[rawKey]])
    }
    normalizedKeys.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${normalizedKeys.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
  }
  throw new Error('unsupported JSON value')
}

function splitGuidanceClauses(text) {
  const clauses = []
  let current = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const prev = text[i - 1] || ''
    const next = text[i + 1] || ''
    const decimalPoint = ch === '.' && /\d/.test(prev) && /\d/.test(next)
    if (ch === ';' || ch === '\n' || ch === '\r' || (!decimalPoint && /[.!?]/.test(ch))) {
      if (current.trim()) clauses.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim()) clauses.push(current.trim())
  return clauses
}

const NUMBER_TOKEN = '(\\d+(?:[.,]\\d+)?)'
const PERCENT_RE = new RegExp(`${NUMBER_TOKEN}\\s*(%|persen|percent)(?![a-z])`, 'gi')
const BPS_RE = new RegExp(`${NUMBER_TOKEN}\\s*(bps|basis\\s*poin(?:ts?)?)(?![a-z])`, 'gi')
const TIME_RE = new RegExp(
  `${NUMBER_TOKEN}\\s*(milidetik|ms|detik|seconds?|menit|minutes?|jam|hours?|hari|days?|minggu|weeks?)\\b`,
  'gi'
)

const SUBJECT_PATTERNS = [
  {
    subject: 'utilization',
    re: /utilisasi|utilization|kepadatan|pool\s+penuh|pool\s+full|crowded|padat/gi,
  },
  {
    subject: 'tranche',
    re: /setor|deposit|tranche|alokasi|allocation|porsi|entry|masuk\s+dana/gi,
  },
]

const TIME_CONTEXT_PATTERNS = [
  {
    subject: 'interval',
    re: /setiap|tiap|jeda|interval|sekali|per\b|frekuensi|frequency|antar|cooldown|tunggu|wait/gi,
  },
  {
    subject: 'evidence',
    re: /bukti|evidence|data|umur|age|basi|stale|lebih\s+muda|fresh|segar/gi,
  },
]

const COORDINATION_RE = /\b(?:dan|atau|and|or|antara|between)\b/i

function coordinatedSubjectsBefore(text, preceding) {
  const latestBySubject = new Map()
  for (const hit of preceding) {
    const current = latestBySubject.get(hit.subject)
    if (!current || hit.end > current.end) latestBySubject.set(hit.subject, hit)
  }
  const ordered = [...latestBySubject.values()].sort((a, b) => a.end - b.end)
  for (let i = 1; i < ordered.length; i += 1) {
    const between = text.slice(ordered[i - 1].end, ordered[i].start)
    // A prior number in the gap means these are separate constraints (e.g.
    // "Setor 20% ... utilisasi di atas 90%"), not one coordinated subject list.
    if (/\d/.test(between)) continue
    if (COORDINATION_RE.test(between)) return true
  }
  return false
}

function nearestSubject(text, index, patterns) {
  const lower = text.toLowerCase()
  const hits = []
  for (const { subject, re } of patterns) {
    re.lastIndex = 0
    let match
    while ((match = re.exec(lower))) {
      const start = match.index
      const end = start + match[0].length
      hits.push({ subject, start, end })
      if (match[0].length === 0) re.lastIndex += 1
    }
  }
  if (!hits.length) return null
  const preceding = hits.filter((h) => h.end <= index)
  if (preceding.length) {
    if (coordinatedSubjectsBefore(text, preceding)) return 'ambiguous'
    const latestEnd = Math.max(...preceding.map((h) => h.end))
    const closest = [...new Set(preceding.filter((h) => h.end === latestEnd).map((h) => h.subject))]
    return closest.length === 1 ? closest[0] : 'ambiguous'
  }
  const following = hits.filter((h) => h.start >= index)
  if (!following.length) return 'ambiguous'
  const subjects = [...new Set(following.map((h) => h.subject))]
  return subjects.length === 1 ? subjects[0] : 'ambiguous'
}

function parseLocalizedNumber(raw) {
  return Number(String(raw).replace(',', '.'))
}

function timeUnitSeconds(unit) {
  const u = unit.toLowerCase()
  if (u.startsWith('milidetik') || u === 'ms') return 0.001
  if (u.startsWith('detik') || u.startsWith('second')) return 1
  if (u.startsWith('menit') || u.startsWith('minute')) return 60
  if (u.startsWith('jam') || u.startsWith('hour')) return 3600
  if (u.startsWith('minggu') || u.startsWith('week')) return 7 * 86400
  return 86400
}

function parseGuidanceConflicts(guidance, limits) {
  const errors = []
  const warnings = []
  const text = nfc(guidance || '')
  if (!text.trim()) return { errors, warnings }
  const clauses = splitGuidanceClauses(text)
  for (const clause of clauses) {
    const covered = []
    const numbers = []
    for (const match of clause.matchAll(PERCENT_RE)) {
      covered.push({ start: match.index, end: match.index + match[0].length })
      numbers.push({
        index: match.index,
        raw: match[1],
        unit: match[2],
        kind: 'percent',
        value: parseLocalizedNumber(match[1]),
      })
    }
    for (const match of clause.matchAll(BPS_RE)) {
      covered.push({ start: match.index, end: match.index + match[0].length })
      numbers.push({
        index: match.index,
        raw: match[1],
        unit: match[2],
        kind: 'bps',
        value: parseLocalizedNumber(match[1]),
      })
    }
    numbers.sort((a, b) => a.index - b.index)
    for (const num of numbers) {
      if (!Number.isFinite(num.value) || num.value < 0) {
        warnings.push('guidance-number-out-of-range')
        continue
      }
      let bps
      if (num.kind === 'percent') {
        if (num.value > 100) warnings.push('guidance-percent-out-of-range')
        bps = Math.round(num.value * 100)
      } else {
        bps = num.value
      }
      const subject = nearestSubject(clause, num.index, SUBJECT_PATTERNS)
      const label = `${num.raw} ${num.unit}`
      if (subject === 'utilization') {
        if (bps > limits.maxPoolUtilizationBps) {
          errors.push(
            `guidance.maxPoolUtilization: ${label} exceeds maxPoolUtilizationBps ${limits.maxPoolUtilizationBps}`
          )
        }
      } else if (subject === 'tranche') {
        if (bps > limits.maxTrancheBps) {
          errors.push(`guidance.maxTranche: ${label} exceeds maxTrancheBps ${limits.maxTrancheBps}`)
        }
      } else if (subject === 'ambiguous') {
        warnings.push('guidance-number-context-ambiguous')
      } else {
        warnings.push('guidance-number-without-known-limit-context')
      }
    }

    const times = [...clause.matchAll(TIME_RE)]
    for (const match of times) {
      covered.push({ start: match.index, end: match.index + match[0].length })
      const n = parseLocalizedNumber(match[1])
      if (!Number.isFinite(n) || n < 0) {
        warnings.push('guidance-time-out-of-range')
        continue
      }
      const seconds = n * timeUnitSeconds(match[2])
      const subject = nearestSubject(clause, match.index, TIME_CONTEXT_PATTERNS)
      if (subject === 'interval') {
        if (seconds < limits.minIntervalSeconds) {
          errors.push(
            `guidance.minInterval: ${clause} is shorter than minIntervalSeconds ${limits.minIntervalSeconds}`
          )
        }
      } else if (subject === 'evidence') {
        if (seconds > limits.maxEvidenceAgeSeconds) {
          errors.push(
            `guidance.maxEvidenceAge: ${clause} exceeds maxEvidenceAgeSeconds ${limits.maxEvidenceAgeSeconds}`
          )
        }
      } else if (subject === 'ambiguous') {
        warnings.push('guidance-time-context-ambiguous')
      } else {
        warnings.push('guidance-time-without-known-limit-context')
      }
    }
    let hasUncoveredDigit = false
    for (let i = 0; i < clause.length; i += 1) {
      if (!/\d/.test(clause[i])) continue
      if (!covered.some((range) => i >= range.start && i < range.end)) {
        hasUncoveredDigit = true
        break
      }
    }
    if (hasUncoveredDigit) warnings.push('guidance-number-without-clear-unit')
  }
  // This is deliberately a bounded check of clear numeric units only; free-form
  // natural language conflicts are not fully detectable and remain warnings.
  if (text.trim()) warnings.push('guidance-free-text-not-fully-checked')
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] }
}

/** Model prompt projection: only guidance is for the model. */
export function projectPlaybookForModel(playbook) {
  const source = playbook && typeof playbook === 'object' ? playbook : {}
  return {
    guidance: typeof source.guidance === 'string' ? nfc(source.guidance) : '',
  }
}

/** Contract projection: only limits and ladder are contract parameters. */
export function projectPlaybookForContract(playbook) {
  const source = playbook && typeof playbook === 'object' ? playbook : {}
  return {
    limits: { ...(source.limits || {}) },
    ladder: Array.isArray(source.ladder) ? source.ladder.map((step) => ({ ...step })) : [],
  }
}

/** Deterministic exit rules stay separate from both model and contract projections. */
export function projectPlaybookExitRules(playbook) {
  const source = playbook && typeof playbook === 'object' ? playbook : {}
  return Array.isArray(source.exitRules)
    ? source.exitRules.map((rule) => ({
        ...rule,
        when: { ...(rule?.when || {}) },
      }))
    : []
}

/**
 * Validate + normalize a playbook. Returns { ok, playbook, limits, ladder, exitRules,
 * guidance, failurePolicy, errors, warnings }. Never throws on bad input.
 */
export function normalizePlaybook(input) {
  const errors = []
  if (!isPlainObject(input)) {
    return {
      ok: false,
      playbook: null,
      errors: ['playbook: must be an object'],
      warnings: [],
    }
  }
  checkKeys(input, TOP_KEYS, 'playbook', errors, { optional: new Set(['guidance']) })
  if (input.schema !== PLAYBOOK_SCHEMA) errors.push('playbook.schema: must be vf.playbook/1')

  const normalizeText = (field, max, required = true) => {
    const v = input[field]
    if (typeof v !== 'string') {
      if (required || v !== undefined) errors.push(`playbook.${field}: must be a string`)
      return ''
    }
    const normalized = nfc(v)
    if (required && !normalized.trim()) errors.push(`playbook.${field}: must not be empty`)
    if (normalized.length > max) errors.push(`playbook.${field}: too long`)
    return normalized
  }
  const name = normalizeText('name', 200)
  const goal = normalizeText('goal', 500)
  const guidance = normalizeText('guidance', 2000, false)

  let limits = null
  if (!isPlainObject(input.limits)) {
    errors.push('playbook.limits: must be an object')
  } else {
    checkKeys(input.limits, LIMIT_KEYS, 'playbook.limits', errors)
    const l = input.limits
    const valid = {
      maxTrancheBps:
        isSafeInt(l.maxTrancheBps) && l.maxTrancheBps >= 1 && l.maxTrancheBps <= 10_000,
      minIntervalSeconds: isSafeInt(l.minIntervalSeconds) && l.minIntervalSeconds >= 0,
      maxPoolUtilizationBps:
        isSafeInt(l.maxPoolUtilizationBps) &&
        l.maxPoolUtilizationBps >= 0 &&
        l.maxPoolUtilizationBps <= 10_000,
      maxEvidenceAgeSeconds: isSafeInt(l.maxEvidenceAgeSeconds) && l.maxEvidenceAgeSeconds >= 1,
    }
    for (const [key, ok] of Object.entries(valid)) {
      if (!ok) errors.push(`playbook.limits.${key}: invalid safe integer`)
    }
    limits = {
      maxTrancheBps: l.maxTrancheBps,
      minIntervalSeconds: l.minIntervalSeconds,
      maxPoolUtilizationBps: l.maxPoolUtilizationBps,
      maxEvidenceAgeSeconds: l.maxEvidenceAgeSeconds,
    }
  }

  let ladder = []
  if (!Array.isArray(input.ladder) || input.ladder.length < 1 || input.ladder.length > 4) {
    errors.push('playbook.ladder: must be an array of 1..4 steps')
  } else {
    let previousCap = -1
    ladder = input.ladder.map((step, index) => {
      if (!isPlainObject(step)) {
        errors.push(`playbook.ladder[${index}]: must be an object`)
        return null
      }
      checkKeys(step, LADDER_KEYS, `playbook.ladder[${index}]`, errors)
      if (!isSafeInt(step.capBps) || step.capBps < 1 || step.capBps > 10_000)
        errors.push(`playbook.ladder[${index}].capBps: invalid`)
      if (!isSafeInt(step.minRuns) || step.minRuns < 0)
        errors.push(`playbook.ladder[${index}].minRuns: invalid`)
      if (!isSafeInt(step.minAgeSeconds) || step.minAgeSeconds < 0)
        errors.push(`playbook.ladder[${index}].minAgeSeconds: invalid`)
      if (isSafeInt(step.capBps)) {
        if (step.capBps < previousCap)
          errors.push(`playbook.ladder[${index}].capBps: must not decrease`)
        previousCap = step.capBps
      }
      return {
        capBps: step.capBps,
        minRuns: step.minRuns,
        minAgeSeconds: step.minAgeSeconds,
      }
    })
  }

  let exitRules = []
  if (!Array.isArray(input.exitRules) || input.exitRules.length > 16) {
    errors.push('playbook.exitRules: must be an array')
  } else {
    const ids = new Set()
    exitRules = input.exitRules.map((rule, index) => {
      const p = `playbook.exitRules[${index}]`
      if (!isPlainObject(rule)) {
        errors.push(`${p}: must be an object`)
        return null
      }
      checkKeys(rule, EXIT_RULE_KEYS, p, errors)
      const id = typeof rule.id === 'string' ? nfc(rule.id).trim() : ''
      if (!/^[a-z][a-z0-9-]{1,47}$/.test(id)) errors.push(`${p}.id: invalid id`)
      if (ids.has(id)) errors.push(`${p}.id: duplicate id`)
      ids.add(id)
      if (!EXIT_ACTIONS.includes(rule.action))
        errors.push(`${p}.action: only exit_all is supported`)
      let when = null
      if (!isPlainObject(rule.when)) {
        errors.push(`${p}.when: must be an object`)
      } else {
        checkKeys(rule.when, WHEN_KEYS, `${p}.when`, errors)
        const spec = EXIT_FIELDS[rule.when.field]
        if (!spec) errors.push(`${p}.when.field: unknown field`)
        if (!EXIT_OPS.includes(rule.when.op)) errors.push(`${p}.when.op: invalid operator`)
        if (!isSafeInt(rule.when.value)) errors.push(`${p}.when.value: must be safe integer`)
        else if (spec && (rule.when.value < spec.min || rule.when.value > spec.max))
          errors.push(`${p}.when.value: out of range`)
        when = { field: rule.when.field, op: rule.when.op, value: rule.when.value }
      }
      return { id, when, action: rule.action }
    })
  }

  let failurePolicy = null
  if (!isPlainObject(input.failurePolicy)) {
    errors.push('playbook.failurePolicy: must be an object')
  } else {
    checkKeys(input.failurePolicy, FAILURE_KEYS, 'playbook.failurePolicy', errors)
    if (input.failurePolicy.missingEvidence !== 'hold')
      errors.push('playbook.failurePolicy.missingEvidence: must be hold')
    if (input.failurePolicy.modelUnavailable !== 'hold')
      errors.push('playbook.failurePolicy.modelUnavailable: must be hold')
    failurePolicy = { missingEvidence: 'hold', modelUnavailable: 'hold' }
  }

  const warnings = []
  if (limits) {
    const conflicts = parseGuidanceConflicts(guidance, limits)
    errors.push(...conflicts.errors)
    warnings.push(...conflicts.warnings)
  }

  if (errors.length) {
    return { ok: false, playbook: null, errors, warnings }
  }
  const playbook = {
    schema: PLAYBOOK_SCHEMA,
    name,
    goal,
    limits,
    ladder,
    exitRules,
    guidance,
    failurePolicy,
  }
  return {
    ok: true,
    playbook,
    limits: { ...limits },
    ladder: ladder.map((s) => ({ ...s })),
    exitRules: exitRules.map((r) => ({ ...r, when: { ...r.when } })),
    guidance,
    failurePolicy: { ...failurePolicy },
    errors: [],
    warnings,
  }
}

async function sha256HexUtf8(text) {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('Web Crypto is unavailable')
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Compile and hash one playbook. Same input => same digest in browser and server. */
export async function compilePlaybook(input, { compilerVersion = COMPILER_VERSION } = {}) {
  const normalized = normalizePlaybook(input)
  if (!normalized.ok) {
    return {
      ok: false,
      digest: null,
      canonical: null,
      errors: normalized.errors,
      warnings: normalized.warnings,
    }
  }
  const payload = { compilerVersion, playbook: normalized.playbook }
  const canonical = canonicalJson(payload)
  const digest = await sha256HexUtf8(canonical)
  return {
    ...normalized,
    compilerVersion,
    canonical,
    digest,
  }
}

export async function playbookDigest(input, options = {}) {
  return (await compilePlaybook(input, options)).digest
}

function compare(op, actual, expected) {
  switch (op) {
    case '>=':
      return actual >= expected
    case '<=':
      return actual <= expected
    case '>':
      return actual > expected
    case '<':
      return actual < expected
    case '==':
      return actual === expected
    case '!=':
      return actual !== expected
    default:
      return false
  }
}

/**
 * Evaluate structured exit rules against an observation. Unreadable fields never
 * trigger an exit and are never treated as safe: result is hold + warnings.
 */
export function evaluateExitRules(exitRules, observation) {
  const rules = Array.isArray(exitRules) ? exitRules : []
  const obs = observation && typeof observation === 'object' ? observation : {}
  const warnings = []
  const triggered = []
  for (const rule of rules) {
    const field = rule?.when?.field
    const value = obs[field]
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
      warnings.push({ code: 'field-unreadable', field, ruleId: rule?.id || null })
      continue
    }
    if (compare(rule.when.op, value, rule.when.value)) triggered.push(rule.id)
  }
  if (warnings.length) return { action: 'hold', exit: false, triggered: [], warnings }
  if (triggered.length) return { action: 'exit_all', exit: true, triggered, warnings: [] }
  return { action: 'hold', exit: false, triggered: [], warnings: [] }
}
