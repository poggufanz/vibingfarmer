const STATUS_VALUES = new Set([
  'active',
  'pending_activation',
  'activation_uncertain',
  'not_yet_valid',
  'expiring',
  'expired',
  'revoked',
  'mismatch',
  'unknown',
])

const SECRET_KEY =
  /(private.*key|secret|session.*material|raw.*public.*key|approval|enable.*signature|capability|authorization|cookie|bearer)/i
const MANDATORY_CHECKS = Object.freeze([
  'chain',
  'owner',
  'kernel',
  'session',
  'permission',
  'policy',
  'binding',
  'origin',
  'implementation',
  'freshness',
  'reconstruction',
  'activation',
])
const CANONICAL_HASH = /^0x[0-9a-f]{64}$/

function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !SECRET_KEY.test(key))
      .map(([key, child]) => [key, scrub(child)])
  )
}

const PUBLIC_MANDATE_FIELDS = new Set([
  'version',
  'mandateId',
  'stellarOwner',
  'kernelAddress',
  'sessionKeyAddress',
  'relayerOrigin',
  'validUntilSeconds',
  'status',
  'bindingId',
  'bindingHash',
  'reasonCodes',
  'expected',
  'observed',
  'checks',
])

export function publicBaseMandateEvidence(value) {
  const scrubbed = scrub(value || {})
  if (!scrubbed || typeof scrubbed !== 'object' || Array.isArray(scrubbed)) return {}
  return Object.fromEntries(
    Object.entries(scrubbed).filter(([key]) => PUBLIC_MANDATE_FIELDS.has(key))
  )
}

/**
 * Complete a v3 relayer status/evidence record using the caller's already-known mandateId and
 * the relayer statusEnvelope's top-level `expiresAt` (mapped onto `validUntilSeconds`). The
 * canonical response deliberately drops `expiresAt`, so callers that know the mandate identity
 * must consume it here before the public allowlist removes it. Legacy/non-v3 payloads stay on
 * normalizeBaseMandateStatus's exact unknown shape.
 */
export function completeBaseMandateRecord(value, { mandateId, expectedValidUntilSeconds } = {}) {
  const normalized = normalizeBaseMandateStatus(value)
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : null
  if (!raw || raw.version !== 3 || !STATUS_VALUES.has(raw.status)) return normalized

  const record = { ...normalized }
  if (mandateId !== undefined) {
    if (raw.mandateId !== undefined && raw.mandateId !== mandateId) {
      throw new Error('mandate identity does not match')
    }
    record.mandateId = mandateId
  }

  const expiryCandidates = []
  for (const candidate of [raw.validUntilSeconds, raw.expiresAt, raw.expected?.validUntilSeconds]) {
    if (candidate === undefined || candidate === null) continue
    if (!Number.isSafeInteger(candidate) || candidate <= 0) {
      throw new Error('mandate expiry is malformed')
    }
    expiryCandidates.push(candidate)
  }
  if (new Set(expiryCandidates).size > 1) {
    throw new Error('mandate expiry evidence is contradictory')
  }
  let expiry = expiryCandidates.length > 0 ? expiryCandidates[0] : null
  if (expectedValidUntilSeconds !== undefined) {
    if (!Number.isSafeInteger(expectedValidUntilSeconds) || expectedValidUntilSeconds <= 0) {
      throw new Error('mandate registration expiry is malformed')
    }
    if (expiry === null) throw new Error('mandate expiry is missing')
    if (expiry !== expectedValidUntilSeconds) {
      throw new Error('mandate expiry does not match registration')
    }
  }
  if (expiry !== null) record.validUntilSeconds = expiry
  return record
}

export function isVerifiedBaseMandateStatus(value) {
  if (!value || value.version !== 3 || value.status !== 'active') return false
  if (!Array.isArray(value.reasonCodes) || value.reasonCodes.length !== 0) return false
  const checks = value.checks
  if (!checks || !MANDATORY_CHECKS.every((check) => checks[check] === true)) {
    return false
  }
  const observed = value.observed
  return !!(
    observed?.blockNumber &&
    observed?.blockHash &&
    Number.isFinite(observed?.blockTime) &&
    observed?.implementation &&
    observed?.permission?.digest &&
    CANONICAL_HASH.test(observed?.activation?.userOpHash || '') &&
    CANONICAL_HASH.test(observed?.activation?.txHash || '') &&
    Number.isSafeInteger(observed?.activation?.activatedAt)
  )
}

function materialFingerprint(value) {
  if (!value) return null
  return JSON.stringify({
    status: value.status,
    reasons: value.reasonCodes || [],
    expected: value.expected || null,
    implementation: value.observed?.implementation ?? null,
    permissionDigest: value.observed?.permission?.digest ?? null,
    activation: value.observed?.activation ?? null,
    checks: value.checks || null,
  })
}

export function materialBaseMandateStatusChange(previous, next) {
  if (!previous) return false
  return materialFingerprint(previous) !== materialFingerprint(next)
}

export function normalizeBaseMandateStatus(body) {
  const publicBody = publicBaseMandateEvidence(body)
  if (!STATUS_VALUES.has(publicBody?.status) || publicBody.version !== 3) {
    return {
      version: 3,
      status: 'unknown',
      reasonCodes: ['EVIDENCE_MISSING'],
      expected: {},
      observed: {},
      checks: {},
    }
  }
  return publicBody
}
