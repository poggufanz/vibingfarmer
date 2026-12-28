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

/** RFC 8785-style canonical JSON with code-unit key ordering and NFC strings.
 * Arrays keep their order; no field is dropped. */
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
    const keys = Object.keys(value).sort() // default JS sort = UTF-16 code units
    return `{${keys.map((k) => `${JSON.stringify(nfc(k))}:${canonicalJson(value[k])}`).join(',')}}`
  }
  throw new Error('unsupported JSON value')
}

function parseGuidanceConflicts(guidance, limits) {
  const errors = []
  const warnings = []
  const text = nfc(guidance || '')
  if (!text.trim()) return { errors, warnings }
  const clauses = text
    .split(/[.;\n]+/)
    .map((c) => c.trim())
    .filter(Boolean)
  for (const clause of clauses) {
    const lower = clause.toLowerCase()
    const percents = [...clause.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].map((m) => Number(m[1]))
    for (const pct of percents) {
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        warnings.push('guidance-percent-out-of-range')
        continue
      }
      const bps = Math.round(pct * 100)
      if (/(setor|deposit|tranche|alokasi|allocation|porsi)/.test(lower)) {
        if (bps > limits.maxTrancheBps) {
          errors.push(`guidance.maxTranche: ${pct}% exceeds maxTrancheBps ${limits.maxTrancheBps}`)
        }
      } else if (/(utilisasi|utilization|padat|crowded|kepadatan)/.test(lower)) {
        if (bps > limits.maxPoolUtilizationBps) {
          errors.push(
            `guidance.maxPoolUtilization: ${pct}% exceeds maxPoolUtilizationBps ${limits.maxPoolUtilizationBps}`
          )
        }
      } else {
        warnings.push('guidance-number-without-known-limit-context')
      }
    }
    const timeMatches = [
      ...clause.matchAll(
        /(\d+(?:\.\d+)?)\s*(detik|second|seconds|menit|minute|minutes|jam|hour|hours|hari|day|days)\b/gi
      ),
    ]
    for (const m of timeMatches) {
      const n = Number(m[1])
      const unit = m[2].toLowerCase()
      let seconds
      if (unit.startsWith('detik') || unit.startsWith('second')) seconds = n
      else if (unit.startsWith('menit') || unit.startsWith('minute')) seconds = n * 60
      else if (unit.startsWith('jam') || unit.startsWith('hour')) seconds = n * 3600
      else seconds = n * 86400
      if (/(setiap|tiap|jeda|interval|sekali|per\b|frekuensi|frequency)/.test(lower)) {
        if (seconds < limits.minIntervalSeconds) {
          errors.push(
            `guidance.minInterval: ${clause} is shorter than minIntervalSeconds ${limits.minIntervalSeconds}`
          )
        }
      } else if (seconds > limits.maxEvidenceAgeSeconds && /(bukti|evidence|data)/.test(lower)) {
        errors.push(
          `guidance.maxEvidenceAge: ${clause} exceeds maxEvidenceAgeSeconds ${limits.maxEvidenceAgeSeconds}`
        )
      } else {
        warnings.push('guidance-time-without-known-limit-context')
      }
    }
    if (/\d/.test(clause) && percents.length === 0 && timeMatches.length === 0) {
      warnings.push('guidance-number-without-clear-unit')
    }
  }
  if (text.trim()) warnings.push('guidance-natural-language-only-numeric-conflicts-checked')
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] }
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
