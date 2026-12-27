// Pure, deterministic, fail-closed eligibility gate (F8). No I/O — all facts arrive resolved.
// A fact field is { value, source: 'live'|'snapshot', asOf: epochMs }.

export const PONZI_RATIO_MAX = 1.5
export const SECURITY_MIN = 60
export const AGE_CAP_DAYS = 180
export const TVL_FLOOR = 100_000
export const TVL_CAP = 100_000_000
export const AGE_WEIGHT = 0.3
export const TVL_WEIGHT = 0.4
export const ADMIN_WEIGHT = 0.3
export const ADMIN_LEVELS = { timelock_multisig: 1.0, multisig: 0.7, timelock: 0.5, eoa: 0.0 }
export const MAX_FACT_AGE_MS = 30 * 86_400_000
// Curated/slow-moving facts go stale far slower than measured ones — tvl genuinely goes
// stale in a month, an audit status does not (durable fix for the CAPTURED_AT timebomb:
// re-stamping one constant every 30d). Horizon matches AGE_CAP_DAYS (180d).
// Fail-safe directions: a stale ageDays UNDERSTATES age (lower ageSig, lower score);
// audit/adminKey/oracleType/poolClass change rarely and have no live API to refresh them.
export const CURATED_FACT_AGE_MS = 180 * 86_400_000
const CURATED_FACTS = new Set(['audit', 'adminKey', 'oracleType', 'poolClass', 'ageDays'])
// Real client/chain clock skew is seconds, not hours — an asOf further in the future than
// this is bogus data, not a fresh fact. Mirrors money/freshness.js MAX_CLOCK_SKEW_MS.
export const MAX_CLOCK_SKEW_MS = 60 * 1000
export const MAX_TOKEN_AGE_MS = 15 * 60_000
export const MIN_COLLATERAL_LIQUIDITY_USD = 250_000
export const MAX_SUPPLIER_CONCENTRATION_PCT = 40
export const ORACLE_TYPES_OK = ['circuit_breaker']
export const REQUIRED_FACTS = [
  'annualizedDistributed',
  'protocolRevenue',
  'audit',
  'ageDays',
  'tvl',
  'adminKey',
  // Lifeboat F8 extension — maps the YieldBlox post-mortem (oracle misconfiguration on a
  // community pool) onto pre-entry screening. Fail-closed like everything else here.
  'oracleType',
  'collateralLiquidityDepthUsd',
  'poolClass',
  'supplierConcentrationPct',
]
export function maxAgeFor(fieldName) {
  return CURATED_FACTS.has(fieldName) ? CURATED_FACT_AGE_MS : MAX_FACT_AGE_MS
}

/** A fact field is present iff it has a non-null value and is not stale under its own window. */
export function factPresent(field, nowMs, fieldName) {
  if (!field || field.value == null) return false
  if (typeof field.asOf !== 'number') return false
  const age = nowMs - field.asOf
  if (!Number.isFinite(age) || age < -MAX_CLOCK_SKEW_MS) return false
  return age <= maxAgeFor(fieldName)
}

export function allRequiredFactsPresent(facts, nowMs) {
  return REQUIRED_FACTS.every((k) => factPresent(facts?.[k], nowMs, k))
}

/** Absolute expiry of a fact field (null when unknowable) — lets callers warn BEFORE closure. */
export function factExpiresAt(field, fieldName) {
  if (!field || typeof field.asOf !== 'number') return null
  return field.asOf + maxAgeFor(fieldName)
}

function pos(field) {
  const v = field?.value
  return typeof v === 'number' && v > 0 ? v : null
}

/** Test 1 — closes problem #5 (ponzi APY). Both operands must be positive verified numbers. */
export function yieldReality(facts) {
  const dist = pos(facts?.annualizedDistributed)
  const rev = pos(facts?.protocolRevenue)
  if (dist == null || rev == null) {
    return { ratio: null, verdict: 'unknown', inputs: { dist, rev } }
  }
  const ratio = dist / rev
  return { ratio, verdict: ratio < PONZI_RATIO_MAX ? 'real' : 'ponzi', inputs: { dist, rev } }
}

const clamp01 = (x) => Math.max(0, Math.min(1, x))

/** Test 2 — closes problem #4 (exploit/hack). Audit is a HARD gate; score grades the rest. */
export function securityScore(facts) {
  const auditGate = facts?.audit?.value === 'audited' ? 'pass' : 'fail'
  const ageSig = clamp01((facts?.ageDays?.value ?? 0) / AGE_CAP_DAYS)
  const tvl = facts?.tvl?.value ?? 0
  const tvlSig =
    tvl <= 0
      ? 0
      : clamp01(
          (Math.log10(tvl) - Math.log10(TVL_FLOOR)) / (Math.log10(TVL_CAP) - Math.log10(TVL_FLOOR))
        )
  const adminSig = ADMIN_LEVELS[facts?.adminKey?.value] ?? 0
  const score = Math.round(
    100 * (AGE_WEIGHT * ageSig + TVL_WEIGHT * tvlSig + ADMIN_WEIGHT * adminSig)
  )
  return { score, auditGate, components: { age: ageSig, tvl: tvlSig, adminKey: adminSig } }
}

/** Combine the two tests into a fail-closed verdict. nowMs defaults to Date.now() in production. */
export function evaluate(input, nowMs = Date.now()) {
  const { protocol, facts, isFixture = false } = input
  const reasons = []
  const present = allRequiredFactsPresent(facts, nowMs)
  if (!present) reasons.push('Required data is missing or outdated.')
  const yr = yieldReality(facts)
  if (yr.verdict === 'ponzi')
    reasons.push(
      `Yield-to-revenue ratio ${yr.ratio.toFixed(2)} exceeds the ${PONZI_RATIO_MAX} limit.`
    )
  if (yr.verdict === 'unknown') reasons.push('Yield and revenue could not be verified.')
  const sec = securityScore(facts)
  if (sec.auditGate === 'fail') reasons.push('A current security audit was not verified.')
  if (sec.score < SECURITY_MIN)
    reasons.push(
      `Security score ${sec.score}/100 using our weighting is below the minimum of ${SECURITY_MIN}.`
    )
  // Lifeboat F8 screening — the passive half of the lifeboat: the exploit class that actually
  // hit Blend (YieldBlox, 2026-02-22) is preventable here, not by any reaction radar.
  if (facts?.poolClass?.value != null && facts.poolClass.value !== 'curated')
    reasons.push('The pool is community managed.')
  if (facts?.oracleType?.value != null && !ORACLE_TYPES_OK.includes(facts.oracleType.value))
    reasons.push('The oracle has no circuit breaker.')
  if (
    facts?.collateralLiquidityDepthUsd?.value != null &&
    facts.collateralLiquidityDepthUsd.value < MIN_COLLATERAL_LIQUIDITY_USD
  )
    reasons.push('Collateral liquidity is below the minimum.')
  if (
    facts?.supplierConcentrationPct?.value != null &&
    facts.supplierConcentrationPct.value > MAX_SUPPLIER_CONCENTRATION_PCT
  )
    reasons.push('Supplier concentration exceeds the limit.')
  // Fail-closed: an adminKey value outside ADMIN_LEVELS is unverifiable governance — reject it
  // rather than silently scoring it 0 (which would conflate "unknown" with the known-worst "eoa").
  const adminKnown = ADMIN_LEVELS[facts?.adminKey?.value] != null
  if (present && !adminKnown) reasons.push('The governance key could not be verified.')
  const lifeboatScreenOk =
    facts?.poolClass?.value === 'curated' &&
    ORACLE_TYPES_OK.includes(facts?.oracleType?.value) &&
    (facts?.collateralLiquidityDepthUsd?.value ?? 0) >= MIN_COLLATERAL_LIQUIDITY_USD &&
    (facts?.supplierConcentrationPct?.value ?? 101) <= MAX_SUPPLIER_CONCENTRATION_PCT
  const eligible =
    present &&
    adminKnown &&
    lifeboatScreenOk &&
    yr.verdict === 'real' &&
    sec.auditGate === 'pass' &&
    sec.score >= SECURITY_MIN
  return { protocol, eligible, yieldReality: yr, security: sec, reasons, isFixture, facts }
}

function hashVerdict(verdict) {
  const basis = `${verdict.protocol}|${verdict.eligible}|${verdict.yieldReality?.verdict}|${verdict.security?.score}|${verdict.security?.auditGate}`
  let h = 0
  for (let i = 0; i < basis.length; i++) h = (Math.imul(31, h) + basis.charCodeAt(i)) | 0
  return String(h >>> 0)
}

/** Internal fail-closed assertion token (NOT a security boundary — the on-chain scope bounds malice). */
export function mintToken(verdict, planIndex, nowMs = Date.now()) {
  if (!verdict.eligible) throw new Error('cannot mint token for ineligible verdict')
  return {
    protocolSlug: verdict.protocol,
    planIndex,
    eligible: true,
    verdictHash: hashVerdict(verdict),
    asOf: nowMs,
  }
}

export function verifyToken(token, verdict, nowMs = Date.now(), expectedPlanIndex = undefined) {
  if (!token || token.eligible !== true || !verdict || verdict.eligible !== true) return false
  if (!Number.isSafeInteger(token.planIndex) || token.planIndex < 0) return false
  if (expectedPlanIndex !== undefined && token.planIndex !== expectedPlanIndex) return false
  if (typeof token.asOf !== 'number' || !Number.isFinite(token.asOf)) return false
  const age = nowMs - token.asOf
  if (!Number.isFinite(age) || age < -MAX_CLOCK_SKEW_MS || age > MAX_TOKEN_AGE_MS) return false
  return token.verdictHash === hashVerdict(verdict)
}
