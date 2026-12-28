// NotificationCenter.jsx
// Global notification bell + modal. Every agent alert lives behind this single
// top-bar button now — no inline banners, no per-page alert lists. Click the
// bell anywhere (home, wizard, /agent) to review and act on alerts.
import { useRef, useState } from 'react'
import { AlertCard } from './AlertCard.jsx'
import AgentActionPreview from './AgentActionPreview.jsx'
import { loadSettings } from '../store/settingsStore.js'
import { Icon } from '../components.jsx'
import { Dialog } from './pocket/Primitives.jsx'
import { formatTokenUnits } from '../secondary/secondaryRouteContracts.js'
import { SOROBAN_DECIMALS } from '../stellar/config.js'

const shortAddress = (address) =>
  typeof address === 'string' && address.length > 8
    ? `${address.slice(0, 4)}…${address.slice(-4)}`
    : null

function previewAmount(position) {
  try {
    if (position?.balance != null && BigInt(position.balance) > 0n) {
      return formatTokenUnits(position.balance, SOROBAN_DECIMALS)
    }
  } catch {
    // fall through to unavailable
  }
  return null
}

function withdrawalBlocker(preview, positions, userAddress) {
  if (preview?.kind !== 'withdraw') return null
  if (!preview.owner || !preview.amountUsdc) {
    return 'Connect your wallet and wait for a positive balance before trying again.'
  }
  const currentAmount = previewAmount(positions?.[preview.alert.vaultAddress])
  if (preview.owner !== userAddress || preview.amountUsdc !== currentAmount) {
    return 'Your wallet or balance changed. Close this preview and review the alert again.'
  }
  return null
}

export default function NotificationCenter({
  alerts = [],
  positions = {},
  userAddress = null,
  onHarvest,
  onEmergencyWithdraw,
  onReview,
  onDismiss,
}) {
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState(null)
  const closeRef = useRef(null)
  const { alertSeverity, language: lang } = loadSettings()

  // Respect the user's severity preferences — the badge count must match the list.
  const visible = alerts.filter((a) => {
    if (a.severity === 'high') return alertSeverity?.high !== false
    if (a.severity === 'medium') return alertSeverity?.medium !== false
    if (a.severity === 'low') return alertSeverity?.low === true
    return true
  })
  const count = visible.length
  const highCount = visible.filter((a) => a.severity === 'high' || a.kind === 'risk_alert').length
  const actionCount = visible.filter(
    (a) => a.kind === 'harvest_ready' || a.kind === 'rebalance_proposal' || a.kind === 'risk_alert'
  ).length

  // Preview interceptors — actual execution runs on confirm via props (same flow
  // the dashboard used to host). onHarvest is optional; guard so a missing
  // handler never throws.
  // The preview replaces the alert list; two modals are never open together.
  const requestHarvest = (a) => {
    setOpen(false)
    setPreview({ kind: 'harvest', alert: a, vaultName: a.vaultName, rewardsUsdc: a.rewardsUsdc })
  }
  const requestWithdraw = (a) => {
    const position = a.vaultAddress ? positions?.[a.vaultAddress] : null
    setOpen(false)
    setPreview({
      kind: 'withdraw',
      alert: a,
      vaultName: a.vaultName || position?.vaultName || a.protocol || 'vault',
      // Execution sweeps the tracked balance to the connected wallet. Alert metadata
      // may describe a stale balance or a percentage from a previous version.
      amountUsdc: previewAmount(position),
      owner: userAddress,
      toShort: shortAddress(userAddress),
    })
  }
  const blocker = withdrawalBlocker(preview, positions, userAddress)
  const confirmPreview = () => {
    if (blocker) return
    if (preview?.kind === 'harvest') onHarvest?.(preview.alert)
    if (preview?.kind === 'withdraw') onEmergencyWithdraw?.(preview.alert)
    setPreview(null)
  }

  const dismissAll = () => {
    visible.forEach((a) => onDismiss?.(a.id))
  }

  return (
    <>
      <button
        type="button"
        className={`icon-btn notif-bell${count > 0 ? ' has-alerts' : ''}${highCount > 0 ? ' has-high' : ''}`}
        title="Notifications"
        aria-label={count > 0 ? `Notifications, ${count} active` : 'Notifications, none'}
        onClick={() => setOpen(true)}
      >
        <Icon name="bell" />
        {count > 0 && (
          <span className="notif-badge" aria-hidden="true">
            {count > 9 ? '9+' : count}
          </span>
        )}
      </button>

      <Dialog
        open={open}
        title="Notifications"
        description={
          actionCount > 0
            ? `${actionCount} ${actionCount === 1 ? 'needs' : 'need'} your decision.`
            : count > 0
              ? 'Updates from your agents and the keeper. Nothing needs a decision.'
              : 'Harvests, risk signals and keeper moves appear here.'
        }
        className="vf-notifications"
        initialFocusRef={closeRef}
        onClose={() => setOpen(false)}
        actions={
          <>
            {count > 0 && (
              <button
                type="button"
                className="pc-button pc-button--secondary"
                onClick={dismissAll}
                disabled={!onDismiss}
              >
                Dismiss all
              </button>
            )}
            <button
              ref={closeRef}
              type="button"
              className="pc-button pc-button--primary"
              onClick={() => setOpen(false)}
            >
              Close
            </button>
          </>
        }
      >
        {count === 0 ? (
          <p className="vf-notifications-empty" role="status">
            No active alerts.
          </p>
        ) : (
          <div className="notif-stack">
            {visible.map((a) => (
              <AlertCard
                key={a.id}
                alert={a}
                lang={lang}
                onHarvest={requestHarvest}
                onEmergencyWithdraw={requestWithdraw}
                onReview={(alert) => {
                  setOpen(false)
                  onReview?.(alert)
                }}
                onDismiss={onDismiss}
              />
            ))}
          </div>
        )}
      </Dialog>

      <AgentActionPreview
        preview={preview}
        blocker={blocker}
        onConfirm={confirmPreview}
        onCancel={() => setPreview(null)}
      />
    </>
  )
}
