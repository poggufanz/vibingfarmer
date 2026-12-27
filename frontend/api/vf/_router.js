// Single dispatcher for /api/vf/*. One vite mount + one Pages catch-all wrap this.
// Gateway endpoints authenticate with the Bearer vf_ key (requireVfKey inside each
// handler) — so CORS here is permissive (any browser origin may carry a key).
import authChallenge from './auth-challenge.js'
import authToken from './auth-token.js'
import { listKeys, createKey, deleteKey } from './keys.js'
import usage from './usage.js'
import vaultFacts from './vault-facts.js'
import eligibility from './eligibility.js'
import prices from './prices.js'
import buildTx from './build-tx.js'
import simulate from './simulate.js'
import submit from './submit.js'
import scan from './scan.js'
import strategy from './strategy.js'

export const routes = {
  'GET /auth/challenge': authChallenge,
  'POST /auth/token': authToken,
  'GET /keys': listKeys,
  'POST /keys': createKey,
  'DELETE /keys': deleteKey,
  'GET /usage': usage,
  'GET /vault-facts': vaultFacts,
  'POST /eligibility': eligibility,
  'GET /prices': prices,
  'POST /build-tx': buildTx,
  'POST /simulate': simulate,
  'POST /submit': submit,
  'POST /scan': scan,
  'POST /strategy': strategy,
}

export function subPath(req) {
  const pathname = new URL(req.url, 'http://local').pathname
  const i = pathname.indexOf('/api/vf')
  return (i >= 0 ? pathname.slice(i + '/api/vf'.length) : pathname) || '/'
}

// In vite dev middleware `req` is a raw Node stream — req.body is unparsed. The Pages
// adapter and unit tests pre-set req.body (object), so this early-returns there and the
// stream/Buffer path only runs under raw Node, where both exist. Mirrors api/faucet.js.
async function ensureBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return
  if (req.body !== undefined) return
  if (typeof req[Symbol.asyncIterator] !== 'function') {
    req.body = {}
    return
  }
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks).toString('utf8')
  req.body = raw ? JSON.parse(raw) : {}
}

export default async function vfRouter(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  if (req.method === 'OPTIONS') {
    res.statusCode = 204
    return res.end('')
  }
  try {
    await ensureBody(req)
  } catch {
    res.statusCode = 400
    res.setHeader('Content-Type', 'application/json')
    return res.end(JSON.stringify({ error: 'Invalid request' }))
  }
  const handler = routes[`${req.method} ${subPath(req)}`]
  if (!handler) {
    res.statusCode = 404
    res.setHeader('Content-Type', 'application/json')
    return res.end(JSON.stringify({ error: 'Not found' }))
  }
  try {
    return await handler(req, res)
  } catch (error) {
    if (error?.code !== 'VF_STORE_UNAVAILABLE') throw error
    res.statusCode = 503
    res.setHeader('Content-Type', 'application/json')
    return res.end(JSON.stringify({ error: 'VF store unavailable' }))
  }
}
