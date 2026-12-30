// Client for /api/harness (Playbook compile + arena prove/read).
// Every request uses the SEP-10 JWT from signIn(); the owner is never sent in a body.
import { signIn as portalSignIn } from '../../developers/portalClient.js'

const BASE = '/api/harness'

async function jfetch(url, opts = {}) {
  const r = await fetch(url, opts)
  const body = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`)
  return body
}

const authed = (jwt) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${jwt}`,
})

export async function signInForProve({ account, signChallenge }) {
  return portalSignIn({ account, signChallenge })
}

export async function compileDraft(jwt, playbook) {
  return jfetch(`${BASE}/playbooks/compile`, {
    method: 'POST',
    headers: authed(jwt),
    body: JSON.stringify({ playbook }),
  })
}

export async function provePlaybook(jwt, digest, mode) {
  return jfetch(`${BASE}/playbooks/${encodeURIComponent(digest)}/prove`, {
    method: 'POST',
    headers: authed(jwt),
    body: JSON.stringify({ mode }),
  })
}

export async function readArena(jwt, arenaId) {
  return jfetch(`${BASE}/arena/${encodeURIComponent(arenaId)}`, {
    headers: { Authorization: `Bearer ${jwt}` },
  })
}

export async function createShadowSubscription(jwt, digest, mode) {
  return jfetch(`${BASE}/shadow/subscriptions`, {
    method: 'POST',
    headers: authed(jwt),
    body: JSON.stringify({ digest, mode }),
  })
}

export async function listShadowSubscriptions(jwt) {
  return jfetch(`${BASE}/shadow/subscriptions`, {
    headers: { Authorization: `Bearer ${jwt}` },
  })
}

export async function updateShadowSubscription(jwt, id, status) {
  return jfetch(`${BASE}/shadow/subscriptions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: authed(jwt),
    body: JSON.stringify({ status }),
  })
}

export async function listShadowRuns(jwt, { subscriptionId, digest, limit = 25, offset = 0 } = {}) {
  const params = new URLSearchParams()
  if (subscriptionId) params.set('subscription_id', subscriptionId)
  if (digest) params.set('digest', digest)
  params.set('limit', String(limit))
  params.set('offset', String(offset))
  return jfetch(`${BASE}/runs?${params.toString()}`, {
    headers: { Authorization: `Bearer ${jwt}` },
  })
}

export async function readShadowRun(jwt, runId) {
  return jfetch(`${BASE}/runs/${encodeURIComponent(runId)}`, {
    headers: { Authorization: `Bearer ${jwt}` },
  })
}

function live(jwt, path, body) {
  return jfetch(BASE + path, {
    headers: authed(jwt),
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  })
}
export const defaultProveApi = {
  issueSigners: (jwt, body) => live(jwt, '/signers', body),
  registerGrant: (jwt, body) => live(jwt, '/grants', body),
  listGrants: (jwt) => live(jwt, '/grants'),
  checkPlaybook: (jwt, id, { playbook_digest, mode }) =>
    jfetch(
      `${BASE}/grants/${encodeURIComponent(id)}/playbook-eligibility?${new URLSearchParams({ playbook_digest, mode })}`,
      {
        headers: { Authorization: `Bearer ${jwt}` },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      }
    ),
  syncAction: (jwt, id, body) =>
    live(jwt, '/grants/' + encodeURIComponent(id) + '/sync-action', body),
  signIn: signInForProve,
  compile: compileDraft,
  prove: provePlaybook,
  readArena,
  createShadowSubscription,
  listShadowSubscriptions,
  updateShadowSubscription,
  listShadowRuns,
  readShadowRun,
}
