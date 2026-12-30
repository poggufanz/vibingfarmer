import { parseSecretKeyring } from '../../relayer/src/secretEnvelope.mjs'

// Both modes reject raw Stellar seeds and user credentials.
// Only testnet mode accepts the session keyring and enables signing.

const STELLAR_SECRET_SEED_RE = /^S[A-Z2-7]{55}$/
const FORBIDDEN_KEY_PATTERNS = [
  /^STELLAR_.*SECRET/i,
  /^STELLAR_.*PRIVATE/i,
  /^STELLAR_.*SEED/i,
  /(?:^|_)(?:SIGNER|EXIT_SIGNER|SESSION_SIGNER|AGENT_SIGNER|KEEPER|RELAYER|WALLET|FEE_BUMP)_.*(?:SECRET|PRIVATE|SEED|KEY)/i,
  /(?:^|_)(?:PRIVATE_KEY|SECRET_SEED|SIGNING_KEY|SESSION_KEY|EXIT_KEY)$/i,
  /^USER_.*(?:KEY|TOKEN|SECRET)$/i,
  /^BYOK_/i,
]
const SIGNER_KEY_NAME_RE = /(STELLAR|SIGNER|KEEPER|RELAYER|AGENT|EXIT|SESSION|SEED|WALLET)/i

export class RunnerPreflightError extends Error {
  constructor(reasonCode) {
    super(`runner preflight failed: ${String(reasonCode).replaceAll('_', ' ').toLowerCase()}`)
    this.name = 'RunnerPreflightError'
    this.code = 'RUNNER_PREFLIGHT_FAILED'
    this.reasonCode = reasonCode
  }
}

function hasValue(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function detectForbiddenEnv(env = process.env) {
  if (!env || typeof env !== 'object') return []
  const violations = []
  for (const key of Object.keys(env)) {
    const raw = env[key]
    if (!hasValue(raw)) continue
    if (
      (/^RUNNER_SESSION_KEY_ENCRYPTION_KEYS$/i.test(key) && env.RUNNER_MODE !== 'testnet') ||
      (env.RUNNER_MODE === 'testnet' && /^(RELAYER|KEEPER|USER)_/i.test(key)) ||
      FORBIDDEN_KEY_PATTERNS.some((re) => re.test(key))
    ) {
      violations.push({ key, reason: 'FORBIDDEN_SIGNER_ENV_VAR' })
      continue
    }
    const trimmed = raw.trim()
    if (STELLAR_SECRET_SEED_RE.test(trimmed) && SIGNER_KEY_NAME_RE.test(key)) {
      violations.push({ key, reason: 'FORBIDDEN_STELLAR_SEED_VALUE' })
      continue
    }
    if (STELLAR_SECRET_SEED_RE.test(trimmed)) {
      violations.push({ key, reason: 'FORBIDDEN_STELLAR_SEED_VALUE' })
    }
  }
  return violations
}

export function runnerPreflight({
  env = process.env,
  mode = env?.NODE_ENV || 'development',
  logger = null,
} = {}) {
  const forbidden = detectForbiddenEnv(env)
  if (forbidden.length > 0) {
    const reasonCode = forbidden[0].reason
    logger?.error?.('PREFLIGHT_FORBIDDEN_ENV', {
      component: 'preflight',
      code: reasonCode,
      count: forbidden.length,
    })
    throw new RunnerPreflightError(reasonCode)
  }

  const runnerMode = env.RUNNER_MODE ?? 'shadow'
  if (!['shadow', 'testnet'].includes(runnerMode))
    throw new RunnerPreflightError('INVALID_RUNNER_MODE')
  if (runnerMode === 'testnet') {
    const testnet = 'Test SDF Network ; September 2015'
    if (
      env.STELLAR_NETWORK_ID !== 'stellar-testnet' ||
      (env.STELLAR_NETWORK !== undefined && env.STELLAR_NETWORK !== 'testnet') ||
      [env.NETWORK_PASSPHRASE, env.STELLAR_NETWORK_PASSPHRASE].some(
        (v) => v !== undefined && v !== testnet
      )
    ) {
      throw new RunnerPreflightError('TESTNET_REQUIRED')
    }
    try {
      parseSecretKeyring(env.RUNNER_SESSION_KEY_ENCRYPTION_KEYS)
    } catch {
      throw new RunnerPreflightError('INVALID_RUNNER_KEYRING')
    }
    if (
      !hasValue(env.RUNNER_PROXY_KEY) ||
      env.RUNNER_PROXY_KEY.trim() !== env.RUNNER_PROXY_KEY ||
      env.RUNNER_PROXY_KEY === env.HARNESS_RUNNER_INGEST_SECRET?.trim()
    ) {
      throw new RunnerPreflightError('INVALID_RUNNER_PROXY_KEY')
    }
  }

  const production = mode === 'production' || mode === 'staging'
  if (production) {
    if (!hasValue(env?.RUNNER_DB_PATH)) {
      throw new RunnerPreflightError('RUNNER_DB_PATH_MISSING')
    }
    if (!hasValue(env?.HARNESS_API_URL)) {
      throw new RunnerPreflightError('HARNESS_API_URL_MISSING')
    }
    if (!hasValue(env?.HARNESS_RUNNER_INGEST_SECRET)) {
      throw new RunnerPreflightError('RUNNER_INGEST_SECRET_MISSING')
    }
    try {
      const parsed = new URL(env.HARNESS_API_URL)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new RunnerPreflightError('HARNESS_API_URL_INVALID')
      }
    } catch (err) {
      if (err instanceof RunnerPreflightError) throw err
      throw new RunnerPreflightError('HARNESS_API_URL_INVALID')
    }
  }

  logger?.info?.('PREFLIGHT_OK', { component: 'preflight', status: 'OBSERVING' })
  return { ok: true, mode }
}
