// Agent kill switch on Stellar. The owner calls revoke() ON THE AGENT ACCOUNT — the contract
// whose __check_auth actually enforces the scope — flipping scope.revoked and clearing the
// vault allowance on-chain. The UI subscribes to live agent_revoked events to confirm
// (AgentAccount emits the same topic/shape the Registry's metadata mirror uses).
import { buildInvokeTx, rpcServer } from './client.js'
import { assertActiveAccountBoundary, assertActiveOwner } from './activeAccount.js'
import { getActiveAccount, signReviewedTransaction } from './walletKit.js'
import { signTxXdr } from './walletKit.js'
import { pollEvents } from './events.js'
import { symbolScVal } from './scval.js'
import { getRelayerAddress } from './relay.js'
import {
  resolveOwnerTxModel,
  submitOwnerAuthorizedTx,
  signOwnerAuthEntry,
} from './ownerAuthorization.js'

// agent_revoked now fires from each per-run AgentAccount contract (not the Registry), so we
// poll by TOPIC across all contracts — the agents' fresh addresses are never in the indexer's
// WATCHED contract list.
const AGENT_REVOKED_TOPIC = symbolScVal('agent_revoked').toXDR('base64')

/**
 * Revoke an agent — owner-authorized AgentAccount.revoke() on the agent contract itself, routed
 * through OwnerAuthorizationV1. A classic G owner signs the envelope and submits DIRECTLY (never
 * via the gasless relay) so the kill switch still works when the relayer is down — that
 * independence is what backs the "user can revoke any time" guarantee. A passkey C owner can
 * never source that envelope at all, so it signs a Soroban auth entry on a relayer-sourced tx and
 * submits relay-only (see ownerAuthorization.js). `activeAccount` defaults to a classic G owner,
 * so every existing caller is unaffected.
 * @param {{ owner: string, agent: string, activeAccount?:{kind:'G'|'C', address:string},
 *          getRelayerAddress?:Function, kit?:object, server?:object }} p
 * @returns {Promise<{ hash: string, status: string }>}
 */
export async function revokeAgentOnChain({
  owner,
  agent,
  activeAccount = { kind: 'G', address: owner },
  getRelayerAddress: getRelayer = getRelayerAddress,
  kit,
  server,
  getCurrentActiveAccount = getActiveAccount,
  signal,
}) {
  assertActiveOwner({ owner, activeAccount })
  const check = () =>
    assertActiveAccountBoundary({
      captured: activeAccount,
      getCurrent: getCurrentActiveAccount,
      signal,
    })
  check()
  const model = await resolveOwnerTxModel({
    owner,
    activeAccount,
    getRelayerAddress: getRelayer,
    getCurrentActiveAccount,
    signal,
  })
  check()
  const built = await buildInvokeTx({
    source: model.source,
    contract: agent,
    method: 'revoke',
    args: [],
    server,
  })
  check()
  const result = await submitOwnerAuthorizedTx({
    model,
    build: async () => built,
    sign:
      model.kind === 'G'
        ? async () =>
            activeAccount?.version === 1
              ? signReviewedTransaction({
                  xdr: built.xdr,
                  activeAccount,
                  reviewedTxHash: built.tx.hash().toString('hex'),
                  getCurrentActiveAccount,
                  signal,
                })
              : signTxXdr(built.xdr)
        : async () =>
            signOwnerAuthEntry({
              tx: built.tx,
              contractId: model.contractId,
              server,
              kit,
              activeAccount,
              getCurrentActiveAccount,
              signal,
            }),
    server,
    label: 'revoke',
    classicSubmission: 'direct',
    activeAccount,
    getCurrentActiveAccount,
    signal,
  })
  check()
  return { hash: result.hash, status: result.status }
}

/**
 * From a batch of decoded events, the agents revoked by `owner` (case-insensitive match on the
 * AgentRevoked.owner field). Pure — the testable core of the subscription.
 * @param {Array<{type:string, data?:{owner?:string, agent?:string}}>} events
 * @param {string} owner
 * @returns {string[]} revoked agent addresses owned by `owner`
 */
export function revokedAgentsForOwner(events, owner) {
  const o = String(owner).toLowerCase()
  return events
    .filter((e) => e.type === 'agent_revoked' && String(e.data?.owner).toLowerCase() === o)
    .map((e) => e.data.agent)
}

/**
 * Subscribe to live agent_revoked events for `owner`, firing `cb(agent)` per revocation (whether
 * triggered from this UI or elsewhere). Reuses the events.js indexer (already decode/dedup tested);
 * this layer owns only the poll loop + owner filter + teardown.
 * @param {string} owner connected wallet address to filter revocations by
 * @param {(agent: string) => void} cb
 * @param {{ server?: object, intervalMs?: number, startLedger?: number, poll?: typeof pollEvents }} [opts]
 *   `poll` is an injectable seam for tests; production uses the real pollEvents.
 * @returns {() => void} unsubscribe — stops the loop
 */
export function subscribeAgentRevoked(
  owner,
  cb,
  { server, intervalMs = 4000, startLedger, poll = pollEvents } = {}
) {
  let stopped = false
  let seen = new Set()
  ;(async () => {
    const s = server || (await rpcServer())
    // Start from "now" so we don't replay historical revocations on mount.
    let from = startLedger || (await s.getLatestLedger()).sequence
    let cursor = null
    while (!stopped) {
      try {
        const out = await poll({
          server: s,
          ...(cursor ? { cursor } : { startLedger: from }),
          seen,
          topics: [[AGENT_REVOKED_TOPIC]],
        })
        seen = out.seen || seen
        if (stopped) break
        for (const agent of revokedAgentsForOwner(out.events || [], owner)) cb(agent)
        if (out.complete === false) {
          // The scan stopped before the tip. Keep the unread continuation cursor and never
          // advance `from` to latestLedger+1, or unread revocations between them would be lost.
          if (out.cursor) cursor = out.cursor
        } else {
          cursor = null
          if (out.latestLedger) from = out.latestLedger + 1 // next window starts after this one
        }
      } catch {
        // transient RPC failure — keep polling, the next window catches up.
      }
      if (stopped) break
      await new Promise((r) => setTimeout(r, intervalMs))
    }
  })()
  return () => {
    stopped = true
  }
}
