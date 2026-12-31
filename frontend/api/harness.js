// /api/harness — Playbook compiler + arena API.
// Every route requires a valid SEP-10 JWT (GET included); owner is always the
// verified JWT subject. Only G-account SEP-10 is supported today; VF Wallet
// C-account owners are explicitly unsupported until a C-account proof exists.
import { liveHandler } from './harness/liveHandler.js'
import { requireJwt } from './vf/_vfauth.js'
import { durableRateLimit } from './durableRateLimit.js'
import { createObservationDeadline } from './harness/observationSources.js'
import { createHarnessStore } from './harness/store.js'
import { handleArenaProve, handleArenaRead, handlePlaybookCompile } from './harness/handler.js'
import {
  runnerAuthGate,
  extractBearerToken,
  handleCreateShadowSubscription,
  handleListShadowRuns,
  handleListShadowSubscriptions,
  handleReadShadowRun,
  handleRunnerIngest,
  handleRunnerListSubscriptions,
  handleRunnerObservation,
  handleUpdateShadowSubscription,
} from './harness/shadowHandler.js'
import {
  NETWORK_PASSPHRASE,
  SOROBAN_ACTIVE_VAULT_ADDRESS,
  SOROBAN_BLEND_POOL_ADDRESS,
} from '../src/stellar/config.js'

const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015'
const PUBLIC_PASSPHRASE = 'Public Global Stellar Network ; September 2015'
const NETWORK_ID_BY_PASSPHRASE = new Map([
  [TESTNET_PASSPHRASE, 'stellar-testnet'],
  [PUBLIC_PASSPHRASE, 'stellar-mainnet'],
])

function resolveObservationTarget(env = {}) {
  const passphrase = String(env.STELLAR_NETWORK_PASSPHRASE || NETWORK_PASSPHRASE).trim()
  const derivedNetworkId = NETWORK_ID_BY_PASSPHRASE.get(passphrase) || 'stellar-testnet'
  const network = String(env.STELLAR_NETWORK_ID || derivedNetworkId).trim() || derivedNetworkId
  const poolList = String(env.SOROBAN_POOL_ADDRESSES || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
  const pool =
    poolList[0] ||
    String(env.SOROBAN_POOL_ADDRESS || env.POOL_1 || SOROBAN_BLEND_POOL_ADDRESS).trim()
  const vaultList = String(env.SOROBAN_VAULT_ADDRESSES || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
  const vault =
    vaultList[0] || String(env.SOROBAN_VAULT_ADDRESS || SOROBAN_ACTIVE_VAULT_ADDRESS).trim()
  return { network, pool, vault }
}

export const MAX_REQUEST_BODY_BYTES = 64 * 1024

function json(res, status, obj) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(obj))
}

function bodyTooLarge(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return false
  const rawLength = req.headers?.['content-length'] ?? req.headers?.['Content-Length']
  if (rawLength !== undefined && rawLength !== null && String(rawLength).trim() !== '') {
    const n = Number(rawLength)
    if (Number.isFinite(n) && n > MAX_REQUEST_BODY_BYTES) return true
  }
  if (req.body !== undefined) {
    try {
      return new TextEncoder().encode(JSON.stringify(req.body)).byteLength > MAX_REQUEST_BODY_BYTES
    } catch {
      return true
    }
  }
  return false
}

function harnessSubPath(req) {
  const pathname = new URL(req.url || '/', 'http://local').pathname
  if (pathname.startsWith('/api/harness')) {
    return pathname.slice('/api/harness'.length) || '/'
  }
  return pathname || '/'
}

function harnessQuery(req) {
  const url = new URL(req.url || '/', 'http://local')
  const out = {}
  for (const [k, v] of url.searchParams.entries()) {
    out[k] = v
  }
  return out
}

export const HARNESS_RATE_LIMIT = Object.freeze({ max: 60, windowMs: 60_000, bucket: 'harness' })

async function observationRoute(req, res, rateLimitImpl) {
  const runnerSecret = req.env?.HARNESS_RUNNER_INGEST_SECRET || ''
  const providedSecret = extractBearerToken(req.headers)
  const gate = runnerAuthGate({ secret: runnerSecret, providedSecret })
  if (gate) return json(res, gate.status, gate.body)

  // Buffer limiter writes so a late D1 completion cannot overwrite a timeout.
  const deadline = createObservationDeadline()
  const headers = new Map()
  const limited = {
    setHeader: (key, value) => headers.set(key, value),
    end(body) {
      this.body = body
    },
  }
  let allowed
  try {
    allowed = await deadline.bounded(() => rateLimitImpl(req, limited, HARNESS_RATE_LIMIT))
  } catch {
    deadline.finish()
    res.setHeader('Retry-After', '60')
    return json(res, 503, { error: 'Rate limit unavailable' })
  }
  if (!allowed) {
    deadline.finish()
    res.statusCode = limited.statusCode
    for (const [key, value] of headers) res.setHeader(key, value)
    return res.end(limited.body)
  }
  const store = req.env?.VF_DB ? createHarnessStore(req.env.VF_DB) : null
  if (!store) deadline.finish()
  const target = resolveObservationTarget(req.env)
  const out = await handleRunnerObservation({
    secret: runnerSecret,
    providedSecret,
    store,
    deadline,
    waitUntil: req.waitUntil,
    tavilyApiKey: req.env?.TAVILY_API_KEY,
    rpcUrl:
      req.env?.SOROBAN_RPC_URL ||
      (target.network === 'stellar-testnet' ? 'https://soroban-testnet.stellar.org' : null),
    ...target,
  })
  return json(res, out.status, out.body)
}

export default async function harnessRoute(
  req,
  res,
  { rateLimitImpl = durableRateLimit, verifier, fetchImpl } = {}
) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  if (req.method === 'OPTIONS') {
    res.statusCode = 204
    return res.end('')
  }

  const sub = harnessSubPath(req)
  if (req.method === 'GET' && sub === '/runner/observation')
    return observationRoute(req, res, rateLimitImpl)

  // Durable/IP-aware limiter runs before auth so floods are bounded before crypto work.
  if (!(await rateLimitImpl(req, res, HARNESS_RATE_LIMIT))) return

  if (bodyTooLarge(req)) return json(res, 413, { error: 'Request body too large' })

  const store = req.env?.VF_DB ? createHarnessStore(req.env.VF_DB) : null

  if (['/runner/grants', '/runner/live-ingest'].includes(sub)) {
    const out = await liveHandler({ req, sub, store })
    return json(res, out.status, out.body)
  }

  // Runner endpoints use the dedicated HARNESS_RUNNER_INGEST_SECRET bearer
  // (completely separate from AGENT_INDEX_INGEST_SECRET and SEP-10 user JWTs).
  if (
    sub === '/runner/subscriptions' ||
    sub === '/runner/ingest' ||
    sub === '/runner/observation'
  ) {
    const runnerSecret = req.env?.HARNESS_RUNNER_INGEST_SECRET || ''
    const providedSecret = extractBearerToken(req.headers)
    if (req.method === 'GET' && sub === '/runner/subscriptions') {
      const out = await handleRunnerListSubscriptions({
        secret: runnerSecret,
        providedSecret,
        store,
      })
      return json(res, out.status, out.body)
    }
    if (req.method === 'POST' && sub === '/runner/ingest') {
      const out = await handleRunnerIngest({
        secret: runnerSecret,
        providedSecret,
        body: req.body,
        store,
      })
      return json(res, out.status, out.body)
    }
    return json(res, 405, { error: 'Method not allowed' })
  }

  const jwtPayload = await requireJwt(req, res)
  if (!jwtPayload) return
  const owner = jwtPayload.sub
  if (typeof owner !== 'string' || !owner.startsWith('G')) {
    return json(res, 403, { error: 'Account type is not supported yet' })
  }

  if (/^\/(signers|grants(?:\/[^/]+(?:\/(?:sync-action|playbook-eligibility))?)?)$/.test(sub)) {
    const out = await liveHandler({
      req,
      sub,
      store,
      owner,
      verifier,
      fetchImpl,
      query: harnessQuery(req),
    })
    return json(res, out.status, out.body)
  }

  if (req.method === 'POST' && sub === '/playbooks/compile') {
    const out = await handlePlaybookCompile({
      body: req.body,
      owner,
      store,
    })
    return json(res, out.status, out.body)
  }

  const proveMatch = sub.match(/^\/playbooks\/([^/]+)\/prove$/)
  if (req.method === 'POST' && proveMatch) {
    let digest = ''
    try {
      digest = decodeURIComponent(proveMatch[1])
    } catch {
      digest = ''
    }
    const out = await handleArenaProve({
      owner,
      digest,
      body: req.body,
      store,
    })
    return json(res, out.status, out.body)
  }

  const arenaMatch = sub.match(/^\/arena\/([^/]+)$/)
  if (req.method === 'GET' && arenaMatch) {
    let arenaId = ''
    try {
      arenaId = decodeURIComponent(arenaMatch[1])
    } catch {
      arenaId = ''
    }
    const out = await handleArenaRead({ owner, arenaId, store })
    return json(res, out.status, out.body)
  }

  if (req.method === 'POST' && sub === '/shadow/subscriptions') {
    const out = await handleCreateShadowSubscription({
      owner,
      body: req.body,
      store,
    })
    return json(res, out.status, out.body)
  }

  if (req.method === 'GET' && sub === '/shadow/subscriptions') {
    const out = await handleListShadowSubscriptions({ owner, store })
    return json(res, out.status, out.body)
  }

  const subMatch = sub.match(/^\/shadow\/subscriptions\/([^/]+)$/)
  if (req.method === 'PATCH' && subMatch) {
    let id = ''
    try {
      id = decodeURIComponent(subMatch[1])
    } catch {
      id = ''
    }
    const out = await handleUpdateShadowSubscription({
      owner,
      id,
      body: req.body,
      store,
    })
    return json(res, out.status, out.body)
  }

  if (req.method === 'GET' && sub === '/runs') {
    const out = await handleListShadowRuns({
      owner,
      query: harnessQuery(req),
      store,
    })
    return json(res, out.status, out.body)
  }

  const runMatch = sub.match(/^\/runs\/([^/]+)$/)
  if (req.method === 'GET' && runMatch) {
    let runId = ''
    try {
      runId = decodeURIComponent(runMatch[1])
    } catch {
      runId = ''
    }
    const out = await handleReadShadowRun({ owner, runId, store })
    return json(res, out.status, out.body)
  }

  return json(res, 404, { error: 'Not found' })
}

export const _test = { bodyTooLarge, harnessSubPath }
