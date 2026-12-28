// The whole signed-in workspace on sample data: real shell, real routes, no wallet and no network.
// Open /visual/?fixture=shell and click around; `route` picks the first page, `theme` the theme.
import { lazy, Suspense, useState } from 'react'
import { MemoryRouter, Navigate, Route, Routes, useNavigate } from 'react-router-dom'
import { Sidebar, TopBar } from '../src/components.jsx'
import { StrategyRoute } from '../src/components/strategy/StrategyRoute.jsx'
import HistoryPanel from '../src/screens/HistoryPanel.jsx'
import { buildCrewPersonas } from '../src/crew/buildCrewPersonas.js'
import { applyTheme } from '../src/design/theme.js'
import { buildMyMoneyModel } from '../src/money/myMoneyModel.js'
import { buildShellBalances } from '../src/money/shellBalances.js'
import { toActiveGrantView } from '../src/money/activeGrant.js'
import { SOROBAN_ACTIVE_VAULT_ADDRESS } from '../src/stellar/config.js'

const MyMoneyRoute = lazy(() =>
  import('../src/components/money/MyMoneyRoute.jsx').then((m) => ({ default: m.MyMoneyRoute }))
)
const CrewRoute = lazy(() =>
  import('../src/components/crew/CrewRoute.jsx').then((m) => ({ default: m.CrewRoute }))
)

const HOUR = 3_600_000
const DAY = 24 * HOUR
const NOW = Date.now()
const OWNER = 'GMMVISUALOWNERDJUQ7IYO7QJJBKWHXMLPQ2KABCVQDU5C2WTP6GZIRJ'
const TX = '7f3a9c1e5b2d8f4a6c0e9b7d3f1a5c8e2b4d6f8a0c1e3b5d7f9a2c4e6b8d0f1a'
const usdc = (units) => ({ token: 'USDC', units: String(units), decimals: 7 })

const SAMPLE_AGENTS = [
  ['CMMVISUALDEPOSITAGENTNAURNNAVHOA7SLIIKGAJFYGDVCPRX3TJCTF', 620_4000000n, '7500000000'],
  ['CMMVISUALBRIDGEAGENTTC7BKWIVVSRY5QJMLNYRIYENDJYGK4WTZ6OA', 380_1500000n, '4000000000'],
  ['CMMVISUALRECOVERYAGENTUE6SMT6NRAZILYIZUANKVMLZSMZUFWHOSK', 239_9500000n, '2500000000'],
].map(([address, units, cap]) => ({ address, units, cap }))

const agents = SAMPLE_AGENTS.map(({ address, units }) => ({
  address,
  scope: {
    state: 'known',
    value: {
      vault: SOROBAN_ACTIVE_VAULT_ADDRESS,
      revoked: false,
      expiry: Math.floor((NOW + 5 * DAY) / 1000),
    },
  },
  amount: usdc(units),
  executionStatus: 'idle',
  custody: { location: 'stellar-vault' },
  custodyBreakdown: [],
  problems: [],
}))

const discovery = {
  status: 'complete',
  networkId: 'stellar-testnet',
  owner: OWNER,
  agents: SAMPLE_AGENTS.map(({ address, cap }, runOrdinal) => ({
    address,
    creator: 'CCREWVISUALINDEXCREATORAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    createdLedger: 5551300 + runOrdinal,
    createdTxHash: TX,
    runId: `run-${runOrdinal}`,
    runOrdinal,
    grantTxHash: TX,
    provenance: {
      source: 'router-event',
      providerId: 'visual',
      endpointClass: 'live',
      generation: 'agent-v3',
    },
    discoverySources: ['agent-index-api'],
    scopeReadStatus: 'ok',
    vault: SOROBAN_ACTIVE_VAULT_ADDRESS,
    revoked: false,
    expiry: Math.floor((NOW + 5 * DAY) / 1000),
    authorized: true,
    cap,
    baseChildren: [],
  })),
}

const crew = buildCrewPersonas({ moneyAgents: agents, discovery })

const personaByAddress = new Map(
  crew.personas.flatMap((persona) =>
    persona.children.map((child) => [child.identity.address, persona])
  )
)

const model = buildMyMoneyModel({
  owner: OWNER,
  discovery,
  money: {
    confirmedTotal: { state: 'known', amount: usdc(1240_5000000n) },
    yield: { state: 'live', apy: 8.1 },
    earned: { state: 'unavailable', amount: null },
    unattributed: {},
    custodyBreakdown: { 'stellar-vault': '12405000000' },
    agentCount: 3,
    problemAgentCount: 0,
    agents,
    checkedAt: NOW,
    confirmedLedger: 5551400,
    confirmedBlock: null,
    source: 'stellar-rpc',
  },
  protection: {
    state: 'armed',
    authority: OWNER,
    mandateExpiry: Math.floor((NOW + 19 * HOUR) / 1000),
  },
  now: NOW,
})

const grant = toActiveGrantView({
  amount: 259_5000000n,
  grantedUnits: '15000000000',
  currentLedger: 5551400,
  expiryLedger: 5551400 + 86400,
  expiryAnchor: { confirmedLedger: 5551400 - 34560, confirmedAtSec: (NOW - 2 * DAY) / 1000 },
  nowMs: NOW,
})

// Share price drifting up over 30 days with small, deterministic wobble.
const series = Array.from({ length: 60 }, (_, i) => ({
  t: NOW - (59 - i) * (DAY / 2),
  pps: String(Math.round(10_300_000 + i * 1150 + Math.sin(i / 3) * 2600 + Math.sin(i * 1.7) * 900)),
}))

const keeperEvents = [
  {
    id: 'compound:1',
    kind: 'compound_executed',
    vaultName: 'Autofarm vault',
    totalGainUsdc: '4.82',
    pricePerShare: '1.0368',
    txHash: TX,
    timestamp: NOW - 12 * 60_000,
    closedAt: NOW - 12 * 60_000,
  },
  {
    id: 'compound:2',
    kind: 'compound_executed',
    vaultName: 'Autofarm vault',
    totalGainUsdc: '3.17',
    pricePerShare: '1.0361',
    txHash: TX,
    timestamp: NOW - 7 * HOUR,
    closedAt: NOW - 7 * HOUR,
  },
]

const PATHS = { home: '/home', strategy: '/strategy', crew: '/agent', history: '/history' }

function Workspace({ initialTheme }) {
  const navigate = useNavigate()
  const [theme, setTheme] = useState(() => applyTheme(initialTheme))
  const [extended, setExtended] = useState(true)
  const pickTheme = (next) => setTheme(applyTheme(next))
  return (
    <div
      className={`app ${extended ? 'sb-extended' : 'sb-minimized'}`}
      data-pocket-shell
      data-fixture="shell"
    >
      <Sidebar
        extended={extended}
        onToggle={() => setExtended((value) => !value)}
        agentCount={crew.activeCount}
        personas={crew.personas}
        balances={buildShellBalances({
          crew,
          walletBalance: { state: 'known', units: 3482_7500000n },
        })}
        walletConnected
        walletLabel="GMMVIS…ZIRJ"
        theme={theme}
      />
      <main id="main-content" className="main" tabIndex={-1} data-pocket-main>
        <TopBar
          onReset={() => navigate('/strategy')}
          walletPhase="upgraded"
          walletAddress={OWNER}
          walletLabel="GMMVIS…ZIRJ"
          theme={theme}
          onThemeChange={pickTheme}
        />
        <Suspense fallback={<div data-fixture-pending="true" />}>
          <Routes>
            <Route
              path="/home"
              element={
                <MyMoneyRoute
                  model={model}
                  agents={agents}
                  personaByAddress={personaByAddress}
                  onAction={() => navigate('/strategy')}
                  onOpenCrew={() => navigate('/agent')}
                  grant={grant}
                  onRevokeGrant={() => {}}
                  liveYield={{
                    liveApr: { state: 'live', aprPct: 8.12, asOf: NOW - 40_000 },
                    series,
                  }}
                  nowMs={NOW}
                />
              }
            />
            <Route
              path="/strategy"
              element={
                <StrategyRoute
                  stage="plan"
                  reached={['plan']}
                  connected
                  walletBalanceUnits={{ state: 'known', units: 3482_7500000n }}
                  vaultTotalShares="100000000000"
                  vaultTotalAssets="103680000000"
                  liveApr={{ state: 'live', aprPct: 8.12, asOf: NOW - 40_000 }}
                  onCustomizeSkill={() => {}}
                  onGenerate={async ({ amountUnits }) => ({
                    source: 'fallback',
                    sourceState: 'deterministic',
                    stellarUnits: String(amountUnits),
                    baseAllocations: [],
                  })}
                />
              }
            />
            <Route
              path="/agent"
              element={
                <CrewRoute
                  crew={crew}
                  model={model}
                  keeper={{
                    label: 'healthy',
                    lastHeartbeatAt: NOW - 30_000,
                    evidence: { source: 'keeper-events' },
                  }}
                  keeperEvents={keeperEvents}
                  decisions={[]}
                  onRenewMandate={() => {}}
                  onCancelAgent={() => {}}
                  onWithdrawAgent={() => {}}
                  onStartStrategy={() => navigate('/strategy')}
                />
              }
            />
            <Route
              path="/history"
              element={
                <div className="pc-route">
                  <HistoryPanel connectedAddress={OWNER} showBase={false} />
                </div>
              }
            />
            <Route path="*" element={<Navigate to="/home" replace />} />
          </Routes>
        </Suspense>
      </main>
    </div>
  )
}

export function ShellFixture({ theme, route }) {
  return (
    <MemoryRouter initialEntries={[PATHS[route] ?? '/home']}>
      <Workspace initialTheme={theme} />
    </MemoryRouter>
  )
}
