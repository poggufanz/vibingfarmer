import { SolidIcon } from './shell/SolidIcon.jsx'

const EXPLANATIONS = {
  overview: {
    title: 'Overview',
    heading: 'Connect your wallet',
    summary: 'See your USDC balance, open positions and earnings on Stellar testnet.',
    facts: [
      [
        'signature',
        'One approval for your crew',
        'Set a shared USDC budget and an expiry. One signature grants access for multiple agents.',
      ],
      [
        'shield',
        'Limits enforced on-chain',
        'Each agent can use only its approved vault, budget and time window.',
      ],
      [
        'coinsHand',
        'Sponsored network fees',
        'You don’t need XLM for supported actions. The sponsor rejects transactions outside its approved list.',
      ],
    ],
  },
  crew: {
    title: 'Crew',
    heading: 'Manage agent access',
    summary: 'Connect the wallet that created your plan to see each agent and its limits.',
    facts: [
      [
        'stop',
        'Stop one agent',
        'Revoke an individual agent without interrupting the others. Withdraw its funds first if it has a balance.',
      ],
      [
        'crew',
        'Stop funding the entire crew',
        'Revoke the shared grant to block new transfers from your wallet. Existing positions stay in place.',
      ],
      [
        'lifebuoy',
        'Automatic protection',
        'When armed, Lifeboat can move the vault’s funds to idle USDC if it detects a risk. It protects the whole vault.',
      ],
    ],
  },
  history: {
    title: 'History',
    heading: 'View wallet activity',
    summary: 'Connect a wallet to review its deposits, withdrawals and realized gains or losses.',
  },
}

export function WorkspaceIntro({ page, onConnect, onPlan, pending = false }) {
  const { title, heading, summary, facts } = EXPLANATIONS[page]
  return (
    <div className="pc-route vf-intro">
      <header className="pc-route-header">
        <h1 className="pc-route-title">{title}</h1>
        <span className="vf-network">Stellar testnet</span>
      </header>
      <section
        className="vf-connect-panel"
        data-solo={facts ? undefined : 'true'}
        aria-labelledby="connect-heading"
      >
        <div className="vf-connect-copy">
          <h2 id="connect-heading">{heading}</h2>
          <p>{summary}</p>
          <div className="vf-action-row">
            <button
              type="button"
              className="pc-button pc-button--primary"
              onClick={onConnect}
              disabled={pending}
            >
              {pending ? 'Connecting…' : 'Connect wallet'}
            </button>
            {onPlan && (
              <button type="button" className="pc-button pc-button--secondary" onClick={onPlan}>
                Explore a plan
              </button>
            )}
          </div>
        </div>
        {facts && (
          <ul className="vf-explanations">
            {facts.map(([icon, label, copy]) => (
              <li key={label}>
                <span className="vf-explanation-icon">
                  <SolidIcon name={icon} size={20} />
                </span>
                <div>
                  <h3>{label}</h3>
                  <p>{copy}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
