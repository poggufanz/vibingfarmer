// agentController.js
// Main-thread controller. Spawns the background monitor worker, routes its messages, and
// asks Venice AI to classify risk. Roadmap v2: the v2 MockVault is plain ERC-4626 with no
// on-chain harvest, and withdraw is a direct user-signed tx (the user owns the shares) —
// there is no relayer harvest/withdraw path anymore.

import { ownerWithdraw, sweepAgents } from '../stellar/exit.js'
import { SOROBAN_EXIT_ROUTER_ADDRESS } from '../stellar/config.js'
import {
  newsSourcesForDisplay,
  sanitizeNewsSignals,
  sanitizeTurbulence,
} from '../strategy/newsSignal.js'
import { normalizeRiskAlertSeverity } from '../strategy/riskAlertClassifier.js'
import { assertActiveAccountBoundary, assertActiveOwner } from '../stellar/activeAccount.js'
import { getActiveAccount } from '../stellar/walletKit.js'

let worker = null
let currentConfig = null
const listeners = new Set()

export function startBackgroundAgent(config) {
  if (worker) stopBackgroundAgent()
  currentConfig = config
  worker = new Worker(new URL('./backgroundAgent.worker.js', import.meta.url), { type: 'module' })
  worker.onmessage = handleWorkerMessage
  worker.postMessage({ type: 'INIT', payload: config })
}

export function stopBackgroundAgent() {
  if (worker) {
    worker.postMessage({ type: 'STOP' })
    worker.terminate()
    worker = null
  }
}

export function updateAgentConfig(patch) {
  if (!worker) return
  currentConfig = { ...currentConfig, ...patch }
  worker.postMessage({ type: 'UPDATE_CONFIG', payload: patch })
}

export function onAgentEvent(callback) {
  listeners.add(callback)
  return () => listeners.delete(callback)
}

function emit(event) {
  listeners.forEach((cb) => cb(event))
}

async function handleWorkerMessage(e) {
  const { type, payload } = e.data
  switch (type) {
    case 'POSITION_UPDATE':
      emit({ kind: 'position', ...payload })
      break
    case 'APY_DRIFT':
      emit({ kind: 'apy_drift', ...payload })
      break
    case 'REBALANCE_OPPORTUNITY':
      emit({ kind: 'rebalance_proposal', ...payload }) // propose only — never auto-execute
      break
    case 'MARKET_SIGNAL':
      emit({ kind: 'market_signal', ...payload })
      break
    case 'DRAWDOWN_ALERT':
      emit({
        kind: 'risk_alert',
        severity: 'high',
        reason: 'drawdown_exceeded',
        vaultName: payload.vaultName,
        vaultAddress: payload.vaultAddress,
        protocol: payload.protocol,
        searchAnswer: `Drawdown of ${payload.protocol} (${payload.drawdown}%) exceeds your configured limit of ${payload.maxDrawdown}%!`,
        timestamp: payload.timestamp,
      })
      break
    case 'RISK_FACT':
      emit({ kind: 'risk_fact', ...payload })
      break
    case 'RISK_SCAN_RESULT': {
      const news = payload.news && typeof payload.news === 'object' ? payload.news : null
      const severity = normalizeRiskAlertSeverity(payload.classification)
      if (severity === 'high' || severity === 'medium') {
        const urls = newsSourcesForDisplay(news)
        const allowedRisk = new Set([
          'none',
          'exploit',
          'depeg',
          'governance',
          'volatility',
          'market',
          'unknown',
        ])
        const allowedSeverity = new Set(['none', 'low', 'medium', 'high', 'unknown'])
        const safeNews = news
          ? {
              schema: 'vf.news/1',
              status: news.status === 'known' ? 'known' : 'unknown',
              source: typeof news.source === 'string' ? news.source.slice(0, 40) : 'tavily',
              fetchedAt:
                typeof news.fetchedAt === 'string'
                  ? news.fetchedAt
                  : new Date(payload.checkedAt || Date.now()).toISOString(),
              riskType: allowedRisk.has(news.riskType) ? news.riskType : 'unknown',
              severity: allowedSeverity.has(news.severity) ? news.severity : 'unknown',
              turbulence: sanitizeTurbulence(news.turbulence),
              signals: sanitizeNewsSignals(news.signals).slice(0, 8),
              sourceCount: Number.isSafeInteger(news.sourceCount) ? news.sourceCount : urls.length,
              sources: urls,
            }
          : null
        emit({
          kind: 'risk_alert',
          severity,
          vaultName: payload.vaultName,
          vaultAddress: payload.vaultAddress,
          protocol: payload.protocol,
          source: payload.source,
          checkedAt: payload.checkedAt,
          timestamp: payload.timestamp,
          news: safeNews,
          sources: urls.map((url) => ({ url })),
        })
      } else if (severity === 'unknown') {
        emit({
          kind: 'risk_scan_unavailable',
          severity: 'unknown',
          scanStatus: 'unavailable',
          vaultName: payload.vaultName,
          vaultAddress: payload.vaultAddress,
          protocol: payload.protocol,
          source: payload.source,
          checkedAt: payload.checkedAt,
          timestamp: payload.timestamp,
        })
      }
      break
    }
    case 'MONITOR_ERROR':
      console.warn('[Agent]', payload.monitor, payload.error)
      break
  }
}

// Stellar exit: owner_withdraw(to) on the agent custom account redeems the agent's full vault
// position + sweeps the asset back to the owner (Phase 1). It is by-agent, not by-vault+amount —
// the `vaultAddress`/`amount` args are kept for caller compatibility but unused on this path.
// `agentAddress` is REQUIRED and must be the run's own agent (scopes[].agent). It used to default
// to SOROBAN_DEMO_AGENT, which is owned by vf-deployer and holds none of the user's funds: every
// withdraw invoked a stranger's account, failed on-chain, and still reported success.

/** Manual exit from the dashboard. Returns { txHash, status, channel }.
 * `activeAccount` (VFW1's ActiveAccountV1 record) picks the owner-authorization model —
 * classic G envelope vs. passkey C auth entry (see stellar/exit.js / ownerAuthorization.js).
 * Defaults to a classic G owner, so every existing caller is unaffected. */
export async function withdrawFromVault(
  vaultAddress,
  amount,
  userAddress,
  agentAddress,
  { activeAccount, getCurrentActiveAccount = getActiveAccount, getRelayerAddress, kit, signal } = {}
) {
  if (!agentAddress) throw new Error('withdrawFromVault requires the run’s agentAddress.')
  assertActiveOwner({ owner: userAddress, activeAccount })
  const check = () =>
    assertActiveAccountBoundary({
      captured: activeAccount,
      getCurrent: getCurrentActiveAccount,
      signal,
      requireV1: true,
    })
  check()
  const { hash, status, channel } = await ownerWithdraw({
    owner: userAddress,
    agentAddress,
    to: userAddress,
    activeAccount,
    getCurrentActiveAccount,
    getRelayerAddress,
    kit,
    signal,
  })
  check()
  return { txHash: hash, status, ...(channel ? { channel } : {}) }
}

/**
 * Sweep a whole displayed position back to the user — ONE wallet signature, like the deposit side.
 *
 * A position is the SUM of every agent's shares while `owner_withdraw` sweeps ONE agent whole, and
 * Soroban allows a single host-function invocation per transaction. That used to make a withdraw N
 * user-signed transactions and N popups — the entry side takes one signature, the exit side charged
 * one per agent. `exit_router.sweep` is the missing single invocation: it calls owner_withdraw per
 * agent under the owner's ONE authorization (see stellar/exit.js for why one signature covers the
 * whole tree). Without the router configured this falls back to the old per-agent loop.
 *
 * One agent failing does not abort the rest — a revoked or empty agent must not strand the others'
 * funds. The per-agent outcome is returned so the caller can report partial success honestly
 * instead of showing a withdraw that half-happened as done.
 *
 * @param {string} vaultAddress
 * @param {string} userAddress
 * @param {string[]} agentAddresses
 * @param {(p: {index: number, total: number, agentAddress: string}) => void} [onProgress]
 *        Only fires on the per-agent fallback — the sweep is a single step with nothing to count.
 * @param {{activeAccount?:object, getRelayerAddress?:Function, kit?:object}} [ownerAuth]
 *        Owner-authorization model — classic G envelope vs. passkey C auth entry. Defaults to a
 *        classic G owner, so every existing caller is unaffected.
 * @returns {Promise<Array<{agentAddress: string, ok: boolean, txHash?: string, channel?: 'relay'|'direct',
 *   error?: string|{message:string, code?:string, submission?:string}}>>} On the sweep path,
 *   `error` is whatever exit.js's `sweepAgents` reported for that agent — an
 *   OwnerActionSubmissionError-shaped object (Fix 1, fix loop 1) when the chain call itself threw,
 *   so money/ownerActions.js's ownerActionOutcome can still tell a post-sign relay loss apart from
 *   a genuine confirmed failure. The per-agent fallback below mirrors this shape too (Fix 3, fix
 *   loop 2); only the "nothing to sweep" default on the sweep path is a plain string.
 */
export async function withdrawAllFromVault(
  vaultAddress,
  userAddress,
  agentAddresses,
  onProgress,
  { activeAccount, getCurrentActiveAccount = getActiveAccount, getRelayerAddress, kit, signal } = {}
) {
  if (!agentAddresses?.length)
    throw new Error('withdrawAllFromVault requires at least one agentAddress.')
  assertActiveOwner({ owner: userAddress, activeAccount })
  const check = () =>
    assertActiveAccountBoundary({
      captured: activeAccount,
      getCurrent: getCurrentActiveAccount,
      signal,
      requireV1: true,
    })
  check()

  if (SOROBAN_EXIT_ROUTER_ADDRESS) {
    const { swept, txHashes, channels, errors } = await sweepAgents({
      owner: userAddress,
      agentAddresses,
      to: userAddress,
      activeAccount,
      getCurrentActiveAccount,
      getRelayerAddress,
      kit,
      signal,
    })
    check()
    // `swept[i]` is what agent i actually gave up: 0 means it refused or held nothing. A sweep tx
    // succeeding says only that SOME agent in it paid out, so mapping every agent to ok here would
    // resurrect the exact bug this reports around — a partial sweep shown as done.
    return agentAddresses.map((agentAddress, i) => {
      const amount = swept[i] ?? 0n
      return amount > 0n
        ? {
            agentAddress,
            ok: true,
            txHash: txHashes[i],
            ...(channels?.[i] ? { channel: channels[i] } : {}),
          }
        : {
            agentAddress,
            ok: false,
            // The chain's own words when its batch failed — "the RPC dropped the tx" is worth a
            // retry and "the agent is empty" is not, and a 0 alone cannot tell them apart.
            error: errors[i] || 'The agent had nothing to sweep, or refused the exit.',
          }
    })
  }

  const results = []
  for (let index = 0; index < agentAddresses.length; index++) {
    const agentAddress = agentAddresses[index]
    check()
    onProgress?.({ index, total: agentAddresses.length, agentAddress })
    try {
      const { txHash, channel } = await withdrawFromVault(
        vaultAddress,
        null,
        userAddress,
        agentAddress,
        {
          activeAccount,
          getCurrentActiveAccount,
          getRelayerAddress,
          kit,
          signal,
        }
      )
      check()
      results.push({ agentAddress, ok: true, txHash, ...(channel ? { channel } : {}) })
    } catch (err) {
      if (err?.code === 'ACTIVE_ACCOUNT_CHANGED') throw err
      // Fix 3 (fix loop 2): same structured passthrough as the sweep-router path above (Fix 1, fix
      // loop 1) — this fallback loop is dormant on the shipped config but is a live UI mode
      // (WithdrawModal.jsx quotes N signatures for it), and a channel-level error here deserves the
      // same code/submission fidelity so ownerActionOutcome can tell it apart from a confirmed
      // failure.
      results.push({
        agentAddress,
        ok: false,
        error: {
          message: err?.message || String(err),
          code: err?.code,
          submission: err?.submission,
        },
      })
    }
  }
  return results
}
