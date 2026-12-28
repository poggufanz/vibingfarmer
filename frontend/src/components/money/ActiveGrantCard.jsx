// frontend/src/components/money/ActiveGrantCard.jsx
// P1 G5 (defi-gap-analysis §4.2/§5 item 4): the persistent "Active grant" card on the My Money
// route (/home). ProtectStage states the same facts once at REVIEW time ("They can spend at
// most X ... stops on DATE"); this card keeps answering them after the user leaves that flow:
// live remaining allowance, ledger countdown with an estimated date, and the one-signature
// Revoke kill switch (grant.js::revokeGrant, approve 0, direct submit).
//
// Pure component tree, same convention as MyMoneyRoute/AgentTeam/StopAccessDialog: no chain
// reads here — `grant` is money/activeGrant.js's view-model, loaded by the app controller.
// - `grant == null` or `{ state: 'none' }` → renders NOTHING (no active grant: confirmed zero
//   allowance or ledger-proven expiry — never a displayed zero).
// - `{ state: 'unavailable' }` → honest Unavailable rows, never a fake number, never a crash;
//   the Revoke button stays enabled (StopAccessDialog's own kill-switch precedent: an unread
//   balance is a warning, never a removed kill switch).
// - `{ state: 'known' }` → exact-BigInt remaining (money/assetUnits.js, never Number()) plus
//   the countdown. The wall-clock date is ALWAYS labeled "estimated" (activeGrant.js documents
//   why it can never be precise); a grant with no receipt says Expires: Unavailable instead.
// Copy keeps the route's own vocabulary (AgentTeam's "Cap:"/"Expires:" rows) and never uses
// em/en dashes (coreRoutes.a11y.test.jsx bans them route-wide).
import { formatAssetUnits } from '../../money/assetUnits.js'
import { approximateDuration, describeCountdown } from '../../money/activeGrant.js'
import { formatUtcMs } from './formatUtc.js'
import { Meter, Status } from '../../ui/Layout.jsx'

// Exact-BigInt remaining, same no-grouping canonical form AgentTeam's own formatCap renders
// ("500 USDC", never locale-grouped). null when even the view's own fields are malformed —
// the row then says Unavailable rather than throwing. Shared with SettingsPage so both surfaces
// format the same grant facts identically.
export function formatGrantRemaining(view) {
  try {
    return `${formatAssetUnits(view.remainingUnits, view.decimals)} ${view.tokenSymbol}`
  } catch {
    return null
  }
}

export function formatGrantExpiry(view) {
  if (view.expiryLedger == null || view.ledgersLeft == null) return 'Expires: Unavailable'
  const countdown = describeCountdown(view.ledgersLeft)
  if (!countdown) return 'Expires: Unavailable'
  const when = view.estimatedExpiryMs == null ? null : formatUtcMs(view.estimatedExpiryMs)
  return `Expires in ${countdown}${when === null || when === 'Unavailable' ? '' : `, estimated ${when}`}`
}

// Percent of `whole` still left, 0-100, or null when the total was never recorded on this device.
function percentLeft(left, whole) {
  if (left == null || whole == null) return null
  try {
    const total = BigInt(whole)
    if (total <= 0n) return null
    const pct = Number((BigInt(left) * 1000n) / total) / 10
    return Math.min(100, Math.max(0, pct))
  } catch {
    return null
  }
}

function budgetNote(grant) {
  if (grant.grantedUnits == null) return 'Left to spend'
  try {
    return `Left of the ${formatAssetUnits(grant.grantedUnits, grant.decimals)} ${grant.tokenSymbol} you approved`
  } catch {
    return 'Left to spend'
  }
}

function TimeLeft({ grant }) {
  const duration = grant.expiryLedger == null ? null : approximateDuration(grant.ledgersLeft)
  if (!duration) return <p>Expires: Unavailable</p>
  const when = grant.estimatedExpiryMs == null ? null : formatUtcMs(grant.estimatedExpiryMs)
  return (
    <>
      <p className="vo-figure">About {duration} left</p>
      {when && when !== 'Unavailable' ? (
        <p className="vo-note">Estimated end {when}</p>
      ) : (
        <p className="vo-note">End date unavailable</p>
      )}
    </>
  )
}

function AccessReadings({ grant }) {
  if (grant.state === 'unavailable') {
    return (
      <>
        <p>Remaining: Unavailable</p>
        <p>Expires: Unavailable</p>
        <p role="status">The network did not answer. No number here is a balance.</p>
      </>
    )
  }
  return (
    <>
      <div className="vo-reading">
        <p className="vo-figure">{formatGrantRemaining(grant) ?? 'Unavailable'}</p>
        <p className="vo-note">{budgetNote(grant)}</p>
        <Meter label="Budget left" pct={percentLeft(grant.remainingUnits, grant.grantedUnits)} />
      </div>
      <div className="vo-reading">
        <TimeLeft grant={grant} />
        <Meter label="Time left" pct={percentLeft(grant.ledgersLeft, grant.grantedLedgers)} />
      </div>
      <p className="vo-note">
        You signed once for every agent. Revoking sets the remaining budget to zero.
      </p>
    </>
  )
}

export function ActiveGrantCard({ grant, onRevoke, revokePending = false, revokeError = null }) {
  if (grant == null || grant.state === 'none') return null

  return (
    <section
      className="pc-money-section vo-access"
      aria-labelledby="active-grant-heading"
      data-pocket-enter
    >
      <header>
        <h2 id="active-grant-heading">Crew access</h2>
        <Status tone={grant.state === 'known' ? 'ok' : 'warn'}>
          {grant.state === 'known' ? 'On' : 'Unknown'}
        </Status>
      </header>
      <div className="pc-money-panel pc-grant-panel">
        <AccessReadings grant={grant} />
        <button
          type="button"
          className="pc-button pc-button--danger"
          disabled={revokePending}
          aria-disabled={revokePending}
          onClick={() => onRevoke?.()}
        >
          {revokePending ? 'Revoking…' : 'Revoke grant'}
        </button>
        {revokeError ? <p role="alert">{revokeError}</p> : null}
      </div>
    </section>
  )
}
