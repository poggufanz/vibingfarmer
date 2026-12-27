import { Icon } from '../components.jsx'

const EXPLANATIONS = {
  overview: {
    title: 'Overview',
    heading: 'Connect your wallet',
    summary: 'See your USDC balance, open positions and earnings on Stellar testnet.',
    facts: [
      [
        'network',
        'One approval for your crew',
        'Set a shared USDC budget and an expiry. One signature grants access for multiple agents.',
      ],
      [
        'shield',
        'Limits enforced on-chain',
        'Each agent can use only its approved vault, budget and time window.',
      ],
      [
        'wallet',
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
        'network',
        'Stop one agent',
        'Revoke an individual agent without interrupting the others. Withdraw its funds first if it has a balance.',
      ],
      [
        'shield',
        'Stop funding the entire crew',
        'Revoke the shared grant to block new transfers from your wallet. Existing positions stay in place.',
      ],
      [
        'refresh',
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
      <section className="vf-connect-panel" aria-labelledby="connect-heading">
        <div className="vf-connect-copy">
          <Icon
            name={page === 'crew' ? 'network' : page === 'history' ? 'clock' : 'wallet'}
            size={23}
          />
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
                Explore a plan <Icon name="arrow" size={14} />
              </button>
            )}
          </div>
        </div>
        {facts && (
          <ul className="vf-explanations">
            {facts.map(([icon, label, copy]) => (
              <li key={label}>
                <Icon name={icon} size={17} />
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
