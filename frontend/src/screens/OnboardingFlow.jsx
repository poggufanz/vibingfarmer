import { useEffect, useRef } from 'react'
import { BrandLockup } from '../components/pocket/BrandLockup.jsx'
import { Icon } from '../components.jsx'
import { FundingActions, walletBalanceLabel } from '../components/FundingActions.jsx'
import { DOCS_URL } from '../components/NavBar.jsx'
import './OnboardingFlow.css'

export default function OnboardingFlow({
  connected,
  walletAddress,
  onConnect,
  onOpenWallet,
  onComplete,
  onUseFaucet,
  funding,
  walletBalanceUnits,
  connecting = false,
  connectError,
}) {
  const heading = useRef(null)
  const previous = useRef(connected)
  useEffect(() => {
    if (previous.current !== connected) heading.current?.focus()
    previous.current = connected
  }, [connected])

  return (
    <main id="main-content" tabIndex={-1} data-route-heading className="onb-screen">
      <header className="onb-bar">
        <div className="onb-brand">
          <BrandLockup variant="compact" />
          <span>Vibing Farmer</span>
        </div>
        <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
          Docs <Icon name="external" size={14} />
        </a>
      </header>
      <div className="onb-split">
        <div className="onb-intro">
          <span className="vf-network">Stellar testnet</span>
          <h1 ref={heading} tabIndex={-1}>
            {connected ? 'Add testnet USDC' : 'Connect your wallet'}
          </h1>
          <p>
            {connected
              ? 'Get test tokens from the faucet or continue with your existing balance. Test tokens have no cash value.'
              : 'Try a plan with testnet USDC. Your agents can only use the budget, vault and expiry you approve.'}
          </p>
          <ol className="onb-steps" aria-label="Getting started">
            <li aria-current={connected ? undefined : 'step'}>
              <span>{connected ? <Icon name="check" size={13} /> : '1'}</span>Connect wallet
            </li>
            <li aria-current={connected ? 'step' : undefined}>
              <span>2</span>Fund wallet
            </li>
          </ol>
        </div>
        <section className="onb-panel" aria-labelledby="onb-action-title">
          {connected ? (
            <>
              <h2 id="onb-action-title">Your testnet wallet</h2>
              <p className="onb-address">{walletAddress}</p>
              <div className="onb-balance">
                <span>Available</span>
                <strong>{walletBalanceLabel(walletBalanceUnits)}</strong>
              </div>
              <FundingActions
                connected
                onOpenWallet={onOpenWallet}
                onUseFaucet={onUseFaucet}
                funding={funding}
              />
              <button
                type="button"
                className="pc-button pc-button--secondary onb-continue"
                disabled={funding?.status === 'pending'}
                onClick={onComplete}
              >
                Continue to Overview <Icon name="arrow" size={15} />
              </button>
            </>
          ) : (
            <>
              <h2 id="onb-action-title">Choose a wallet</h2>
              <p>Use a passkey with VF Wallet or connect a supported Stellar wallet.</p>
              <button
                className="pc-button pc-button--primary"
                onClick={onConnect}
                disabled={connecting}
              >
                <Icon name="wallet" />
                {connecting ? 'Connecting…' : 'Connect wallet'}
              </button>
              <FundingActions
                connected={false}
                onConnect={onConnect}
                onOpenWallet={onOpenWallet}
                onUseFaucet={onUseFaucet}
                funding={funding}
                busy={connecting}
              />
              {connectError && <p role="alert">{connectError}</p>}
              <p className="onb-note">
                Need test funds? Choose <strong>Use faucet</strong> after connecting. You can also
                fund your wallet later in Put to work.
              </p>
              <button type="button" className="onb-skip" onClick={onComplete} disabled={connecting}>
                Explore without a wallet <Icon name="arrow" size={14} />
              </button>
            </>
          )}
        </section>
      </div>
      <footer className="onb-footer">
        <Icon name="shield" size={15} />
        Connecting a wallet doesn’t give agents access to your funds.
      </footer>
    </main>
  )
}
