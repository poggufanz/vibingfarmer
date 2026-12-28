import { useState } from 'react'
import { NavLink, Routes, Route, Navigate } from 'react-router-dom'
import { signIn } from './portalClient.js'
import { connectWallet } from './walletSign.js'
import { OverviewSection, KeysSection, UsageSection, DocsSection } from './sections.jsx'
import { NetworkRoute } from '../components/pocket/NetworkIdentity.jsx'
import { NETWORK_IDS } from '../design/networks.js'
import './Developers.css'

const shortAddr = (g) => (g ? `${g.slice(0, 6)}…${g.slice(-4)}` : '')

const NETWORK_CONTEXT = Object.freeze({
  hostNetworkId: NETWORK_IDS.STELLAR_TESTNET,
  sourceNetworkId: NETWORK_IDS.STELLAR_TESTNET,
  destinationNetworkId: NETWORK_IDS.STELLAR_TESTNET,
  custodyNetworkId: NETWORK_IDS.STELLAR_TESTNET,
  transitState: 'none',
})

// Scope contract — shown pre-auth on gated sections.
export const SCOPE_INFO = [
  { id: 'strategy', endpoints: 'POST /strategy', note: 'AI allocation using market context' },
  {
    id: 'market',
    endpoints: '/vault-facts, /prices, /eligibility',
    note: 'Read-only market data',
  },
  { id: 'tx', endpoints: '/build-tx, /simulate', note: 'Unsigned XDR only' },
  { id: 'submit', endpoints: 'POST /submit', note: 'Deposit-only fee-bump relay' },
  { id: 'scan', endpoints: 'POST /scan', note: 'Risk verdict' },
]

export function ConnectGate({ connecting, onConnect }) {
  return (
    <div className="card">
      <div className="eyebrow">
        <span>Developers</span>
        <span>SEP-10 wallet auth</span>
      </div>
      <h1 className="h-display" data-route-heading>
        Connect to continue
      </h1>
      <NetworkRoute compact context={NETWORK_CONTEXT} />
      <p className="lede">
        Authenticate with a Stellar wallet to manage keys and view usage. Keys are hashed at rest.
        Plaintext appears <b>once</b>, only when the key is issued.
      </p>
      <div className="perm-doc" style={{ marginTop: 24 }}>
        {SCOPE_INFO.map((s) => (
          <div className="perm-doc-row" key={s.id}>
            <span className="perm-doc-k">{s.id}</span>
            <span className="perm-doc-v">
              {s.endpoints}
              <span className="annot">{s.note}</span>
            </span>
          </div>
        ))}
      </div>
      <div className="action-row">
        <span className="foot-note">
          The session lasts one hour. Only a signature leaves your wallet.
        </span>
        <button
          className="btn btn-primary btn-lg"
          type="button"
          onClick={onConnect}
          disabled={connecting}
        >
          {connecting ? 'Connecting…' : 'Connect wallet'}
        </button>
      </div>
    </div>
  )
}

const NAV = [
  { to: '/developers', end: true, label: 'Overview' },
  { to: '/developers/keys', label: 'API keys' },
  { to: '/developers/usage', label: 'Usage' },
  { to: '/developers/docs', label: 'Docs' },
]

// Portal JWT survives route changes / remounts for its 1-hour lifetime. Without this the
// session lived in component state only, so leaving /developers showed "not connected" again.
const SESSION_KEY = 'vf_portal_session'
const SESSION_TTL_MS = 60 * 60 * 1000

function loadSession() {
  try {
    const s = JSON.parse(sessionStorage.getItem(SESSION_KEY))
    if (s?.jwt && s.expiresAt > Date.now()) return s
  } catch {
    /* corrupt/absent — fall through */
  }
  return null
}

export default function DevelopersLayout({ developersRead, read }) {
  const [session, setSession] = useState(loadSession) // { jwt, address, expiresAt }
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState('')

  async function onConnect() {
    try {
      setError('')
      setConnecting(true)
      const { address, signChallenge } = await connectWallet()
      const jwt = await signIn({ account: address, signChallenge })
      const s = { jwt, address, expiresAt: Date.now() + SESSION_TTL_MS }
      try {
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(s))
      } catch {
        // Storage blocked/full — keep the authenticated session in memory for this mount.
      }
      setSession(s)
    } catch (e) {
      setError(e.message)
    } finally {
      setConnecting(false)
    }
  }

  const gate = (el) =>
    session ? el : <ConnectGate connecting={connecting} onConnect={onConnect} />

  return (
    <div className="portal stage enter">
      <nav className="portal-nav" aria-label="Developer portal">
        {NAV.map((n) => (
          <NavLink
            key={n.label}
            to={n.to}
            end={n.end}
            className={({ isActive }) => (isActive ? 'active' : '')}
          >
            {n.label}
          </NavLink>
        ))}
        <div className="portal-nav-foot mono faint">
          {session ? `SEP-10, ${shortAddr(session.address)}` : 'Not connected'}
        </div>
      </nav>
      <div className="portal-main">
        {error && (
          <p
            role="alert"
            className="mono"
            style={{ marginBottom: 14, fontSize: 12, color: 'var(--danger)' }}
          >
            {error}
          </p>
        )}
        <Routes>
          <Route
            index
            element={<OverviewSection session={session} developersRead={developersRead ?? read} />}
          />
          <Route
            path="keys"
            element={gate(
              <KeysSection session={session} developersRead={developersRead ?? read} />
            )}
          />
          <Route
            path="usage"
            element={gate(
              <UsageSection session={session} developersRead={developersRead ?? read} />
            )}
          />
          <Route path="docs" element={<DocsSection />} />
          <Route path="*" element={<Navigate to="/developers" replace />} />
        </Routes>
      </div>
    </div>
  )
}
