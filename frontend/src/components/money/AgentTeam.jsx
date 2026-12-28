// frontend/src/components/money/AgentTeam.jsx
// My Money Task 11 (Pocket Crew redesign, Wave 5). "Your agent team" is the compact current-crew
// summary, capped to the product's three presentation personas. Agent accounts accumulate across
// runs, so funded and recoverable accounts rank before active, in-flight, and historical accounts.
// The full history remains available in TechnicalMoneyDetails and still feeds the account-wide
// recovery planner; this summary never deletes or mutates discovery evidence.
//
// Consumes the SAME raw per-agent rows PositionList.jsx does (readOwnerMoney.js:317-327 --
// {address, scope, vaultShares, idleToken, amount, executionStatus, custody, custodyBreakdown,
// problems}), plus `problemAgents` -- the address list buildMyMoneyModel already computed via its
// own confirmed-problem predicate (myMoneyModel.js:44-48,70-80,195-208: a CONFIRMED marker
// (scope-revoked/scope-expired/base-execution-failed) AND a known-positive amount). This component
// deliberately does NOT re-derive that predicate itself -- re-implementing the same rule a second
// time here would risk drifting from the one the model already computed and tested.
//
// Cap: My Money Task 13 Part B item 6. readOwnerMoney.js's readOneAgentMoney (:317-327) emits no
// cap field -- but ownerDiscovery.js's `addCandidate` (Task 13's own commit) now carries `cap`
// (sourced from RouterDeployedEvent, the only place that ever has one -- decodeDeployedEvent,
// routerEvents.js:35-42) onto the `discovery` prop's own agent rows, serialized as a string. This
// component reads it from THERE (matching `discovery` by address, the same merge WithdrawDialog.jsx
// already does for scopeReadStatus/revoked/expiry), never from `agents` (moneyRead.agents), which
// still has no cap field at all. Do NOT reach for `PermissionDecisionV1.reviewedAgentInits[].cap`
// (Strategy's ProtectStage source) instead -- it's a pre-execution, run-scoped artifact keyed by
// `allocationId` with no persisted link to a deployed agent address; the on-chain
// RouterDeployedEvent above is. `discovery` is optional here (loads async, same as everywhere else
// in this component) -- an agent whose deploy event was never seen, or whose discovery hasn't
// resolved yet, honestly renders "Unavailable", never a coerced zero or a fabricated number.
import { useState } from 'react'
import { AgentPersonaAvatar } from '../pocket/AgentPersonaAvatar.jsx'
import { NetworkBadge } from '../pocket/NetworkIdentity.jsx'
import { Dialog } from '../pocket/Primitives.jsx'
import { planFullExit } from '../../money/ownerActions.js'
import { SOROBAN_DECIMALS } from '../../stellar/config.js'
import { formatUtcSeconds } from './formatUtc.js'
import { formatCoreAmount, toAgentIdentityView } from '../../core/coreRouteAdapters.js'
import { CREW_PERSONAS, presentationPersonaForAddress } from '../../crew/personas.js'

// Same explorer convention StrategyReceipt.jsx already uses for a Stellar account
// (StrategyReceipt.jsx:97-99) -- re-declared locally per that file's own sibling-surface rationale
// (not a shared module either surface is allowed to reach into).
function explorerAccountUrl(address) {
  return `https://stellar.expert/explorer/testnet/account/${address}`
}

// Same truncation PositionList.jsx already renders for its own rows (first6…last4) -- the FULL
// 56-char address used to be the row's visible link text, which made raw technical identity the
// loudest thing on the row (2026-08-02 polish, audit item #4). The address stays whole in the
// link's accessible name and is one click away on the explorer page itself.
function shortAddress(address) {
  return typeof address === 'string' && address.length > 12
    ? `${address.slice(0, 6)}…${address.slice(-4)}`
    : address
}

function isKnownPositive(amount) {
  if (amount == null) return false
  try {
    return BigInt(amount.units) > 0n
  } catch {
    return false
  }
}

function isCurrentScope(agent, presentationNow) {
  if (agent.scope?.state !== 'known' || agent.scope.value?.revoked) return false
  const expiry = Number(agent.scope.value?.expiry ?? 0)
  if (!Number.isFinite(expiry) || expiry <= 0) return true
  const nowSec = Number.isFinite(presentationNow) ? Math.floor(presentationNow / 1000) : 0
  return expiry > nowSec
}

function createdLedgerFor(address, discovery) {
  const ledger = Number(
    (discovery?.agents ?? []).find((row) => row.address === address)?.createdLedger
  )
  return Number.isSafeInteger(ledger) && ledger >= 0 ? ledger : -1
}

/**
 * Keep the home summary to the three fixed crew identities. Historical account evidence is not
 * deleted: the full array still flows to TechnicalMoneyDetails and the full-exit planner.
 */
export function selectAgentTeamAgents({
  agents = [],
  problemAgents = [],
  discovery = null,
  presentationNow = 0,
} = {}) {
  if (agents.length <= CREW_PERSONAS.length) return agents

  const problems = new Set(problemAgents)
  return agents
    .map((agent, originalIndex) => ({
      agent,
      originalIndex,
      recovery: problems.has(agent.address) ? 1 : 0,
      funded: isKnownPositive(agent.amount) ? 1 : 0,
      current: isCurrentScope(agent, presentationNow) ? 1 : 0,
      inFlight: agent.executionStatus === 'queued' || agent.executionStatus === 'executing' ? 1 : 0,
      createdLedger: createdLedgerFor(agent.address, discovery),
    }))
    .sort(
      (left, right) =>
        right.recovery - left.recovery ||
        right.funded - left.funded ||
        right.current - left.current ||
        right.inFlight - left.inFlight ||
        right.createdLedger - left.createdLedger ||
        String(left.agent.address).localeCompare(String(right.agent.address)) ||
        left.originalIndex - right.originalIndex
    )
    .slice(0, CREW_PERSONAS.length)
    .map(({ agent }) => agent)
}

// Fix loop 1, I1: names for custody.js's own fixed location enum (custody.js:7-14), used to
// describe each individually-known leg of a split agent below.
function locationName(location) {
  if (location === 'stellar-vault') return 'vault'
  if (location === 'agent') return 'agent balance'
  if (location === 'base-proxy') return 'Base'
  if (location === 'in-transit') return 'bridging'
  return 'unknown location'
}

// Human, honest state label -- never a guess beyond what this row's own evidence proves. Ordered
// most-specific-first; a needs-recovery row is labelled separately by the caller (recoveryNeeded),
// this only covers the OTHERWISE state.
//
// Fix loop 1, I1: reads `agent.custodyBreakdown` FIRST, exactly the precedence
// PositionList.jsx:91-99 already uses, instead of the single collapsed `agent.custody.location`.
// custody.js:41-43 sets that collapsed value to 'unknown' BY DESIGN for a genuine Stellar+Base
// split (two independently known-positive legs can't be summarized as one location), so reading
// it directly here made a split agent fall through every branch to the generic 'Active' -- the
// same agent PositionList already shows correctly with both real legs. Matching that precedence
// keeps the two components saying the same true thing about the same agent.
function agentStateLabel(agent, presentationNow = null) {
  if (agent.scope?.state !== 'known') return 'Status unknown'
  if (agent.scope.value?.revoked) return 'Revoked'
  const expiry = Number(agent.scope.value?.expiry ?? 0)
  const nowSec = Number.isFinite(presentationNow) ? Math.floor(presentationNow / 1000) : null
  if (nowSec != null && Number.isFinite(expiry) && expiry > 0 && expiry <= nowSec) {
    return 'Expired'
  }
  if (agent.executionStatus === 'queued') return 'Bridging queued'
  if (agent.executionStatus === 'executing') return 'Bridging in progress'
  if (agent.executionStatus === 'failed') return 'Bridge issue'
  if (agent.custodyBreakdown?.length > 1) {
    // Task 10: an agent can now carry more than one Base leg (two distinct positions, both
    // 'base-proxy') -- naming every leg individually used to print "Split: vault + Base + Base".
    // The distinguishable per-position detail belongs to PositionList.jsx's own rows; this is a
    // one-line status summary, so distinct PLACES (not distinct positions within a place) is what
    // it names.
    const uniqueLocations = [
      ...new Set(agent.custodyBreakdown.map((leg) => locationName(leg.location))),
    ]
    return `Split: ${uniqueLocations.join(' + ')}`
  }
  const location =
    agent.custodyBreakdown?.length === 1
      ? agent.custodyBreakdown[0].location
      : agent.custody?.location
  if (location === 'stellar-vault') return 'Earning in vault'
  if (location === 'base-proxy') return 'Custody on Base'
  if (location === 'in-transit') return 'Bridging'
  if (location === 'agent' && isKnownPositive(agent.amount)) return 'Holding idle balance'
  return 'Active'
}

// Look up this agent's cap on the `discovery` envelope's own rows (never `agents` -- see this
// file's header comment on why the two arrays carry different fields for the same address).
function capFor(agent, discovery) {
  const row = (discovery?.agents ?? []).find((a) => a.address === agent.address)
  return row?.cap ?? null
}

// Fix loop 2, M6 precedent (WithdrawDialog.jsx): `BigInt('')` returns `0n` without throwing, so a
// blank/whitespace-only cap string must be rejected BEFORE the parse attempt, or an unreadable cap
// would render as a confident "0 USDC" instead of the honest "Unavailable" it actually is. `decimals`
// is the agent's OWN `amount.decimals` when a read exists (never a hardcoded 7) -- cap and amount
// are the same token, so a non-canonical decimals count (a future non-SAC token) must scale both
// identically, not silently misreport the cap by orders of magnitude.
function formatCap(cap, decimals, token = 'USDC') {
  if (typeof cap !== 'string' || !cap.trim()) return 'Unavailable'
  try {
    return formatCoreAmount({ token, units: cap, decimals })
  } catch {
    return 'Unavailable'
  }
}

function markStateFor(agent, recoveryNeeded) {
  if (recoveryNeeded) return 'failed'
  if (agent.executionStatus === 'failed') return 'failed'
  if (agent.scope?.state !== 'known') return 'idle'
  if (agent.executionStatus === 'queued' || agent.executionStatus === 'executing') return 'active'
  if (isKnownPositive(agent.amount)) return 'confirmed'
  return 'idle'
}

const RECOVERY_COVERAGE_UNAVAILABLE =
  'Recovery coverage is unavailable. We cannot confirm an account-wide exit yet.'

export function AgentTeam({
  agents = [],
  problemAgents = [],
  discovery = null,
  account = null,
  onRecoverAgent,
  onStopAccess,
  pending = false,
  collectionState = null,
  presentationNow = 0,
  personaByAddress = null,
  laneAddresses = [],
}) {
  const [recoveryAddress, setRecoveryAddress] = useState(null)
  const recoveryTarget = agents.find((a) => a.address === recoveryAddress) ?? null
  const effectivePresentationNow = Number.isFinite(presentationNow) ? presentationNow : 0
  // Agents already listed with their limits in the crew lanes are not repeated here, unless they
  // need recovery. The exit plan below still sees every agent.
  const inLanes = new Set(laneAddresses)
  const visibleAgents = agents.filter(
    (agent) => !inLanes.has(agent.address) || problemAgents.includes(agent.address)
  )
  const teamAgents = selectAgentTeamAgents({
    agents: visibleAgents,
    problemAgents,
    discovery,
    presentationNow: effectivePresentationNow,
  })
  const plan =
    recoveryTarget && discovery && account
      ? planFullExit({
          discovery,
          position: { agents },
          account,
          now: effectivePresentationNow,
        })
      : null
  const planAvailable = plan?.ok === true && typeof plan.label === 'string' && plan.label.length > 0

  // Same authoritative-empty rule as PositionList (2026-08-02 polish): "No agents deployed yet"
  // is only said once discovery actually finished proving it.
  const emptyCopy =
    collectionState === 'disconnected'
      ? 'Connect a wallet to see your agent team.'
      : collectionState === 'loading'
        ? 'Checking your agent team…'
        : collectionState === 'unavailable' || collectionState === 'partial-discovery'
          ? 'Your agent team is not fully confirmed yet. Nothing confirmed this round.'
          : 'No agents deployed yet.'

  if (inLanes.size > 0 && visibleAgents.length === 0) return null

  return (
    <section
      className="pc-money-section"
      aria-labelledby="your-agent-team-heading"
      data-pocket-enter
    >
      <header>
        <h2 id="your-agent-team-heading">{inLanes.size > 0 ? 'Other agents' : 'Agent limits'}</h2>
        <p className="pc-money-section-lede">
          The contract enforces a spending limit and expiry for each agent. Stopping one leaves the
          others active.
        </p>
      </header>
      <div className="pc-money-panel">
        {teamAgents.length === 0 && (
          <p className="pc-money-empty">
            <span className="pc-lamp" aria-hidden="true" />
            {emptyCopy}
          </p>
        )}
        {visibleAgents.length > teamAgents.length && (
          <p className="pc-crew-summary-note">
            Showing your three current crew identities. Older agent accounts remain in Technical
            details.
          </p>
        )}
        <ul className="pc-crew-list">
          {teamAgents.map((agent) => {
            const recoveryNeeded = problemAgents.includes(agent.address)
            const label = recoveryNeeded
              ? 'Needs recovery'
              : agentStateLabel(agent, effectivePresentationNow)
            const identity = toAgentIdentityView({
              phase: 'deployed',
              address: agent.address,
              verified: Boolean(agent.address),
              source: 'owner-discovery',
              state: markStateFor(agent, recoveryNeeded),
            })
            const identityAvailable = identity.identityAvailable
            const persona = presentationPersonaForAddress(personaByAddress, agent.address)
            const cap = capFor(agent, discovery)
            const capToken = cap?.token || agent.amount?.token || 'USDC'
            return (
              <li
                key={agent.address}
                className="pc-crew-row"
                data-agent-state={recoveryNeeded ? 'needs-recovery' : 'ok'}
              >
                <AgentPersonaAvatar
                  identity={identity}
                  persona={persona}
                  state={markStateFor(agent, recoveryNeeded)}
                />
                <div>
                  {identityAvailable ? (
                    <>
                      <div className="pc-agent-team-heading">
                        <strong>{persona?.name ?? 'Agent'}</strong>
                        <NetworkBadge networkId="stellar-testnet" />
                      </div>
                      <p className="pc-technical">
                        <a
                          href={explorerAccountUrl(agent.address)}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={`Agent account ${agent.address} on Stellar Expert`}
                        >
                          {shortAddress(agent.address)}
                        </a>
                      </p>
                      <div className="pc-crew-facts">
                        <p>
                          Cap:{' '}
                          {formatCap(
                            cap && typeof cap === 'object' ? cap.units : cap,
                            cap?.decimals ?? agent.amount?.decimals ?? SOROBAN_DECIMALS,
                            capToken
                          )}
                        </p>
                        <p>
                          Expires:{' '}
                          {formatUtcSeconds(
                            agent.scope?.state === 'known' ? agent.scope.value?.expiry : null
                          )}
                        </p>
                      </div>
                    </>
                  ) : null}
                </div>
                <span>{identityAvailable ? label : null}</span>

                {identityAvailable &&
                  !recoveryNeeded &&
                  onStopAccess &&
                  agent.scope?.value?.revoked !== true && (
                    <button
                      type="button"
                      className="pc-button pc-button--secondary"
                      disabled={pending}
                      onClick={() => onStopAccess(agent.address)}
                      aria-label={`Stop access for ${agent.address}`}
                    >
                      Stop access
                    </button>
                  )}
                {identityAvailable && recoveryNeeded && (
                  <ul className="pc-crew-row-recovery">
                    <li>
                      <button
                        type="button"
                        className="pc-button pc-button--danger"
                        onClick={() => setRecoveryAddress(agent.address)}
                      >
                        Recover funds
                      </button>
                    </li>
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      </div>

      <Dialog
        // This dialog IS rendered inside MyMoneyRoute, so it was the only one the old
        // `.pc-my-money-route` descendant scope ever reached. It carries the class explicitly now
        // so all four money dialogs get their geometry the same way, from the same rule -- see
        // my-money.css's `.pc-money-dialog` comment.
        className="pc-money-dialog"
        open={Boolean(recoveryTarget)}
        title="Recover this agent's funds"
        description="This agent's scope is revoked or expired, so it can no longer act automatically."
        onClose={() => setRecoveryAddress(null)}
        actions={
          <>
            <button
              type="button"
              className="pc-button pc-button--secondary"
              onClick={() => setRecoveryAddress(null)}
            >
              Close
            </button>
            {planAvailable && (
              <button
                type="button"
                className="pc-button pc-button--primary"
                onClick={() => {
                  onRecoverAgent?.(recoveryAddress, plan)
                  setRecoveryAddress(null)
                }}
              >
                {plan.label}
              </button>
            )}
          </>
        }
      >
        <p>
          The balance is not lost. A full exit can recover it. Owner withdrawal is always allowed by
          the contract, regardless of the current scope state.
        </p>
        {planAvailable && plan.limitation && <p>{plan.limitation}</p>}
        {!planAvailable && <p>{RECOVERY_COVERAGE_UNAVAILABLE}</p>}
      </Dialog>
    </section>
  )
}
