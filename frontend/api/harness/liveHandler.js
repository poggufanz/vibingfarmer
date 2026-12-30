import {
  verifyPlaybookEligibleForShadow,
  runnerAuthGate,
  extractBearerToken,
} from './shadowHandler.js'
import { createLiveVerifier } from './liveVerifier.js'
import {
  SOROBAN_ACTIVE_VAULT_ADDRESS,
  SOROBAN_BLEND_USDC_ADDRESS,
} from '../../src/stellar/config.js'
import { STELLAR_RELAY_FACTS } from '../agentCapabilities.js'
import { runnerKeyValid } from '../stellar-runner-auth.js'
import { ingestLive } from './liveIngest.js'
const valid = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
const positiveI128 = (v) =>
  typeof v === 'string' && /^[1-9][0-9]{0,38}$/.test(v) && BigInt(v) < 1n << 127n
const missing = { status: 404, body: { error: 'Not found' } }
const error = (status, message) => ({ status, body: { error: message } })
const unavailable = error(503, 'Testnet execution unavailable')
const conflict = error(409, 'Grant proof missing, stale or inconsistent')
const ok = (body) => ({ status: 200, body })
async function rpc(env) {
  const sdk = await import('@stellar/stellar-sdk')
  if (
    env.STELLAR_NETWORK_ID !== 'stellar-testnet' ||
    env.STELLAR_NETWORK_PASSPHRASE !== sdk.Networks.TESTNET
  )
    throw new Error('Testnet only')
  return createLiveVerifier(sdk, new sdk.rpc.Server(env.SOROBAN_RPC_URL, { timeout: 10000 }), {
    router: env.HARNESS_ROUTER,
    guard: env.HARNESS_GUARD,
    vault: env.SOROBAN_VAULT_ADDRESS || SOROBAN_ACTIVE_VAULT_ADDRESS,
    token: env.HARNESS_TOKEN || SOROBAN_BLEND_USDC_ADDRESS,
  })
}
export async function liveHandler({
  req,
  sub,
  owner,
  store,
  verifier,
  fetchImpl = fetch,
  query = {},
}) {
  const { env = {}, method, body = {} } = req,
    db = env.VF_DB
  const stmt = (sql, ...args) => db.prepare(sql).bind(...args)
  const first = (...args) => stmt(...args).first()
  const all = async (...args) => (await stmt(...args).all()).results
  const now = new Date().toISOString()
  try {
    if (sub.startsWith('/runner/')) {
      const denied = runnerAuthGate({
        secret: env.HARNESS_RUNNER_INGEST_SECRET,
        providedSecret: extractBearerToken(req.headers),
      })
      if (denied) return denied
      if (!db) return unavailable
      if (sub === '/runner/grants' && method === 'GET')
        return ok({
          sponsor: STELLAR_RELAY_FACTS.relayerPublic,
          grants: (
            await all(
              'SELECT g.*,p.playbook_json FROM harness_grants g JOIN playbook_versions p ON p.owner=g.owner AND p.digest=g.playbook_digest'
            )
          ).map(({ playbook_json, ...g }) => ({ ...g, playbook: JSON.parse(playbook_json) })),
        })
      if (sub === '/runner/live-ingest' && method === 'POST')
        return await ingestLive(db, body.items, async (g, r) =>
          (verifier ?? (await rpc(env))).failed(g, r)
        )
      return missing
    }
    if (!db) return unavailable
    const [, , id, control] = sub.split('/')
    const grant = id
      ? await first('SELECT * FROM harness_grants WHERE owner=? AND permission_id=?', owner, id)
      : null
    if (id && !grant) return missing
    if (method === 'GET' && sub.startsWith('/grants') && !control) {
      const grants = grant
        ? [grant]
        : await all('SELECT * FROM harness_grants WHERE owner=? ORDER BY updated_at DESC', owner)
      for (const g of grants) {
        try {
          g.authority = JSON.parse(
            JSON.stringify(await (verifier ?? (await rpc(env))).authority(g), (_, v) =>
              typeof v === 'bigint' ? String(v) : v
            )
          )
        } catch {
          g.authority = null
        }
        g.runs = await all(
          'SELECT * FROM harness_live_runs WHERE permission_id=? ORDER BY id DESC LIMIT 25',
          g.permission_id
        )
        for (const run of g.runs)
          run.events = await all(
            'SELECT * FROM harness_live_run_events WHERE run_id=? ORDER BY seq',
            run.run_id
          )
      }
      return ok(grant ? { grant } : { grants })
    }
    const checking = control === 'playbook-eligibility'
    if (checking) {
      if (method !== 'GET') return missing
      if (query.mode !== grant.mode || grant.status === 'revoked') return conflict
    } else if (method !== 'POST' || !!id !== (control === 'sync-action')) return missing
    // Only the candidate enters the shared gate from a GET. It cannot supply a
    // tx_hash to bypass eligibility via replay, or request a different action.
    const b = checking ? { action: 'set_playbook', playbook_digest: query.playbook_digest } : body
    const action = id ? b.action : 'grant_h'
    if (id && action === 'set_playbook' && b.mode !== undefined && b.mode !== grant.mode)
      return conflict
    const digest = id && action !== 'set_playbook' ? grant.playbook_digest : b.playbook_digest,
      mode = grant?.mode ?? b.mode
    const hash = id ? b.tx_hash : b.grant_tx_hash
    const synced = (pid, amount) =>
      action === 'owner_withdraw'
        ? ok({ permission_id: pid, tx_hash: hash, swept_amount_units: amount })
        : ok({ permission_id: pid })
    // The action receipt is immutable. A subsequent rotation changes the current
    // grant digest, but cannot change the identity of a historical pause.
    const replay = async () => {
      if (!id || !valid(hash)) return null
      const prior = await first('SELECT * FROM harness_grant_actions WHERE tx_hash=?', hash)
      if (!prior) return null
      if (
        prior.permission_id !== id ||
        prior.action !== action ||
        action === 'grant_h' ||
        (action === 'set_playbook' && prior.playbook_digest !== digest) ||
        (action === 'lower' && prior.max_level !== b.level) ||
        (action === 'owner_withdraw' && !positiveI128(prior.swept_amount_units))
      )
        return conflict
      return synced(id, prior.swept_amount_units)
    }
    const recorded = await replay()
    if (recorded) return recorded
    if (!valid(digest) || !['rules-only', 'with-model'].includes(mode))
      return error(400, 'Invalid playbook')
    let keys
    if (sub === '/grants') {
      keys = await first(
        'SELECT * FROM harness_signer_sets WHERE owner=? AND id=?',
        owner,
        b.signer_set_id ?? ''
      )
      if (!keys) return missing
      if (keys.status !== 'issued' || keys.playbook_digest !== digest || keys.mode !== mode)
        return conflict
    }
    const version = await store.getPlaybookVersion({ owner, digest })
    if (!version) return missing
    if (action === 'grant_h' || action === 'set_playbook') {
      const gate = await verifyPlaybookEligibleForShadow({ store, owner, digest, mode })
      if (gate) return gate
    }
    if (checking)
      return ok({ allowed: true, owner, permission_id: id, playbook_digest: digest, mode })
    if (sub === '/signers') {
      const key = env.RUNNER_PROXY_KEY
      if (!env.RUNNER_SIGNER_URL || !runnerKeyValid(env, key)) return unavailable
      const response = await fetchImpl(env.RUNNER_SIGNER_URL, {
        method: 'POST',
        headers: { 'x-vf-runner-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ owner, playbook_digest: digest }),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      })
      if (!response.ok) return unavailable
      const { signer_set_id, entry_public_key_hex, exit_public_key_hex } = await response.json()
      if (
        !/^[a-f0-9-]{36}$/.test(signer_set_id) ||
        !valid(entry_public_key_hex) ||
        !valid(exit_public_key_hex) ||
        entry_public_key_hex === exit_public_key_hex
      )
        return unavailable
      await stmt(
        "INSERT INTO harness_signer_sets VALUES(?,?,?,?,?,?,'issued',?,?)",
        signer_set_id,
        owner,
        digest,
        mode,
        entry_public_key_hex,
        exit_public_key_hex,
        now,
        now
      ).run()
      return ok({ signer_set_id, entry_public_key_hex, exit_public_key_hex })
    }
    if (
      !valid(hash) ||
      (id &&
        !['pause', 'unpause', 'lower', 'set_playbook', 'revoke_h', 'owner_withdraw'].includes(
          action
        ))
    )
      return conflict
    const client = verifier ?? (await rpc(env))
    try {
      const proof = await client.verify({
        owner,
        grant,
        keys,
        action,
        digest,
        hash,
        level: b.level,
        playbook: JSON.parse(version.playbook_json),
      })
      const pid = proof.permission_id
      if (!valid(pid) || (id && pid !== id)) return conflict
      const swept = action === 'owner_withdraw' ? proof.swept_amount_units : null
      if (action === 'owner_withdraw' && !positiveI128(swept)) return conflict
      const statements = []
      if (!id)
        statements.push(
          stmt(
            'INSERT INTO harness_grants VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)',
            pid,
            owner,
            digest,
            mode,
            keys.id,
            proof.router_address,
            proof.guard_address,
            proof.vault_address,
            proof.token_address,
            proof.agent_address,
            proof.guardian_address,
            proof.mandate_ceiling_units,
            proof.initial_per_execution_max_units,
            proof.live_until_ledger,
            hash,
            proof.status,
            now,
            now
          )
        )
      statements.push(
        stmt(
          `INSERT INTO harness_grant_actions
            (tx_hash,permission_id,playbook_digest,action,ledger_seq,tx_index,created_at,
             guard_address,guardian_address,max_level,swept_amount_units)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          hash,
          pid,
          digest,
          action,
          proof.ledger_seq,
          proof.tx_index,
          now,
          proof.guard_address ?? null,
          proof.guardian_address ?? null,
          action === 'lower' ? b.level : null,
          swept
        )
      )
      if (id && action !== 'owner_withdraw')
        statements.push(
          stmt(
            'UPDATE harness_grants SET playbook_digest=?,router_status=?,updated_at=? WHERE permission_id=? AND owner=?',
            digest,
            proof.status,
            now,
            id,
            owner
          )
        )
      if (['grant_h', 'set_playbook'].includes(action))
        statements.push(
          stmt(
            "INSERT INTO playbook_status_events(owner,digest,mode,status,actor,reason,evidence_tx,created_at) VALUES(?,?,?,'approved',?,?,?,?)",
            owner,
            digest,
            mode,
            owner,
            action,
            hash,
            now
          )
        )
      await db.batch(statements)
      return synced(pid, swept)
    } catch {
      // A concurrent request may have committed this exact proof.
      return (await replay()) ?? conflict
    }
  } catch {
    return unavailable
  }
}
