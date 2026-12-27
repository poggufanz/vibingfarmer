// frontend/src/components/strategy/StartStage.test.jsx
// Strategy Task 12 (Pocket Crew redesign, Wave 5). Start shows REAL agent execution progress --
// no lane may advance without the matching orchestrator event/milestone, pending chains stay
// pending indefinitely (never resolved by a timer), successful siblings stay confirmed when a
// sibling fails, and the bridge lane carries every Base child inside ONE mark. Every fixture below
// uses the REAL event names/shapes read directly off the producers (orchestrator.js, worker.js,
// baseLeg.js, crossChainFarm.js) -- see StartStage.jsx's own header comment for file:line citations
// per event, the same discipline ProtectStage.test.jsx's header describes for its own fixtures.
// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { axe } from 'vitest-axe'
import * as axeMatchers from 'vitest-axe/matchers'
import {
  StartStage,
  depositLanePhase,
  bridgeLanePhase,
  foldRecoveryReceipt,
} from '../StartStage.jsx'
import { SOROBAN_TOKEN_ADDRESS } from '../../../stellar/config.js'
import { STELLAR_USDC_SAC } from '../../../stellar/cctpBurn.js'

expect.extend(axeMatchers)

afterEach(cleanup)

const here = path.dirname(fileURLToPath(import.meta.url))

const NOW = 1_800_000_000
const TOKEN_ADDR = SOROBAN_TOKEN_ADDRESS
const BRIDGE_TOKEN_ADDR = STELLAR_USDC_SAC
const AGENT_1 = 'CCY452UMBSDG4VHHECJAW3T5Q5BUK5NJUK22IDI2MQBHAZLTIM256UAC'
const AGENT_2 = 'CDCY452UMBSDG4VHHECJAW3T5Q5BUK5NJUK22IDI2MQBHAZLTIM256UB'
// Real-LENGTH tx hash (64 hex chars) -- a short placeholder fits at 320px regardless of whether
// overflow-wrap is present, which would leave a 320px guard built on it unable to see its own
// regression (see StrategyReceipt.test.jsx's identical fix and its own red-then-green note).
const REAL_TX_HASH = 'a1b2c3d4'.repeat(8)
const BASE_RECOVERY_IDENTITY = Object.freeze({
  networkId: 'stellar-testnet',
  bindingId: '0123456789abcdef0123456789abcdef',
  executionId: 'run-2:exec:run-2:bridge:moonwell',
  allocationId: 'run-2:bridge:moonwell',
  childId: 'abcdef0123456789abcdef0123456789',
})
const BASE_RECOVERY_IDENTITY_KEY =
  '["stellar-testnet","0123456789abcdef0123456789abcdef","run-2:exec:run-2:bridge:moonwell","run-2:bridge:moonwell","abcdef0123456789abcdef0123456789"]'

function amount(token, units, decimals = 7) {
  return { token, units, decimals }
}

const PLAN_TWO_DEPOSITS = Object.freeze({
  runId: 'run-1',
  planFingerprint: '0xplan1',
  // Production carries the Stellar SAC contract address here, not a friendly symbol.
  amount: amount(TOKEN_ADDR, '2000000000'),
  agents: [
    {
      allocationId: 'run-1:deposit:0',
      kind: 'deposit',
      hostNetworkId: 'stellar-testnet',
      allocation: amount(TOKEN_ADDR, '1000000000'),
      cap: amount(TOKEN_ADDR, '1000000000'),
      periodSeconds: 3600,
      expiry: NOW + 3600,
      destination: 'Stellar deposit',
      children: [],
    },
    {
      allocationId: 'run-1:deposit:1',
      kind: 'deposit',
      hostNetworkId: 'stellar-testnet',
      allocation: amount(TOKEN_ADDR, '1000000000'),
      cap: amount(TOKEN_ADDR, '1000000000'),
      periodSeconds: 3600,
      expiry: NOW + 3600,
      destination: 'Stellar deposit',
      children: [],
    },
  ],
  truth: { agentIsolationCount: 2, stellarVenueCount: 1, baseUsesProxyVaults: false },
})

const PLAN_WITH_BRIDGE = Object.freeze({
  runId: 'run-2',
  planFingerprint: '0xplan2',
  amount: amount('USDC', '2000000000'),
  agents: [
    {
      allocationId: 'run-2:deposit:0',
      kind: 'deposit',
      hostNetworkId: 'stellar-testnet',
      allocation: amount(TOKEN_ADDR, '1000000000'),
      cap: amount(TOKEN_ADDR, '1000000000'),
      periodSeconds: 3600,
      expiry: NOW + 3600,
      destination: 'Stellar deposit',
      children: [],
    },
    {
      allocationId: 'run-2:bridge:base',
      kind: 'bridge',
      hostNetworkId: 'stellar-testnet',
      allocation: amount(BRIDGE_TOKEN_ADDR, '1000000000'),
      cap: amount(BRIDGE_TOKEN_ADDR, '1000000000'),
      periodSeconds: 3600,
      expiry: NOW + 3600,
      destination: 'Base Sepolia bridge',
      children: [
        {
          allocationId: 'run-2:bridge:aave-v3',
          proxyTarget: 'aave-v3',
          destination: 'aave-v3',
          allocation: amount('USDC', '600000', 6),
        },
        {
          allocationId: 'run-2:bridge:moonwell',
          proxyTarget: 'moonwell',
          destination: 'moonwell',
          allocation: amount('USDC', '400000', 6),
        },
      ],
    },
  ],
  truth: { agentIsolationCount: 2, stellarVenueCount: 1, baseUsesProxyVaults: true },
})

const PERMISSION_FRESH = Object.freeze({
  mode: 'fresh',
  txHash: '0xgrant1',
  grantReceiptFingerprint: '0xreceiptfp',
  expiryLedger: 9001,
  agentAddresses: [AGENT_1, AGENT_2],
  confirmationCount: 1,
})

const PERMISSION_REUSE = Object.freeze({
  mode: 'reuse',
  txHash: null,
  grantReceiptFingerprint: '0xreceiptfp',
  expiryLedger: 9001,
  agentAddresses: [AGENT_1, AGENT_2],
  confirmationCount: 0,
})

function evt(name, data) {
  return { name, data }
}

// Real per-allocation event sequence, byte-identical to what orchestrator.js/worker.js actually
// emit for one successful Stellar deposit worker (see StartStage.jsx's header for file:line
// citations). `queueIndex` mirrors the real forEach-index the orchestrator assigns.
function depositQueuedThenStarted(allocationId, agentId, queueIndex) {
  return [
    evt('worker-queued', { allocationId, agentId, agent: agentId, queueIndex }),
    evt('worker-started', { allocationId, agentId, agent: agentId, queueIndex }),
    evt('started', { agentId, vault: 'CVAULT', allocationId }),
    evt('step', { step: 'key-setup', status: 'pending', agentId, allocationId }),
    evt('step', { step: 'key-setup', status: 'done', address: 'GSESSION', agentId, allocationId }),
    evt('step', { step: 'swap', status: 'skipped', reason: 'no swap', agentId, allocationId }),
    evt('step', { step: 'deposit', status: 'pending', agentId, allocationId }),
  ]
}
function depositCompleted(allocationId, agentId) {
  return evt('completed', {
    agentId,
    vault: 'CVAULT',
    txHash: REAL_TX_HASH,
    gasMethod: 'relayer',
    allocationId,
  })
}
function depositFailed(allocationId, agentId, error = 'The Stellar relay returned FAILED.') {
  return evt('failed', { agentId, vault: 'CVAULT', error, allocationId })
}

function receiptFor({
  allocations,
  permission = PERMISSION_FRESH,
  runId = 'run-1',
  planFingerprint = '0xplan1',
}) {
  return {
    version: 1,
    runId,
    planFingerprint,
    permission: {
      mode: permission.mode,
      status: permission.mode === 'reuse' ? 'reused' : 'confirmed',
      confirmationCount: permission.confirmationCount,
      txHash: permission.txHash,
      grantReceiptFingerprint: permission.grantReceiptFingerprint,
      expiryLedger: permission.expiryLedger,
      agentAddresses: permission.agentAddresses,
    },
    branches: {
      stellar: { status: 'partial', results: allocations },
      base: { status: 'not-planned', results: [] },
    },
    allocations,
  }
}

function succeededAllocation(allocationId, token = TOKEN_ADDR, decimals = 7, units = '1000000000') {
  return {
    allocationId,
    amount: { token, units, decimals },
    networkContext: {
      executionNetwork: 'stellar-testnet',
      currentCustodyNetwork: 'stellar-testnet',
      transit: false,
    },
    executionStatus: 'succeeded',
    custody: { location: 'stellar-vault', confirmed: true, checkedAt: NOW },
    txHash: REAL_TX_HASH,
    error: null,
    evidence: { allocationId, depositTxHash: REAL_TX_HASH },
  }
}

function failedAllocation(
  allocationId,
  { heldInAgent = false, token = TOKEN_ADDR, decimals = 7, units = '1000000000' } = {}
) {
  return {
    allocationId,
    amount: { token, units, decimals },
    networkContext: {
      executionNetwork: 'stellar-testnet',
      currentCustodyNetwork: null,
      transit: false,
    },
    executionStatus: 'failed',
    custody: heldInAgent
      ? { location: 'agent', confirmed: true, checkedAt: NOW }
      : { location: 'unknown', confirmed: false, checkedAt: null },
    txHash: null,
    error: 'The Stellar relay returned FAILED.',
    evidence: { allocationId },
  }
}

function receiptProvenAllocation(
  allocationId,
  { token = TOKEN_ADDR, decimals = 7, units = '1000000000' } = {}
) {
  return {
    ...succeededAllocation(allocationId, token, decimals, units),
    custody: {
      location: token === BRIDGE_TOKEN_ADDR ? 'base-proxy' : 'stellar-vault',
      confirmed: true,
      checkedAt: NOW,
      source: 'receipt',
    },
  }
}

// Task 7 (Start polish) -- a small default-props helper this suite did not already have (every
// test above builds its own fully-explicit <StartStage> render, deliberate for those since each
// pins one exact fixture combination). Defaults mirror the same PLAN_TWO_DEPOSITS/PERMISSION_FRESH/
// no-events baseline several tests above already construct by hand (e.g. the 'reduced motion' and
// 'reuse mode' describes just below).
function renderStartStage(overrides = {}) {
  return render(
    <StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={[]} {...overrides} />
  )
}

describe('Start polish', () => {
  it('keeps AgentMark as the sole lane identity child so the mobile lane has no implicit grid column', () => {
    const { container } = renderStartStage()
    for (const lane of container.querySelectorAll('.pc-agent-lane')) {
      expect(lane.children).toHaveLength(2)
      expect(lane.querySelector('.pc-start-agent-avatar')).toBeNull()
      expect(within(lane).getByRole('img', { name: 'Planned agent, Active' })).toBeTruthy()
    }
  })

  it('uses shared persona names while AgentMark owns every lane identity', () => {
    const { container } = renderStartStage()
    const lanes = container.querySelectorAll('.pc-agent-lane')
    expect(within(lanes[0]).getByText('Sprout')).toBeTruthy()
    expect(within(lanes[1]).getByText('Clover')).toBeTruthy()
    expect(lanes[0].querySelector('.pc-start-agent-avatar')).toBeNull()
    expect(lanes[1].querySelector('.pc-start-agent-avatar')).toBeNull()
    expect(within(lanes[0]).getByRole('img', { name: 'Planned agent, Active' })).toBeTruthy()
    expect(within(lanes[1]).getByRole('img', { name: 'Planned agent, Active' })).toBeTruthy()
    expect(container.textContent).not.toMatch(/Pepper|Juniper|Basil/)
  })

  it('uses the newest current-run address evidence and keeps a reuse mismatch address-bound', () => {
    const events = [
      evt('reuse-confirmed', {
        runId: 'run-1',
        agentAddresses: [AGENT_2, AGENT_1],
        allocations: [
          { allocationId: 'run-1:deposit:0', agentAddress: AGENT_2 },
          { allocationId: 'run-1:deposit:1', agentAddress: AGENT_1 },
        ],
      }),
      evt('reuse-confirmed', { runId: 'other-run', agentAddresses: [AGENT_2, AGENT_1] }),
      evt('reuse-confirmed', {
        runId: 'run-1',
        agentAddresses: [AGENT_1, AGENT_2],
        allocations: [
          { allocationId: 'run-1:deposit:0', agentAddress: AGENT_1 },
          { allocationId: 'run-1:deposit:1', agentAddress: AGENT_2 },
        ],
      }),
    ]
    const { container } = renderStartStage({
      permission: PERMISSION_REUSE,
      events,
      personaByAddress: {
        [AGENT_1]: { id: 'mochi', name: 'Mochi', avatar: '/brand/agents/mochi.svg' },
        [AGENT_2]: { id: 'clover', name: 'Clover', avatar: '/brand/agents/clover.svg' },
      },
    })
    const firstLane = container.querySelector('.pc-agent-lane')
    expect(firstLane.getAttribute('data-agent-address')).toBe(AGENT_1)
    expect(within(firstLane).getByText('Mochi')).toBeTruthy()
    expect(within(firstLane).queryByText('Sprout')).toBeNull()
    expect(firstLane.querySelector('.pc-start-agent-avatar')).toBeNull()
    expect(within(firstLane).getByRole('img', { name: 'Existing agent, Active' })).toBeTruthy()
  })

  it('shows the planned persona as syncing for a fresh bound address with no indexed persona', () => {
    const { container } = renderStartStage({
      events: [
        evt('grant-confirmed', {
          runId: 'run-1',
          agentAddresses: [AGENT_1, AGENT_2],
          allocations: [
            { allocationId: 'run-1:deposit:0', agentAddress: AGENT_1 },
            { allocationId: 'run-1:deposit:1', agentAddress: AGENT_2 },
          ],
        }),
      ],
      personaByAddress: {},
    })
    const firstLane = container.querySelector('.pc-agent-lane')
    expect(firstLane.getAttribute('data-agent-address')).toBe(AGENT_1)
    expect(within(firstLane).getByText('Sprout')).toBeTruthy()
    expect(within(firstLane).getByText('Crew assignment syncing.')).toBeTruthy()
    expect(firstLane.querySelector('.pc-start-agent-avatar')).toBeNull()
    expect(within(firstLane).getByRole('img', { name: 'Deployed agent, Active' })).toBeTruthy()
  })

  it('rejects malformed confirmation vectors and does not invent a settled receipt identity', () => {
    const receiptFixture = receiptFor({
      allocations: [succeededAllocation('run-1:deposit:0'), succeededAllocation('run-1:deposit:1')],
    })
    const { container } = renderStartStage({
      events: [evt('grant-confirmed', { runId: 'run-1', agentAddresses: [AGENT_2] })],
      receipt: receiptFixture,
      personaByAddress: {
        [AGENT_1]: { id: 'mochi', name: 'Mochi', avatar: '/brand/agents/mochi.svg' },
      },
    })
    const firstLane = container.querySelector('.pc-agent-lane')
    expect(firstLane.getAttribute('data-agent-address')).toBeNull()
    expect(within(firstLane).getByText('Agent identity unavailable')).toBeTruthy()
  })

  it('renders the safety rail', () => {
    renderStartStage()
    expect(screen.getByText(/if something goes wrong/i)).toBeTruthy()
    expect(screen.getByText(/what gets signed, exactly/i)).toBeTruthy()
  })

  it('offers Watch the crew and Back to my money after settlement', () => {
    const receiptFixture = receiptFor({
      allocations: [succeededAllocation('run-1:deposit:0'), succeededAllocation('run-1:deposit:1')],
    })
    renderStartStage({ receipt: receiptFixture, onViewCrew: vi.fn() })
    expect(screen.getByRole('button', { name: /watch the crew/i })).toBeTruthy()
    expect(screen.getByRole('button', { name: /back to my money/i })).toBeTruthy()
  })

  it('never shows Watch the crew/Back to my money when the caller has no onViewCrew (backward compatibility)', () => {
    const receiptFixture = receiptFor({
      allocations: [succeededAllocation('run-1:deposit:0'), succeededAllocation('run-1:deposit:1')],
    })
    renderStartStage({ receipt: receiptFixture })
    expect(screen.queryByRole('button', { name: /watch the crew/i })).toBeNull()
    expect(screen.getByRole('button', { name: 'View my money' })).toBeTruthy()
  })

  it("shows each lane's own capped allocation amount", () => {
    // M4/M6 (fix round 1 review): scoped to the render container (not `document`, which only
    // worked by relying on RTL's auto-cleanup), and dropped the tautological className assertion
    // (querySelectorAll('.pc-lane-cap') already guarantees that class). M5: the claim in the old
    // test name ("mono and right-aligned") asserted nothing -- jsdom never resolves strategy.css --
    // dropped from the name rather than left as an unverified claim.
    const { container } = renderStartStage()
    const caps = container.querySelectorAll('.pc-lane-cap')
    expect(caps).toHaveLength(PLAN_TWO_DEPOSITS.agents.length)
    for (const cap of caps) {
      expect(cap.textContent).toBe('100 USDC')
    }
    expect(container.textContent).not.toContain(TOKEN_ADDR)
  })

  it('preserves each canonical non-divisible per-agent cap without float reconstruction', () => {
    // M7 (fix round 1 review, load-bearing for F1): the original fixture's round 100-per-agent
    // split passed identically whether the cap were formatted or raw, so it could never have caught
    // F1's defect. 100 USDC split three ways is 333333334/333333333/333333333 base units (7dp) --
    // the same remainder-to-earliest-slot shape the real expandAgentSlots/splitEven produces for
    // 100/3 -- whose raw floats are 33.3333334/33.3333333/33.3333333. `capDisplay` must format
    // every one of those to a plain 2dp string; the group's own remainder correction
    // (buildAmountDisplayMap, planModel.js) lands the extra cent on the LAST agent, never mid-group.
    const plan = {
      ...PLAN_TWO_DEPOSITS,
      agents: [
        {
          ...PLAN_TWO_DEPOSITS.agents[0],
          allocationId: 'run-3:deposit:0',
          allocation: amount(TOKEN_ADDR, '333333334'),
          cap: amount(TOKEN_ADDR, '333333334'),
        },
        {
          ...PLAN_TWO_DEPOSITS.agents[0],
          allocationId: 'run-3:deposit:1',
          allocation: amount(TOKEN_ADDR, '333333333'),
          cap: amount(TOKEN_ADDR, '333333333'),
        },
        {
          ...PLAN_TWO_DEPOSITS.agents[0],
          allocationId: 'run-3:deposit:2',
          allocation: amount(TOKEN_ADDR, '333333333'),
          cap: amount(TOKEN_ADDR, '333333333'),
        },
      ],
    }
    const { container } = renderStartStage({ plan })
    const caps = [...container.querySelectorAll('.pc-lane-cap')].map((c) => c.textContent)
    expect(caps).toEqual(['33.3333334 USDC', '33.3333333 USDC', '33.3333333 USDC'])
  })

  it('renders the canonical cap on the bridge lane too (the parent total, never a child figure)', () => {
    const { container } = renderStartStage({ plan: PLAN_WITH_BRIDGE })
    const caps = [...container.querySelectorAll('.pc-lane-cap')].map((c) => c.textContent)
    expect(caps).toEqual(['100 USDC', '100 Circle USDC'])
  })

  it('preserves canonical cap units beyond Number precision', () => {
    const units = '9007199254740993'
    const plan = {
      ...PLAN_TWO_DEPOSITS,
      amount: amount(TOKEN_ADDR, units),
      agents: [
        {
          ...PLAN_TWO_DEPOSITS.agents[0],
          allocationId: 'run-1:deposit:0',
          allocation: amount(TOKEN_ADDR, units),
          cap: amount(TOKEN_ADDR, units),
        },
      ],
    }
    const { container } = renderStartStage({
      plan,
      permission: { ...PERMISSION_FRESH, agentAddresses: [AGENT_1] },
    })
    expect(container.querySelector('.pc-lane-cap').textContent).toBe('900719925.4740993 USDC')
  })

  it('does not duplicate AgentMark with decorative persona art', () => {
    const { container } = renderStartStage()
    const lane = container.querySelector('.pc-agent-lane')
    expect(lane.querySelector('.pc-start-agent-avatar')).toBeNull()
    expect(within(lane).getByRole('img', { name: 'Planned agent, Active' })).toBeTruthy()
  })

  it('keeps confirmed addresses bound to allocation identity when the reviewed plan order is reversed', () => {
    const plan = {
      ...PLAN_TWO_DEPOSITS,
      agents: [...PLAN_TWO_DEPOSITS.agents].reverse(),
    }
    const { container } = renderStartStage({
      plan,
      events: [
        evt('grant-confirmed', {
          runId: 'run-1',
          agentAddresses: [AGENT_2, AGENT_1],
          allocations: [
            { allocationId: 'run-1:deposit:1', agentAddress: AGENT_2 },
            { allocationId: 'run-1:deposit:0', agentAddress: AGENT_1 },
          ],
        }),
      ],
    })
    const lanes = [...container.querySelectorAll('.pc-agent-lane')]
    expect(lanes.map((lane) => lane.getAttribute('data-agent-address'))).toEqual([AGENT_2, AGENT_1])
    expect(lanes.map((lane) => lane.getAttribute('data-agent-kind'))).toEqual([
      'deposit',
      'deposit',
    ])
  })
})

describe('depositLanePhase (pure adapter)', () => {
  it('fresh mode starts at "creating" with no events at all', () => {
    expect(depositLanePhase('a', 'fresh', [])).toBe('creating')
  })

  it('reuse mode starts at "pending" (the agent already existed) with no events at all', () => {
    expect(depositLanePhase('a', 'reuse', [])).toBe('pending')
  })

  it('never advances on an event for a different allocationId', () => {
    const events = [
      evt('worker-queued', { allocationId: 'other' }),
      evt('completed', { allocationId: 'other' }),
    ]
    expect(depositLanePhase('a', 'fresh', events)).toBe('creating')
  })

  it('advances exactly one step per matching real event, in order', () => {
    const events = depositQueuedThenStarted('a', 'agent-a', 0)
    expect(depositLanePhase('a', 'fresh', events.slice(0, 1))).toBe('queued')
    expect(depositLanePhase('a', 'fresh', events.slice(0, 2))).toBe('moving')
    expect(depositLanePhase('a', 'fresh', events)).toBe('depositing')
    expect(depositLanePhase('a', 'fresh', [...events, depositCompleted('a', 'agent-a')])).toBe(
      'working'
    )
  })

  it('failure is terminal -- no later event un-fails a lane', () => {
    const events = [...depositQueuedThenStarted('a', 'agent-a', 0), depositFailed('a', 'agent-a')]
    expect(depositLanePhase('a', 'fresh', events)).toBe('failed')
    expect(depositLanePhase('a', 'fresh', [...events, depositCompleted('a', 'agent-a')])).toBe(
      'failed'
    )
  })
})

describe('bridgeLanePhase (pure adapter)', () => {
  it('starts at "ready" with no events', () => {
    expect(bridgeLanePhase([])).toBe('ready')
  })

  it('advances through burning -> awaiting-attestation -> minting -> confirmed on the REAL crossChainFarm.js event names', () => {
    expect(bridgeLanePhase([evt('farm-burn-started', {})])).toBe('burning')
    expect(bridgeLanePhase([evt('farm-burn-started', {}), evt('farm-burn-confirmed', {})])).toBe(
      'awaiting-attestation'
    )
    expect(
      bridgeLanePhase([
        evt('farm-burn-started', {}),
        evt('farm-burn-confirmed', {}),
        evt('farm-relay-dispatched', {}),
      ])
    ).toBe('minting')
    expect(
      bridgeLanePhase([
        evt('farm-burn-started', {}),
        evt('farm-burn-confirmed', {}),
        evt('farm-relay-dispatched', {}),
        evt('farm-completed', { status: 'done' }),
      ])
    ).toBe('confirmed')
  })

  it('a farm-completed with status "error" fails the lane, never silently completes it', () => {
    expect(
      bridgeLanePhase([
        evt('farm-burn-started', {}),
        evt('farm-burn-confirmed', {}),
        evt('farm-completed', { status: 'error' }),
      ])
    ).toBe('failed')
  })

  it('farm-failed and baseleg-failed both fail the lane', () => {
    expect(
      bridgeLanePhase([evt('farm-burn-started', {}), evt('farm-failed', { stage: 'relay' })])
    ).toBe('failed')
    expect(bridgeLanePhase([evt('baseleg-failed', { stage: 'mandate' })])).toBe('failed')
  })

  it('a farm-completed with status "pending" (poll exhausted) never advances to confirmed or failed', () => {
    expect(
      bridgeLanePhase([
        evt('farm-burn-started', {}),
        evt('farm-burn-confirmed', {}),
        evt('farm-relay-dispatched', {}),
        evt('farm-completed', { status: 'pending' }),
      ])
    ).toBe('minting')
  })
})

describe('StartStage -- no lane advances without the matching event/milestone', () => {
  it('stays at "Creating" with zero events, even after real time passes -- never a timer', () => {
    vi.useFakeTimers()
    render(<StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={[]} />)
    expect(screen.getAllByText('Creating')).toHaveLength(2)
    vi.advanceTimersByTime(60_000)
    expect(screen.getAllByText('Creating')).toHaveLength(2)
    vi.useRealTimers()
  })

  it('an event for one allocation never advances its sibling', () => {
    const events = depositQueuedThenStarted('run-1:deposit:0', 'agent-0', 0)
    render(<StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={events} />)
    expect(screen.getByText('Depositing')).toBeTruthy()
    expect(screen.getByText('Creating')).toBeTruthy() // sibling untouched
  })
})

describe('StartStage -- queue order is visible and not simultaneous', () => {
  it('one worker reaching "moving" while its sibling is still only "queued" renders both, distinctly', () => {
    const events = [
      evt('worker-queued', { allocationId: 'run-1:deposit:0', queueIndex: 0 }),
      evt('worker-queued', { allocationId: 'run-1:deposit:1', queueIndex: 1 }),
      evt('worker-started', { allocationId: 'run-1:deposit:0', queueIndex: 0 }),
    ]
    render(<StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={events} />)
    expect(screen.getByText('Moving allocation')).toBeTruthy()
    expect(screen.getByText('Queued')).toBeTruthy()
  })
})

describe('Task 4 -- event-backed lane progress', () => {
  it('renders only the pinned 0/22/66/100 milestones from matching events', () => {
    const cases = [
      {
        allocationId: 'run-1:deposit:0',
        events: [evt('worker-queued', { allocationId: 'run-1:deposit:0', queueIndex: 0 })],
        expected: 0,
      },
      {
        allocationId: 'run-1:deposit:0',
        events: [
          evt('worker-queued', { allocationId: 'run-1:deposit:0', queueIndex: 0 }),
          evt('worker-started', { allocationId: 'run-1:deposit:0', queueIndex: 0 }),
        ],
        expected: 22,
      },
      {
        allocationId: 'run-1:deposit:0',
        events: depositQueuedThenStarted('run-1:deposit:0', 'agent-0', 0),
        expected: 66,
      },
      {
        allocationId: 'run-1:deposit:0',
        events: [
          ...depositQueuedThenStarted('run-1:deposit:0', 'agent-0', 0),
          depositCompleted('run-1:deposit:0', 'agent-0'),
        ],
        expected: 100,
      },
    ]

    for (const { events, expected } of cases) {
      const { container } = render(
        <StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={events} />
      )
      const lane = container.querySelector('.pc-agent-lane')
      const progress = lane?.querySelector('.pc-agent-lane-progress')
      expect(lane?.getAttribute('data-lane-phase')).toBe(
        expected === 0
          ? 'queued'
          : expected === 22
            ? 'moving'
            : expected === 66
              ? 'depositing'
              : 'working'
      )
      expect(progress?.getAttribute('aria-valuenow')).toBe(String(expected))
      expect(progress?.getAttribute('data-progress')).toBe(String(expected))
      cleanup()
    }
  })

  it('does not paint a percentage for an unknown or failed lane', () => {
    const { container } = render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[depositFailed('run-1:deposit:0', 'agent-0')]}
      />
    )
    const failed = container.querySelector('[data-lane-phase="failed"]')
    const untouched = container.querySelector('[data-lane-phase="creating"]')
    expect(failed?.querySelector('.pc-agent-lane-progress')).toBeNull()
    expect(untouched?.querySelector('.pc-agent-lane-progress')).toBeNull()
  })

  it('keeps progress bound to allocationId when lane order changes', () => {
    const plan = { ...PLAN_TWO_DEPOSITS, agents: [...PLAN_TWO_DEPOSITS.agents].reverse() }
    const events = depositQueuedThenStarted('run-1:deposit:0', 'agent-0', 1)
    const { container } = render(
      <StartStage plan={plan} permission={PERMISSION_FRESH} events={events} />
    )
    const lanes = [...container.querySelectorAll('.pc-agent-lane')]
    expect(lanes.map((lane) => lane.getAttribute('data-lane-phase'))).toEqual([
      'creating',
      'depositing',
    ])
    expect(
      lanes.map((lane) =>
        lane.querySelector('.pc-agent-lane-progress')?.getAttribute('data-progress')
      )
    ).toEqual([undefined, '66'])
  })

  it('keeps the canonical discrete width rules and has no width interpolation', () => {
    const css = fs.readFileSync(path.resolve(here, '../strategy.css'), 'utf8')
    const progressStart = css.indexOf('.pc-agent-lane-progress {')
    const progressCss = css.slice(
      progressStart,
      css.indexOf('.pc-dominant--owned {', progressStart)
    )
    expect(progressCss).not.toMatch(/(?:15|30|50|70|85)%/)
    expect(progressCss).not.toMatch(/transition:\s*width/i)
    expect(progressCss).toMatch(/data-progress=['"]0['"][^}]*width:\s*0%/s)
    expect(progressCss).toMatch(/data-progress=['"]22['"][^}]*width:\s*22%/s)
    expect(progressCss).toMatch(/data-progress=['"]66['"][^}]*width:\s*66%/s)
    expect(progressCss).toMatch(/data-progress=['"]100['"][^}]*width:\s*100%/s)
  })
})

describe('Task 4 -- allocation-bound identity and custody truth', () => {
  it('renders planned, deployed, and reused rows only from their own evidence', () => {
    const planned = renderStartStage()
    expect(planned.container.querySelectorAll('[data-identity-state="available"]')).toHaveLength(2)
    cleanup()

    const deployedEvents = [
      evt('grant-confirmed', {
        runId: 'run-1',
        agentAddresses: [AGENT_2, AGENT_1],
      }),
      evt('worker-queued', {
        runId: 'run-1',
        allocationId: 'run-1:deposit:0',
        agent: AGENT_1,
        queueIndex: 0,
      }),
      evt('worker-queued', {
        runId: 'run-1',
        allocationId: 'run-1:deposit:1',
        agent: AGENT_2,
        queueIndex: 1,
      }),
    ]
    const deployed = renderStartStage({ events: deployedEvents })
    const deployedLanes = [...deployed.container.querySelectorAll('.pc-agent-lane')]
    expect(deployedLanes.map((lane) => lane.getAttribute('data-agent-address'))).toEqual([
      AGENT_1,
      AGENT_2,
    ])
    expect(
      deployedLanes.every((lane) => lane.querySelector('[data-identity-state="available"]'))
    ).toBe(true)
    cleanup()

    const reused = renderStartStage({
      permission: PERMISSION_REUSE,
      events: [
        evt('worker-queued', {
          runId: 'run-1',
          allocationId: 'run-1:deposit:0',
          agent: AGENT_2,
          queueIndex: 0,
        }),
        evt('worker-queued', {
          runId: 'run-1',
          allocationId: 'run-1:deposit:1',
          agent: AGENT_1,
          queueIndex: 1,
        }),
      ],
    })
    expect(
      [...reused.container.querySelectorAll('.pc-agent-lane')].map((lane) =>
        lane.getAttribute('data-agent-address')
      )
    ).toEqual([AGENT_2, AGENT_1])
  })

  it('fails closed for missing deployed/reused identity without hiding a healthy sibling', () => {
    const { container } = renderStartStage({
      permission: PERMISSION_REUSE,
      events: [
        evt('worker-queued', {
          runId: 'run-1',
          allocationId: 'run-1:deposit:0',
          agent: AGENT_1,
          queueIndex: 0,
        }),
      ],
      recoveryByAllocation: {
        'run-1:deposit:1': { action: 'deposit' },
      },
    })
    const lanes = [...container.querySelectorAll('.pc-agent-lane')]
    const healthy = lanes.find((lane) => lane.getAttribute('data-agent-address') === AGENT_1)
    const unavailable = lanes.find((lane) => lane.getAttribute('data-lane-phase') === 'pending')
    expect(healthy).toBeTruthy()
    expect(unavailable).toBeTruthy()
    expect(within(unavailable).getByText('Agent identity unavailable')).toBeTruthy()
    expect(unavailable.querySelector('.pc-agent-mark')).toBeNull()
    expect(unavailable.querySelector('.pc-start-agent-avatar')).toBeNull()
    expect(unavailable.querySelector('.pc-lane-cap')).toBeNull()
    expect(unavailable.querySelector('button')).toBeNull()
    expect(within(healthy).getByText('100 USDC')).toBeTruthy()
  })

  it('uses the exact Base custody-only disclosure and never renders APY', () => {
    const { container } = render(
      <StartStage plan={PLAN_WITH_BRIDGE} permission={PERMISSION_FRESH} events={[]} />
    )
    expect(container.textContent).toContain('Base Sepolia proxy. Custody only. No protocol yield.')
    expect(container.textContent).not.toMatch(/APY/i)
  })

  it('does not present a worker key-setup address as the deployed agent identity', () => {
    const genericKeySetup = evt('step', {
      step: 'key-setup',
      status: 'done',
      address: 'GSESSIONKEYONLY',
      agentId: 'worker-0',
      allocationId: 'run-1:deposit:0',
    })
    const { container, rerender } = renderStartStage({
      events: [
        evt('grant-confirmed', { runId: 'run-1', agentAddresses: [AGENT_1, AGENT_2] }),
        genericKeySetup,
      ],
    })
    const lane = container.querySelector('.pc-agent-lane')
    expect(lane.getAttribute('data-agent-address')).toBeNull()
    expect(within(lane).getByText('Agent identity unavailable')).toBeTruthy()
    expect(within(lane).queryByText('GSESSIONKEYONLY')).toBeNull()

    rerender(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[
          evt('grant-confirmed', { runId: 'run-1', agentAddresses: [AGENT_1, AGENT_2] }),
          genericKeySetup,
          evt('worker-queued', {
            runId: 'run-1',
            allocationId: 'run-1:deposit:0',
            agent: AGENT_1,
            agentId: 'worker-0',
            queueIndex: 0,
          }),
        ]}
      />
    )
    expect(container.querySelector('.pc-agent-lane').getAttribute('data-agent-address')).toBe(
      AGENT_1
    )
  })

  it.each([
    ['creating', []],
    ['queued', [evt('worker-queued', { allocationId: 'run-1:deposit:0', queueIndex: 0 })]],
    [
      'moving',
      [
        evt('worker-queued', { allocationId: 'run-1:deposit:0', queueIndex: 0 }),
        evt('worker-started', { allocationId: 'run-1:deposit:0', queueIndex: 0 }),
      ],
    ],
    ['depositing', depositQueuedThenStarted('run-1:deposit:0', 'agent-0', 0)],
  ])('keeps pending Stellar custody unsettled for the %s lane phase', (_phase, events) => {
    const { container } = renderStartStage({ events })
    const lane = container.querySelector('.pc-agent-lane')
    const route = lane.querySelector('.network-route')
    expect(route.getAttribute('data-transit')).toBe('unknown')
    expect(within(route).getByText('Bridge status unknown')).toBeTruthy()
    expect(within(route).queryByText('Settled on Stellar testnet')).toBeNull()
  })

  it('does not call an unconfirmed Base location arrived or proxy custody', () => {
    const receipt = receiptFor({
      runId: 'run-2',
      planFingerprint: '0xplan2',
      allocations: [
        {
          allocationId: 'run-2:bridge:aave-v3',
          amount: { token: 'USDC', units: '600000', decimals: 6 },
          networkContext: {},
          executionStatus: 'succeeded',
          custody: {
            location: 'base-proxy',
            confirmed: false,
            checkedAt: NOW,
            source: 'receipt',
          },
          txHash: '0xbase-a',
          error: null,
          evidence: {},
        },
        {
          allocationId: 'run-2:bridge:moonwell',
          amount: { token: 'USDC', units: '400000', decimals: 6 },
          networkContext: {},
          executionStatus: 'succeeded',
          custody: {
            location: 'base-proxy',
            confirmed: false,
            checkedAt: NOW,
            source: 'receipt',
          },
          txHash: '0xbase-b',
          error: null,
          evidence: {},
        },
      ],
    })
    const { container } = render(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
        runId="run-2"
      />
    )
    const bridgeLane = container.querySelector('[data-agent-kind="bridge"]')
    expect(bridgeLane.getAttribute('data-lane-phase')).toBe('in-transit')
    expect(within(bridgeLane).getByText('In transit')).toBeTruthy()
    expect(within(bridgeLane).queryByText('Proxy custody')).toBeNull()
    expect(within(bridgeLane).queryByText(/Arrived on Base Sepolia/)).toBeNull()
  })

  it('does not promote a succeeded receipt to Working without its matching completion event', () => {
    const receipt = receiptFor({
      allocations: [
        receiptProvenAllocation('run-1:deposit:0'),
        receiptProvenAllocation('run-1:deposit:1'),
      ],
    })
    const { container } = render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
        runId="run-1"
      />
    )
    expect(container.querySelectorAll('[data-lane-phase="creating"]')).toHaveLength(2)
    expect(screen.queryByText('Working')).toBeNull()
  })

  it('does not manufacture 100% bridge progress from proven custody without farm-completed', () => {
    const receipt = receiptFor({
      runId: 'run-2',
      planFingerprint: '0xplan2',
      allocations: [
        {
          allocationId: 'run-2:bridge:aave-v3',
          amount: { token: 'USDC', units: '600000', decimals: 6 },
          networkContext: {
            executionNetwork: 'stellar-testnet',
            destinationNetwork: 'base-sepolia',
            currentCustodyNetwork: 'base-sepolia',
            transit: false,
          },
          executionStatus: 'succeeded',
          custody: {
            location: 'base-proxy',
            confirmed: true,
            checkedAt: NOW,
            source: 'receipt',
          },
          txHash: '0xbase-a',
          error: null,
          evidence: {},
        },
        {
          allocationId: 'run-2:bridge:moonwell',
          amount: { token: 'USDC', units: '400000', decimals: 6 },
          networkContext: {
            executionNetwork: 'stellar-testnet',
            destinationNetwork: 'base-sepolia',
            currentCustodyNetwork: 'base-sepolia',
            transit: false,
          },
          executionStatus: 'succeeded',
          custody: {
            location: 'base-proxy',
            confirmed: true,
            checkedAt: NOW,
            source: 'receipt',
          },
          txHash: '0xbase-b',
          error: null,
          evidence: {},
        },
      ],
    })
    const { container } = render(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[
          evt('farm-burn-started', {}),
          evt('farm-burn-confirmed', {}),
          evt('farm-relay-dispatched', {}),
        ]}
        receipt={receipt}
        runId="run-2"
      />
    )
    const bridgeLane = container.querySelector('[data-agent-kind="bridge"]')
    expect(bridgeLane.querySelector('.pc-agent-lane-progress')).toBeNull()
  })
})

describe('StartStage -- successful siblings remain confirmed when one fails', () => {
  it('agent 0 completes, agent 1 fails afterward -- agent 0 stays Working', () => {
    const events = [
      ...depositQueuedThenStarted('run-1:deposit:0', 'agent-0', 0),
      depositCompleted('run-1:deposit:0', 'agent-0'),
      ...depositQueuedThenStarted('run-1:deposit:1', 'agent-1', 1),
      depositFailed('run-1:deposit:1', 'agent-1'),
    ]
    render(<StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={events} />)
    expect(screen.getByText('Working')).toBeTruthy()
    expect(screen.getByText('Failed')).toBeTruthy()
  })

  it('a receipt confirming one allocation succeeded and the other failed keeps both distinct, never regressing the succeeded one', () => {
    const receipt = receiptFor({
      allocations: [succeededAllocation('run-1:deposit:0'), failedAllocation('run-1:deposit:1')],
    })
    render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[depositCompleted('run-1:deposit:0', 'agent-0')]}
        receipt={receipt}
        runId="run-1"
      />
    )
    expect(screen.getByText('Working')).toBeTruthy()
    expect(screen.getByText('Failed')).toBeTruthy()
    expect(screen.getByText('Unmoved')).toBeTruthy()
  })

  it('a held (stranded-in-agent) failure shows "Held", never "Unmoved"', () => {
    const receipt = receiptFor({
      allocations: [
        succeededAllocation('run-1:deposit:0'),
        failedAllocation('run-1:deposit:1', { heldInAgent: true }),
      ],
    })
    render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
      />
    )
    expect(screen.getByText('Held')).toBeTruthy()
    expect(screen.queryByText('Unmoved')).toBeNull()
  })
})

describe('StartStage -- foldRecoveryReceipt branch metadata', () => {
  it('preserves a declared empty Stellar branch status during a recovery replacement', () => {
    const allocationId = 'run-1:bridge:child'
    const receipt = {
      runId: 'run-1',
      branches: {
        stellar: { status: 'not-planned', results: [] },
        base: { status: 'not-planned', results: [] },
      },
      allocations: [
        {
          allocationId,
          amount: amount(TOKEN_ADDR, '1000000000'),
          executionStatus: 'failed',
          custody: { location: 'agent', confirmed: true, checkedAt: NOW },
          networkContext: {},
          txHash: null,
          error: 'failed',
        },
      ],
    }
    const out = foldRecoveryReceipt(
      receipt,
      {
        [allocationId]: {
          action: 'complete',
          version: 1,
          receipt: { phases: { stellar_deposit: 'confirmed' } },
          custody: { location: 'stellar-vault', confirmed: true },
          attempts: [
            {
              phase: 'stellar_deposit',
              status: 'confirmed',
              evidence: { txHash: REAL_TX_HASH },
            },
          ],
        },
      },
      {}
    )

    expect(out.allocations[0].executionStatus).toBe('succeeded')
    expect(out.branches.stellar.status).toBe('not-planned')
    expect(out.branches.base.status).toBe('not-planned')
  })
})

describe('StartStage -- evidence-selected recovery actions', () => {
  it('offers no recovery action while the run is only live (no receipt yet), even for a failed lane', () => {
    const events = [
      ...depositQueuedThenStarted('run-1:deposit:0', 'agent-0', 0),
      depositFailed('run-1:deposit:0', 'agent-0'),
    ]
    render(<StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={events} />)
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('shows a disabled status check until the failed Stellar allocation has a receipt projection', () => {
    const receipt = receiptFor({
      allocations: [
        succeededAllocation('run-1:deposit:0'),
        failedAllocation('run-1:deposit:1', { heldInAgent: true }),
      ],
    })
    render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
      />
    )
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Checking status' }).disabled).toBe(true)
  })

  it.each([
    ['pull', 'Recover'],
    ['resubmit-identical-envelope', 'Recover'],
    ['deposit', 'Deposit'],
    ['poll', 'Poll'],
  ])('labels %s from the projection and calls the exact allocation only', (action, label) => {
    const onRecoverAllocation = vi.fn()
    const allocationId = 'run-1:deposit:1'
    const receipt = receiptFor({
      allocations: [
        succeededAllocation('run-1:deposit:0'),
        failedAllocation(allocationId, { heldInAgent: true }),
      ],
    })
    render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
        recoveryByAllocation={{ [allocationId]: { action, route: { allocationId } } }}
        onRecoverAllocation={onRecoverAllocation}
      />
    )

    const button = screen.getByRole('button', { name: label })
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    expect(onRecoverAllocation).toHaveBeenCalledWith(allocationId)
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('disables a projected action while that exact allocation is pending', () => {
    const allocationId = 'run-1:deposit:1'
    const receipt = receiptFor({
      allocations: [
        succeededAllocation('run-1:deposit:0'),
        failedAllocation(allocationId, { heldInAgent: true }),
      ],
    })
    const onRecoverAllocation = vi.fn()
    render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
        recoveryByAllocation={{ [allocationId]: { action: 'deposit' } }}
        recoveryPendingAllocations={new Set([allocationId])}
        onRecoverAllocation={onRecoverAllocation}
      />
    )

    const button = screen.getByRole('button', { name: 'Deposit' })
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(onRecoverAllocation).not.toHaveBeenCalled()
  })

  it('never offers an action for a succeeded allocation', () => {
    const receipt = receiptFor({
      allocations: [succeededAllocation('run-1:deposit:0'), succeededAllocation('run-1:deposit:1')],
    })
    render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
      />
    )
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Recover' })).toBeNull()
  })

  it('folds a completed recovery receipt into both the lane and settled receipt views', () => {
    const allocationId = 'run-1:deposit:1'
    const oldError = 'The Stellar relay returned FAILED.'
    const recoveredHash = 'b4c5d6e7'.repeat(8)
    const receipt = receiptFor({
      allocations: [
        succeededAllocation('run-1:deposit:0'),
        failedAllocation(allocationId, { heldInAgent: true }),
      ],
    })
    const recoveryReceipt = {
      version: 8,
      phases: { pull: 'confirmed', stellar_deposit: 'confirmed' },
      custody: {
        location: 'stellar-vault',
        confirmed: true,
        amount: amount(TOKEN_ADDR, '1000000000'),
        reason: null,
      },
      attempts: [
        {
          attemptId: 'recovered-deposit-confirmed',
          phase: 'stellar_deposit',
          status: 'confirmed',
          evidence: { txHash: recoveredHash, preShareUnits: '10', postShareUnits: '20' },
          observedAt: NOW + 10,
        },
      ],
    }

    render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[depositFailed(allocationId, 'agent-1', oldError)]}
        receipt={receipt}
        recoveryByAllocation={{
          [allocationId]: {
            action: 'complete',
            phase: null,
            version: 8,
            receipt: recoveryReceipt,
            custody: {
              location: 'stellar-vault',
              confirmed: true,
              amount: amount(TOKEN_ADDR, '1000000000'),
              reason: null,
              source: 'receipt',
            },
            route: { allocationId, source: 'receipt' },
          },
        }}
      />
    )

    // The durable recovery receipt proves the deposit settled, so the lane must reflect that
    // settled phase instead of contradicting the completed header/receipt with "Failed".
    expect(screen.queryByText('Failed')).toBeNull()
    expect(document.querySelector('[data-lane-phase="confirmed"]')).toBeTruthy()
    expect(document.querySelector('[data-lane-phase="failed"]')).toBeNull()
    expect(screen.queryByText(oldError)).toBeNull()
    expect(screen.getAllByText(recoveredHash)).toHaveLength(2)
    expect(screen.getByText(/custody: stellar-vault, 100 USDC \(receipt-confirmed\)/i)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^(recover|deposit|poll)$/i })).toBeNull()
  })
})

describe('StartStage -- bridge lane: one mark, all Base child destinations, correct network route/custody', () => {
  it('shows one deterministic AgentMark for the bridge leg and lists every child destination inside it', () => {
    render(<StartStage plan={PLAN_WITH_BRIDGE} permission={PERMISSION_FRESH} events={[]} />)
    const bridgeLane = document.querySelector('[data-agent-kind="bridge"]')
    expect(bridgeLane.querySelector('.pc-start-agent-avatar')).toBeNull()
    expect(within(bridgeLane).getByRole('img', { name: 'Planned agent, Active' })).toBeTruthy()
    expect(screen.getByText(/aave-v3/)).toBeTruthy()
    expect(screen.getByText(/moonwell/)).toBeTruthy()
  })

  it('advances the bridge lane through the real crossChainFarm.js sequence, showing the matching network-route transit copy at each step', () => {
    const { rerender } = render(
      <StartStage plan={PLAN_WITH_BRIDGE} permission={PERMISSION_FRESH} events={[]} />
    )
    expect(screen.getByText('Ready')).toBeTruthy()

    rerender(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[evt('farm-burn-started', {})]}
      />
    )
    expect(screen.getByText('Burning on Stellar')).toBeTruthy()
    expect(screen.getByText(/Bridging from Stellar testnet/)).toBeTruthy()

    rerender(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[evt('farm-burn-started', {}), evt('farm-burn-confirmed', {})]}
      />
    )
    // Both the lane's own phase label AND NetworkIdentity.jsx's transit copy say "Awaiting
    // attestation" verbatim (NetworkIdentity.jsx:65) -- a deliberate, honest duplication, not a
    // defect, so this asserts on the count rather than a single unique match.
    expect(screen.getAllByText('Awaiting attestation').length).toBeGreaterThanOrEqual(1)

    rerender(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[
          evt('farm-burn-started', {}),
          evt('farm-burn-confirmed', {}),
          evt('farm-relay-dispatched', {}),
        ]}
      />
    )
    expect(screen.getByText('Minting on Base')).toBeTruthy()
    expect(screen.getByText(/Minting on Base Sepolia/)).toBeTruthy()

    rerender(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[
          evt('farm-burn-started', {}),
          evt('farm-burn-confirmed', {}),
          evt('farm-relay-dispatched', {}),
          evt('farm-completed', { status: 'done' }),
        ]}
      />
    )
    expect(screen.getByText('Proxy custody')).toBeTruthy()
    expect(screen.getByText(/Arrived on Base Sepolia/)).toBeTruthy()
  })

  it('a bridge child failure is display-only and never calls the Stellar recovery handler', () => {
    const onRecoverAllocation = vi.fn()
    const receipt = receiptFor({
      runId: 'run-2',
      planFingerprint: '0xplan2',
      allocations: [
        {
          allocationId: 'run-2:bridge:aave-v3',
          amount: { token: 'USDC', units: '600000', decimals: 6 },
          networkContext: {
            executionNetwork: 'stellar-testnet',
            destinationNetwork: 'base-sepolia',
            currentCustodyNetwork: 'base-sepolia',
            transit: false,
          },
          executionStatus: 'succeeded',
          custody: { location: 'base-proxy', confirmed: true, checkedAt: NOW },
          txHash: '0xmint-a',
          error: null,
          evidence: {},
        },
        {
          allocationId: 'run-2:bridge:moonwell',
          amount: { token: 'USDC', units: '400000', decimals: 6 },
          networkContext: {
            executionNetwork: 'stellar-testnet',
            destinationNetwork: 'base-sepolia',
            currentCustodyNetwork: null,
            transit: false,
          },
          executionStatus: 'failed',
          custody: { location: 'agent', confirmed: true, checkedAt: NOW },
          txHash: null,
          error: 'Base leg failed.',
          evidence: {},
        },
      ],
    })
    render(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
        recoveryByAllocation={{
          'run-2:bridge:moonwell': {
            action: 'blocked-reconcile',
            route: {
              allocationId: 'run-2:bridge:moonwell',
              parentAllocationId: 'run-2:bridge:base',
              childId: 'run-2:bridge:moonwell',
              source: 'base-child-result',
            },
          },
        }}
        onRecoverAllocation={onRecoverAllocation}
      />
    )
    expect(document.querySelector('[data-agent-kind="bridge"] .pc-lane-phase').textContent).toBe(
      'Failed'
    ) // the bridge lane's own aggregate phase label
    expect(screen.getByText('Recovery available')).toBeTruthy() // moonwell held in the bridge agent
    const blocked = screen.getByRole('button', { name: 'Manual review' })
    expect(blocked.disabled).toBe(true)
    fireEvent.click(blocked)
    expect(onRecoverAllocation).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it.each([
    ['poll-attestation', 'Check attestation'],
    ['submit-mint', 'Resume transfer to Base'],
    ['poll-mint', 'Check Base arrival'],
    ['submit-base-deposit', 'Deposit from Base account'],
    ['poll-base-deposit', 'Check Base deposit'],
  ])('offers the separate %s Base action for the exact full child identity', (action, label) => {
    const onRecoverAllocation = vi.fn()
    const onRecoverBaseChild = vi.fn()
    const outcome = {
      allocationId: BASE_RECOVERY_IDENTITY.allocationId,
      identity: BASE_RECOVERY_IDENTITY,
      amount: { token: 'USDC', units: '400000', decimals: 6 },
      networkContext: {
        executionNetwork: 'stellar-testnet',
        destinationNetwork: 'base-sepolia',
        currentCustodyNetwork: null,
        transit: false,
      },
      executionStatus: 'failed',
      custody: { location: 'base-kernel', confirmed: true, checkedAt: NOW },
      txHash: null,
      error: 'Base deposit needs recovery.',
      evidence: {},
    }
    const receipt = receiptFor({
      runId: 'run-2',
      planFingerprint: '0xplan2',
      allocations: [outcome],
    })

    render(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
        recoveryByAllocation={{}}
        onRecoverAllocation={onRecoverAllocation}
        baseRecoveryByIdentity={{
          [BASE_RECOVERY_IDENTITY_KEY]: {
            identity: BASE_RECOVERY_IDENTITY,
            action,
            phase: action.includes('attestation')
              ? 'cctp_attestation'
              : action.includes('mint')
                ? 'cctp_mint'
                : 'base_deposit',
            version: 7,
          },
        }}
        baseRecoveryPendingIdentities={new Set()}
        onRecoverBaseChild={onRecoverBaseChild}
      />
    )

    const button = screen.getByRole('button', { name: label })
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    expect(onRecoverBaseChild).toHaveBeenCalledWith(BASE_RECOVERY_IDENTITY)
    expect(onRecoverAllocation).not.toHaveBeenCalled()
  })

  it('uses the full identity for Base loading/pending state and never enables an unknown action', () => {
    const onRecoverBaseChild = vi.fn()
    const outcome = {
      allocationId: BASE_RECOVERY_IDENTITY.allocationId,
      identity: BASE_RECOVERY_IDENTITY,
      amount: { token: 'USDC', units: '400000', decimals: 6 },
      networkContext: {},
      executionStatus: 'failed',
      custody: { location: 'base-kernel', confirmed: true, checkedAt: NOW },
      txHash: null,
      error: 'Base deposit needs recovery.',
      evidence: {},
    }
    const receipt = receiptFor({
      runId: 'run-2',
      planFingerprint: '0xplan2',
      allocations: [outcome],
    })
    const props = {
      plan: PLAN_WITH_BRIDGE,
      permission: PERMISSION_FRESH,
      events: [],
      receipt,
      onRecoverBaseChild,
    }
    const { rerender } = render(<StartStage {...props} />)

    expect(screen.getByRole('button', { name: 'Checking Base status' }).disabled).toBe(true)

    rerender(
      <StartStage
        {...props}
        baseRecoveryByIdentity={{
          [BASE_RECOVERY_IDENTITY_KEY]: {
            identity: BASE_RECOVERY_IDENTITY,
            action: 'submit-mint',
            phase: 'cctp_mint',
            version: 7,
          },
        }}
        baseRecoveryPendingIdentities={new Set([BASE_RECOVERY_IDENTITY_KEY])}
      />
    )
    const pending = screen.getByRole('button', { name: 'Resume transfer to Base' })
    expect(pending.disabled).toBe(true)
    fireEvent.click(pending)
    expect(onRecoverBaseChild).not.toHaveBeenCalled()

    rerender(
      <StartStage
        {...props}
        baseRecoveryByIdentity={{
          [BASE_RECOVERY_IDENTITY_KEY]: {
            identity: BASE_RECOVERY_IDENTITY,
            action: 'future-unsafe-action',
            phase: null,
            version: 8,
          },
        }}
        baseRecoveryPendingIdentities={new Set()}
      />
    )
    expect(screen.getByRole('button', { name: 'Manual review' }).disabled).toBe(true)
  })

  it.each([
    ['no-movement', 'No Base movement confirmed'],
    ['recovery-in-progress', 'Recovery in progress'],
    ['manual-review', 'Manual review'],
    ['owner-action-required', 'Action needed in Base account'],
  ])('renders %s as an honest disabled Base state', (action, label) => {
    const outcome = {
      allocationId: BASE_RECOVERY_IDENTITY.allocationId,
      identity: BASE_RECOVERY_IDENTITY,
      amount: { token: 'USDC', units: '400000', decimals: 6 },
      networkContext: {},
      executionStatus: 'failed',
      custody: { location: 'base-kernel', confirmed: true, checkedAt: NOW },
      txHash: null,
      error: 'Base recovery is not automatically actionable.',
      evidence: {},
    }
    render(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receiptFor({
          runId: 'run-2',
          planFingerprint: '0xplan2',
          allocations: [outcome],
        })}
        baseRecoveryByIdentity={{
          [BASE_RECOVERY_IDENTITY_KEY]: {
            identity: BASE_RECOVERY_IDENTITY,
            action,
            phase: null,
            version: 7,
          },
        }}
        onRecoverBaseChild={vi.fn()}
      />
    )

    expect(screen.getByRole('button', { name: label }).disabled).toBe(true)
  })

  it('folds only an exact confirmed Base child projection into the settled bridge lane', () => {
    const otherIdentity = {
      ...BASE_RECOVERY_IDENTITY,
      executionId: 'run-2:exec:run-2:bridge:aave-v3',
      allocationId: 'run-2:bridge:aave-v3',
      childId: '11111111111111111111111111111111',
    }
    const succeeded = {
      allocationId: otherIdentity.allocationId,
      identity: otherIdentity,
      amount: { token: 'USDC', units: '600000', decimals: 6 },
      networkContext: {
        executionNetwork: 'stellar-testnet',
        destinationNetwork: 'base-sepolia',
        currentCustodyNetwork: 'base-sepolia',
        transit: false,
      },
      executionStatus: 'succeeded',
      custody: {
        location: 'base-proxy',
        confirmed: true,
        checkedAt: NOW,
        source: 'receipt',
      },
      txHash: `0x${'aa'.repeat(32)}`,
      error: null,
      evidence: {},
    }
    const failed = {
      allocationId: BASE_RECOVERY_IDENTITY.allocationId,
      identity: BASE_RECOVERY_IDENTITY,
      amount: { token: 'USDC', units: '400000', decimals: 6 },
      networkContext: {
        executionNetwork: 'stellar-testnet',
        destinationNetwork: 'base-sepolia',
        currentCustodyNetwork: 'base-sepolia',
        transit: false,
      },
      executionStatus: 'failed',
      custody: { location: 'base-kernel', confirmed: true, checkedAt: NOW },
      txHash: null,
      error: 'Old Base deposit failure.',
      evidence: {},
    }
    const { container } = render(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receiptFor({
          runId: 'run-2',
          planFingerprint: '0xplan2',
          allocations: [succeeded, failed],
        })}
        baseRecoveryByIdentity={{
          [BASE_RECOVERY_IDENTITY_KEY]: {
            identity: BASE_RECOVERY_IDENTITY,
            action: 'complete',
            phase: null,
            version: 8,
            phases: {
              base_deposit: {
                state: 'confirmed',
                recoveryVersion: 8,
                observedAt: NOW + 1,
                evidence: {
                  userOpHash: `0x${'bb'.repeat(32)}`,
                  transactionHash: `0x${'cc'.repeat(32)}`,
                  assets: '400000',
                  shares: '390000',
                  event: {
                    address: '0x00000000000000000000000000000000000000f1',
                    topic0: `0x${'12'.repeat(32)}`,
                    logIndex: '3',
                    caller: '0x00000000000000000000000000000000000000aa',
                    poolAddress: '0x00000000000000000000000000000000000000b2',
                    assets: '400000',
                    shares: '390000',
                  },
                },
              },
            },
            custody: {
              location: 'base-proxy',
              confirmed: true,
              userOpHash: `0x${'bb'.repeat(32)}`,
              transactionHash: `0x${'cc'.repeat(32)}`,
              assets: '400000',
              shares: '390000',
            },
          },
        }}
      />
    )

    const bridgeLane = container.querySelector('[data-agent-kind="bridge"]')
    expect(bridgeLane.getAttribute('data-lane-phase')).toBe('confirmed')
    expect(within(bridgeLane).queryByText('Old Base deposit failure.')).toBeNull()
    expect(within(bridgeLane).queryByRole('button', { name: 'Complete' })).toBeNull()
    expect(within(bridgeLane).getByText(/Proxy custody/)).toBeTruthy()
  })

  it('an in-transit (still-pending) child never claims Proxy custody', () => {
    const receipt = receiptFor({
      runId: 'run-2',
      planFingerprint: '0xplan2',
      allocations: [
        {
          allocationId: 'run-2:bridge:aave-v3',
          amount: { token: 'USDC', units: '600000', decimals: 6 },
          networkContext: {},
          executionStatus: 'pending',
          custody: { location: 'in-transit', confirmed: false, checkedAt: null },
          txHash: null,
          error: null,
          evidence: {},
        },
        {
          allocationId: 'run-2:bridge:moonwell',
          amount: { token: 'USDC', units: '400000', decimals: 6 },
          networkContext: {},
          executionStatus: 'succeeded',
          custody: { location: 'base-proxy', confirmed: true, checkedAt: NOW },
          txHash: '0xmint-b',
          error: null,
          evidence: {},
        },
      ],
    })
    render(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
      />
    )
    expect(screen.getByText('In transit')).toBeTruthy()
    expect(screen.queryByText('Proxy custody')).toBeNull()
  })
})

describe('StartStage -- live region batches updates rather than announcing every micro-event', () => {
  it('the announcement text does not change across worker.js sub-steps that stay in the same coarse phase', () => {
    render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[
          evt('worker-queued', { allocationId: 'run-1:deposit:0' }),
          evt('worker-started', { allocationId: 'run-1:deposit:0' }),
        ]}
      />
    )
    const region = document.querySelector('[role="status"][aria-live="polite"]')
    const firstText = region.textContent
    // Two more sub-events (key-setup done, swap skipped) that both stay inside the SAME coarse
    // 'moving' bucket -- the announcement must not change for either.
    const { rerender } = render(<div />)
    rerender(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[
          evt('worker-queued', { allocationId: 'run-1:deposit:0' }),
          evt('worker-started', { allocationId: 'run-1:deposit:0' }),
          evt('step', { step: 'key-setup', status: 'done', allocationId: 'run-1:deposit:0' }),
          evt('step', { step: 'swap', status: 'skipped', allocationId: 'run-1:deposit:0' }),
        ]}
      />
    )
    const region2 = document.querySelector('[role="status"][aria-live="polite"]')
    expect(region2.textContent).toBe(firstText)
  })
})

describe('StartStage -- once settled, composes StrategyReceipt with the primary/secondary actions', () => {
  it('renders View my money as primary and Make another deposit as secondary once the receipt exists', () => {
    const receipt = receiptFor({
      allocations: [succeededAllocation('run-1:deposit:0'), succeededAllocation('run-1:deposit:1')],
    })
    render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
        runId="run-1"
      />
    )
    const primary = screen.getByRole('button', { name: 'View my money' })
    const secondary = screen.getByRole('button', { name: 'Make another deposit' })
    expect(primary.className).toContain('pc-button--primary')
    expect(secondary.className).toContain('pc-button--secondary')
  })

  it('shows no receipt/actions while the run is still live', () => {
    render(<StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={[]} />)
    expect(screen.queryByRole('button', { name: 'View my money' })).toBeNull()
  })
})

describe('StartStage -- grant/agent explorer links stay inside Technical details, not the friendly lane copy', () => {
  it('a completed lane shows no raw tx hash outside its own collapsed Technical details', () => {
    const events = [
      ...depositQueuedThenStarted('run-1:deposit:0', 'agent-0', 0),
      depositCompleted('run-1:deposit:0', 'agent-0'),
    ]
    render(<StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={events} />)
    // Owner decision #19: the hash is now its own `.pc-technical` span (mono value, distinct from
    // the "Transaction: " label), so it IS an element's own exact text -- every element whose own
    // text is exactly the bare hash must live inside this lane's TechnicalDetails, never bare in
    // the friendly lane copy outside it.
    for (const el of screen.getAllByText(REAL_TX_HASH)) {
      expect(el.closest('.pc-technical-details')).not.toBeNull()
    }
    fireEvent.click(screen.getByText('Sprout technical details'))
    const hashValue = screen.getByText(REAL_TX_HASH)
    expect(hashValue.classList.contains('pc-technical')).toBe(true)
    expect(hashValue.closest('p').textContent).toBe(`Transaction: ${REAL_TX_HASH}`)
  })
})

describe('StartStage -- reuse mode never claims agent creation', () => {
  it('reuse mode starts lanes at "Preparing", never "Creating"', () => {
    render(<StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_REUSE} events={[]} />)
    expect(screen.getAllByText('Preparing')).toHaveLength(2)
    expect(screen.queryByText('Creating')).toBeNull()
  })
})

describe('StartStage -- no inline style or inline animation (rejection checklist item 6)', () => {
  it('the JSX source has zero inline style/animation', () => {
    const source = fs.readFileSync(path.resolve(here, '../StartStage.jsx'), 'utf8')
    expect(source).not.toMatch(/style=/)
    // 'animation' does appear as an English word in comments about GSAP/CSS transitions is fine in
    // strategy.css, but the JSX source itself must never set an inline animation.
    expect(source).not.toMatch(/style\s*=\s*\{\{[^}]*animation/i)
  })

  it('uses dark current-color separators and progress on the Harvest surface', () => {
    const css = fs.readFileSync(path.resolve(here, '../strategy.css'), 'utf8')
    expect(css).toMatch(
      /\.pc-start-stage \.pc-agent-lane\s*\{[^}]*border-bottom-color:\s*color-mix\(in srgb, currentcolor 34%, transparent\)/
    )
    expect(css).toMatch(
      /\.pc-agent-lane-progress\s*\{[^}]*background:\s*color-mix\(in srgb, currentcolor 24%, transparent\)/
    )
    expect(css).toMatch(/\.pc-agent-lane-progress > span\s*\{[^}]*background:\s*currentcolor/)
  })
})

describe('StartStage -- reduced motion', () => {
  it('renders correctly with prefers-reduced-motion (vitest.setup.js already stubs matchMedia to non-matching by default; this asserts the surface still renders every lane)', () => {
    render(<StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={[]} />)
    expect(screen.getAllByText('Creating')).toHaveLength(2)
  })
})

describe('StartStage -- axe', () => {
  it('has zero violations mid-run', async () => {
    const events = depositQueuedThenStarted('run-1:deposit:0', 'agent-0', 0)
    const { container } = render(
      <StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={events} />
    )
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has zero violations on partial failure', async () => {
    const receipt = receiptFor({
      allocations: [succeededAllocation('run-1:deposit:0'), failedAllocation('run-1:deposit:1')],
    })
    const { container } = render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
      />
    )
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has zero violations once complete with the receipt shown', async () => {
    const receipt = receiptFor({
      allocations: [succeededAllocation('run-1:deposit:0'), succeededAllocation('run-1:deposit:1')],
    })
    const { container } = render(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
      />
    )
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has zero violations on the mixed bridge run', async () => {
    const { container } = render(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[evt('farm-burn-started', {})]}
      />
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})

// Real-layout 320px guard -- same mechanism as ProtectStage.test.jsx's guard (jsdom never runs
// layout: no scrollWidth, no grid-track sizing, no min-content). Launches a real Chromium binary
// against the REAL shipped style.css + pocket-crew.css + strategy.css. Measured separately for
// every DISTINCT Start/receipt state (Task 10 lost a round to a 320px overflow measured in the
// wrong phase; Task 11 shipped two more from long identifiers -- this file renders agent addresses,
// allocationIds, and explorer links, so every state gets its own real-browser measurement).
const REAL_STYLESHEET = [
  fs.readFileSync(path.resolve(here, '../../../design/pocket-crew.css'), 'utf8'),
  fs.readFileSync(path.resolve(here, '../strategy.css'), 'utf8'),
].join('\n')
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

function renderInRoute(node) {
  return render(
    <div className="pc-route">
      <div className="pc-route-stack">{node}</div>
    </div>
  )
}

describe('StartStage -- 320px real layout guard', () => {
  it('G: two deposit lanes mid-run, at DIFFERENT phases simultaneously (queued + moving), create no horizontal overflow at 320px', async () => {
    const events = [
      evt('worker-queued', { allocationId: 'run-1:deposit:0', queueIndex: 0 }),
      evt('worker-queued', { allocationId: 'run-1:deposit:1', queueIndex: 1 }),
      evt('worker-started', { allocationId: 'run-1:deposit:0', queueIndex: 0 }),
    ]
    const { container } = renderInRoute(
      <StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={events} />
    )
    const scrollWidth = await measureScrollWidthAt320(container.innerHTML)
    expect(scrollWidth).toBe(320)
  }, 20000)

  it('G: a partial-failure state (one Held custody lane, one completed lane with expanded Technical details showing a real tx hash) creates no horizontal overflow at 320px', async () => {
    const events = [
      ...depositQueuedThenStarted('run-1:deposit:0', 'agent-0', 0),
      depositCompleted('run-1:deposit:0', 'agent-0'),
    ]
    const receipt = receiptFor({
      allocations: [
        succeededAllocation('run-1:deposit:0'),
        failedAllocation('run-1:deposit:1', { heldInAgent: true }),
      ],
    })
    const { container } = renderInRoute(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={events}
        receipt={receipt}
      />
    )
    fireEvent.click(screen.getByText('Sprout technical details'))
    const scrollWidth = await measureScrollWidthAt320(container.innerHTML)
    expect(scrollWidth).toBe(320)
  }, 20000)

  it("G: the bridge lane with every child destination listed AND a failed child's Recovery action creates no horizontal overflow at 320px", async () => {
    const receipt = receiptFor({
      runId: 'run-2',
      planFingerprint: '0xplan2',
      allocations: [
        {
          allocationId: 'run-2:bridge:aave-v3',
          amount: { token: 'USDC', units: '600000', decimals: 6 },
          networkContext: {},
          executionStatus: 'succeeded',
          custody: { location: 'base-proxy', confirmed: true, checkedAt: NOW },
          txHash: '0x' + 'a1b2c3d4'.repeat(8),
          error: null,
          evidence: {},
        },
        {
          allocationId: 'run-2:bridge:moonwell',
          amount: { token: 'USDC', units: '400000', decimals: 6 },
          networkContext: {},
          executionStatus: 'failed',
          custody: { location: 'agent', confirmed: true, checkedAt: NOW },
          txHash: null,
          error: 'Base leg failed.',
          evidence: {},
        },
      ],
    })
    const { container } = renderInRoute(
      <StartStage
        plan={PLAN_WITH_BRIDGE}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
      />
    )
    const scrollWidth = await measureScrollWidthAt320(container.innerHTML)
    expect(scrollWidth).toBe(320)
  }, 20000)

  it('G: the fully-complete state (lanes + composed StrategyReceipt, Technical details expanded with a full agent address) creates no horizontal overflow at 320px', async () => {
    const receipt = receiptFor({
      allocations: [succeededAllocation('run-1:deposit:0'), succeededAllocation('run-1:deposit:1')],
    })
    const { container } = renderInRoute(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={receipt}
        runId="run-1"
      />
    )
    fireEvent.click(document.querySelector('.pc-technical-details summary'))
    const scrollWidth = await measureScrollWidthAt320(container.innerHTML)
    expect(scrollWidth).toBe(320)
  }, 20000)
})

describe('StartStage -- settled receipt spacing', () => {
  it('keeps 24px between the completed-run panel and Your receipt', async () => {
    const settledReceipt = receiptFor({
      allocations: [succeededAllocation('run-1:deposit:0'), succeededAllocation('run-1:deposit:1')],
    })
    const { container } = renderInRoute(
      <StartStage
        plan={PLAN_TWO_DEPOSITS}
        permission={PERMISSION_FRESH}
        events={[]}
        receipt={settledReceipt}
        runId="run-1"
        onViewMoney={() => {}}
        onMakeAnotherDeposit={() => {}}
        onViewCrew={() => {}}
      />
    )

    const browser = await launchRealChromium()
    try {
      const page = await browser.newPage()
      await page.setViewportSize({ width: 1178, height: 1200 })
      await page.setContent(buildLayoutHarnessHtml(container.innerHTML))
      const gap = await page.evaluate(() => {
        const runPanel = document.querySelector('.pc-strategy-layout')
        const receiptPanel = document.querySelector('.pc-strategy-receipt')
        return receiptPanel.getBoundingClientRect().top - runPanel.getBoundingClientRect().bottom
      })

      expect(gap).toBe(24)
    } finally {
      await browser.close()
    }
  }, 20000)
})

// Fix round 1 -- F2 real-layout guard. `.pc-strategy-aside` is `display: grid; gap: var(--pc-space-6)`
// and becomes a 2-column grid specifically at `@media (max-width: 1023px)` (strategy.css) -- at
// 767px and below it collapses back to `1fr` (strategy.css:1018-1020), so the EXISTING 320px guards
// above cannot see this defect at all (confirmed: they stayed green against the un-fixed 3-direct-
// children markup too). This measures a real 900px viewport (inside the 768-1023px window) and
// asserts the safety rail's title sits ABOVE its own list, not beside it in an adjacent grid column.
async function measureAsideStackingAt900(bodyHtml) {
  const browser = await launchRealChromium()
  try {
    const page = await browser.newPage()
    await page.setViewportSize({ width: 900, height: 1000 })
    await page.setContent(buildLayoutHarnessHtml(bodyHtml))
    return await page.evaluate(() => {
      const title = document.querySelector('.pc-aside-title')
      const list = document.querySelector('.pc-safety-list')
      return {
        titleBottom: title.getBoundingClientRect().bottom,
        listTop: list.getBoundingClientRect().top,
      }
    })
  } finally {
    await browser.close()
  }
}

describe('StartStage -- 768-1023px real layout guard (F2)', () => {
  it('G: the safety rail title sits above its own list, not beside it in the aside grid’s second column', async () => {
    const { container } = renderInRoute(
      <StartStage plan={PLAN_TWO_DEPOSITS} permission={PERMISSION_FRESH} events={[]} />
    )
    const { titleBottom, listTop } = await measureAsideStackingAt900(container.innerHTML)
    expect(titleBottom).toBeLessThanOrEqual(listTop)
  }, 20000)
})
