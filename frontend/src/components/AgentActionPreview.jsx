// The last look before a harvest or an emergency withdrawal runs: what moves, where it goes, and
// who pays the fee.
import { useRef } from 'react'
import { Dialog } from './pocket/Primitives.jsx'

const UNAVAILABLE = 'Unavailable'

function previewRows(preview) {
  if (preview.kind !== 'withdraw') {
    return [
      ['Vault', preview.vaultName],
      ['Rewards', `${preview.rewardsUsdc} USDC unclaimed`],
      ['Network fee', 'Sponsored'],
    ]
  }
  const amount =
    preview.amountUsdc === UNAVAILABLE
      ? UNAVAILABLE
      : `${preview.amountUsdc} USDC (${preview.pctLabel})`
  return [
    ['From', preview.vaultName],
    ['Amount', amount],
    ['To', preview.toShort ? `${preview.toShort} (your wallet)` : 'Your wallet'],
    ['Network fee', 'Sponsored'],
    ['Time', 'About 30 seconds'],
  ]
}

export default function AgentActionPreview({ preview, onConfirm, onCancel }) {
  const confirmRef = useRef(null)
  if (!preview) return null
  const isWithdraw = preview.kind === 'withdraw'
  return (
    <Dialog
      open
      title={isWithdraw ? 'Withdraw now?' : 'Claim rewards?'}
      description={
        isWithdraw
          ? 'This uses the access you already gave your agents.'
          : 'This claims the yield that has built up so far.'
      }
      initialFocusRef={confirmRef}
      onClose={onCancel}
      actions={
        <>
          <button type="button" className="pc-button pc-button--secondary" onClick={onCancel}>
            Cancel
          </button>
          <button
            ref={confirmRef}
            type="button"
            className="pc-button pc-button--primary"
            onClick={onConfirm}
          >
            {isWithdraw ? 'Confirm withdraw' : 'Claim rewards'}
          </button>
        </>
      }
    >
      <dl className="vf-values" aria-label="Action summary">
        {previewRows(preview).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </Dialog>
  )
}
