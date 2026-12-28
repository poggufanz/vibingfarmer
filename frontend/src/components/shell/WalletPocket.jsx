// The sidebar's wallet: one card per crew persona tucked into a pocket. The stack is the product's
// core idea drawn once -- one wallet, several agents, each with its own card you can pull out.
import { SolidIcon } from './SolidIcon.jsx'
import { formatShellAmount } from '../../money/shellBalances.js'
import { CREW_PERSONAS } from '../../crew/personas.js'

const POCKET_PATH =
  'M18 0H96c11 0 12 10 23 10h26c11 0 12-10 23-10h78a18 18 0 0 1 18 18v30a18 18 0 0 1-18 18H18A18 18 0 0 1 0 48V18A18 18 0 0 1 18 0Z'

function cardValue(persona, connected) {
  if (!connected) return null
  if (!persona.children) return null
  if (!persona.children.length) return 'No account'
  return persona.totals?.length === 1 ? formatShellAmount(persona.totals[0]) : 'Not confirmed'
}

export function WalletPocket({
  personas = CREW_PERSONAS,
  connected = false,
  walletLabel = '',
  connecting = false,
  onOpenCrew,
  onConnect,
  onOpenAccount,
}) {
  return (
    <div className="wp" data-connected={connected ? 'true' : undefined}>
      <ul className="wp-cards" aria-label="Crew cards">
        {personas.map((persona) => {
          const value = cardValue(persona, connected)
          return (
            <li key={persona.id} className="wp-card" data-persona={persona.id}>
              <button
                type="button"
                onClick={onOpenCrew}
                aria-label={value ? `${persona.name}, ${value}` : `${persona.name}, crew member`}
              >
                <span>{persona.name}</span>
                {value && <span className="wp-card-value">{value}</span>}
              </button>
            </li>
          )
        })}
      </ul>
      <div className="wp-front">
        <svg viewBox="0 0 264 66" preserveAspectRatio="none" aria-hidden="true" focusable="false">
          <path d={POCKET_PATH} />
        </svg>
        <button
          type="button"
          disabled={!connected && connecting}
          aria-label={connected ? `Wallet ${walletLabel}, open account` : 'Connect a wallet'}
          onClick={connected ? onOpenAccount : onConnect}
        >
          <SolidIcon name="wallet" size={22} />
          <span>Wallet</span>
          <span className="wp-front-value">
            {connected ? walletLabel : connecting ? 'Connecting…' : 'Connect'}
          </span>
        </button>
      </div>
    </div>
  )
}
