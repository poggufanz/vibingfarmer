import { useEffect, useState } from 'react'
import { Dialog } from './pocket/Primitives.jsx'
import { DOCS_URL } from './NavBar.jsx'
import { formatAssetUnits } from '../money/assetUnits.js'

export function walletBalanceLabel(balance) {
  if (balance?.state === 'loading') return 'Checking…'
  if (balance?.state !== 'known' || balance.units == null) return 'Unavailable'
  try {
    const [whole, fraction] = formatAssetUnits(balance.units, 7).split('.')
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    return `${fraction ? `${grouped}.${fraction}` : grouped} USDC`
  } catch {
    return 'Unavailable'
  }
}

export function RetryDelay({ retryAt, children }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!(retryAt > Date.now())) return
    setNow(Date.now())
    const id = setInterval(() => {
      const next = Date.now()
      setNow(next)
      if (next >= retryAt) clearInterval(id)
    }, 1000)
    return () => clearInterval(id)
  }, [retryAt])
  const seconds = Math.max(0, Math.ceil(((retryAt || 0) - now) / 1000))
  const duration =
    seconds >= 3600
      ? `${Math.ceil(seconds / 3600)}h`
      : seconds >= 60
        ? `${Math.ceil(seconds / 60)}m`
        : `${seconds}s`
  return children(seconds ? duration : null)
}

export function FundingActions({
  funding,
  onUseFaucet,
  onOpenWallet,
  onConnect,
  connected,
  busy = false,
}) {
  const pending = busy || funding?.status === 'pending'
  return (
    <>
      <div className="vf-action-row vf-funding-links">
        {onOpenWallet && (
          <button
            type="button"
            className="pc-button pc-button--secondary"
            disabled={pending}
            onClick={onOpenWallet}
          >
            Open VF Wallet
          </button>
        )}
        {onUseFaucet && (
          <RetryDelay retryAt={funding?.retryAt}>
            {(delay) => (
              <button
                type="button"
                className={
                  connected ? 'pc-button pc-button--primary' : 'pc-button pc-button--secondary'
                }
                onClick={connected ? onUseFaucet : onConnect}
                disabled={pending || !!delay || (!connected && !onConnect)}
              >
                {delay
                  ? `Retry in ${delay}`
                  : funding?.status === 'pending'
                    ? 'Requesting…'
                    : 'Use faucet'}
              </button>
            )}
          </RetryDelay>
        )}
      </div>
      {!connected && (
        <p className="vf-hint">Connect a wallet first. The faucet sends testnet USDC only.</p>
      )}
      {funding?.message && (
        <p
          role={funding.status === 'error' ? 'alert' : 'status'}
          className="vf-funding-status"
          data-tone={funding.status}
        >
          {funding.message}
        </p>
      )}
    </>
  )
}

export function WalletAccess({
  open,
  onClose,
  onChoose,
  available,
  connected,
  address,
  busy,
  error,
  onConnect,
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="VF Wallet"
      className="vf-wallet-access"
      actions={
        <>
          <button type="button" className="pc-button pc-button--secondary" onClick={onClose}>
            {connected ? 'Done' : 'Cancel'}
          </button>
          {!connected && available && (
            <button
              type="button"
              className="pc-button pc-button--primary"
              onClick={onChoose}
              disabled={busy}
            >
              {busy ? 'Connecting…' : address ? 'Switch to VF Wallet' : 'Connect VF Wallet'}
            </button>
          )}
          {!connected && !available && !address && (
            <button
              type="button"
              className="pc-button pc-button--primary"
              onClick={onConnect}
              disabled={busy}
            >
              Connect another wallet
            </button>
          )}
        </>
      }
    >
      {connected ? (
        <>
          <p>
            VF Wallet is connected. Use the faucet here to add testnet USDC, or open the extension
            in your browser toolbar to manage your wallet.
          </p>
          <code>{address}</code>
        </>
      ) : available ? (
        <p>
          {address ? 'Switching wallets will close the current plan. ' : ''}Use your passkey in the
          VF Wallet extension to connect. No funds move when you connect.
        </p>
      ) : (
        <>
          <p>
            We couldn’t find the VF Wallet extension in this browser. Enable it and reload this
            page, or use a different Stellar wallet.
          </p>
          <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
            Open wallet documentation ↗
          </a>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </Dialog>
  )
}
