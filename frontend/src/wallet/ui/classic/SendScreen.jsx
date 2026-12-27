import { useState } from 'react'
import { StrKey } from '@stellar/stellar-sdk'
import { ApproveOverlay } from '../ApproveOverlay.jsx'
import { formatTokenUnits } from '../../../design/pocket-crew-foundation.js'

// Classic sendPayment builds Operation.payment, which accepts ed25519 account IDs (G...) and
// muxed account IDs (M...) only. Contract addresses (C...) and federation addresses are not
// valid classic payment destinations.
function isSupportedDestination(address) {
  return StrKey.isValidEd25519PublicKey(address) || StrKey.isValidMed25519PublicKey(address)
}

function formatPreviewAmount(operation) {
  const amount = operation?.amount
  const candidate =
    amount && typeof amount === 'object'
      ? amount
      : operation?.units !== undefined
        ? { token: operation.asset || 'XLM', units: operation.units, decimals: operation.decimals }
        : null
  if (candidate) {
    try {
      if (
        typeof candidate.token === 'string' &&
        typeof candidate.units === 'string' &&
        /^[0-9]+$/.test(candidate.units) &&
        Number.isInteger(candidate.decimals) &&
        candidate.decimals >= 0
      ) {
        return `${formatTokenUnits(candidate.units, candidate.decimals)} ${candidate.token}`
      }
    } catch {
      return 'Unavailable'
    }
  }
  if (typeof amount === 'string' && amount.trim()) return amount
  if (typeof amount === 'number' && Number.isFinite(amount)) return String(amount)
  return 'Unavailable'
}

// VF Wallet Task 10, Step 2 -- action availability is model-specific, not a blanket "every
// account can do everything." Standard (G) Send has an existing, tested submit path (this file's
// own preview/confirm flow, exercised end-to-end by SendScreen.test.jsx). Passkey (C) Send does
// not: popup.jsx's old passkey send handler only ever built unsigned XDR and said so out loud
// ("On-chain send isn't wired in this build") -- transaction BUILDING is not a submit path. Until
// a real passkey submit path exists and is end-to-end tested, rendering the form here would be a
// dead button that fails, not fails closed. `supported` defaults to true so every existing
// Standard caller (and this file's pre-existing tests) is unaffected.
export default function SendScreen({
  from,
  onPreview,
  onConfirm,
  preview,
  busy,
  error,
  supported = true,
}) {
  const [to, setTo] = useState('')
  const [amount, setAmount] = useState('')
  const [memo, setMemo] = useState('')
  const [reviewed, setReviewed] = useState(null)
  const [localError, setLocalError] = useState('')

  const stale =
    !!preview &&
    !!reviewed &&
    (to !== reviewed.to || amount !== reviewed.amount || memo !== reviewed.memo)

  function validate() {
    setLocalError('')
    const val = parseFloat(amount)
    if (isNaN(val) || val <= 0) {
      setLocalError('Amount must be greater than 0')
      return false
    }
    if (to.includes('*')) {
      setLocalError(
        'Federation addresses are not supported. Enter a Stellar public address (G...).'
      )
      return false
    }
    if (!isSupportedDestination(to)) {
      setLocalError('Invalid destination address')
      return false
    }
    return true
  }

  if (!supported) {
    return (
      <div className="pc-send-unsupported" data-testid="send-screen-unsupported">
        <p className="pc-field-help">
          Send is not available yet for this account type. Use Receive to get funds instead.
        </p>
      </div>
    )
  }

  return (
    <div className="pc-standard-form" data-testid="send-screen">
      <div className="pc-field">
        <label htmlFor="send-to">Destination</label>
        <input
          id="send-to"
          className="pc-input"
          aria-label="Destination"
          placeholder="G... public address"
          value={to}
          onChange={(e) => {
            setTo(e.target.value)
            setLocalError('')
          }}
        />
      </div>
      <div className="pc-field">
        <label htmlFor="send-amount">Amount (XLM)</label>
        <input
          id="send-amount"
          className="pc-input"
          aria-label="Amount"
          placeholder="0.00"
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value)
            setLocalError('')
          }}
        />
      </div>
      <div className="pc-field">
        <label htmlFor="send-memo">Memo (optional)</label>
        <input
          id="send-memo"
          className="pc-input"
          placeholder="Text, ID, or hash"
          value={memo}
          onChange={(e) => {
            setMemo(e.target.value)
            setLocalError('')
          }}
        />
      </div>
      {localError && <p className="pc-field-error">{localError}</p>}
      <button
        type="button"
        className="pc-button pc-button--primary"
        disabled={busy || !to || !amount}
        onClick={() => {
          if (!validate()) return
          setReviewed({ to, amount, memo })
          onPreview?.({ from, to, asset: 'XLM', amount, memo })
        }}
      >
        {busy ? 'Building…' : 'Review transaction'}
      </button>

      {error && <p className="pc-field-error">{error}</p>}

      {preview && (
        <div className="pc-support" data-testid="send-confirm-card">
          <h3>Confirm transaction</h3>
          {/* VF Wallet Task 10 fix loop 1 (coordinator follow-up) -- the full, untruncated
              destination address has no natural break point, same as Receive's full-address
              display; without .pc-address-full it forces .pc-wallet-main's shared implicit grid
              column (and every row sharing it, header and nav included) past 320/360px, exactly
              the mechanism WalletShell.jsx's own .pc-address-full comment documents. */}
          <p className="pc-technical pc-address-full">
            To: {preview.confirm?.ops?.[0]?.destination ?? 'Unavailable'}
          </p>
          <p className="pc-technical">Asset: {preview.confirm?.ops?.[0]?.asset ?? 'Unavailable'}</p>
          <p className="pc-technical">Amount: {formatPreviewAmount(preview.confirm?.ops?.[0])}</p>
          <p className="pc-technical">Memo: {preview.confirm?.memo || 'None'}</p>
          <p className="pc-technical">Fee: {preview.confirm?.fee ?? 'Unavailable'} stroops</p>
          {preview.vault?.hit && (
            <>
              <ApproveOverlay
                verdict={preview.vault}
                onApprove={() => {
                  if (!stale) onConfirm?.({ from, to, asset: 'XLM', amount, memo })
                }}
                onReject={() => {}}
              />
              <p className="pc-field-help">
                This is the vault "{preview.vault.name}". A plain payment does not deposit funds.
                Use Deposit instead.
              </p>
            </>
          )}
          {stale && (
            <p className="pc-field-help">Inputs changed. Select Review transaction again.</p>
          )}
          <button
            type="button"
            className="pc-button pc-button--primary"
            disabled={busy || stale}
            onClick={() => onConfirm?.({ from, to, asset: 'XLM', amount, memo })}
          >
            {busy ? 'Sending…' : 'Confirm and send'}
          </button>
        </div>
      )}
    </div>
  )
}
