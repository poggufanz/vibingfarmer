// frontend/src/components/strategy/ProtectStage.test.jsx
// Strategy Task 11 (Pocket Crew redesign, Wave 5). Protect is the stage where the user authorizes
// a REAL wallet request -- no fake modal, no timeout, no simulated "Sign authorization" ceremony
// (see the header comment on ProtectStage.jsx for the full design rationale). This file proves:
// disconnected wallet choice, the non-claiming `checking` phase, fresh vs. reuse review content
// (friendly + technical copy from the SAME budget/scope data -- Step 2), the real wallet request
// starting while the UI stays in Protect, fail-closed advancement (only a confirmed result ever
// shows as confirmed), `Nothing moved` on any rejection/failure with Retry/Edit, the
// PermissionPhaseError rebuild-without-a-surprise-wallet-request rule, "unknown expiry cannot show
// reuse", and the usual keyboard/320px/reduced-motion/axe coverage.
// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { axe } from 'vitest-axe'
import * as axeMatchers from 'vitest-axe/matchers'
import { ProtectStage } from '../ProtectStage.jsx'
import { PermissionPhaseError } from '../../../strategy/permissionError.js'
// Fix loop 1 -- C1 (review finding): every fixture below used to substitute a human label
// ('USDC', 'Circle USDC (Base)') into `reviewedBudgets[].token` / `cap.token` / `headroom.token`
// -- a shape reusePreflight.js/grant.js can never actually produce (grant.js's `addrScVal` throws
// on anything that isn't a real Stellar Address). Importing the REAL production constants here
// means these fixtures are byte-identical to what the real producers emit, so the suite can see
// this class of defect instead of being structurally blind to it.
import { SOROBAN_TOKEN_ADDRESS } from '../../../stellar/config.js'
import { STELLAR_USDC_SAC } from '../../../stellar/cctpBurn.js'

expect.extend(axeMatchers)

afterEach(cleanup)

const here = path.dirname(fileURLToPath(import.meta.url))

// Real-CSS regression helper -- same technique PlanStage.test.jsx uses (jsdom resolves the
// cascade correctly even though it can't resolve var()), reused here for the same reason: proving
// a scoped override / the absence of an animation rule against the REAL shipped stylesheet.
const REAL_STYLESHEET = [
  fs.readFileSync(path.resolve(here, '../../../design/pocket-crew.css'), 'utf8'),
  fs.readFileSync(path.resolve(here, '../strategy.css'), 'utf8'),
].join('\n')

async function withRealStylesheet(run) {
  const styleEl = document.createElement('style')
  styleEl.textContent = REAL_STYLESHEET
  document.head.appendChild(styleEl)
  try {
    await run()
  } finally {
    styleEl.remove()
  }
}

// Real-layout 320px guard -- same mechanism as PlanStage.test.jsx's G1 guard (jsdom never runs
// layout at all: no scrollWidth, no grid-track sizing, no min-content). Launches a real Chromium
// binary against the REAL shipped style.css + pocket-crew.css + strategy.css.
const LEGACY_STYLESHEET = fs.readFileSync(path.resolve(here, '../../../../style.css'), 'utf8')
const GEIST_FONT_HREF =
  'file://' + path.resolve(here, '../../../../node_modules/@fontsource-variable/geist/index.css')

function buildLayoutHarnessHtml(bodyHtml) {
  return `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="${GEIST_FONT_HREF}">
<style>${LEGACY_STYLESHEET}</style>
<style>${REAL_STYLESHEET}</style>
</head><body>${bodyHtml}</body></html>`
}

const CHROMIUM_CANDIDATES = [
  undefined,
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/snap/bin/chromium',
]

async function launchRealChromium() {
  const { chromium } = await import('playwright-core')
  let lastErr
  for (const executablePath of CHROMIUM_CANDIDATES) {
    if (executablePath && !fs.existsSync(executablePath)) continue
    try {
      return await chromium.launch(
        executablePath ? { executablePath, args: ['--no-sandbox'] } : { args: ['--no-sandbox'] }
      )
    } catch (err) {
      lastErr = err
    }
  }
  throw new Error(`320px layout guard: no usable Chromium binary found (${lastErr?.message})`)
}

async function measureScrollWidthAt320(bodyHtml) {
  const browser = await launchRealChromium()
  try {
    const page = await browser.newPage()
    await page.setViewportSize({ width: 320, height: 1400 })
    await page.setContent(buildLayoutHarnessHtml(bodyHtml))
    return await page.evaluate(() => document.documentElement.scrollWidth)
  } finally {
    await browser.close()
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const NOW = 1_800_000_000
// The real vault deposit token (stellar/config.js's SOROBAN_TOKEN_ADDRESS) -- kept as its own
// named constant (rather than importing-and-using directly at every call site) so a fixture
// reading `token: TOKEN_ADDR` still reads as "a token", matching the shape reusePreflight.js's
// own AgentInit/PermissionDecisionV1 fields carry.
const TOKEN_ADDR = SOROBAN_TOKEN_ADDRESS
// The real CCTP bridge burn-source token (stellar/cctpBurn.js's STELLAR_USDC_SAC) -- a SECOND,
// genuinely different Stellar contract from TOKEN_ADDR, used below for the mixed-token fixtures
// (C1/I3): both are "USDC" to a human, but distinct on-chain assets, exactly the case the brief's
// mixed-token rule exists to keep distinguishable.
const BRIDGE_TOKEN_ADDR = STELLAR_USDC_SAC
const VAULT_ADDR = 'CDWHNHIHOGBPXAK23NCU37BCXRRHCNNCEG6IPE4Q7FXBYLTJ7UYYKM77'
const OWNER = 'GCIOUP4UJAAFDBJNP5DY5CFJHBLEKGLHZ5E2AYRIIQ5VOZFVSTPRYHNS'
const AGENT_1 = 'CCY452UMBSDG4VHHECJAW3T5Q5BUK5NJUK22IDI2MQBHAZLTIM256UAC'
const SECRET_REF = 'SECRET-CREDENTIAL-REF-MUST-NEVER-RENDER'

const PLAN_DEPOSIT_ONLY = Object.freeze({
  runId: 'run-1',
  planFingerprint: '0xplan1',
  amount: { token: 'USDC', units: '1000000000', decimals: 7 }, // 100 USDC
  agents: [
    {
      allocationId: 'run-1:deposit:0',
      kind: 'deposit',
      hostNetworkId: 'stellar-testnet',
      allocation: { token: 'USDC', units: '1000000000', decimals: 7 },
      cap: { token: 'USDC', units: '1000000000', decimals: 7 },
      periodSeconds: 3600,
      expiry: NOW + 3600,
      destination: 'Stellar deposit',
      children: [],
      instructions: 'Deposit into the Autofarm vault and hold.',
    },
  ],
  truth: { agentIsolationCount: 1, stellarVenueCount: 1, baseUsesProxyVaults: false },
})

const PLAN_WITH_BRIDGE = Object.freeze({
  ...PLAN_DEPOSIT_ONLY,
  amount: { token: 'USDC', units: '2000000000', decimals: 7 }, // 200 USDC
  agents: [
    ...PLAN_DEPOSIT_ONLY.agents,
    {
      allocationId: 'run-1:bridge:base',
      kind: 'bridge',
      hostNetworkId: 'stellar-testnet',
      allocation: { token: 'USDC', units: '1000000000', decimals: 7 },
      cap: { token: 'USDC', units: '1000000000', decimals: 7 },
      periodSeconds: 3600,
      expiry: NOW + 3600,
      destination: 'Base Sepolia bridge',
      children: [
        {
          allocationId: 'run-1:bridge:aave-v3',
          proxyTarget: 'aave-v3',
          destination: 'aave-v3',
          allocation: 100,
        },
      ],
      instructions:
        'Bridge USDC to the allowlisted Base custody proxies via Circle CCTP v2, then stop.',
    },
  ],
  truth: { agentIsolationCount: 2, stellarVenueCount: 1, baseUsesProxyVaults: true },
})

function reviewedAgentInit(over = {}) {
  return {
    allocationId: 'run-1:deposit:0',
    kind: 0,
    token: TOKEN_ADDR,
    target: VAULT_ADDR,
    cap: { token: TOKEN_ADDR, units: '1000000000', decimals: 7 },
    periodSeconds: 3600,
    // Exactly 3 periods ahead of NOW (3 * 3600 = 10800) so maxAtRisk (cap * ceil(periods)) is
    // distinctly 3x the per-period cap -- a boundary-equal fixture (1 period) couldn't tell a
    // reader (or a future reviewer) that this is really `maxAtRisk`, not just an echo of `cap`.
    expiry: NOW + 10800,
    signerFingerprint: '0xsig1',
    saltFingerprint: '0xsalt1',
    destinationDomain: 0,
    mintRecipient: null,
    ...over,
  }
}

function freshDecisionRaw(over = {}) {
  return {
    version: 1,
    runId: 'run-1',
    owner: OWNER,
    planFingerprint: '0xplan1',
    agentInitFingerprint: '0xagentinit1',
    checkedAt: NOW,
    reviewedBudgets: [{ token: TOKEN_ADDR, units: '1000000000', decimals: 7 }],
    durationSeconds: 86400,
    reviewedAgentInits: [reviewedAgentInit()],
    mode: 'fresh',
    confirmationCount: 1,
    grantReceiptFingerprint: null,
    allowanceExpiryProof: null,
    agents: [],
    freshReason: 'allowance-proof-missing',
    ...over,
  }
}

function reuseDecisionRaw(over = {}) {
  return {
    ...freshDecisionRaw(),
    mode: 'reuse',
    confirmationCount: 0,
    grantReceiptFingerprint: '0xreceipt1',
    allowanceExpiryProof: {
      gapFree: true,
      noLaterMutation: true,
      latestLedger: 1000,
      approvals: [{ amount: { token: TOKEN_ADDR, units: '900000000' } }],
    },
    freshReason: null,
    agents: [
      {
        allocationId: 'run-1:deposit:0',
        workerId: 'run-1:deposit:0',
        agentAddress: AGENT_1,
        headroom: { token: TOKEN_ADDR, units: '900000000', decimals: 7 },
        scopeExpiry: NOW + 7200,
        scopeFingerprint: '0xscope1',
        executionCredentialRef: SECRET_REF,
      },
    ],
    ...over,
  }
}

// Task 5 chunk C -- V3 fixtures. Shaped exactly as app.jsx's `onRetryPreflight` composes it (chunk
// C's own composition: `proveReusablePermission`'s raw return merged with `planFingerprint`/
// `reviewedBudgets`/`reviewedAgentInits`) -- ProtectStage never composes this itself, it only
// consumes whatever `onRetryPreflight` resolves with, so a correct test double must already carry
// all three the way the real composition does. Router V3 is dormant in production (no address in
// ROUTER_SCHEMAS); these fixtures exercise the UI's OWN handling of the shape, not the dormancy
// gate itself (permissionGrantV3.test.js/orchestrator.router.test.js already cover that).
const PERMISSION_ID = '0x' + '11'.repeat(32)
const SCOPE_ID = '0x' + '22'.repeat(32)
const EXECUTION_ID = '0x' + '33'.repeat(32)

function reviewedAgentInitV3(over = {}) {
  return {
    allocationId: 'run-1:deposit:0',
    kind: 0,
    token: TOKEN_ADDR,
    target: VAULT_ADDR,
    cap: { token: TOKEN_ADDR, units: '1000000000', decimals: 7 },
    periodSeconds: 3600,
    expiry: NOW + 10800,
    destinationDomain: 0,
    mintRecipient: null,
    ...over,
  }
}

function reuseDecisionV3Raw(over = {}) {
  return {
    version: 3,
    runId: 'run-1',
    owner: OWNER,
    router: 'CROUTERV30000000000000000000000000000000000000000000000',
    network: 'Test SDF Network ; September 2015',
    permissionId: PERMISSION_ID,
    mode: 'reuse',
    freshReason: null,
    scopeId: SCOPE_ID,
    // Fix round 1, Minor 2 (reviewer finding): app.jsx's composition adds `checkedAt` at the
    // moment the check resolves, mirroring V2's own `baseDecision.checkedAt` -- present here so
    // fixtures match what onRetryPreflight actually resolves with in production.
    checkedAt: NOW,
    // 200 USDC ceiling, 100 spent, 100 remaining -- confirmedSpent + remaining sums to the ceiling,
    // a deliberately internally-consistent fixture.
    mandateCeilingUnits: '2000000000',
    confirmedSpentUnits: '1000000000',
    remainingHeadroomUnits: '1000000000',
    liveUntilLedger: 1409000,
    planFingerprint: '0xplan1',
    reviewedBudgets: [{ token: TOKEN_ADDR, units: '1000000000', decimals: 7 }],
    reviewedAgentInits: [reviewedAgentInitV3()],
    durationSeconds: 86400,
    confirmationCount: 0,
    executions: [
      {
        executionId: EXECUTION_ID,
        runId: 'run-1',
        allocationId: 'run-1:deposit:0',
        scopeId: SCOPE_ID,
        amountUnits: '1000000000',
        agentAddress: AGENT_1,
      },
    ],
    approval: {
      plannedUnitsNow: '1000000000',
      mandateCeilingUnits: '2000000000',
      durationSeconds: 86400,
      currentLedger: 1400000,
      secondsPerLedger: 5,
      liveUntilLedger: 1409000,
    },
    agents: [],
    ...over,
  }
}

const AVAILABLE_WALLETS = ['VF Wallet', 'Freighter', 'xBull', 'Albedo']

function baseProps(overrides = {}) {
  return {
    plan: PLAN_DEPOSIT_ONLY,
    owner: OWNER,
    availableWallets: AVAILABLE_WALLETS,
    onConnectWallet: vi.fn().mockResolvedValue(OWNER),
    onRetryPreflight: vi.fn().mockResolvedValue(freshDecisionRaw()),
    onRequestGrant: vi.fn().mockResolvedValue({ agentAddresses: [AGENT_1] }),
    onConfirmReuse: vi.fn().mockResolvedValue({ agentAddresses: [AGENT_1] }),
    onEditPlan: vi.fn(),
    ...overrides,
  }
}

async function checkPermission() {
  fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
  await screen.findByRole('button', { name: /Authorize with wallet|Continue/ })
}

// Task 6 (Pocket Crew design alignment) -- the "Protect recompose" tests below use their own
// small render helper + a `planFixture` alias onto the file's existing PLAN_DEPOSIT_ONLY fixture
// (this file had no shared render helper before this task -- every earlier test calls
// `render(<ProtectStage {...baseProps(overrides)} />)` directly; this wraps that same call).
const planFixture = PLAN_DEPOSIT_ONLY

function renderProtectStage(overrides = {}) {
  return render(<ProtectStage {...baseProps(overrides)} />)
}

describe('ProtectStage — disconnected: wallet choice', () => {
  it('lists every available wallet and offers a real connect action', () => {
    render(<ProtectStage {...baseProps({ owner: null })} />)
    const text = document.body.textContent
    for (const name of AVAILABLE_WALLETS) expect(text).toContain(name)
    expect(screen.queryByRole('button', { name: 'Check my permission' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Connect wallet' })).toBeTruthy()
  })

  it('shows only the wallets the caller reports as available', () => {
    render(
      <ProtectStage {...baseProps({ owner: null, availableWallets: ['VF Wallet', 'Freighter'] })} />
    )
    const text = document.body.textContent
    expect(text).toContain('VF Wallet')
    expect(text).toContain('Freighter')
    expect(text).not.toContain('xBull')
    expect(text).not.toContain('Albedo')
  })

  it('calls the real connect action on click -- no fake picker UI of its own', async () => {
    const onConnectWallet = vi.fn().mockResolvedValue(OWNER)
    render(<ProtectStage {...baseProps({ owner: null, onConnectWallet })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Connect wallet' }))
    expect(onConnectWallet).toHaveBeenCalledTimes(1)
  })
})

describe('ProtectStage — preflight `checking` makes no confirmation claim', () => {
  it('shows a neutral checking notice with zero confirmation language and no action buttons', async () => {
    const gen = deferred()
    const onRetryPreflight = vi.fn().mockReturnValue(gen.promise)
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))

    expect(screen.queryByText(/confirmation/i)).toBeNull()
    expect(screen.queryByRole('button', { name: /Authorize with wallet|Continue/ })).toBeNull()
    expect(screen.getByRole('status')).toBeTruthy()

    gen.resolve(freshDecisionRaw())
    await screen.findByRole('button', { name: 'Authorize with wallet' })
  })
})

describe('ProtectStage — fresh review content (Step 2: friendly + technical copy, same data)', () => {
  it('presents reviewed crew permissions as one readable surface', async () => {
    render(<ProtectStage {...baseProps()} />)
    await checkPermission()

    const lanes = screen.getByRole('list', { name: 'Reviewed crew permissions' })
    expect(lanes.classList.contains('pc-agent-lanes--review')).toBe(true)
    expect(within(lanes).getByText('Sprout')).toBeTruthy()
    expect(lanes.querySelector('.pc-protect-agent-avatar').getAttribute('src')).toBe(
      '/brand/agents/sprout.svg'
    )
    expect(within(lanes).getByRole('img', { name: 'Planned agent, Planned' })).toBeTruthy()
    expect(within(lanes).getByText(/Cap per period: 100\.00 USDC/)).toBeTruthy()
    expect(within(lanes).queryByText(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/)).toBeNull()
  })

  it('keeps reviewed persona art decorative while AgentMark is the accessible identity', async () => {
    render(<ProtectStage {...baseProps()} />)
    await checkPermission()

    const lanes = screen.getByRole('list', { name: 'Reviewed crew permissions' })
    const lane = lanes.querySelector('.pc-agent-lane')
    const persona = lane.querySelector('.pc-protect-agent-avatar')
    expect(persona.getAttribute('alt')).toBe('')
    expect(persona.getAttribute('aria-hidden')).toBe('true')
    expect(within(lane).getByRole('img', { name: 'Planned agent, Planned' })).toBeTruthy()
  })

  it('shows one confirmation, the intended amount, headroom, nominal exposure, duration, and per-agent facts', async () => {
    render(<ProtectStage {...baseProps()} />)
    await checkPermission()

    const confirmationBlock = screen.getByText(/This needs 1 wallet confirmation/).parentElement
    expect(confirmationBlock).toBeTruthy()
    // Scoped to the confirmation block (not a bare page-wide query): final-review's ceiling-card
    // typography split (F2 bundle) added a SECOND element rendering this exact "100 USDC" string
    // (the total-amount line at the top of the ceiling card, same real number by design), so an
    // unscoped `getByText` would now throw "multiple elements found" here.
    expect(within(confirmationBlock).getByText('100 USDC')).toBeTruthy() // plan.amount, the intended amount
    expect(screen.getByText(/Headroom after granting: 100 USDC/)).toBeTruthy()
    // maxAtRisk: cap 100 USDC * ceil(10800/3600 periods) = 300 USDC (see reviewedAgentInit's comment).
    expect(screen.getByText(/Worst case.*300 USDC/)).toBeTruthy()
    expect(screen.getByText(/Valid for 24 hours/)).toBeTruthy()
    expect(screen.getByText(/Cap per period: 100\.00 USDC/)).toBeTruthy()
    expect(screen.getByText(/Expires/)).toBeTruthy()
    expect(screen.getByText(/separate session key/i)).toBeTruthy()
    expect(screen.getByText(/stopped on its own/i)).toBeTruthy()
    expect(screen.getByText(/Network fee sponsored by fee-bump relay/i)).toBeTruthy()
  })

  it('does not collapse a mixed Stellar allowance + exact bridge budget into one misleading total', async () => {
    // C1 (review finding): both rows use REAL, DIFFERENT Stellar contract addresses (the vault
    // deposit token and the CCTP bridge's burn-source token) -- the exact production shape. The
    // old fixture substituted human labels directly ('USDC', 'Circle USDC (Base)'), a shape
    // reusePreflight.js/grant.js can never emit, which is why this test could pass even while the
    // shipped code rendered a raw 56-char address where "Circle USDC" now correctly appears.
    const onRetryPreflight = vi.fn().mockResolvedValue(
      freshDecisionRaw({
        reviewedBudgets: [
          { token: TOKEN_ADDR, units: '1000000000', decimals: 7 },
          { token: BRIDGE_TOKEN_ADDR, units: '500000000', decimals: 7 },
        ],
      })
    )
    render(<ProtectStage {...baseProps({ plan: PLAN_WITH_BRIDGE, onRetryPreflight })} />)
    await checkPermission()

    // Both budget rows render distinctly, as human symbols -- never the raw contract address...
    expect(screen.getByText(/Headroom after granting: 100 USDC/)).toBeTruthy()
    expect(screen.getByText(/Headroom after granting: 50 Circle USDC/)).toBeTruthy()
    // ...and nothing on screen presents their sum (150) as a single ceiling/total.
    expect(screen.queryByText(/150/)).toBeNull()
    // The one true "intended amount" still comes from the reviewed plan, unaffected by budget rows.
    // Scoped (see the test above for why): the ceiling card's own total-amount line renders this
    // SAME real "200 USDC" string by design (it mirrors plan.amount), which would otherwise make
    // an unscoped `getByText` ambiguous.
    const confirmationBlock = screen.getByText(/This needs 1 wallet confirmation/).parentElement
    expect(within(confirmationBlock).getByText('200 USDC')).toBeTruthy()
  })

  // Strategy Task 14 fix round 2 (reviewer finding, concern 4): this guard used to scope itself to
  // `.pc-support-content` -- the one sub-element Strategy Task 11's review happened to name -- so
  // the SAME Critical could resurface at a different site (the confirmation-count MoneyFigure,
  // `.pc-strategy-decision`, a sibling of `.pc-support-content`) and stay green (Strategy Task 14's
  // I-4). Widened to scan the WHOLE rendered Protect surface for the class of defect, not an
  // enumerated subset of sites: strip every technical disclosure (Owner decision #19's one
  // sanctioned place for a raw identifier -- `.pc-technical-details`/`.pc-technical`) and assert no
  // Stellar CONTRACT address (`C` + 55 base32 chars -- SEP-41 tokens are always contracts, matching
  // scval.js's addrScVal boundary) survives anywhere else, a real Stellar G-account identity (e.g.
  // an agent address) is a different, intentionally-visible thing and not what this guards.
  // Fix round 2, Important 2 (reviewer finding): `\b` word boundaries can silently fail to match
  // when a contract address abuts another word character in concatenated `textContent` (a digit,
  // or another base32 letter right after it) -- and a bare `.not.toMatch()` only ever checks the
  // FIRST match, so a second, genuinely new leak sitting right next to an already-expected one
  // would never be seen. Global, no boundaries, and the caller collects the FULL match set via
  // `.match(RE)` (an array of every non-overlapping match) and asserts it against an explicit
  // expected set -- never merely "absent".
  const STELLAR_CONTRACT_RE = /C[A-Z2-7]{55}/g

  it('C1: no raw Stellar contract address survives anywhere on the friendly Protect surface (only inside a technical disclosure)', async () => {
    // plan.amount.token is resolved defensively via tokenSymbol() at its one render site
    // (ProtectStage.jsx's confirmation-count MoneyFigure) regardless of what today's one real
    // caller (PlanStage.jsx, always the literal 'USDC') happens to pass -- same principle as the
    // reviewedBudgets/reviewedAgentInits resolution a few lines above. PLAN_DEPOSIT_ONLY's own
    // `amount.token` is already the literal 'USDC', so it cannot exercise that defensive path
    // either way -- a guard built on it would pass whether or not the resolution code even
    // existed. A real contract address here is what actually proves it (mutation-verified: see
    // the Task 14 fix-round-2 report -- reverting the resolution at ProtectStage.jsx:334 makes
    // exactly this assertion fail).
    const planWithRealTopLevelToken = {
      ...PLAN_DEPOSIT_ONLY,
      amount: { token: TOKEN_ADDR, units: '1000000000', decimals: 7 },
    }
    const onRetryPreflight = vi.fn().mockResolvedValue(freshDecisionRaw())
    const { container } = render(
      <ProtectStage {...baseProps({ plan: planWithRealTopLevelToken, onRetryPreflight })} />
    )
    await checkPermission()

    const friendlySurface = container.cloneNode(true)
    friendlySurface.querySelectorAll('.pc-technical-details, .pc-technical').forEach((el) => {
      el.remove()
    })
    expect(friendlySurface.textContent).toContain('USDC')
    // Fresh mode renders no `agentAddress` at all (no agent is deployed yet), so the expected set
    // is empty -- any match here, of ANY contract, is a leak.
    expect(friendlySurface.textContent.match(STELLAR_CONTRACT_RE) || []).toEqual([])
    expect(friendlySurface.textContent).not.toContain(TOKEN_ADDR)
  })

  // C1 extended, Important 2: a reused Soroban agent C-address is a technical contract fact, not
  // a friendly wallet identity. It stays visible in an expanded technical disclosure (and wraps
  // at narrow widths), while the friendly clone contains no raw contract address.
  it('C1 extended, Important 2: the V2 and V3 reuse states keep agentAddress only in technical disclosure', async () => {
    const NO_BOUNDARY_CONTRACT_RE = /C[A-Z2-7]{55}/g
    const matchesIn = (node) => (node.textContent.match(NO_BOUNDARY_CONTRACT_RE) || []).sort()

    const v2Decision = reuseDecisionRaw()
    const { container: v2Container, unmount: unmountV2 } = render(
      <ProtectStage {...baseProps({ onRetryPreflight: vi.fn().mockResolvedValue(v2Decision) })} />
    )
    await checkPermission()
    const v2Friendly = v2Container.cloneNode(true)
    v2Friendly.querySelectorAll('.pc-technical-details, .pc-technical').forEach((el) => el.remove())
    expect(matchesIn(v2Friendly)).toEqual([])
    expect(v2Friendly.textContent).not.toContain(TOKEN_ADDR)
    expect(v2Container.querySelector('.pc-technical-details')?.textContent).toContain(AGENT_1)
    unmountV2()

    const v3Decision = reuseDecisionV3Raw()
    const { container: v3Container } = render(
      <ProtectStage {...baseProps({ onRetryPreflight: vi.fn().mockResolvedValue(v3Decision) })} />
    )
    await checkPermission()
    const v3Friendly = v3Container.cloneNode(true)
    v3Friendly.querySelectorAll('.pc-technical-details, .pc-technical').forEach((el) => el.remove())
    expect(matchesIn(v3Friendly)).toEqual([])
    expect(v3Friendly.textContent).not.toContain(TOKEN_ADDR)
    expect(
      Array.from(v3Container.querySelectorAll('.pc-technical-details')).some((details) =>
        details.textContent.includes(v3Decision.executions[0].agentAddress)
      )
    ).toBe(true)
  })

  it('I3: "Cap per period" and "Worst case" label from EACH agent\'s own reviewed cap token, never plan.amount.token', async () => {
    // A genuine mixed-token plan: the deposit agent is budgeted in TOKEN_ADDR (-> "USDC"), the
    // bridge agent in a DIFFERENT real Stellar contract, BRIDGE_TOKEN_ADDR (-> "Circle USDC") --
    // while plan.amount.token stays the generic 'USDC' literal for both. Before the I3 fix, both
    // rows read `plan.amount.token` and were therefore identically (and for the bridge row,
    // wrongly) labelled "USDC" regardless of which contract each agent was actually capped in.
    const bridgeReviewed = reviewedAgentInit({
      allocationId: 'run-1:bridge:base',
      token: BRIDGE_TOKEN_ADDR,
      cap: { token: BRIDGE_TOKEN_ADDR, units: '500000000', decimals: 7 },
    })
    const onRetryPreflight = vi
      .fn()
      .mockResolvedValue(
        freshDecisionRaw({ reviewedAgentInits: [reviewedAgentInit(), bridgeReviewed] })
      )
    render(<ProtectStage {...baseProps({ plan: PLAN_WITH_BRIDGE, onRetryPreflight })} />)
    await checkPermission()

    expect(screen.getByText(/Worst case for agent 1.*300 USDC/)).toBeTruthy()
    expect(screen.getByText(/Worst case for agent 2.*150 Circle USDC/)).toBeTruthy()
    expect(screen.getByText(/Cap per period: 100\.00 USDC/)).toBeTruthy()
    expect(screen.getByText(/Cap per period: 50\.00 Circle USDC/)).toBeTruthy()
  })

  it('lets the user choose the duration preset before checking', async () => {
    const onRetryPreflight = vi
      .fn()
      .mockResolvedValue(freshDecisionRaw({ durationSeconds: 604800 }))
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: '7 days' }))
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Authorize with wallet' })
    expect(onRetryPreflight).toHaveBeenCalledWith({ durationSeconds: 604800 })
    expect(screen.getByText(/Valid for 7 days/)).toBeTruthy()
    expect(screen.getByText('Permission lifetime: 7 days')).toBeTruthy()
    expect(
      screen.getByText(
        'Stellar stores this as an agent timestamp and an allowance ledger cutoff derived from the same lifetime.'
      )
    ).toBeTruthy()
  })
})

describe('ProtectStage — reuse review content', () => {
  it('uses the exact reused address persona instead of the provisional plan slot', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionRaw())
    render(
      <ProtectStage
        {...baseProps({ onRetryPreflight })}
        personaByAddress={{
          [AGENT_1]: { id: 'mochi', name: 'Mochi', avatar: '/brand/agents/mochi.svg' },
        }}
      />
    )
    await checkPermission()

    const boundRow = screen.getByText(AGENT_1).closest('[data-agent-address]')
    expect(boundRow).toBeTruthy()
    expect(within(boundRow).getByText('Mochi')).toBeTruthy()
    expect(within(boundRow).queryByText('Sprout')).toBeNull()
    const persona = boundRow.querySelector('.pc-protect-agent-avatar')
    expect(persona.getAttribute('src')).toBe('/brand/agents/mochi.svg')
    expect(persona.getAttribute('alt')).toBe('')
    expect(persona.getAttribute('aria-hidden')).toBe('true')
    const mark = within(boundRow).getByRole('img', { name: 'Existing agent, Existing' })
    expect(mark.getAttribute('data-identity-phase')).toBe('reused')
    expect(mark.getAttribute('data-identity-key')).toBe(AGENT_1)
  })

  it('preserves reused headroom units beyond Number precision', async () => {
    const units = '9007199254740993'
    const onRetryPreflight = vi.fn().mockResolvedValue(
      reuseDecisionRaw({
        agents: [
          { ...reuseDecisionRaw().agents[0], headroom: { token: TOKEN_ADDR, units, decimals: 7 } },
        ],
      })
    )
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()

    expect(screen.getByText(`Headroom: 900719925.4740993 USDC`)).toBeTruthy()
    const perAgentRow = Array.from(document.querySelectorAll('.pc-ceiling-rows li')).find((li) =>
      li.textContent.startsWith('Per crew member')
    )
    expect(perAgentRow.textContent).toBe('Per crew member900719925.47 USDC cap')
  })

  it('shows 0 wallet confirmations and the exact reused agents/headroom/expiry', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionRaw())
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()

    expect(screen.getByText(/0 wallet confirmations/)).toBeTruthy()
    expect(screen.getByText(AGENT_1)).toBeTruthy()
    expect(screen.getByText(/Headroom: 90 USDC/)).toBeTruthy()
    expect(screen.getByText(/Expires/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy()
    // Fix round 1 -- F3 (review finding): the ceiling card (heading + 4-row list) used to be
    // written out separately in each of the two mutually-exclusive branches; it is now one hoisted
    // element rendered from both. The "fresh review content" describe block below already covers
    // the `.pc-support` branch (plus the F2 human-date test above); this line is this file's only
    // coverage of the `.pc-protect-limit` (reuse) branch actually rendering it too.
    expect(screen.getByText('Stops working')).toBeTruthy()
    expect(screen.getByText(/Stops future access/)).toBeTruthy()
    expect(screen.getByText('Withdrawal is separate')).toBeTruthy()
    expect(screen.queryByText('Cancel any time')).toBeNull()
    expect(screen.queryByText('1 signature')).toBeNull()
  })

  it('never renders the secret execution credential reference', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionRaw())
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()
    expect(document.body.textContent).not.toContain(SECRET_REF)
  })

  it('I: unknown expiry cannot show reuse -- falls back to a re-check, never a 0-confirmation CTA', async () => {
    const badReuse = reuseDecisionRaw({
      agents: [{ ...reuseDecisionRaw().agents[0], scopeExpiry: undefined }],
    })
    const onRetryPreflight = vi.fn().mockResolvedValue(badReuse)
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Check again' })

    expect(screen.queryByText(/0 wallet confirmations/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    expect(screen.getByText(/Could not confirm your existing permission/)).toBeTruthy()
  })
})

describe('ProtectStage — Task 5 chunk C: the reusable ceiling control (routerVersion={3} only)', () => {
  it('defaults byte-for-byte to plannedUnitsNow (plan.amount.units) -- not merely numerically equal', () => {
    render(<ProtectStage {...baseProps({ routerVersion: 3 })} />)
    const input = screen.getByLabelText('Reusable spending ceiling')
    // Fix round 1, Critical 2 (reviewer finding): `input.value` is `ceilingDraft`, not the
    // COMMITTED `ceilingUnits` the byte-for-byte constraint is actually about -- asserting on it
    // let a sub-committed-state buffer slip through invisibly (mutating `ceilingUnits` alone, and
    // leaving `ceilingDraft` untouched, stayed green under the old assertion). `data-ceiling-units`
    // exposes the real committed value; string identity, not a numeric comparison, so an implicit
    // buffer, a re-serialization through Number, or any rounding still breaks this.
    expect(input.getAttribute('data-ceiling-units') === PLAN_DEPOSIT_ONLY.amount.units).toBe(true)
    expect(screen.getByText(/Applies 100 USDC/)).toBeTruthy()
  })

  // Fix round 2, Minor 2 (reviewer finding): the test above uses `'1000000000'`, which round-trips
  // through `Number` exactly -- so `useState(String(Number(plan.amount.units)))`, the precise
  // transformation the brief's "no... re-serialization through Number" rule names, stayed green
  // against it. A fixture whose digit count exceeds 2^53 (9,007,199,254,740,992) does NOT survive
  // that round-trip, so THIS is the one that actually discriminates it.
  it('defaults byte-for-byte to plannedUnitsNow even beyond Number precision (2^53) -- discriminates a Number re-serialization', () => {
    const bigPlan = {
      ...PLAN_DEPOSIT_ONLY,
      amount: { token: 'USDC', units: '9007199254740993', decimals: 7 },
    }
    render(<ProtectStage {...baseProps({ plan: bigPlan, routerVersion: 3 })} />)
    const input = screen.getByLabelText('Reusable spending ceiling')
    expect(input.getAttribute('data-ceiling-units')).toBe('9007199254740993')
  })

  it('accepts an explicit raise above plannedUnitsNow -- raising exposure is a deliberate edit', () => {
    render(<ProtectStage {...baseProps({ routerVersion: 3 })} />)
    const input = screen.getByLabelText('Reusable spending ceiling')
    fireEvent.change(input, { target: { value: '2000000000' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(input.getAttribute('data-ceiling-units')).toBe('2000000000')
    expect(screen.getByText(/Applies 200 USDC/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Check my permission' }).disabled).toBe(false)
  })

  it('rejects an edit below plannedUnitsNow -- the committed ceiling never moves', () => {
    render(<ProtectStage {...baseProps({ routerVersion: 3 })} />)
    const input = screen.getByLabelText('Reusable spending ceiling')
    fireEvent.change(input, { target: { value: '1' } })
    expect(screen.getByRole('alert').textContent).toMatch(/cannot be lower/i)
    // The committed value -- what a caller would actually apply -- never moved, even though the
    // input itself still shows what the user typed (so they can see and fix it).
    expect(input.value).toBe('1')
    expect(input.getAttribute('data-ceiling-units')).toBe(PLAN_DEPOSIT_ONLY.amount.units)
    expect(screen.getByText(/Applies 100 USDC/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Check my permission' }).disabled).toBe(true)
  })

  it('rejects a non-canonical value (fractional, signed, or non-numeric)', () => {
    render(<ProtectStage {...baseProps({ routerVersion: 3 })} />)
    const input = screen.getByLabelText('Reusable spending ceiling')
    fireEvent.change(input, { target: { value: '12.5' } })
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Check my permission' }).disabled).toBe(true)
  })

  it('a rejected edit does not call onRetryPreflight with anything -- the Check button is disabled, not silently proceeding on a bad value', () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(freshDecisionRaw())
    render(<ProtectStage {...baseProps({ onRetryPreflight, routerVersion: 3 })} />)
    const input = screen.getByLabelText('Reusable spending ceiling')
    fireEvent.change(input, { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    expect(onRetryPreflight).not.toHaveBeenCalled()
  })
})

describe('ProtectStage — Task 5 chunk C: V3 reuse review (executions, four figures)', () => {
  it('renders cumulative ceiling, confirmed spend, remaining headroom, and the absolute ledger expiry as a plain ledger sequence -- never through the wall-clock formatter', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionV3Raw())
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()

    expect(screen.getByText('Existing permission: Available')).toBeTruthy()
    expect(screen.getByText('Confirmation count: 0.')).toBeTruthy()
    expect(document.querySelector('.pc-ceiling-total-label').textContent).toBe('Cumulative ceiling')
    expect(document.querySelector('.pc-ceiling-total-amount').textContent).toBe('200 USDC')

    const rows = () => Array.from(document.querySelectorAll('.pc-ceiling-rows li'))
    const spentRow = rows().find((li) => li.textContent.startsWith('Confirmed spend'))
    const headroomRow = rows().find((li) => li.textContent.startsWith('Remaining headroom'))
    const ledgerRow = rows().find((li) => li.textContent.startsWith('Ledger expiry'))
    expect(spentRow.textContent).toBe('Confirmed spend100 USDC')
    expect(headroomRow.textContent).toBe('Remaining headroom100 USDC')
    expect(ledgerRow.textContent).toBe('Ledger expiryledger 1409000')
    // Never a date/time string -- a ledger sequence is not a Unix-seconds instant.
    expect(ledgerRow.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    // Fix round 1, Minor 2 (reviewer finding): V2's own Rice block carries this exact freshness
    // stamp -- an on-chain-proven figure with no as-of timestamp was a regression against V2's own
    // standard on this same surface.
    expect(screen.getByText(/^As of/)).toBeTruthy()
  })

  it('renders one row per V3 execution with its own bound agent address and amount', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionV3Raw())
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()

    expect(screen.getByText(AGENT_1)).toBeTruthy()
    expect(screen.getByText(/Moves 100\.00 USDC/)).toBeTruthy()
  })

  it('renders one row per allocation for a multi-allocation V3 permission, each bound to its OWN agent/amount/token by ALLOCATION IDENTITY, not array position', async () => {
    // The second allocation deliberately uses a DIFFERENT real Stellar contract (BRIDGE_TOKEN_ADDR,
    // "Circle USDC") at different decimals -- an execution-to-reviewedAgentInit lookup keyed by
    // ARRAY POSITION rather than `allocationId` would still pass a same-token fixture (nothing to
    // tell position and identity apart), so this isolates the identity binding the same way the
    // file's own I3 test does for V2.
    const decision = reuseDecisionV3Raw({
      reviewedAgentInits: [
        reviewedAgentInitV3(),
        reviewedAgentInitV3({
          allocationId: 'run-1:deposit:1',
          token: BRIDGE_TOKEN_ADDR,
          cap: { token: BRIDGE_TOKEN_ADDR, units: '500000000', decimals: 7 },
        }),
      ],
      executions: [
        reuseDecisionV3Raw().executions[0],
        {
          executionId: '0x' + '44'.repeat(32),
          runId: 'run-1',
          allocationId: 'run-1:deposit:1',
          scopeId: SCOPE_ID,
          amountUnits: '500000000',
          agentAddress: 'CV3AGENT2000000000000000000000000000000000000000000000',
        },
      ],
    })
    const onRetryPreflight = vi.fn().mockResolvedValue(decision)
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()

    expect(screen.getByText(AGENT_1)).toBeTruthy()
    expect(screen.getByText('CV3AGENT2000000000000000000000000000000000000000000000')).toBeTruthy()
    expect(screen.getByText(/Moves 100\.00 USDC/)).toBeTruthy()
    expect(screen.getByText(/Moves 50\.00 Circle USDC/)).toBeTruthy()
  })

  it('never renders scopeId, permissionId, or executionId outside a technical disclosure', async () => {
    const decision = reuseDecisionV3Raw()
    const onRetryPreflight = vi.fn().mockResolvedValue(decision)
    const { container } = render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()

    const friendlySurface = container.cloneNode(true)
    friendlySurface.querySelectorAll('.pc-technical-details, .pc-technical').forEach((el) => {
      el.remove()
    })
    expect(friendlySurface.textContent).not.toContain(decision.scopeId)
    expect(friendlySurface.textContent).not.toContain(decision.permissionId)
    expect(friendlySurface.textContent).not.toContain(decision.executions[0].executionId)
    // ...but they ARE present somewhere, inside a technical disclosure -- proves the guard is
    // exercising real content, not merely the absence of anything.
    expect(container.textContent).toContain(decision.scopeId)
    expect(container.textContent).toContain(decision.permissionId)
    expect(container.textContent).toContain(decision.executions[0].executionId)
  })

  it('a V3 decision with no executions cannot show reuse -- falls back to a re-check, never a 0-confirmation CTA', async () => {
    const badReuse = reuseDecisionV3Raw({ executions: [] })
    const onRetryPreflight = vi.fn().mockResolvedValue(badReuse)
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Check again' })

    expect(screen.queryByText(/0 wallet confirmations/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    expect(screen.queryByText(/Cumulative ceiling/)).toBeNull()
  })

  it('a V3 decision with a malformed liveUntilLedger cannot show reuse -- falls back to a re-check', async () => {
    const badReuse = reuseDecisionV3Raw({ liveUntilLedger: undefined })
    const onRetryPreflight = vi.fn().mockResolvedValue(badReuse)
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Check again' })
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    // Fix round 1, Minor 1 (reviewer finding): the always-visible boundary sentence must fall back
    // to the SAME neutral phrasing V2 already uses for unknown expiry, never "at ledger undefined".
    expect(screen.getByText(/stops on an unknown time/i)).toBeTruthy()
  })

  // Fix round 1, Important 1 (reviewer finding). The reviewer probed this by hand: a decision with
  // `reviewedBudgets: []` rendered "Cumulative ceiling NaN undefined", "Confirmed spend NaN
  // undefined", "Remaining headroom NaN undefined" -- with an ENABLED Continue button. This proves
  // `reuseIsUsable`'s V3 branch now treats that as unusable rather than presenting garbage figures
  // as ready to approve.
  it('a V3 decision with no reviewedBudgets cannot show reuse -- never renders NaN/undefined figures with an enabled Continue', async () => {
    const badReuse = reuseDecisionV3Raw({ reviewedBudgets: [] })
    const onRetryPreflight = vi.fn().mockResolvedValue(badReuse)
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Check again' })
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    expect(screen.queryByText(/NaN/)).toBeNull()
    expect(screen.queryByText(/Cumulative ceiling/)).toBeNull()
  })

  // Fix round 1, Important 1 (reviewer finding). The reviewer probed this by hand: an execution
  // whose `allocationId` has no matching `reviewedAgentInits` entry crashed the render entirely
  // (`buildAmountDisplayMap` -> `BigInt(NaN)`). Proves it now fails closed to the re-check warning
  // instead of throwing.
  it('a V3 decision with an execution that has no reviewed init cannot show reuse -- never throws', async () => {
    const badReuse = reuseDecisionV3Raw({
      executions: [
        { ...reuseDecisionV3Raw().executions[0], allocationId: 'run-1:deposit:unreviewed' },
      ],
    })
    const onRetryPreflight = vi.fn().mockResolvedValue(badReuse)
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    // If the render crashed (the pre-fix behaviour), this would time out/error instead of finding
    // the fallback -- reaching it is the proof nothing threw.
    await screen.findByRole('button', { name: 'Check again' })
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
  })

  it.each([
    ['agent address', { agentAddress: undefined }],
    ['blank agent address', { agentAddress: '   ' }],
    ['execution ID', { executionId: undefined }],
    ['scope ID', { scopeId: undefined }],
  ])('a V3 execution missing its %s cannot show reuse', async (_label, patch) => {
    const badReuse = reuseDecisionV3Raw({
      executions: [{ ...reuseDecisionV3Raw().executions[0], ...patch }],
    })
    const onRetryPreflight = vi.fn().mockResolvedValue(badReuse)
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Check again' })
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    expect(screen.queryByText(/Confirmation count: 0/)).toBeNull()
  })

  it.each([
    ['noncanonical amount units', { amountUnits: '12.5' }],
    ['missing amount units', { amountUnits: undefined }],
    ['mismatched execution scope', { scopeId: 'other-scope' }],
  ])('a V3 execution with %s cannot show reuse', async (_label, patch) => {
    const badReuse = reuseDecisionV3Raw({
      executions: [{ ...reuseDecisionV3Raw().executions[0], ...patch }],
    })
    const onRetryPreflight = vi.fn().mockResolvedValue(badReuse)
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Check again' })
    expect(screen.getByText(/Existing permission: Unavailable/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    expect(screen.queryByText(/Confirmation count: 0/)).toBeNull()
  })

  it.each([
    ['missing confirmation count', { confirmationCount: undefined }],
    ['nonzero confirmation count', { confirmationCount: 1 }],
  ])('a V3 decision with %s cannot show reuse', async (_label, over) => {
    const badReuse = reuseDecisionV3Raw(over)
    const onRetryPreflight = vi.fn().mockResolvedValue(badReuse)
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Check again' })
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    expect(screen.queryByText(/Confirmation count: 0/)).toBeNull()
    expect(screen.getByText(/Existing permission: Unavailable/)).toBeTruthy()
  })

  it.each([
    ['missing permission ID', { permissionId: undefined }],
    ['blank permission ID', { permissionId: '   ' }],
    ['missing scope ID', { scopeId: undefined }],
    ['blank scope ID', { scopeId: '   ' }],
    ['missing checked-at timestamp', { checkedAt: undefined }],
  ])('a V3 decision with %s cannot show reuse', async (_label, over) => {
    const badReuse = reuseDecisionV3Raw(over)
    const onRetryPreflight = vi.fn().mockResolvedValue(badReuse)
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Check again' })
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    expect(screen.queryByText(/Confirmation count: 0/)).toBeNull()
  })

  // Fix round 2 (reviewer finding, new Important): the canonical-units guard on
  // `mandateCeilingUnits`/`confirmedSpentUnits`/`remainingHeadroomUnits` shipped with no test that
  // could fail -- round 1's report credited it to "the same `if` chain" as the reviewedBudgets
  // check above, which is false (they are separate `if` statements). Reproduced the reviewer's own
  // probes: a fractional units string crashes `BigInt()`, `undefined` crashes it too, and a
  // leading-zero string is non-canonical but numerically parseable, so it would otherwise render a
  // wrong-but-plausible figure with Continue enabled. All three must fail closed instead.
  it.each([
    ['a fractional mandateCeilingUnits', { mandateCeilingUnits: '12.5' }],
    ['an undefined remainingHeadroomUnits', { remainingHeadroomUnits: undefined }],
    ['a leading-zero confirmedSpentUnits', { confirmedSpentUnits: '0100' }],
  ])(
    'a V3 decision with %s cannot show reuse -- never throws, never renders a wrong figure with an enabled Continue',
    async (_label, over) => {
      const badReuse = reuseDecisionV3Raw(over)
      const onRetryPreflight = vi.fn().mockResolvedValue(badReuse)
      render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
      fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
      await screen.findByRole('button', { name: 'Check again' })
      expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
      expect(screen.queryByText(/Cumulative ceiling/)).toBeNull()
    }
  )

  it('a V3 reuse decision still calls onConfirmReuse (never onRequestGrant) on Continue', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionV3Raw())
    const onRequestGrant = vi.fn().mockResolvedValue({ agentAddresses: [AGENT_1] })
    const onConfirmReuse = vi.fn().mockResolvedValue({ agentAddresses: [AGENT_1] })
    render(<ProtectStage {...baseProps({ onRetryPreflight, onRequestGrant, onConfirmReuse })} />)
    await checkPermission()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await screen.findByText('Confirmed')
    expect(onConfirmReuse).toHaveBeenCalledTimes(1)
    expect(onRequestGrant).not.toHaveBeenCalled()
  })
})

describe('ProtectStage — Task 5 chunk C: dormancy -- the live V2 surface renders unchanged', () => {
  // Fix round 1, Critical 1 (reviewer finding): neither pre-fix dormancy test covered the
  // `select` phase -- the ONE phase every real V2 user actually reaches before a decision exists
  // -- so the ceiling control rendering there unconditionally (a false claim: V2's
  // `funding_router.grant` has no cumulative-ceiling concept) went unproven. `routerVersion`
  // defaults to `null` here (no override), exactly what `app.jsx` passes today.
  it('the LIVE pre-check phase (no routerVersion override, matching production) renders no ceiling control and is never disabled by it', () => {
    render(<ProtectStage {...baseProps()} />)
    expect(screen.queryByLabelText('Reusable spending ceiling')).toBeNull()
    expect(screen.queryByText(/most this permission can ever move/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Check my permission' }).disabled).toBe(false)
  })

  it('a decision carrying no V3 fields renders the SAME reuse surface as before -- no V3 rows appear', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionRaw())
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()

    expect(screen.queryByText(/Cumulative ceiling/)).toBeNull()
    expect(screen.queryByText(/Confirmed spend/)).toBeNull()
    expect(screen.queryByText(/Remaining headroom/)).toBeNull()
    expect(screen.queryByText(/Ledger expiry/)).toBeNull()
    expect(screen.queryByText('Permission technical details')).toBeNull()
    expect(screen.queryByText('Execution technical details')).toBeNull()
    // The pre-existing V2 content is untouched -- same ceilingCard, same "As of", same agent row.
    expect(screen.getByText('Ceiling')).toBeTruthy()
    expect(screen.getByText(/Headroom: 90 USDC/)).toBeTruthy()
    expect(screen.getByText(/^As of/)).toBeTruthy()
  })

  it('the boundary sentence keeps its pre-existing human-date expiry for a V2 decision -- never the V3 ledger phrasing', async () => {
    render(<ProtectStage {...baseProps()} />)
    await checkPermission()
    const boundarySentence = screen.getByText(/stops on/i)
    expect(boundarySentence.textContent).not.toMatch(/ledger/i)
  })

  it('the boundary sentence states the V3 ledger-sequence expiry honestly -- never a fabricated wall-clock date', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionV3Raw())
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()
    const boundarySentence = screen.getByText(/stops at ledger/i)
    expect(boundarySentence.textContent).toMatch(/stops at ledger 1409000/)
    // No ISO date, no "an unknown time" -- a ledger sequence pretending to be a wall-clock instant
    // is exactly the misread this figure must avoid.
    expect(boundarySentence.textContent).not.toMatch(/unknown time/)
    expect(boundarySentence.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}/)
  })
})

describe('ProtectStage — Base always shows fresh + the full mandate trust disclosure', () => {
  const BASE_KERNEL = '0x0000000000000000000000000000000000000aa1'
  const baseMandateView = {
    status: 'ready',
    ready: true,
    primaryCopy:
      'For 7 days, the relayer-held key may repeatedly approve and deposit up to 10,000 USDC per call into allowlisted Base Sepolia custody proxies, while this smart account has funds. It cannot withdraw.',
    durationDays: 7,
    perCallCap: { usdc: '10,000', cumulative: false, nonCumulative: true },
    repeatedCalls: true,
    allowedActions: ['Circle USDC approve', 'YieldRouter deposit'],
    destination: 'allowlisted Base Sepolia custody proxies',
    kernelAddress: BASE_KERNEL,
    validUntilSeconds: NOW + 7 * 86400,
    evidence: { stellarOwner: OWNER },
    technicalDisclosure: 'The relayer holds the session key. Binding ID: bind-1.',
    renewalCopy: 'Renew the mandate before its expiry to continue using Base testnet.',
    revokeCopy:
      'Deleting or revoking the VF relayer copy does not invalidate another copied key before the on-chain timestamp policy expires.',
    outageCopy:
      'If the relayer has an outage, Base is unavailable until its health check succeeds.',
  }

  it('shows the full trust disclosure regardless of phase, and the decision is always fresh', async () => {
    const onRetryPreflight = vi
      .fn()
      .mockResolvedValue(freshDecisionRaw({ freshReason: 'base-required' }))
    render(
      <ProtectStage {...baseProps({ plan: PLAN_WITH_BRIDGE, onRetryPreflight, baseMandateView })} />
    )

    // Present even before the user checks permission -- Base's trust story is not conditional on
    // the fresh/reuse outcome, since a bridge leg always forces fresh anyway.
    expect(screen.getByText(baseMandateView.technicalDisclosure)).toBeTruthy()
    expect(screen.getByText(baseMandateView.renewalCopy)).toBeTruthy()
    expect(screen.getByText('Base Sepolia proxy. Custody only. No protocol yield.')).toBeTruthy()

    await checkPermission()
    expect(screen.getByText(/This needs 1 wallet confirmation/)).toBeTruthy() // fresh, never reuse
    expect(screen.getByText(baseMandateView.technicalDisclosure)).toBeTruthy()
  })

  it('renders the source-backed setup boundary before the passive mandate-manager link', () => {
    render(<ProtectStage {...baseProps({ plan: PLAN_WITH_BRIDGE, baseMandateView })} />)

    expect(screen.getByText(baseMandateView.primaryCopy)).toBeTruthy()
    expect(screen.getByText(OWNER)).toBeTruthy()
    expect(screen.getByText(BASE_KERNEL)).toBeTruthy()
    expect(screen.getByText(/Relayer-held session key/i)).toBeTruthy()
    expect(screen.getByText(/Circle USDC approve.*YieldRouter deposit/i)).toBeTruthy()
    expect(screen.getByText('10,000 USDC per call, non-cumulative')).toBeTruthy()
    expect(screen.getAllByText('7 days').length).toBeGreaterThan(0)
    expect(screen.getByText(/while this smart account has funds/i)).toBeTruthy()
    expect(screen.getByText(/It cannot withdraw/i)).toBeTruthy()
    expect(screen.getByText(baseMandateView.renewalCopy)).toBeTruthy()
    expect(screen.getByText(baseMandateView.revokeCopy)).toBeTruthy()
    expect(screen.getByText(baseMandateView.outageCopy)).toBeTruthy()
    expect(screen.getByText('Base Sepolia proxy. Custody only. No protocol yield.')).toBeTruthy()

    const managerLink = screen.getByRole('link', { name: /Base mandate settings/i })
    expect(managerLink.getAttribute('href')).toBe('/settings?tab=wallet#base-mandate')
    expect(managerLink.getAttribute('data-action')).toBeNull()
  })

  it('fails closed for an unavailable mandate and does not render stale capabilities', () => {
    render(
      <ProtectStage
        {...baseProps({
          plan: PLAN_WITH_BRIDGE,
          baseMandateView: {
            ...baseMandateView,
            status: 'unavailable',
            ready: false,
          },
        })}
      />
    )

    expect(screen.getByText('Base mandate details are unavailable right now.')).toBeTruthy()
    expect(screen.queryByText(baseMandateView.primaryCopy)).toBeNull()
    expect(screen.queryByText(/10,000 USDC per call/i)).toBeNull()
    expect(screen.getByText('Base Sepolia proxy. Custody only. No protocol yield.')).toBeTruthy()
    expect(screen.getByRole('link', { name: /Base mandate settings/i })).toBeTruthy()
  })

  it('fails closed when a ready mandate omits required source fields', () => {
    render(
      <ProtectStage
        {...baseProps({
          plan: PLAN_WITH_BRIDGE,
          baseMandateView: {
            ...baseMandateView,
            evidence: {},
            allowedActions: [],
            durationDays: null,
            kernelAddress: null,
          },
        })}
      />
    )

    expect(screen.getByText('Base mandate details are unavailable right now.')).toBeTruthy()
    expect(screen.queryByText(baseMandateView.primaryCopy)).toBeNull()
    expect(screen.queryByText(BASE_KERNEL)).toBeNull()
    expect(screen.queryByText('Relayer-held session key')).toBeNull()
    expect(screen.getByText('Base Sepolia proxy. Custody only. No protocol yield.')).toBeTruthy()
  })

  it('allowlists the public Base view and never renders secret or capability-shaped fields', () => {
    const secretSentinels = [
      'BASE-CAPABILITY-SENTINEL',
      'BASE-PRIVATE-KEY-SENTINEL',
      'BASE-SESSION-PRIVATE-KEY-SENTINEL',
    ]
    render(
      <ProtectStage
        {...baseProps({
          plan: PLAN_WITH_BRIDGE,
          baseMandateView: {
            ...baseMandateView,
            capability: secretSentinels[0],
            privateKey: secretSentinels[1],
            sessionPrivateKey: secretSentinels[2],
            evidence: {
              ...baseMandateView.evidence,
              capability: secretSentinels[0],
              privateKey: secretSentinels[1],
              sessionPrivateKey: secretSentinels[2],
            },
          },
        })}
      />
    )

    for (const sentinel of secretSentinels) {
      expect(document.body.textContent).not.toContain(sentinel)
    }
    expect(screen.getByText(baseMandateView.primaryCopy)).toBeTruthy()
  })

  it('fails closed when ready evidence expands the approved action or destination boundary', () => {
    render(
      <ProtectStage
        {...baseProps({
          plan: PLAN_WITH_BRIDGE,
          baseMandateView: {
            ...baseMandateView,
            allowedActions: ['Circle USDC approve', 'YieldRouter deposit', 'YieldRouter withdraw'],
            destination: 'untrusted Base pool',
          },
        })}
      />
    )

    expect(screen.getByText('Base mandate details are unavailable right now.')).toBeTruthy()
    expect(screen.queryByText(/YieldRouter withdraw/)).toBeNull()
    expect(screen.queryByText('untrusted Base pool')).toBeNull()
  })
})

describe('ProtectStage — permission presentation stays source-backed', () => {
  it('uses the decision mode and source confirmation count without unsafe fallback copy', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(freshDecisionRaw({ confirmationCount: 2 }))
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()

    expect(screen.getByText(/This needs 2 wallet confirmations/)).toBeTruthy()
    expect(screen.getByText(/Stops future access/)).toBeTruthy()
    expect(screen.getByText('Withdrawal is separate')).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/Cancel any time|forever|\beverything\b/i)
    expect(screen.queryByText('1 signature')).toBeNull()
  })

  it('does not invent zero-confirmation reuse when source proof is unavailable', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(
      reuseDecisionRaw({
        grantReceiptFingerprint: null,
        allowanceExpiryProof: null,
      })
    )
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Check again' })

    expect(screen.queryByText(/0 wallet confirmations/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
  })

  it('does not offer a fresh authorization action when the source count is unavailable', async () => {
    const onRetryPreflight = vi
      .fn()
      .mockResolvedValue(freshDecisionRaw({ confirmationCount: null }))
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Check again' })

    expect(screen.queryByRole('button', { name: 'Authorize with wallet' })).toBeNull()
    expect(screen.queryByText(/This needs \d+ wallet confirmation/)).toBeNull()
  })

  it.each([
    ['rejected', { mode: 'rejected', confirmationCount: 1 }],
    ['unknown', { mode: 'unrecognized', confirmationCount: 0 }],
  ])('renders a resolved %s decision as unavailable with no action', async (_label, over) => {
    const onRetryPreflight = vi.fn().mockResolvedValue(freshDecisionRaw(over))
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Check again' })

    expect(screen.getByText('Permission unavailable: Unavailable')).toBeTruthy()
    expect(screen.getAllByText('Permission details are unavailable.').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Authorize with wallet' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    expect(screen.queryByText(/wallet confirmation/)).toBeNull()
  })

  it.each([null, {}])(
    'does not crash when a fresh decision carries non-array reviewedAgentInits (%s)',
    async (reviewedAgentInits) => {
      const onRetryPreflight = vi.fn().mockResolvedValue(freshDecisionRaw({ reviewedAgentInits }))
      render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
      fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
      await screen.findByRole('button', { name: 'Check again' })

      expect(screen.getByText('Fresh grant: Unavailable')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Authorize with wallet' })).toBeNull()
    }
  )

  it('renders a malformed fresh decision as unavailable instead of projecting an available grant', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(
      freshDecisionRaw({
        reviewedAgentInits: [
          reviewedAgentInit({ cap: { token: TOKEN_ADDR, units: 'bad', decimals: 7 } }),
        ],
      })
    )
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Check again' })

    expect(screen.getByText('Fresh grant: Unavailable')).toBeTruthy()
    expect(screen.queryByText(/wallet confirmation/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Authorize with wallet' })).toBeNull()
    const announcement = document.querySelector(
      '[aria-live="polite"][data-testid="protect-live-region"]'
    )
    expect(announcement?.textContent).not.toContain('wallet confirmation')
    expect(announcement?.textContent).toContain('Permission details are unavailable.')
  })

  it('keeps the source count and mode visible after a rejected fresh request', async () => {
    const onRequestGrant = vi.fn().mockRejectedValue(new Error('User declined access'))
    render(<ProtectStage {...baseProps({ onRequestGrant })} />)
    await checkPermission()
    fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))
    await screen.findByText('Nothing moved')

    expect(screen.getByText(/This needs 1 wallet confirmation/)).toBeTruthy()
    expect(screen.queryByText('0 wallet confirmations')).toBeNull()
  })

  it('maps poisoned dependency errors to fixed failure copy', async () => {
    const poisoned = 'CAPABILITY_PRIVATE_KEY_SENTINEL_AUTHORIZATION'
    const onRequestGrant = vi.fn().mockRejectedValue(new Error(poisoned))
    render(<ProtectStage {...baseProps({ onRequestGrant })} />)
    await checkPermission()
    fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))
    await screen.findByText('Nothing moved')

    expect(document.body.textContent).not.toContain(poisoned)
    expect(screen.getByText('The wallet request did not complete. Nothing moved.')).toBeTruthy()
  })

  it('announces the source-backed permission status in a polite live region', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(freshDecisionRaw({ confirmationCount: 2 }))
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()

    const announcement = document.querySelector(
      '[aria-live="polite"][data-testid="protect-live-region"]'
    )
    expect(announcement?.textContent).toContain('Fresh grant: 2 wallet confirmations required.')
  })
})

describe('ProtectStage — the real wallet request begins while the UI stays in Protect', () => {
  it('calls onRequestGrant synchronously on click and stays on the Protect surface with no dialog', async () => {
    const gen = deferred()
    const onRequestGrant = vi.fn().mockReturnValue(gen.promise)
    render(<ProtectStage {...baseProps({ onRequestGrant })} />)
    await checkPermission()

    fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))
    expect(onRequestGrant).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Protect this run')).toBeTruthy() // still in Protect, no navigation away
    expect(document.querySelector('[role="dialog"]')).toBeNull() // no fake modal/ceremony
    expect(screen.queryByText(/Sign authorization/)).toBeNull()

    gen.resolve({ agentAddresses: [AGENT_1] })
    await screen.findByText('Confirmed')
  })
})

describe('ProtectStage — only a confirmed result advances; nothing optimistic', () => {
  it('shows nothing "confirmed" until onRequestGrant actually resolves', async () => {
    const gen = deferred()
    const onRequestGrant = vi.fn().mockReturnValue(gen.promise)
    render(<ProtectStage {...baseProps({ onRequestGrant })} />)
    await checkPermission()
    fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))

    expect(screen.queryByText('Confirmed')).toBeNull()
    expect(screen.queryByText(AGENT_1)).toBeNull()

    gen.resolve({ agentAddresses: [AGENT_1] })
    await screen.findByText('Confirmed')
    expect(screen.getByText(AGENT_1)).toBeTruthy()
  })

  it('never shows confirmed when the request is rejected', async () => {
    const onRequestGrant = vi.fn().mockRejectedValue(new Error('User declined access'))
    render(<ProtectStage {...baseProps({ onRequestGrant })} />)
    await checkPermission()
    fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))
    await screen.findByText('Nothing moved')
    expect(screen.queryByText('Confirmed')).toBeNull()
  })
})

describe('ProtectStage — rejection/failure says "Nothing moved" and offers Retry/Edit', () => {
  it('separates the failed-state actions and uses stronger borders', async () => {
    await withRealStylesheet(async () => {
      const onRequestGrant = vi.fn().mockRejectedValue(new Error('nope'))
      render(<ProtectStage {...baseProps({ onRequestGrant })} />)
      await checkPermission()
      fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))
      await screen.findByText('Nothing moved')

      const failure = document.querySelector('.pc-protect-failure')
      const actions = failure?.querySelector('.pc-protect-failure-actions')
      expect(getComputedStyle(failure?.querySelector('.pc-status-notice')).borderTopWidth).toBe(
        '2px'
      )
      expect(getComputedStyle(actions).gap).toBe('var(--pc-space-3)')
      expect(getComputedStyle(actions?.querySelector('.pc-button')).borderTopWidth).toBe('2px')
    })
  })

  it('preserves the plan and review, shows Nothing moved verbatim, and retries the SAME wallet request', async () => {
    const onRequestGrant = vi
      .fn()
      .mockRejectedValueOnce(new Error('User declined access'))
      .mockResolvedValueOnce({ agentAddresses: [AGENT_1] })
    render(<ProtectStage {...baseProps({ onRequestGrant })} />)
    await checkPermission()
    fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))
    await screen.findByText('Nothing moved')

    // Review facts are preserved, not wiped. Scoped (see the "fresh review content" describe
    // block above): the ceiling card's own total-amount line renders this SAME "100 USDC" string.
    const confirmationBlock = screen.getByText(/This needs 1 wallet confirmation/).parentElement
    expect(within(confirmationBlock).getByText('100 USDC')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Edit plan' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRequestGrant).toHaveBeenCalledTimes(2) // retried the grant directly, no re-preflight
    await screen.findByText('Confirmed')
  })

  it('Edit plan calls onEditPlan', async () => {
    const onEditPlan = vi.fn()
    const onRequestGrant = vi.fn().mockRejectedValue(new Error('nope'))
    render(<ProtectStage {...baseProps({ onEditPlan, onRequestGrant })} />)
    await checkPermission()
    fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))
    await screen.findByText('Nothing moved')
    fireEvent.click(screen.getByRole('button', { name: 'Edit plan' }))
    expect(onEditPlan).toHaveBeenCalledTimes(1)
  })
})

describe('ProtectStage — I2: fresh and reuse authorize through distinct actions', () => {
  it('the fresh review calls onRequestGrant, and never onConfirmReuse', async () => {
    const onRequestGrant = vi.fn().mockResolvedValue({ agentAddresses: [AGENT_1] })
    const onConfirmReuse = vi.fn().mockResolvedValue({ agentAddresses: [AGENT_1] })
    render(<ProtectStage {...baseProps({ onRequestGrant, onConfirmReuse })} />)
    await checkPermission()

    fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))
    await screen.findByText('Confirmed')
    expect(onRequestGrant).toHaveBeenCalledTimes(1)
    expect(onConfirmReuse).not.toHaveBeenCalled()
  })

  it("the reuse review calls onConfirmReuse, and never onRequestGrant -- a single shared action would dispatch GRANT_REQUESTED into REUSE_CONFIRMED's guard and deadlock the flow", async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionRaw())
    const onRequestGrant = vi.fn().mockResolvedValue({ agentAddresses: [AGENT_1] })
    const onConfirmReuse = vi.fn().mockResolvedValue({ agentAddresses: [AGENT_1] })
    render(<ProtectStage {...baseProps({ onRetryPreflight, onRequestGrant, onConfirmReuse })} />)
    await checkPermission()

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await screen.findByText('Confirmed')
    expect(onConfirmReuse).toHaveBeenCalledTimes(1)
    expect(onRequestGrant).not.toHaveBeenCalled()
  })
})

describe('ProtectStage — PermissionPhaseError rebuilds a fresh review, never a surprise wallet request', () => {
  it('from the initial preflight: Retry re-checks, never opens the wallet', async () => {
    const onRetryPreflight = vi
      .fn()
      .mockRejectedValueOnce(
        new PermissionPhaseError({ phase: 'preflight', code: 'X', message: 'stale' })
      )
      .mockResolvedValueOnce(freshDecisionRaw())
    const onRequestGrant = vi.fn().mockResolvedValue({ agentAddresses: [AGENT_1] })
    render(<ProtectStage {...baseProps({ onRetryPreflight, onRequestGrant })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByText('Nothing moved')

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetryPreflight).toHaveBeenCalledTimes(2)
    expect(onRequestGrant).not.toHaveBeenCalled() // no surprise wallet request
    await screen.findByRole('button', { name: 'Authorize with wallet' })
  })

  it('from reuse revalidation: Retry rebuilds via preflight, never re-calls the wallet-requesting action directly', async () => {
    const onRetryPreflight = vi
      .fn()
      .mockResolvedValueOnce(reuseDecisionRaw())
      .mockResolvedValueOnce(freshDecisionRaw())
    // Reuse revalidation failures surface through onConfirmReuse (I2) -- onRequestGrant, the
    // fresh-grant wallet action, must never even be called on this path.
    const onConfirmReuse = vi.fn().mockRejectedValueOnce(
      new PermissionPhaseError({
        phase: 'reuse-revalidation',
        code: 'Y',
        message: 'evidence changed',
      })
    )
    const onRequestGrant = vi.fn().mockResolvedValue({ agentAddresses: [AGENT_1] })
    render(<ProtectStage {...baseProps({ onRetryPreflight, onConfirmReuse, onRequestGrant })} />)
    await checkPermission()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await screen.findByText('Nothing moved')
    expect(onConfirmReuse).toHaveBeenCalledTimes(1)
    expect(onRequestGrant).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetryPreflight).toHaveBeenCalledTimes(2)
    // The stale reuse decision must not still be on screen (it was proven stale).
    await screen.findByRole('button', { name: 'Authorize with wallet' })
    expect(screen.queryByText(/0 wallet confirmations/)).toBeNull()
    // Retry never re-invoked the reuse-confirming action on its own.
    expect(onConfirmReuse).toHaveBeenCalledTimes(1)
  })
})

describe('ProtectStage — testnet pool pre-sign rejection shows the pool message', () => {
  it.each([
    ['READ_FAILED', 'Pool condition cannot be checked right now. Please try again shortly.'],
    ['VAULT_STOPPED', 'Deposits are temporarily paused.'],
    ['POOL_INACTIVE', 'The pool is not accepting deposits safely right now.'],
    [
      'POOL_FULL',
      'The pool is too full and withdrawals may be delayed. Deposits reopen when utilization falls below 85%.',
    ],
    ['EXIT_NOT_COVERED', 'The pool cash cannot cover the vault position for withdrawal.'],
  ])('shows the %s pool message plus Nothing moved.', async (code, message) => {
    const onRequestGrant = vi
      .fn()
      .mockRejectedValue(new PermissionPhaseError({ phase: 'preflight', code, message }))
    render(<ProtectStage {...baseProps({ onRequestGrant })} />)
    await checkPermission()

    fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))
    await screen.findByText(`${message} Nothing moved.`)
    expect(screen.queryByText('The permission is no longer current. Nothing moved.')).toBeNull()
    expect(onRequestGrant).toHaveBeenCalledTimes(1)
  })

  it('keeps the old generic preflight message for non-pool preflight codes', async () => {
    const onRequestGrant = vi.fn().mockRejectedValue(
      new PermissionPhaseError({
        phase: 'preflight',
        code: 'VF_PERMISSION_STALE',
        message: 'internal stale detail',
      })
    )
    render(<ProtectStage {...baseProps({ onRequestGrant })} />)
    await checkPermission()

    fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))
    await screen.findByText('The permission is no longer current. Nothing moved.')
    expect(screen.queryByText(/internal stale detail/)).toBeNull()
  })
})

describe('ProtectStage — no fake modal, no timeout, no simulated ceremony', () => {
  it('source contains no Dialog usage, no setTimeout, and no "Sign authorization" ceremony copy', () => {
    const source = fs.readFileSync(path.resolve(here, '../ProtectStage.jsx'), 'utf8')
    expect(source).not.toMatch(/setTimeout|setInterval/)
    expect(source).not.toMatch(/<Dialog|Dialog>/)
    expect(source).not.toMatch(/Sign authorization/)
  })

  it('no component in this surface sets an inline style or an inline animation', () => {
    const source = fs.readFileSync(path.resolve(here, '../ProtectStage.jsx'), 'utf8')
    expect(source).not.toMatch(/style=|animation/i)
  })
})

describe('ProtectStage — keyboard operability and long values', () => {
  it('exposes every interactive control as a native, keyboard-operable element', async () => {
    render(<ProtectStage {...baseProps()} />)
    for (const el of screen.getAllByRole('button')) expect(el.tagName).toBe('BUTTON')
    await checkPermission()
    for (const el of screen.getAllByRole('button')) expect(el.tagName).toBe('BUTTON')
  })

  it('renders a very large reviewed amount without truncating or crashing', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(
      freshDecisionRaw({
        reviewedAgentInits: [
          reviewedAgentInit({ cap: { token: TOKEN_ADDR, units: '123456789012345', decimals: 7 } }),
        ],
      })
    )
    const bigPlan = {
      ...PLAN_DEPOSIT_ONLY,
      amount: { token: 'USDC', units: '123456789012345', decimals: 7 },
      agents: [
        {
          ...PLAN_DEPOSIT_ONLY.agents[0],
          cap: { token: 'USDC', units: '123456789012345', decimals: 7 },
        },
      ],
    }
    render(<ProtectStage {...baseProps({ plan: bigPlan, onRetryPreflight })} />)
    await checkPermission()
    // Foundation MoneyFigure groups the integer portion while preserving the canonical decimal
    // string exactly, so this proves the huge value is not silently rounded, dropped, or crashed.
    // Scoped: the ceiling card's own total-amount line renders this SAME string (it mirrors
    // plan.amount by design), which would otherwise make an unscoped query ambiguous.
    const confirmationBlock = screen.getByText(/This needs 1 wallet confirmation/).parentElement
    expect(within(confirmationBlock).getByText('12,345,678.9012345 USDC')).toBeTruthy()
  })

  // Fix round 1, Minor 3 (reviewer finding): the three V3 headline figures use the SAME
  // `unitsToDisplay(...).toLocaleString()` pattern as V2's own `totalAmountText` (parity, not a
  // new bug -- `buildAmountDisplayMap` exists for MULTI-row splits, not single aggregate figures),
  // but that pattern was only ever proven not to crash/truncate on the fresh-mode figure above.
  // Extends the same proof to the V3 reuse state's own three figures.
  it('renders very large V3 headline figures (cumulative ceiling, confirmed spend, remaining headroom) without truncating or crashing', async () => {
    const bigUnits = '123456789012345'
    const onRetryPreflight = vi.fn().mockResolvedValue(
      reuseDecisionV3Raw({
        mandateCeilingUnits: bigUnits,
        confirmedSpentUnits: bigUnits,
        remainingHeadroomUnits: bigUnits,
      })
    )
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()
    expect(document.querySelector('.pc-ceiling-total-amount').textContent).toBe(
      '12345678.9012345 USDC'
    )
  })

  it('renders a long technical fingerprint inside a disclosure without losing any of it', async () => {
    const longFingerprint = '0x' + 'a1b2c3d4'.repeat(8) // 66 chars, matches a real sha256 hex length
    const onRetryPreflight = vi.fn().mockResolvedValue(
      freshDecisionRaw({
        reviewedAgentInits: [reviewedAgentInit({ signerFingerprint: longFingerprint })],
      })
    )
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()
    const details = document.querySelector('.pc-technical-details summary')
    fireEvent.click(details)
    // The fingerprint shares a <p> with its "Session key fingerprint: " label -- getByText's
    // default exact-match compares the WHOLE element's text content, so a regex (not the bare
    // fingerprint string) is the correct matcher here, not a sign of broken-up text.
    expect(screen.getByText(new RegExp(longFingerprint))).toBeTruthy()
  })
})

describe('ProtectStage — disclosure typography', () => {
  // Owner decision #19 (Wave 6 carry): the Foundation-level default for the disclosure container
  // itself flipped to the body face -- a disclosure's own caption is UI chrome, and its body is not
  // reliably technical (PlanStage's editable instructions prove that). What DOES need to stay mono
  // on THIS surface is the raw values inside it (fingerprint/token contract/target), which
  // ProtectStage.jsx now marks individually with `.pc-technical`. This replaces the old container-
  // level pin (which asserted the CONTAINER computed mono) with a pin on the actual values, plus an
  // explicit assertion that the container itself is NOT mono -- so a regression in either direction
  // (container silently back to mono, or a value losing its .pc-technical mark) goes red.
  it("unlike Plan's editable-instructions case, this surface's raw values (fingerprint/contract IDs) stay mono via .pc-technical even though the container itself is the friendly body face", async () => {
    await withRealStylesheet(async () => {
      render(<ProtectStage {...baseProps()} />)
      await checkPermission()
      const summary = document.querySelector('.pc-technical-details-summary')
      fireEvent.click(summary)
      const body = document.querySelector('.pc-technical-details-body')
      expect(getComputedStyle(summary).fontFamily).toBe('var(--font-body)')
      expect(getComputedStyle(body).fontFamily).toBe('var(--font-body)')
      const values = body.querySelectorAll('.pc-technical')
      expect(values.length).toBeGreaterThanOrEqual(3) // fingerprint, token contract, target
      for (const value of values) {
        expect(getComputedStyle(value).fontFamily).toBe('var(--font-mono)')
      }
    })
  })
})

// Fix round 1 -- F1 (review finding): `.pc-ceiling-rows li`'s shared border-bottom literal
// (rgb(23 37 31 / 18%), a dark-ink line) is correct on `.pc-protect-limit`'s always-light Rice
// surface but effectively invisible on `.pc-support`'s near-black default-forest-theme surface --
// asserted against the raw CSS source (not getComputedStyle) because jsdom's CSS engine does not
// reliably parse modern space-separated rgb() values with alpha.
describe('ProtectStage — F1: ceiling row separator visible on both surface polarities', () => {
  it('overrides the ceiling row separator to the theme --pc-line token on .pc-support, leaving .pc-protect-limit on its light-Rice-tuned literal', () => {
    const css = fs.readFileSync(path.resolve(here, '../strategy.css'), 'utf8')
    expect(css).toMatch(
      /\.pc-support\s+\.pc-ceiling-rows\s+li\s*\{[^}]*border-bottom-color:\s*var\(--pc-line\)/
    )
  })
})

describe('ProtectStage — exact canonical per-agent amounts', () => {
  it('preserves a non-divisible reviewed cap without reconstructing a rounded display amount', async () => {
    // The exact repro from the review: 100 USDC split 3 ways at 7 decimals leaves one agent with
    // 333333334 units (33.3333334 USDC raw).
    const onRetryPreflight = vi.fn().mockResolvedValue(
      freshDecisionRaw({
        reviewedAgentInits: [
          reviewedAgentInit({ cap: { token: TOKEN_ADDR, units: '333333334', decimals: 7 } }),
        ],
      })
    )
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()

    const perAgentRow = Array.from(document.querySelectorAll('.pc-ceiling-rows li')).find((li) =>
      li.textContent.startsWith('Per crew member')
    )
    expect(perAgentRow.textContent).toBe('Per crew member33.33 USDC cap')
  })

  it('preserves the reuse-mode headroom cap exactly', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(
      reuseDecisionRaw({
        agents: [
          {
            ...reuseDecisionRaw().agents[0],
            headroom: { token: TOKEN_ADDR, units: '333333334', decimals: 7 },
          },
        ],
      })
    )
    render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()

    const perAgentRow = Array.from(document.querySelectorAll('.pc-ceiling-rows li')).find((li) =>
      li.textContent.startsWith('Per crew member')
    )
    expect(perAgentRow.textContent).toBe('Per crew member33.33 USDC cap')
  })
})

describe('ProtectStage — axe', () => {
  it('has zero violations disconnected', async () => {
    const { container } = render(<ProtectStage {...baseProps({ owner: null })} />)
    expect(await axe(container)).toHaveNoViolations()
  })

  // Task 5 chunk C: the connected pre-check phase gained a new form control (the reusable ceiling
  // input, routerVersion===3 only) -- previously untested by axe at all, since no phase before
  // this carried a text input.
  it('has zero violations on the connected pre-check phase (duration + reusable-ceiling controls)', async () => {
    const { container } = render(<ProtectStage {...baseProps({ routerVersion: 3 })} />)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has zero violations on the connected pre-check phase with a rejected ceiling edit (aria-invalid + role=alert)', async () => {
    const { container } = render(<ProtectStage {...baseProps({ routerVersion: 3 })} />)
    fireEvent.change(screen.getByLabelText('Reusable spending ceiling'), { target: { value: '1' } })
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has zero violations on the fresh review', async () => {
    const { container } = render(<ProtectStage {...baseProps()} />)
    await checkPermission()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has zero violations on the reuse review', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionRaw())
    const { container } = render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has zero violations on the failed/"Nothing moved" state', async () => {
    const onRequestGrant = vi.fn().mockRejectedValue(new Error('nope'))
    const { container } = render(<ProtectStage {...baseProps({ onRequestGrant })} />)
    await checkPermission()
    fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))
    await screen.findByText('Nothing moved')
    expect(await axe(container)).toHaveNoViolations()
  })

  // Task 5 chunk C.
  it('has zero violations on the V3 reuse review (four figures + executions)', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionV3Raw())
    const { container } = render(<ProtectStage {...baseProps({ onRetryPreflight })} />)
    await checkPermission()
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('Protect recompose', () => {
  // Final-review fix, M2: `aria-label="What the crew can never do"` used to override the section's
  // own visible <h2>Here is what they can never do.</h2> as its accessible name -- a landmark list
  // would announce different words than the heading on screen. `aria-labelledby` now points AT the
  // h2, so the region's computed accessible name IS the visible heading text, by construction.
  it("the boundaries landmark's accessible name is its own visible heading, not a second, disagreeing string", () => {
    renderProtectStage({ plan: planFixture })
    expect(screen.getByRole('region', { name: 'Here is what they can never do.' })).toBeTruthy()
  })

  it('renders the four boundary bullets from the plan', () => {
    renderProtectStage({ plan: planFixture }) // reuse the file's existing plan fixture/helper
    expect(screen.getByText(/can spend at most/i)).toBeTruthy()
    // Fix round 1 -- F2 (review finding): pre-decision this used to read "stops on 24 hours", which
    // is not a sentence an English speaker would write ("in", not "on", pairs with a duration). The
    // default fixture never calls checkPermission(), so it stays pre-decision (durationId '24h').
    expect(screen.getByText(/stops in 24 hours/i)).toBeTruthy()
    expect(screen.getByText(/pinned to one vault/i)).toBeTruthy()
    expect(screen.getByText(/only go back to your address/i)).toBeTruthy()
  })

  // Fix round 1 -- F2 (review finding): once a decision exists, the same sentence used to read
  // "stops on 2027-01-15T11:00:00.000Z" -- formatExpiry's raw ISO-with-milliseconds instant, not
  // English. This pins BOTH the "on" preposition (a date, not a duration, is what follows post-
  // decision) and the absence of a raw ISO string, scoped to the boundary sentence and the ceiling
  // row specifically (formatExpiry's own PRE-EXISTING call sites elsewhere on this same screen --
  // "As of"/"Expires" -- legitimately keep rendering the ISO instant and are untouched by this fix,
  // so a page-wide assertion would give a false negative).
  it('renders a human date, not a raw ISO timestamp, in the boundary sentence and ceiling row once a decision exists', async () => {
    renderProtectStage()
    await checkPermission()

    const boundarySentence = screen.getByText(/stops on/i)
    const isoWithMillis = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/
    expect(boundarySentence.textContent).not.toMatch(isoWithMillis)
    expect(boundarySentence.textContent).toMatch(/stops on [A-Za-z]{3} \d{1,2}, \d{4}/)

    const stopsWorkingRow = Array.from(document.querySelectorAll('.pc-ceiling-rows li')).find(
      (li) => li.textContent.startsWith('Stops working')
    )
    expect(stopsWorkingRow.textContent).not.toMatch(isoWithMillis)
  })

  it('renders PASSED and REJECTED background-check rows bound to their own candidate row, not merely present somewhere on the page', () => {
    // Fix round 1 -- F4 (review finding): the original assertions (`getByText('PASSED')` /
    // `getByText('REJECTED')` with no scoping) stay green even if the eligible/ineligible mapping
    // is inverted, since SOME element with each literal string still exists on the page either way.
    // Scoping each badge to its own row via `within(...).closest(...)`, and asserting `data-eligible`
    // directly, makes this test fail if the mapping (or the data attribute) is ever flipped.
    renderProtectStage({
      plan: {
        ...planFixture,
        review: {
          candidates: [
            { protocol: 'Blend Capital v2', chain: 'stellar', eligible: true, reasons: [] },
            {
              protocol: 'Aave v3 (proxy)',
              chain: 'base',
              eligible: false,
              reasons: ['facts stale'],
            },
          ],
        },
      },
    })

    const blendRow = screen.getByText('Blend Capital v2').closest('.pc-candidate-row')
    const aaveRow = screen.getByText('Aave v3 (proxy)').closest('.pc-candidate-row')

    expect(within(blendRow).getByText('PASSED')).toBeTruthy()
    expect(within(blendRow).queryByText('REJECTED')).toBeNull()
    expect(blendRow.getAttribute('data-eligible')).toBe('true')

    expect(within(aaveRow).getByText('REJECTED')).toBeTruthy()
    expect(within(aaveRow).queryByText('PASSED')).toBeNull()
    expect(aaveRow.getAttribute('data-eligible')).toBe('false')
    expect(within(aaveRow).getByText(/facts stale/i)).toBeTruthy()
  })

  // Fix round 1 -- F5 (review finding, controller-promoted from Minor): `chain` was carried on
  // every candidate but never rendered, so two candidates for the same protocol on different chains
  // rendered as pixel-identical rows.
  it('renders chain alongside protocol so same-protocol candidates on different chains stay visually distinct', () => {
    renderProtectStage({
      plan: {
        ...planFixture,
        review: {
          candidates: [
            { protocol: 'Blend Capital v2', chain: 'stellar', eligible: true, reasons: [] },
            { protocol: 'Blend Capital v2', chain: 'base', eligible: true, reasons: [] },
          ],
        },
      },
    })
    const rows = document.querySelectorAll('.pc-candidate-row')
    expect(rows).toHaveLength(2)
    expect(within(rows[0]).getByText('stellar')).toBeTruthy()
    expect(within(rows[1]).getByText('base')).toBeTruthy()
  })

  it('omits the background-check section when the plan has no review', () => {
    renderProtectStage({ plan: { ...planFixture, review: null } })
    expect(screen.queryByText(/background check/i)).toBeNull()
  })
})

describe('ProtectStage — 320px real layout guard', () => {
  it('G: disconnected wallet-choice phase creates no horizontal overflow at 320px', async () => {
    const { container } = render(
      <div className="pc-route">
        <div className="pc-route-stack">
          <ProtectStage {...baseProps({ owner: null })} />
        </div>
      </div>
    )
    const scrollWidth = await measureScrollWidthAt320(container.innerHTML)
    expect(scrollWidth).toBe(320)
  }, 20000)

  it('G: the fresh review (richest content, including an expanded long technical disclosure) creates no horizontal overflow at 320px', async () => {
    const longFingerprint = '0x' + 'a1b2c3d4'.repeat(8)
    const onRetryPreflight = vi.fn().mockResolvedValue(
      freshDecisionRaw({
        reviewedAgentInits: [reviewedAgentInit({ signerFingerprint: longFingerprint })],
      })
    )
    const { container } = render(
      <div className="pc-route">
        <div className="pc-route-stack">
          <ProtectStage {...baseProps({ plan: PLAN_WITH_BRIDGE, onRetryPreflight })} />
        </div>
      </div>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Authorize with wallet' })
    // Expand every technical-details disclosure so the long fingerprint actually contributes to
    // layout in the real-browser measurement below (a collapsed <details> body contributes
    // nothing to box width, which would make this guard unable to see its own regression).
    for (const el of document.querySelectorAll('.pc-technical-details summary')) fireEvent.click(el)

    const scrollWidth = await measureScrollWidthAt320(container.innerHTML)
    expect(scrollWidth).toBe(320)
  }, 20000)

  it('G: the reuse review renders a full 56-char Soroban C-account in technical disclosure with no horizontal overflow at 320px', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionRaw())
    const { container } = render(
      <div className="pc-route">
        <div className="pc-route-stack">
          <ProtectStage {...baseProps({ onRetryPreflight })} />
        </div>
      </div>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Continue' })

    expect(screen.getByText(/Soroban C-account/)).toBeTruthy()
    expect(screen.getByText(AGENT_1)).toBeTruthy()

    const scrollWidth = await measureScrollWidthAt320(container.innerHTML)
    expect(scrollWidth).toBe(320)
  }, 20000)

  it('G: the confirmed state renders a full deployed agent address with no horizontal overflow at 320px', async () => {
    const gen = deferred()
    const onRequestGrant = vi.fn().mockReturnValue(gen.promise)
    const { container } = render(
      <div className="pc-route">
        <div className="pc-route-stack">
          <ProtectStage {...baseProps({ onRequestGrant })} />
        </div>
      </div>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Authorize with wallet' })
    fireEvent.click(screen.getByRole('button', { name: 'Authorize with wallet' }))
    gen.resolve({ agentAddresses: [AGENT_1] })
    await screen.findByText('Confirmed')

    const scrollWidth = await measureScrollWidthAt320(container.innerHTML)
    expect(scrollWidth).toBe(320)
  }, 20000)

  // Task 5 chunk C.
  it('G: the connected pre-check phase (duration + reusable-ceiling controls) creates no horizontal overflow at 320px', async () => {
    const { container } = render(
      <div className="pc-route">
        <div className="pc-route-stack">
          <ProtectStage {...baseProps({ routerVersion: 3 })} />
        </div>
      </div>
    )
    const scrollWidth = await measureScrollWidthAt320(container.innerHTML)
    expect(scrollWidth).toBe(320)
  }, 20000)

  it('G: the V3 reuse review (four figures + executions + expanded technical disclosures) creates no horizontal overflow at 320px', async () => {
    const onRetryPreflight = vi.fn().mockResolvedValue(reuseDecisionV3Raw())
    const { container } = render(
      <div className="pc-route">
        <div className="pc-route-stack">
          <ProtectStage {...baseProps({ onRetryPreflight })} />
        </div>
      </div>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Check my permission' }))
    await screen.findByRole('button', { name: 'Continue' })
    for (const el of document.querySelectorAll('.pc-technical-details summary')) fireEvent.click(el)

    const scrollWidth = await measureScrollWidthAt320(container.innerHTML)
    expect(scrollWidth).toBe(320)
  }, 20000)
})
