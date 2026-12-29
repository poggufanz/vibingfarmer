// backgroundAgent.worker.js
// Runs in a separate thread. Polls on intervals, posts findings to the main thread.
// Does NOT execute transactions — it detects + notifies; main thread handles execution. No
// transaction executor is ever imported here, by design (Pocket Crew "My money" Task 8: risk
// watch is observe-only, never auto-executing — see product truth: no legacy rule may
// autonomously move production funds). Pure fetch (DeFiLlama + the /api/search proxy) — no chain
// SDK in the worker. On-chain position reconciliation lives on the main thread (Stellar
// reconcilePositionsFromChain).

import { typedNewsFromSearchData } from '../strategy/newsSignal.js'
import { classifyRiskAlert } from '../strategy/riskAlertClassifier.js'

const INTERVALS = {
  facts: 10 * 60 * 1000, // 10 min — canonical protocol facts for the owner's real positions
  risk: 15 * 60 * 1000, // 15 min — security news scan
}

let config = null // { userAddress, activeVaults, supportedProtocols, thresholds }
let timers = []

self.onmessage = (e) => {
  const { type, payload } = e.data
  switch (type) {
    case 'INIT':
      config = payload
      startMonitoring()
      break
    case 'STOP':
      stopMonitoring()
      break
    case 'UPDATE_CONFIG': {
      const next = { ...(config || {}), ...(payload || {}) }
      if (
        payload &&
        Object.prototype.hasOwnProperty.call(payload, 'riskClassifierProvider') &&
        payload.riskClassifierProvider == null
      ) {
        delete next.riskClassifierProvider
      }
      config = next
      break
    }
  }
}

function startMonitoring() {
  stopMonitoring()
  // Run each monitor immediately, then on interval. Each is independent — one crash never stops others.
  runFactsCheck()
  timers.push(setInterval(runFactsCheck, INTERVALS.facts))
  runRiskCheck()
  timers.push(setInterval(runRiskCheck, INTERVALS.risk))
}

function stopMonitoring() {
  timers.forEach(clearInterval)
  timers = []
}

// Position reconciliation is NOT a worker monitor — the main thread reads vault shares from
// Soroban (reconcilePositionsFromChain) on mount, on each sync tick, and after withdraws.

// Fix 4 (review loop 1): canonical protocol -> DeFiLlama pool identity for THIS app's one real
// yield venue. Mirrors the mapping vaultFactsLive.js's own LLAMA_SLUG already defines
// ('blend-usdc' -> 'blend', see that file's header comment) — duplicated here rather than
// imported because this fix loop's authorized file list does not include
// vaultFactsLive.js/vaultFacts.js/api/vf/vault-facts.js (and the API handler is server-only —
// unimportable into a client worker bundle regardless). Every OTHER protocol slug a stale
// position might still carry (legacy Aave/Morpho/Pendle/Fluid, or a Base custody-proxy slug) has
// NO confirmed real-world pool behind it in this app any more (see config.js's VAULT_CATALOG and
// vaultFactsSnapshot.js's own header: "no Stellar catalog entry keys into them any more") —
// matching one by project name alone across every DeFiLlama chain and asset would misattribute a
// stranger's real-world APY to a position that was never actually there. Only the one confirmed
// real venue is ever looked up; everything else honestly reports 'unavailable'.
const REAL_YIELD_VENUE = {
  protocol: 'blend-usdc',
  project: 'blend',
  chain: 'Stellar',
  symbolIncludes: 'USDC',
}

function findRealPool(pools, protocol) {
  if (protocol !== REAL_YIELD_VENUE.protocol) return null
  return (
    (pools || []).find(
      (p) =>
        String(p.project).toLowerCase() === REAL_YIELD_VENUE.project &&
        String(p.chain) === REAL_YIELD_VENUE.chain &&
        String(p.symbol ?? '')
          .toUpperCase()
          .includes(REAL_YIELD_VENUE.symbolIncludes)
    ) ?? null
  )
}

// ─── Monitor: canonical protocol facts (DeFiLlama) ─────────────────────────────
// Pocket Crew "My money" Task 8: this used to match `vault.protocol` against Ethereum-mainnet
// DeFiLlama pools (`chain === 'Ethereum'`) and, on a miss — which is EVERY real position, since
// this product has no live Ethereum venue (Stellar Autofarm -> Blend is the only real yield
// venue; Base pools are honest 1:1 custody proxies, never a yield source — see custody.js's
// header) — fell back to a HARDCODED per-protocol drawdown map (`{'aave-v3': -1.2, ...}`) to
// manufacture a DRAWDOWN_ALERT out of thin air, and proposed rebalancing into unaudited strangers'
// pools from that same unfiltered map. A missing fact reads 'unavailable', never a synthetic
// number — this monitor looks up the real protocol's own DeFiLlama pool identity (project + chain
// + asset symbol, see REAL_YIELD_VENUE above — a project-name match alone is not enough:
// DeFiLlama's 'blend' project spans multiple pools/assets, and other protocol names like
// 'aave-v3' span many unrelated chains) and reports whatever it verifiably finds, or honestly
// nothing.
async function runFactsCheck() {
  if (!config) return
  const vaults = config.activeVaults ?? []
  // Fix 5 (minor, review loop 2): findRealPool short-circuits to null at :53 for any protocol
  // that isn't the one real yield venue, before it ever looks at `pools` — so when no active
  // vault carries that protocol, fetching the whole response would only be discarded. Skip it.
  const needsFetch = vaults.some((v) => v.protocol === REAL_YIELD_VENUE.protocol)
  try {
    let data = []
    if (needsFetch) {
      const res = await fetch('https://yields.llama.fi/pools')
      ;({ data } = await res.json())
    }
    for (const vault of vaults) {
      const pool = findRealPool(data, vault.protocol)
      self.postMessage({
        type: 'RISK_FACT',
        payload: {
          vaultName: vault.name,
          vaultAddress: vault.address,
          protocol: vault.protocol,
          state: pool ? 'known' : 'unavailable',
          apy: pool ? pool.apy : null,
          tvlUsd: pool ? pool.tvlUsd : null,
          source: 'defillama',
          checkedAt: Date.now(),
        },
      })
    }
  } catch (err) {
    self.postMessage({ type: 'MONITOR_ERROR', payload: { monitor: 'facts', error: err.message } })
  }
}

// Monitor 3 (Reward Harvest) removed in v2 — the plain ERC-4626 MockVault has no on-chain
// rewards to harvest. Yield accrues as share-price appreciation, realized on withdraw.

// ─── Monitor 4: Risk Watcher (Tavily security news) ───────────────────────────
async function runRiskCheck() {
  if (config?.thresholds?.riskMonitoring === false) return
  const vaults = config.activeVaults ?? []
  const queries = [
    ...new Set(vaults.map((vault) => `${vault.protocol} exploit hack vulnerability depeg 2026`)),
  ]
  const settled = await Promise.allSettled(
    queries.map(async (query) => {
      // Server-side proxy — Tavily key stays on the server (see api/search.js).
      const res = await fetch('/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query,
          search_depth: 'basic',
          max_results: 3,
          include_answer: true,
        }),
      })
      if (res?.ok === false) throw new Error(`search failed with status ${res.status}`)
      return await res.json()
    })
  )
  const scans = new Map()
  for (let index = 0; index < settled.length; index += 1) {
    const result = settled[index]
    if (result.status === 'fulfilled') {
      scans.set(queries[index], result.value)
    } else {
      self.postMessage({
        type: 'MONITOR_ERROR',
        payload: { monitor: 'risk', error: result.reason?.message || String(result.reason) },
      })
    }
  }
  for (const vault of vaults) {
    const query = `${vault.protocol} exploit hack vulnerability depeg 2026`
    // A failed search must never be emitted as a safe ("no findings") scan result.
    if (!scans.has(query)) continue
    const data = scans.get(query) || {}
    // Convert raw web output into the typed boundary record for keyword veto/display,
    // while the isolated classifier reads the raw sentence only as untrusted user data.
    // Raw prose never travels in the posted payload, UI events, logs, or storage.
    const now = Date.now()
    const news = typedNewsFromSearchData(data, { now, source: 'tavily' })
    const classification = await classifyRiskAlert({
      input: data,
      protocol: vault.protocol,
      provider: config?.riskClassifierProvider,
      fetchImpl: fetch,
    })
    self.postMessage({
      type: 'RISK_SCAN_RESULT',
      payload: {
        vaultName: vault.name,
        vaultAddress: vault.address,
        protocol: vault.protocol,
        news,
        classification,
        scanStatus: classification === 'unknown' ? 'unavailable' : 'available',
        source: 'tavily',
        checkedAt: now,
        timestamp: now,
      },
    })
  }
}
