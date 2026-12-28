// /api/harness — Playbook compiler + arena API.
// Every route requires a valid SEP-10 JWT (GET included); owner is always the
// verified JWT subject. Only G-account SEP-10 is supported today; VF Wallet
// C-account owners are explicitly unsupported until a C-account proof exists.
import { requireJwt } from './vf/_vfauth.js'
import { durableRateLimit } from './durableRateLimit.js'
import { createHarnessStore } from './harness/store.js'
import { handleArenaProve, handleArenaRead, handlePlaybookCompile } from './harness/handler.js'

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

export const HARNESS_RATE_LIMIT = Object.freeze({ max: 60, windowMs: 60_000, bucket: 'harness' })

export default async function harnessRoute(req, res, { rateLimitImpl = durableRateLimit } = {}) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  if (req.method === 'OPTIONS') {
    res.statusCode = 204
    return res.end('')
  }

  // Durable/IP-aware limiter runs before JWT verification so invalid-token
  // floods and cross-isolate bursts are bounded before signature work.
  if (!(await rateLimitImpl(req, res, HARNESS_RATE_LIMIT))) return

  const jwtPayload = await requireJwt(req, res)
  if (!jwtPayload) return
  const owner = jwtPayload.sub
  if (typeof owner !== 'string' || !owner.startsWith('G')) {
    return json(res, 403, { error: 'Account type is not supported yet' })
  }

  if (bodyTooLarge(req)) return json(res, 413, { error: 'Request body too large' })

  const sub = harnessSubPath(req)
  const store = req.env?.VF_DB ? createHarnessStore(req.env.VF_DB) : null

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

  return json(res, 404, { error: 'Not found' })
}

export const _test = { bodyTooLarge, harnessSubPath }
