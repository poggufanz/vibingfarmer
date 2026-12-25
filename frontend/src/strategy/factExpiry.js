// frontend/src/strategy/factExpiry.js
// Display-only diagnosis around eligibilityGate.factExpiresAt(). The eligibility gate stays the
// one fail-closed authority: nothing here decides eligibility or relaxes factPresent(). These
// helpers explain an already-made rejection in plain user-facing English while keeping field
// details in structured internal data, with an explicit nowMs so tests never use the wall clock.
import { REQUIRED_FACTS, factExpiresAt } from './eligibilityGate.js'

const GENERIC_REQUIRED_REASON = 'Required data is missing or outdated.'
const MISSING_REASON = 'Required pool safety data is missing.'
const EXPIRED_REASON_PREFIX = 'Pool safety data has expired'

function utcDate(ms) {
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? String(ms) : date.toISOString().slice(0, 10)
}

function expiredRequiredFacts(facts, nowMs) {
  if (!facts || typeof facts !== 'object' || !Number.isFinite(nowMs)) return []
  const expired = []
  for (const name of REQUIRED_FACTS) {
    const field = facts[name]
    if (!field || field.value == null) continue
    const expiresAt = factExpiresAt(field, name)
    if (typeof expiresAt === 'number' && Number.isFinite(expiresAt) && nowMs >= expiresAt) {
      expired.push({ name, expiresAt })
    }
  }
  return expired
}

function missingRequiredFacts(facts) {
  return REQUIRED_FACTS.filter((name) => {
    const field = facts?.[name]
    return (
      !field ||
      field.value == null ||
      typeof field.asOf !== 'number' ||
      !Number.isFinite(field.asOf)
    )
  })
}

/** Plain-English user message for expired required facts; uses their earliest expiry date. */
export function expiredPoolSafetyMessage(expiredFacts) {
  const dates = (expiredFacts ?? [])
    .map((entry) => entry?.expiresAt)
    .filter((ms) => typeof ms === 'number' && Number.isFinite(ms))
  const earliest = dates.length > 0 ? Math.min(...dates) : null
  const since = earliest == null ? '' : ` since ${utcDate(earliest)}`
  return `Pool safety data has expired${since}. New deposits are on hold, and retrying will not help until the pool safety data is refreshed.`
}

/**
 * Explain an eligibility verdict: expired facts get the plain-English paused-deposits message,
 * missing facts say so, and all other gate reasons pass through unchanged. Field names stay in
 * `expiredFacts`/`missingFacts` for internal callers, never in the user-facing `reasons`.
 */
export function diagnoseEligibilityVerdict(verdict, nowMs) {
  const reasons = (verdict?.reasons ?? []).filter((r) => typeof r === 'string')
  const facts = verdict?.facts
  if (!facts || typeof facts !== 'object') {
    return { reasons, expiredFacts: [], missingFacts: [] }
  }
  const expiredFacts = expiredRequiredFacts(facts, nowMs)
  const missingFacts = missingRequiredFacts(facts)
  if (expiredFacts.length === 0 && missingFacts.length === 0) {
    return { reasons, expiredFacts, missingFacts }
  }
  const generated = []
  if (expiredFacts.length > 0) generated.push(expiredPoolSafetyMessage(expiredFacts))
  if (missingFacts.length > 0) generated.push(MISSING_REASON)
  const out = []
  let replaced = false
  for (const reason of reasons) {
    if (reason === GENERIC_REQUIRED_REASON) {
      if (!replaced) {
        out.push(...generated)
        replaced = true
      }
      continue
    }
    out.push(reason)
  }
  if (!replaced) out.unshift(...generated)
  return { reasons: out, expiredFacts, missingFacts }
}

export function describeEligibilityReasons(verdict, nowMs) {
  return diagnoseEligibilityVerdict(verdict, nowMs).reasons
}

/** Compose the user-facing error when every destination was rejected by the eligibility gate. */
export function eligibilityRejectionMessage(candidates) {
  const expiredFacts = []
  const reasons = []
  for (const candidate of candidates ?? []) {
    for (const entry of candidate?.expiredFacts ?? []) {
      if (typeof entry?.expiresAt === 'number' && Number.isFinite(entry.expiresAt)) {
        expiredFacts.push(entry)
      }
    }
    for (const reason of candidate?.reasons ?? []) {
      if (typeof reason === 'string' && reason && !reasons.includes(reason)) reasons.push(reason)
    }
  }
  if (expiredFacts.length > 0) {
    const expiredMessage = expiredPoolSafetyMessage(expiredFacts)
    const otherReasons = reasons.filter((reason) => !reason.startsWith(EXPIRED_REASON_PREFIX))
    return [expiredMessage, ...otherReasons].join(' ')
  }
  if (reasons.length === 0) return 'No destination passed the safety check.'
  return `No destination passed the safety check. ${reasons.join(' ')}`
}
