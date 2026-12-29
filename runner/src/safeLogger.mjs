// Operational logging boundary for the shadow runner. Mirrors relayer/src/safeLogger.mjs:
// closed event codes, allow-listed metadata keys, never logs secrets, prompts, or raw web text.

const CODE_RE = /^[A-Z][A-Z0-9]*(?:[._-][A-Z0-9]+)*$/
const LOWER_CODE_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/
const MAX_CODE_LENGTH = 64
const MAX_DETAILS = 12
const MAX_STRING = 128
const SECRET_MARKER_RE =
  /(secret|private|plaintext|authorization|cookie|session|password|bearer|token|credential|provider|prompt|guidance|raw)/i
const SAFE_KEYS = new Set([
  'action',
  'attempts',
  'code',
  'component',
  'count',
  'delivered',
  'durationMs',
  'failed',
  'limit',
  'mode',
  'pending',
  'reasonCode',
  'recovered',
  'status',
  'tickKind',
])
const CLOSED_VALUES = Object.freeze({
  action: new Set(['act', 'exit_all', 'hold', 'start', 'stop']),
  component: new Set(['http', 'outbox', 'preflight', 'runner', 'sqlite']),
  mode: new Set(['rules-only', 'with-model']),
  status: new Set([
    'OBSERVING',
    'PROPOSED',
    'VALIDATED',
    'SHADOW_RECORDED',
    'HELD',
    'FAILED',
  ]),
  tickKind: new Set(['entry', 'exit']),
})

function safeCode(value, { lower = false } = {}) {
  const pattern = lower ? LOWER_CODE_RE : CODE_RE
  return (
    typeof value === 'string' &&
    value.length <= MAX_CODE_LENGTH &&
    pattern.test(value) &&
    !SECRET_MARKER_RE.test(value)
  )
}

function stableCode(value) {
  return safeCode(value) ? value : 'UNSPECIFIED_EVENT'
}

function safeValue(key, value) {
  if (!SAFE_KEYS.has(key)) return undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= 1_000_000_000) {
    return value
  }
  if (typeof value !== 'string' || value.length > MAX_STRING || SECRET_MARKER_RE.test(value)) {
    return undefined
  }
  if (key === 'code') return safeCode(value) ? value : undefined
  if (CLOSED_VALUES[key]) return CLOSED_VALUES[key].has(value) ? value : undefined
  if (key === 'reasonCode') return safeCode(value, { lower: true }) ? value : undefined
  return undefined
}

export function sanitizePublicMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Error) {
    return {}
  }
  const output = {}
  let count = 0
  for (const key of Object.keys(value)) {
    if (count >= MAX_DETAILS) break
    const safe = safeValue(key, value[key])
    if (safe === undefined) continue
    output[key] = safe
    count += 1
  }
  return output
}

function defaultSink(event) {
  const method = typeof console?.[event.level] === 'function' ? console[event.level] : console.log
  method.call(console, JSON.stringify(event))
}

export function createSafeLogger({ sink, debug = false, mode = 'development' } = {}) {
  if (debug && (mode === 'production' || mode === 'staging')) {
    throw new Error('safe logger debug mode is unavailable in production')
  }
  const emit = typeof sink === 'function' ? sink : defaultSink
  function log(level, code, details) {
    const event = Object.freeze({
      level,
      code: stableCode(code),
      details: Object.freeze(sanitizePublicMetadata(details)),
    })
    try {
      emit(event)
    } catch {
      // Logging must never crash the runner.
    }
    return event
  }
  return Object.freeze({
    info(code, details) {
      return log('info', code, details)
    },
    warn(code, details) {
      return log('warn', code, details)
    },
    error(code, details) {
      return log('error', code, details)
    },
  })
}
