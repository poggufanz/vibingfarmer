// Server-side AI proxy. Keeps DEEPSEEK_API_KEY off the client bundle.
// Zero-Server-Knowledge trust boundary: strictly proxies ONLY the server-configured
// DEEPSEEK_API_KEY and NEVER accepts, logs, stores, or forwards user BYOK keys.
// Used by both the Vite dev/preview middleware and serverless deploys
// (Vercel-style default export: handler(req, res)).
import { applyCors, rateLimit, runtimeValue } from './_guard.js'

const DEEPSEEK_URL = 'https://api.deepseek.com/v1/chat/completions'

const ALLOWED_MODELS = ['deepseek-v4-pro', 'deepseek-v4-flash']
const ALLOWED_BODY_FIELDS = new Set(['model', 'messages', 'response_format', 'temperature'])
const FORBIDDEN_CREDENTIAL_HEADERS = [
  'authorization',
  'x-api-key',
  'x-venice-api-key',
  'x-deepseek-api-key',
  'x-tavily-api-key',
  'x-sign-in-with-x',
]
const FORBIDDEN_CREDENTIAL_FIELDS = new Set([
  'apikey',
  'api_key',
  'veniceapikey',
  'deepseekapikey',
  'tavilyapikey',
  'veniceauth',
  'authorization',
  'token',
  'key',
  'secret',
  'headers',
])

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  return res.end(JSON.stringify(payload))
}

function hasForbiddenCredentialHeader(headers) {
  if (!headers || typeof headers !== 'object') return false
  for (const [name, value] of Object.entries(headers)) {
    if (
      FORBIDDEN_CREDENTIAL_HEADERS.includes(name.toLowerCase()) &&
      value !== undefined &&
      value !== null &&
      String(value).trim() !== ''
    ) {
      return true
    }
  }
  return false
}

async function readBody(req) {
  if (req.body !== undefined) return req.body // pre-parsed (serverless)
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? JSON.parse(raw) : {}
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' })
  }

  // 1. Origin allowlist + per-IP rate limit (Origin alone is forgeable → not auth)
  if (!applyCors(req, res)) return
  if (!rateLimit(req, res, { max: 30, windowMs: 60_000, bucket: 'ai' })) return

  // 2. Trust boundary: refuse client-supplied API keys or auth headers before touching upstream
  if (hasForbiddenCredentialHeader(req.headers)) {
    return sendJson(res, 400, { error: 'User API keys are not accepted' })
  }

  const key = runtimeValue(req, 'DEEPSEEK_API_KEY')
  if (!key) {
    return sendJson(res, 503, { error: 'AI proxy not configured' })
  }
  let body
  try {
    body = await readBody(req)
  } catch {
    return sendJson(res, 400, { error: 'Invalid request' })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 400, { error: 'Invalid request' })
  }
  try {
    // 3. Strict top-level field allowlist — refuse BYOK credential fields and unknown keys
    for (const field of Object.keys(body)) {
      if (FORBIDDEN_CREDENTIAL_FIELDS.has(field.toLowerCase())) {
        return sendJson(res, 400, { error: 'User API keys are not accepted' })
      }
      if (!ALLOWED_BODY_FIELDS.has(field)) {
        return sendJson(res, 400, { error: 'Unexpected request field' })
      }
    }

    const { model, messages, response_format, temperature } = body

    // 4. Model allowlist check
    if (!ALLOWED_MODELS.includes(model)) {
      return sendJson(res, 400, { error: 'Model not allowed' })
    }

    if (
      temperature !== undefined &&
      (typeof temperature !== 'number' ||
        !Number.isFinite(temperature) ||
        temperature < 0 ||
        temperature > 2)
    ) {
      return sendJson(res, 400, { error: 'Invalid temperature' })
    }

    // 5. Message validation (length cap, format validation, and field sanitization)
    if (!Array.isArray(messages) || messages.length > 10) {
      return sendJson(res, 400, { error: 'Invalid messages' })
    }
    const sanitizedMessages = []
    for (const msg of messages) {
      if (
        !msg ||
        typeof msg !== 'object' ||
        Array.isArray(msg) ||
        typeof msg.content !== 'string' ||
        (msg.role !== undefined && typeof msg.role !== 'string')
      ) {
        return sendJson(res, 400, { error: 'Invalid messages' })
      }
      if (msg.content.length > 100000) {
        return sendJson(res, 400, { error: 'Message too long' })
      }
      sanitizedMessages.push({
        ...(msg.role !== undefined ? { role: msg.role } : {}),
        content: msg.content,
      })
    }

    const upstreamPayload = {
      model,
      messages: sanitizedMessages,
      ...(response_format !== undefined ? { response_format } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
    }

    const upstream = await fetch(DEEPSEEK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(upstreamPayload),
    })
    const text = await upstream.text()
    res.statusCode = upstream.status
    res.setHeader('Content-Type', 'application/json')
    res.end(text)
  } catch {
    // Generic message — never echo upstream/internal error details to the client.
    return sendJson(res, 502, { error: 'AI proxy failed' })
  }
}
