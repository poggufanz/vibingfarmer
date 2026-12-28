// /api/agent-index — Pocket Crew My Money owner→agent index.
//   GET  /api/agent-index?network=<networkId>&owner=<G-or-C-StrKey>   public, read-only
//   POST /api/agent-index?action=ingest                               protected (Bearer secret)
//
// This file is the thin real-world glue (D1 binding, live Soroban RPC, CORS/rate-limit) around
// the pure, unit-tested route logic in agent-index/handler.js — mirrors api/ai.js's split between
// "proxy wiring" and business logic, just with the business logic factored into its own module
// instead of inline, since handler.js needed to be testable without a real D1/RPC.
import { createAgentIndexStore } from './agent-index/store.js'
import {
  handleAssociationReport,
  handleBaseChildIntentBatch,
  handleBaseChildEvidenceWrite,
  handleBaseChildEvidenceRead,
  handleReporterReadiness,
  reporterAuthenticationGate,
  handleIngest,
  handleRead,
  handleReceiptChallenge,
  handleReceiptRead,
  handleReceiptWrite,
  handleRecoveryLeaseAcquire,
  handleRecoveryLeaseRelease,
  handleRecoveryRequest,
  handleBaseRecoveryRequest,
  handleBaseRecoveryClaim,
  handleBaseRecoveryRenew,
  handleBaseRecoveryRelease,
  handlePnlRead,
  handlePnlSync,
} from './agent-index/handler.js'
import { AgentIndexUnavailableError, AgentIndexValidationError } from './agent-index/models.js'
import { ingestVaultPositionEventsPage, scanRpcEventsPage } from './agent-index/indexer.js'
import { createOwnerReadCursorCodec } from './agent-index/readCursor.js'
import { createPoolSnapshotStore, handlePoolSnapshot } from './agent-index/poolSnapshots.js'
import { rateLimit } from './_guard.js'
import { durableRateLimit, resolveAgentIndexCrossLimit } from './durableRateLimit.js'
import { requireJwt } from './vf/_vfauth.js'

// Public GETs are durable-limited (shared D1 row per IP+route, not per-isolate
// memory) and cheaply cacheable: all three serve on-chain-derived or committed
// store reads, so a short public max-age absorbs polling amplification.
const PUBLIC_GET_CACHE = 'public, max-age=15'
import { symbolScVal } from '../src/stellar/scval.js'
import { readContract } from '../src/stellar/client.js'
import { NETWORK_PASSPHRASE as TRANSACTION_NETWORK_PASSPHRASE } from '../src/stellar/config.js'
import { AGENT_INDEX_FINALITY_LEDGERS } from '../src/stellar/agentCreatorManifest.js'

const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015'
const PUBLIC_PASSPHRASE = 'Public Global Stellar Network ; September 2015'
const NETWORK_ID_BY_PASSPHRASE = new Map([
  [TESTNET_PASSPHRASE, 'stellar-testnet'],
  [PUBLIC_PASSPHRASE, 'stellar-mainnet'],
])

function hasPagesEnv(req) {
  return req?.env !== undefined && req?.env !== null && typeof req.env === 'object'
}

function setting(req, key, fallback = '') {
  if (hasPagesEnv(req)) {
    return Object.prototype.hasOwnProperty.call(req.env, key) ? req.env[key] : fallback
  }
  return process.env[key] ?? fallback
}

const RPC_URL = (req) => setting(req, 'SOROBAN_RPC_URL', 'https://soroban-testnet.stellar.org')
const INGEST_SECRET = (req) => setting(req, 'AGENT_INDEX_INGEST_SECRET')
const REPORTER_SECRET = (req) => setting(req, 'AGENT_INDEX_REPORTER_SECRET')
const CURSOR_SECRET = (req) => setting(req, 'AGENT_INDEX_CURSOR_SECRET')
const POOL_TARGETS = new Map([
  ['0x389250872044368759d3db5c09b2706a6628d4e0', 'aave-v3'],
  ['0x5e843a639f0555e2a6669601621befc887bdb479', 'morpho-blue'],
  ['0xadd3c1a75c7cef2516b51750959bd829a4ad4761', 'moonwell'],
])
const SCOPE_REQUIREMENTS = (req) => ({
  messenger: setting(
    req,
    'SOROBAN_CCTP_TOKEN_MESSENGER',
    setting(
      req,
      'SOROBAN_TOKEN_MESSENGER_ADDRESS',
      'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP'
    )
  ),
  token: setting(
    req,
    'SOROBAN_CCTP_USDC_ADDRESS',
    'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
  ),
  destinationDomain: 6,
  reportToken: 'USDC',
  reportDecimals: 6,
  scopeDecimals: 7,
})

function configuredBaseChildBatchMax(req) {
  const raw = setting(req, 'AGENT_INDEX_BASE_CHILD_BATCH_MAX', '16')
  const value = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw)) ? Number(raw) : NaN
  return Number.isSafeInteger(value) && value >= 1 && value <= 16 ? value : null
}

function json(res, status, obj) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(obj))
}

function bearer(req) {
  const h = req.headers?.authorization || ''
  return h.startsWith('Bearer ') ? h.slice(7).trim() : ''
}

function configuredNetwork(req) {
  const passphrase = setting(req, 'STELLAR_NETWORK_PASSPHRASE', TESTNET_PASSPHRASE)
  const derivedNetworkId = NETWORK_ID_BY_PASSPHRASE.get(passphrase)
  const networkId = setting(req, 'STELLAR_NETWORK_ID', derivedNetworkId)
  if (
    !derivedNetworkId ||
    networkId !== derivedNetworkId ||
    passphrase !== TRANSACTION_NETWORK_PASSPHRASE
  )
    return null
  return { networkId, passphrase }
}

function configuredRouterAddresses(req) {
  const plural = String(setting(req, 'SOROBAN_ROUTER_ADDRESSES') || '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean)
  if (plural.length > 0) return [...new Set(plural)]
  const singular = String(setting(req, 'SOROBAN_ROUTER_ADDRESS') || '').trim()
  return singular ? [singular] : []
}

function configuredVaultAddresses(req) {
  const plural = String(setting(req, 'SOROBAN_VAULT_ADDRESSES') || '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean)
  if (plural.length > 0) return [...new Set(plural)]
  const singular = String(setting(req, 'SOROBAN_VAULT_ADDRESS') || '').trim()
  return singular ? [singular] : []
}

function configuredPoolAddresses(req) {
  const plural = String(setting(req, 'SOROBAN_POOL_ADDRESSES') || '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean)
  if (plural.length > 0) return [...new Set(plural)]
  const singular = String(
    setting(req, 'SOROBAN_POOL_ADDRESS', setting(req, 'POOL_1', ''))
  ).trim()
  return singular ? [singular] : []
}

function resolveAction(url) {
  const explicit = url.searchParams.get('action') || ''
  if (explicit) return explicit
  const pathname = url.pathname || ''
  if (pathname.endsWith('/pnl-sync')) return 'pnl-sync'
  if (pathname.endsWith('/pnl')) return 'pnl'
  return ''
}

export async function buildVaultEventSource(vaultAddress, server) {
  const [oldestAvailableLedger, latest] = await Promise.all([
    retentionFloor(server),
    server.getLatestLedger(),
  ])
  const topics = [
    [symbolScVal('vault_deposit').toXDR('base64')],
    [symbolScVal('vault_redeem').toXDR('base64')],
  ]
  return {
    providerId: 'soroban-rpc',
    endpointClass: 'live',
    oldestAvailableLedger,
    latestAvailableLedger: latest.sequence,
    async getEvents({ startLedger, endLedger, limit }) {
      const WINDOW_LEDGERS = 5000
      const MAX_WINDOWS = 8
      const filters = [{ type: 'contract', contractIds: [vaultAddress], topics }]
      const collected = []
      let latestLedger = null
      let retentionClampedFromLedger = null
      let from = startLedger
      const requestEnd = endLedger ?? latest.sequence
      let windows = 0
      let lastWindowEnd = null
      while (windows < MAX_WINDOWS) {
        windows += 1
        const to = Math.min(requestEnd, from + WINDOW_LEDGERS - 1)
        if (to < from) break
        let res
        try {
          res = await server.getEvents({
            startLedger: from,
            endLedger: to,
            filters,
            limit,
          })
        } catch (error) {
          const match = String(error?.message ?? '').match(
            /startLedger must be within the ledger range:\s*(\d+)\s*-\s*(\d+)/
          )
          if (!match) throw error
          const floor = Number(match[1])
          if (!Number.isSafeInteger(floor) || floor <= from) throw error
          if (retentionClampedFromLedger == null) retentionClampedFromLedger = floor
          from = floor
          continue
        }
        latestLedger = res.latestLedger ?? latestLedger
        collected.push(...(res.events || []))
        lastWindowEnd = to
        if (to >= requestEnd) break
        from = to + 1
      }
      const page = scanRpcEventsPage({
        events: collected,
        cursor: null,
        latestLedger,
        startLedger,
        endLedger: lastWindowEnd ?? startLedger,
      })
      return {
        events: page.events,
        cursor: null,
        scannedThroughLedger: page.scannedThroughLedger,
        latestLedger: page.latestLedger,
        ...(retentionClampedFromLedger != null ? { retentionClampedFromLedger } : {}),
      }
    },
  }
}

/** Resilient owner resolver for pnl-sync: isolates per-router RPC failures so a flaky
 * router never prevents trying subsequent routers or falling back to agent `scope_of`. */
export function createPnlOwnerResolver({
  routerAddresses = [],
  server,
  readContractImpl = readContract,
} = {}) {
  return async ({ agentAddress }) => {
    let lastError = null
    for (const routerAddress of routerAddresses) {
      try {
        const owner = await readContractImpl({
          contract: routerAddress,
          method: 'owner_of',
          args: [{ addr: agentAddress }],
          server,
        })
        if (owner != null) return owner
      } catch (error) {
        lastError = error
      }
    }
    try {
      const scope = await readContractImpl({
        contract: agentAddress,
        method: 'scope_of',
        server,
      })
      return scope?.owner ?? null
    } catch (error) {
      if (lastError) throw error
      throw error
    }
  }
}

/** Fresh production authority adapter. No browser hints or local epochs participate in authority. */
export function createReceiptAuthorityReader({ network, routerAddresses, server }) {
  if (!network?.networkId || !network.passphrase || !routerAddresses?.length || !server) return null
  return async ({ networkId, owner, agent }) => {
    if (networkId !== network.networkId) {
      throw new AgentIndexValidationError('Requested network does not match configured network')
    }
    try {
      let routerOwner = null
      for (const routerAddress of routerAddresses) {
        routerOwner = await readContract({
          contract: routerAddress,
          method: 'owner_of',
          args: [{ addr: agent }],
          server,
        })
        if (routerOwner != null) break
      }
      if (routerOwner == null) return { routerOwner }
      if (routerOwner !== owner) return { routerOwner }
      const [scope, signer] = await Promise.all([
        readContract({ contract: agent, method: 'scope_of', server }),
        readContract({ contract: agent, method: 'signer', server }),
      ])
      let scopeLedger = null
      if (scope?.revoked === true) {
        const latest = await server.getLatestLedger()
        scopeLedger = Number(latest?.sequence)
      }
      return { routerOwner, scope, signer, scopeLedger }
    } catch (error) {
      if (error instanceof AgentIndexValidationError) throw error
      throw new AgentIndexUnavailableError('Soroban authority reads are unavailable', {
        cause: error,
      })
    }
  }
}

export function createBaseChildAuthorityReader({ network, server }) {
  if (!network?.networkId || !network.passphrase || !server) return null
  return async ({ networkId, agent }) => {
    if (networkId !== network.networkId) {
      throw new AgentIndexValidationError('Requested network does not match configured network')
    }
    try {
      const [scope, latest] = await Promise.all([
        readContract({ contract: agent, method: 'scope_of', server }),
        server.getLatestLedger(),
      ])
      const ledgerSequence = Number(latest?.sequence)
      const ledgerCloseSeconds = Number(latest?.closeTime)
      if (
        !Number.isSafeInteger(ledgerSequence) ||
        ledgerSequence < 1 ||
        !Number.isSafeInteger(ledgerCloseSeconds) ||
        ledgerCloseSeconds < 0
      ) {
        throw new Error('malformed latest ledger')
      }
      return { scope, ledgerSequence, ledgerCloseSeconds }
    } catch (error) {
      if (error instanceof AgentIndexValidationError) throw error
      throw new AgentIndexUnavailableError('Base child authority reads are unavailable', {
        cause: error,
      })
    }
  }
}

async function receiptDependencies(req) {
  const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
  const network = configuredNetwork(req)
  const routerAddresses = configuredRouterAddresses(req)
  const rpcUrl = RPC_URL(req)
  if (!network || routerAddresses.length === 0 || !rpcUrl) {
    return { store, network, authorityReader: null }
  }
  try {
    const sdkMod = await import('@stellar/stellar-sdk')
    const server = new sdkMod.rpc.Server(rpcUrl)
    return {
      store,
      network,
      authorityReader: createReceiptAuthorityReader({ network, routerAddresses, server }),
    }
  } catch {
    return { store, network, authorityReader: null }
  }
}

async function baseChildDependencies(req) {
  const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
  const network = configuredNetwork(req)
  const rpcUrl = RPC_URL(req)
  if (!network || !rpcUrl) return { store, network, authorityReader: null }
  try {
    const sdkMod = await import('@stellar/stellar-sdk')
    const server = new sdkMod.rpc.Server(rpcUrl)
    return {
      store,
      network,
      authorityReader: createBaseChildAuthorityReader({ network, server }),
    }
  } catch {
    return { store, network, authorityReader: null }
  }
}

async function retentionFloor(server) {
  try {
    const health = await server.getHealth()
    if (Number.isFinite(health?.oldestLedger)) return health.oldestLedger
  } catch {
    /* older RPC without getHealth — floor stays 1 */
  }
  return 1
}

/**
 * Real StellarEventSourceV1 for `source`, backed by the live Soroban RPC.
 * ponytail: one non-cursor ledger-range `getEvents` call per ingestAgentIndexPage invocation —
 * cross-tick resumption already comes from the store's own persisted cursor column (an opaque
 * string this adapter never has to interpret), not the RPC's native events cursor. Interpreting
 * the raw response (truncation-safe scan bound, tip-arithmetic reachedTip) is `scanRpcEventsPage`
 * (indexer.js) — kept there, not here, so it's unit-testable without a real RPC/D1.
 */
async function buildEventSource(source, server, sdkMod) {
  const [oldestAvailableLedger, latest] = await Promise.all([
    retentionFloor(server),
    server.getLatestLedger(),
  ])
  const topics =
    source.kind === 'funding-router'
      ? [[symbolScVal('deployed').toXDR('base64'), '*', '*']]
      : [[symbolScVal('agent_authorized').toXDR('base64')]]
  return {
    providerId: 'soroban-rpc',
    endpointClass: 'live',
    oldestAvailableLedger,
    latestAvailableLedger: latest.sequence,
    async getEvents({ startLedger, endLedger, limit }) {
      // The public RPC caps a single getEvents range to a fixed LEDGER WINDOW (~2-3k+ ledgers,
      // see routerEvents.js header note, pinned via live probe) and returns a cursor even on a
      // complete 0-match page — so a single non-paginated call must never be trusted to cover a
      // whole stale window, and cursor-based loops are unbounded. Instead walk the requested
      // range in explicit 5000-ledger windows, each honored fully by the RPC (verified live).
      //
      // Boundedness is also a hard platform requirement: Cloudflare Workers caps subrequests per
      // invocation (~50), and every window is one subrequest. 8 windows/source keeps 5 sources
      // under the cap with room for the two health probes; later ticks resume via the store cursor.
      //
      // The RPC rejects startLedgers below its sliding retention floor ("startLedger must be
      // within the ledger range: <o> - <l>") once a persisted cursor has fallen behind the floor —
      // clamp forward to the reported floor, surfacing the skipped hole via
      // `retentionClampedFromLedger`.
      const WINDOW_LEDGERS = 5000
      const MAX_WINDOWS = 8
      const filters = [{ type: 'contract', contractIds: [source.address], topics }]
      const collected = []
      let latestLedger = null
      let retentionClampedFromLedger = null
      let from = startLedger
      const requestEnd = endLedger ?? latest.sequence
      let windows = 0
      let lastWindowEnd = null
      while (windows < MAX_WINDOWS) {
        windows += 1
        const to = Math.min(requestEnd, from + WINDOW_LEDGERS - 1)
        if (to < from) break
        let res
        try {
          res = await server.getEvents({
            startLedger: from,
            endLedger: to,
            filters,
            limit,
          })
        } catch (error) {
          const match = String(error?.message ?? '').match(
            /startLedger must be within the ledger range:\s*(\d+)\s*-\s*(\d+)/
          )
          if (!match) throw error
          const floor = Number(match[1])
          if (!Number.isSafeInteger(floor) || floor <= from) throw error
          if (retentionClampedFromLedger == null) retentionClampedFromLedger = floor
          from = floor
          continue
        }
        latestLedger = res.latestLedger ?? latestLedger
        collected.push(...(res.events || []))
        lastWindowEnd = to
        if (to >= requestEnd) break
        from = to + 1
      }
      // Honest scan bound: the furthest ledger a fully-requested window covered. Passing
      // `latestLedger: null` to scanRpcEventsPage makes it claim exactly this window (tip
      // arithmetic is deliberately not used — we did not necessarily reach the tip).
      const page = scanRpcEventsPage({
        events: collected,
        cursor: null,
        latestLedger,
        startLedger,
        endLedger: lastWindowEnd ?? startLedger,
      })
      return {
        events: page.events,
        cursor: null,
        scannedThroughLedger: page.scannedThroughLedger,
        latestLedger: page.latestLedger,
        ...(retentionClampedFromLedger != null ? { retentionClampedFromLedger } : {}),
      }
    },
    // Registry `authorize()` never pins a wasm — only funding-router sources skip this (the
    // manifest's own supportedAgentWasmHashes already proves their generation, see indexer.js).
    getAgentWasmHash:
      source.kind === 'registry'
        ? async (agentAddress) => {
            const entry = await server.getContractData(
              agentAddress,
              sdkMod.xdr.ScVal.scvLedgerKeyContractInstance(),
              sdkMod.rpc.Durability.Persistent
            )
            const exec = entry.val.contractData().val().instance().executable()
            if (exec.switch().name !== 'contractExecutableWasm') return null
            return exec.wasmHash().toString('hex')
          }
        : undefined,
  }
}

export default async function handler(req, res, { rateLimitImpl = durableRateLimit } = {}) {
  const url = new URL(req.url, 'http://local')
  const action = resolveAction(url)
  // Cache reads, not writes: mutation responses are never cacheable (skill caching).
  // GET reads set their own PUBLIC_GET_CACHE below; everything else is no-store so a
  // shared cache can neither serve nor poison a write acknowledgement.
  if (req.method !== 'GET') res.setHeader('Cache-Control', 'no-store')

  if (req.method === 'POST' && action === 'pool-snapshot') {
    const store = req.env?.VF_DB ? createPoolSnapshotStore(req.env.VF_DB) : null
    const out = await handlePoolSnapshot({
      body: req.body,
      secret: INGEST_SECRET(req),
      providedSecret: bearer(req),
      store,
      configuredNetworkId: configuredNetwork(req)?.networkId || null,
      knownPools: configuredPoolAddresses(req),
      knownVaults: configuredVaultAddresses(req),
    })
    return json(res, out.status, out.body)
  }

  // Cross-chain actions are durably limited before reporter authentication, RPC construction, or
  // any D1 business-store work. Unknown actions remain outside this policy and return 404 below.
  const crossPolicy = resolveAgentIndexCrossLimit({ method: req.method, action })
  if (crossPolicy && !(await rateLimitImpl(req, res, crossPolicy))) return

  if (req.method === 'GET' && action === 'pnl') {
    res.setHeader('Access-Control-Allow-Origin', '*')
    const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
    const network = configuredNetwork(req)
    const out = await handlePnlRead({
      networkId: url.searchParams.get('network') || '',
      configuredNetworkId: network?.networkId,
      owner: url.searchParams.get('owner') || '',
      vaultAddresses: configuredVaultAddresses(req),
      store,
    })
    if (out.status === 200) res.setHeader('Cache-Control', PUBLIC_GET_CACHE)
    return json(res, out.status, out.body)
  }

  if (req.method === 'POST' && action === 'pnl-sync') {
    const jwtPayload = await requireJwt(req, res, {
      max: 60,
      bucket: 'agent-index-pnl-sync',
    })
    if (!jwtPayload) return
    const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
    const network = configuredNetwork(req)
    const vaultAddresses = configuredVaultAddresses(req)
    const routerAddresses = configuredRouterAddresses(req)
    const rpcUrl = RPC_URL(req)
    let transactionReader = null
    let ownerResolver = null
    if (rpcUrl) {
      try {
        const sdkMod = await import('@stellar/stellar-sdk')
        const server = new sdkMod.rpc.Server(rpcUrl)
        transactionReader = ({ txHash }) => server.getTransaction(txHash)
        ownerResolver = createPnlOwnerResolver({ routerAddresses, server })
      } catch {
        transactionReader = null
      }
    }
    const out = await handlePnlSync({
      body: req.body,
      jwtPayload,
      configuredNetworkId: network?.networkId,
      vaultAddresses,
      store,
      transactionReader,
      ownerResolver,
    })
    return json(res, out.status, out.body)
  }

  if (req.method === 'GET' && action === 'receipt') {
    res.setHeader('Access-Control-Allow-Origin', '*')
    const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
    const out = await handleReceiptRead({
      networkId: url.searchParams.get('network') || '',
      configuredNetworkId: configuredNetwork(req)?.networkId,
      owner: url.searchParams.get('owner') || '',
      executionId: url.searchParams.get('execution') || '',
      allocationId: url.searchParams.get('allocation') || '',
      store,
    })
    if (out.status === 200) res.setHeader('Cache-Control', PUBLIC_GET_CACHE)
    return json(res, out.status, out.body)
  }

  if (req.method === 'GET' && action === 'base-child-evidence') {
    res.setHeader('Access-Control-Allow-Origin', '*')
    const network = configuredNetwork(req)
    if (!network) {
      return json(res, 503, { error: 'Agent-index dependency unavailable' })
    }
    const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
    const out = await handleBaseChildEvidenceRead({
      identity: {
        networkId: url.searchParams.get('network') || '',
        bindingId: url.searchParams.get('binding') || '',
        executionId: url.searchParams.get('execution') || '',
        allocationId: url.searchParams.get('allocation') || '',
        childId: url.searchParams.get('child') || '',
      },
      configuredNetworkId: network.networkId,
      store,
    })
    if (out.status === 200) res.setHeader('Cache-Control', PUBLIC_GET_CACHE)
    return json(res, out.status, out.body)
  }

  if (req.method === 'GET') {
    res.setHeader('Access-Control-Allow-Origin', '*') // public, read-only, on-chain-derived data
    // Plain reads carry no action param, so the top limiter-before-auth block misses
    // them: resolve the durable 'GET read' tier (publicRead 240/min) explicitly here,
    // still before any store/RPC work.
    const readPolicy = resolveAgentIndexCrossLimit({ method: 'GET', action: 'read' })
    if (readPolicy && !(await rateLimitImpl(req, res, readPolicy))) return
    const networkId = url.searchParams.get('network') || ''
    const owner = url.searchParams.get('owner') || ''
    const limitParam = url.searchParams.get('limit')
    const cursorParam = url.searchParams.get('cursor')
    const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
    let cursorCodec = null
    try {
      const cursorSecret = CURSOR_SECRET(req)
      if (cursorSecret) cursorCodec = createOwnerReadCursorCodec({ secret: cursorSecret })
    } catch {
      cursorCodec = null
    }
    const out = await handleRead({
      networkId,
      owner,
      store,
      limit: limitParam ?? undefined,
      cursor: cursorParam ?? undefined,
      cursorCodec,
    })
    if (out.status === 200) res.setHeader('Cache-Control', PUBLIC_GET_CACHE)
    return json(res, out.status, out.body)
  }

  if (req.method === 'POST' && action === 'receipt-challenge') {
    if (
      !rateLimit(req, res, {
        max: 20,
        windowMs: 60_000,
        bucket: 'agent-index-receipt-challenge',
      })
    )
      return
    const { store, authorityReader } = await receiptDependencies(req)
    const out = await handleReceiptChallenge({
      request: req.body,
      store,
      authorityReader,
    })
    return json(res, out.status, out.body)
  }

  if (req.method === 'POST' && action === 'receipt-write') {
    if (
      !rateLimit(req, res, {
        max: 120,
        windowMs: 60_000,
        bucket: 'agent-index-receipt-write',
      })
    )
      return
    const { store, authorityReader } = await receiptDependencies(req)
    const out = await handleReceiptWrite({
      body: req.body?.mutation,
      proof: req.body?.proof,
      store,
      authorityReader,
    })
    return json(res, out.status, out.body)
  }

  // S2-D9: recovery-request is authenticated with the SAME owner-signed challenge -> proof
  // exchange as receipt-write (receiptDependencies(req) below), NOT the reporter bearer secret
  // lease-acquire/lease-release use -- that secret must never be reachable from the browser.
  if (req.method === 'POST' && action === 'recovery-request') {
    if (!rateLimit(req, res, { max: 60, windowMs: 60_000, bucket: 'agent-index-recovery' })) return
    const { store, authorityReader } = await receiptDependencies(req)
    const out = await handleRecoveryRequest({
      request: req.body?.request,
      proof: req.body?.proof,
      store,
      authorityReader,
    })
    return json(res, out.status, out.body)
  }

  // Base recovery is a distinct browser proof action. It never falls through to the Stellar
  // receipt selector (where an absent receipt is allowed to pull once).
  if (req.method === 'POST' && action === 'base-recovery-request') {
    const { store, authorityReader } = await receiptDependencies(req)
    const out = await handleBaseRecoveryRequest({
      request: req.body?.request,
      proof: req.body?.proof,
      store,
      authorityReader,
    })
    return json(res, out.status, out.body)
  }

  // These actions are reporter-only server-to-server redemption of a browser claim. Authenticate
  // before constructing D1 so a wrong bearer cannot learn whether a child/lease exists.
  if (
    req.method === 'POST' &&
    ['base-recovery-claim', 'base-recovery-renew', 'base-recovery-release'].includes(action)
  ) {
    const gate = await reporterAuthenticationGate({
      secret: REPORTER_SECRET(req),
      providedSecret: bearer(req),
    })
    if (gate) return json(res, gate.status, gate.body)
    const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
    const args = {
      body: req.body,
      store,
      secret: REPORTER_SECRET(req),
      providedSecret: bearer(req),
    }
    const out =
      action === 'base-recovery-claim'
        ? await handleBaseRecoveryClaim(args)
        : action === 'base-recovery-renew'
          ? await handleBaseRecoveryRenew(args)
          : await handleBaseRecoveryRelease(args)
    return json(res, out.status, out.body)
  }

  if (req.method === 'POST' && action === 'lease-acquire') {
    const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
    const out = await handleRecoveryLeaseAcquire({
      lease: req.body,
      configuredNetworkId: configuredNetwork(req)?.networkId,
      store,
      secret: REPORTER_SECRET(req),
      providedSecret: bearer(req),
    })
    return json(res, out.status, out.body)
  }

  if (req.method === 'POST' && action === 'lease-release') {
    const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
    const out = await handleRecoveryLeaseRelease({
      lease: req.body,
      configuredNetworkId: configuredNetwork(req)?.networkId,
      store,
      secret: REPORTER_SECRET(req),
      providedSecret: bearer(req),
    })
    return json(res, out.status, out.body)
  }

  if (req.method === 'POST' && action === 'base-child-intent-batch') {
    const gate = await reporterAuthenticationGate({
      secret: REPORTER_SECRET(req),
      providedSecret: bearer(req),
    })
    if (gate) return json(res, gate.status, gate.body)
    const { store, network, authorityReader } = await baseChildDependencies(req)
    const out = await handleBaseChildIntentBatch({
      batch: req.body,
      configuredNetworkId: network?.networkId,
      store,
      secret: REPORTER_SECRET(req),
      providedSecret: bearer(req),
      authorityReader,
      poolTargets: POOL_TARGETS,
      scopeRequirements: SCOPE_REQUIREMENTS(req),
      maxBatchSize: configuredBaseChildBatchMax(req),
    })
    return json(res, out.status, out.body)
  }

  if (req.method === 'POST' && action === 'base-child-evidence') {
    const gate = await reporterAuthenticationGate({
      secret: REPORTER_SECRET(req),
      providedSecret: bearer(req),
    })
    if (gate) return json(res, gate.status, gate.body)
    const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
    const out = await handleBaseChildEvidenceWrite({
      request: req.body,
      configuredNetworkId: configuredNetwork(req)?.networkId,
      store,
      secret: REPORTER_SECRET(req),
      providedSecret: bearer(req),
    })
    return json(res, out.status, out.body)
  }

  if (req.method === 'POST' && action === 'base-child-ready') {
    const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
    const out = await handleReporterReadiness({
      store,
      secret: REPORTER_SECRET(req),
      providedSecret: bearer(req),
    })
    return json(res, out.status, out.body)
  }

  if (req.method === 'POST' && action === 'ingest') {
    if (!rateLimit(req, res, { max: 6, windowMs: 60_000, bucket: 'agent-index-ingest' })) return
    const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
    const sdkMod = await import('@stellar/stellar-sdk')
    const server = new sdkMod.rpc.Server(RPC_URL(req))
    const out = await handleIngest({
      secret: INGEST_SECRET(req),
      providedSecret: bearer(req),
      store,
      eventSourceFor: (source) => buildEventSource(source, server, sdkMod),
      finalizedLedgerFor: async (_source, eventSource) =>
        Math.max(1, eventSource.latestAvailableLedger - AGENT_INDEX_FINALITY_LEDGERS),
    })
    if (out.status === 200 && store) {
      const network = configuredNetwork(req)
      const vaults = configuredVaultAddresses(req)
      if (network && vaults.length > 0) {
        const settledVaults = await Promise.allSettled(
          vaults.map(async (vaultAddress) => {
            const eventSource = await buildVaultEventSource(vaultAddress, server)
            const finalizedLedger = Math.max(
              1,
              eventSource.latestAvailableLedger - AGENT_INDEX_FINALITY_LEDGERS
            )
            return ingestVaultPositionEventsPage({
              networkId: network.networkId,
              vaultAddress,
              store,
              eventSource,
              finalizedLedger,
            })
          })
        )
        out.body.vaultResults = settledVaults.map((r, i) =>
          r.status === 'fulfilled'
            ? { vaultAddress: vaults[i], ok: true, ...r.value }
            : { vaultAddress: vaults[i], ok: false, error: 'VAULT_PNL_SOURCE_UNAVAILABLE' }
        )
      }
    }
    return json(res, out.status, out.body)
  }

  if (req.method === 'POST' && action === 'associate') {
    const store = req.env?.VF_DB ? createAgentIndexStore(req.env.VF_DB) : null
    const sdkMod = await import('@stellar/stellar-sdk')
    const server = new sdkMod.rpc.Server(RPC_URL(req))
    const out = await handleAssociationReport({
      secret: REPORTER_SECRET(req),
      providedSecret: bearer(req),
      idempotencyKey: req.headers?.['idempotency-key'] || '',
      store,
      report: req.body,
      scopeReader: ({ bridgeAgent }) =>
        readContract({ contract: bridgeAgent, method: 'scope_of', server }),
      poolTargets: POOL_TARGETS,
      scopeRequirements: SCOPE_REQUIREMENTS(req),
    })
    return json(res, out.status, out.body)
  }

  return json(res, 404, { error: 'Not found' })
}
