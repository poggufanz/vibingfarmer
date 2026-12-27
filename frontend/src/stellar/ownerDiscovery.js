// Owner-scoped discovery envelope (OwnerDiscoveryV1): merges the durable D1 agent-index read
// (agentIndexClient.js) with additive browser/RPC hints (session agent cache, funding_router
// events, registry events) into ONE honest picture of "every agent this owner might have". The D1
// read is enumeration PROOF — hints can only ADD a verified missing candidate and surface a
// coverage discrepancy; they can never upgrade `partial` to `complete` (ambiguity resolution: when
// in doubt between trusting a hint and reporting reduced coverage, always report reduced
// coverage).
//
// Every candidate — whether the D1 index already knows it or a hint surfaced it — is re-read
// on-chain via scope_of before being trusted, same philosophy as scopeRehydrate.js's
// rehydrateScopes(): an owner mismatch QUARANTINES the row (proven not this owner's — dropped);
// a read failure KEEPS the row (never drops the whole owner over one dead RPC call), tagged
// `scopeReadStatus: 'failed'`; revoked/expired rows are always retained (an expired or revoked
// grant can still hold funds the owner needs to exit).
import { fetchOwnerAgentIndex } from './agentIndexClient.js'
import { loadCachedAgents, readAgentScope } from './agentCache.js'
import { fetchRouterDeployedEvents } from './routerEvents.js'
import { queryAgentsByOwner, discoverAgentsFromVault } from './events.js'
import {
  SOROBAN_FUNDING_ROUTER_ADDRESS,
  SOROBAN_ACTIVE_VAULT_ADDRESS,
  NETWORK_PASSPHRASE,
} from './config.js'
import { rpcServer } from './client.js'
import { mapSettledWithConcurrency } from '../async/mapSettledWithConcurrency.js'

// The only network the D1 index (agentCreatorManifest.js AGENT_CREATORS) covers today.
export const DEFAULT_NETWORK_ID = 'stellar-testnet'

const SOURCE_API = 'agent-index-api'
const SOURCE_CACHE = 'local-cache'
const SOURCE_RPC = 'rpc-router-events'
const SOURCE_REGISTRY = 'registry-events'
const SOURCE_VAULT = 'vault-discovery'

function emptyEnvelope(networkId, owner) {
  return {
    status: 'unavailable',
    networkId,
    owner: owner ?? null,
    agents: [],
    coverage: null,
    hints: {
      localCacheCount: 0,
      rpcEventCount: 0,
      registryCount: 0,
      vaultVerifiedCount: 0,
      unverifiedCandidateCount: 0,
    },
  }
}

function normalizeVaultDiscovery(result) {
  const entries = Array.isArray(result)
    ? result
    : Array.isArray(result?.agents)
      ? result.agents
      : []
  const addresses = []
  const verifiedScopes = new Map()
  for (const entry of entries) {
    if (typeof entry === 'string') {
      addresses.push(entry)
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    const address = entry.address ?? entry.agent ?? entry.agentAddress
    if (!address) continue
    addresses.push(address)
    if (entry.scope != null) verifiedScopes.set(address, entry.scope)
  }
  return { addresses, verifiedScopes }
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
}

async function awaitWithAbort(promise, signal) {
  if (!signal) return promise
  throwIfAborted(signal)
  let onAbort
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

async function fallbackUnlessAborted(promise, fallback, signal) {
  try {
    const value = await awaitWithAbort(promise, signal)
    throwIfAborted(signal)
    return value
  } catch {
    throwIfAborted(signal)
    return fallback
  }
}

// A hint-only candidate the D1 index has never indexed: its identity fields are genuinely
// unavailable (never guessed) — only the on-chain scope read below can vouch for it at all.
function placeholderApiFields(address) {
  return {
    address,
    kind: null,
    creator: null,
    createdLedger: null,
    createdTxHash: null,
    runId: null,
    runOrdinal: null,
    grantTxHash: null,
    association: 'unknown',
    associationSource: null,
    reportedAt: null,
    scopeCheckedAt: null,
    freshness: 'unknown',
    baseChildren: [],
  }
}

/**
 * Build the OwnerDiscoveryV1 envelope for `owner`. Read-only; never mutates any cache.
 * @param {{owner:string, networkId?:string, server?:object, vault?:string,
 *   fetchClient?:Function, loadCache?:Function, fetchRpcEvents?:Function,
 *   queryRegistry?:Function, discoverVaultAgents?:Function, readScope?:Function,
 *   signal?:AbortSignal}} p
 * @returns {Promise<{status:'complete'|'partial'|'unavailable', networkId:string, owner:string,
 *   agents:Array, coverage:object|null, hints:object}>}
 */
export async function discoverOwnerScopes({
  owner,
  networkId = DEFAULT_NETWORK_ID,
  server,
  vault = SOROBAN_ACTIVE_VAULT_ADDRESS,
  fetchClient = fetchOwnerAgentIndex,
  loadCache = loadCachedAgents,
  fetchRpcEvents = fetchRouterDeployedEvents,
  queryRegistry = queryAgentsByOwner,
  discoverVaultAgents = discoverAgentsFromVault,
  readScope = readAgentScope,
  signal,
} = {}) {
  if (!owner) return emptyEnvelope(networkId, owner)
  throwIfAborted(signal)

  const client = await fallbackUnlessAborted(
    fetchClient({ owner, networkId, signal }),
    {
      status: 'unavailable',
      networkId,
      owner,
      agents: [],
      coverage: null,
    },
    signal
  )

  // Neither of these seams has its own internal try/catch (unlike every fetch below, which is
  // `.catch`-guarded individually) — a throwing rpcServer() (SDK load failure) or a throwing
  // injected loadCache must degrade to "no server / no cache hints" rather than crash the whole
  // envelope build.
  let s = server ?? null
  if (!s) {
    try {
      s = await awaitWithAbort(rpcServer(), signal)
      throwIfAborted(signal)
    } catch {
      throwIfAborted(signal)
      s = null
    }
  }
  let cached = []
  try {
    cached = loadCache({ owner, vault, network: NETWORK_PASSPHRASE })
  } catch {
    cached = []
  }
  throwIfAborted(signal)
  // The router and registry scans are independent singleton reads: run them in parallel. They
  // each make at most one RPC call at a time, and we await both before starting the vault's
  // eight-wide verification queue so the owner-wide RPC cap stays at eight (2 overlapping scans,
  // then 8 vault reads — never 8 + 2).
  const [rpcEvents, registryAgents] = await Promise.all([
    SOROBAN_FUNDING_ROUTER_ADDRESS
      ? fallbackUnlessAborted(
          fetchRpcEvents({
            server: s,
            routerAddress: SOROBAN_FUNDING_ROUTER_ADDRESS,
            owner,
            signal,
          }),
          [],
          signal
        )
      : Promise.resolve([]),
    fallbackUnlessAborted(queryRegistry(owner, { server: s, signal }), [], signal),
  ])
  throwIfAborted(signal)
  // discoverVaultAgents() already runs its getEvents scan plus bounded scope_of reads to
  // owner-verify each holder. Ask it for those verified scopes so the hydration pass below does
  // not call scope_of a second time for the same agent. Injected seams that still return plain
  // address strings keep the old behavior (hydrate with readScope).
  const vaultResult = await fallbackUnlessAborted(
    discoverVaultAgents(owner, { server: s, signal, includeScopes: true }),
    [],
    signal
  )
  throwIfAborted(signal)
  const { addresses: vaultAgents, verifiedScopes: vaultVerifiedScopes } =
    normalizeVaultDiscovery(vaultResult)

  // Candidate union, deduped by address — dedup never drops WHICH sources saw an address
  // (discoverySources below), and an API-known row's identity is never overwritten by a hint stub.
  //
  // My Money Task 13 (Part B item 6): `cap` rides along from a RouterDeployedEvent (the only
  // source that ever carries one — decodeDeployedEvent, routerEvents.js) onto the candidate, then
  // onto the finished agent row below. Previously discarded one line after `addCandidate(ev.agent,
  // SOURCE_RPC)` dropped `ev.cap` — AgentTeam.jsx rendered a permanent "Cap: Unavailable" as a
  // result, even though this on-chain evidence was already being fetched on this very path
  // (fetchRouterDeployedEvents above). Never overwritten once set — a later source for the same
  // address never carries a cap, so there is nothing to conflict with.
  const candidates = new Map()
  const addCandidate = (address, source, apiRow, cap) => {
    if (!address) return
    const c = candidates.get(address) || { address, sources: new Set(), apiRow: null, cap: null }
    c.sources.add(source)
    if (apiRow) c.apiRow = apiRow
    if (cap != null && c.cap == null) c.cap = String(cap)
    candidates.set(address, c)
  }
  for (const row of client.agents ?? []) addCandidate(row.address, SOURCE_API, row)
  for (const entry of cached) addCandidate(entry.agentAddress, SOURCE_CACHE)
  for (const ev of rpcEvents) addCandidate(ev.agent, SOURCE_RPC, null, ev.cap)
  for (const addr of registryAgents) addCandidate(addr, SOURCE_REGISTRY)
  for (const addr of vaultAgents) addCandidate(addr, SOURCE_VAULT)

  // Chain is authoritative: re-read every candidate's scope. readAgentScope never throws (catches
  // internally), so allSettled here is belt-and-braces, not load-bearing.
  const settled = await mapSettledWithConcurrency(
    [...candidates.values()],
    async (c) => {
      throwIfAborted(signal)
      const scope = vaultVerifiedScopes.has(c.address)
        ? vaultVerifiedScopes.get(c.address)
        : await fallbackUnlessAborted(readScope(c.address, { server: s, signal }), null, signal)
      return { ...c, scope }
    },
    { concurrency: 8, signal }
  )

  const agents = []
  let sawQuarantine = false
  let sawReadFailure = false
  let sawHintOnlyCandidate = false
  let unverifiedCandidateCount = 0

  for (const r of settled) {
    if (r.status !== 'fulfilled') continue
    const { address, sources, apiRow, scope, cap } = r.value
    const discoverySources = [...sources].sort()
    if (scope == null) {
      // apiRow present = the D1 index already proved this address is the owner's — a dead RPC
      // read must not drop it (see the CFAIL/CGOOD test). apiRow absent but at least one source
      // is chain-derived (rpc-router-events / registry-events carry an owner topic from chain;
      // vault-discovery has already passed its own owner-matching scope_of read inside
      // discoverAgentsFromVault, events.js:199-203, before it is ever returned) — the failed
      // second read here is a dead RPC call, not proof the candidate isn't the owner's, so it is
      // retained too, tagged 'failed' exactly like a D1-proven row. Only a candidate whose ONLY
      // source is local-cache — client-mutable, stale-prone, and the one source with no chain
      // backing at all — is dropped on a failed read: zero evidence backs its membership, so it
      // must NOT become a row. A dropped candidate still counts as a coverage discrepancy
      // (unverifiedCandidateCount, so a 'complete' claim still downgrades) but never upgrades
      // `unavailable` to `partial` on its own, because it never reaches `agents`.
      const chainDerived = discoverySources.some((src) => src !== SOURCE_CACHE)
      if (!apiRow && !chainDerived) {
        unverifiedCandidateCount += 1
        continue
      }
      sawReadFailure = true
      agents.push({
        ...(apiRow || placeholderApiFields(address)),
        address,
        discoverySources,
        scopeReadStatus: 'failed',
        vault: null,
        revoked: null,
        expiry: null,
        authorized: null,
        cap: cap ?? null,
      })
      continue
    }
    if (String(scope.owner) !== String(owner)) {
      sawQuarantine = true
      continue // proven not this owner's agent — quarantined, never included
    }
    if (!apiRow) sawHintOnlyCandidate = true
    agents.push({
      ...(apiRow || placeholderApiFields(address)),
      address,
      discoverySources,
      scopeReadStatus: 'ok',
      // agent_account v3 renamed AgentScope.vault -> target; dual-support (scopeRehydrate.js).
      vault: scope.target ?? scope.vault ?? null,
      revoked: Boolean(scope.revoked),
      expiry: Number(scope.expiry ?? 0),
      authorized: true,
      cap: cap ?? null,
    })
  }

  let status =
    client.status === 'complete' || client.status === 'partial' ? client.status : 'unavailable'
  if (status === 'unavailable' && agents.length > 0) status = 'partial' // known hints beat empty
  // A quarantined row, a scope read failure, a hint-only candidate the API never indexed, or an
  // unverifiable hint (couldn't even be read) are all evidence the D1 index's "complete" claim
  // doesn't fully hold — surface it as a discrepancy. unverifiedCandidateCount never contributes
  // to the `agents.length > 0` upgrade above (those candidates never reach `agents`), only to
  // this downgrade.
  if (
    status === 'complete' &&
    (sawQuarantine || sawReadFailure || sawHintOnlyCandidate || unverifiedCandidateCount > 0)
  )
    status = 'partial'

  const hints = {
    localCacheCount: cached.length,
    rpcEventCount: rpcEvents.length,
    registryCount: registryAgents.length,
    vaultVerifiedCount: vaultAgents.length,
    unverifiedCandidateCount,
  }

  return { status, networkId, owner, agents, coverage: client.coverage ?? null, hints }
}
