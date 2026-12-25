// frontend/src/components/strategy/__tests__/PoolSafetyPanel.test.jsx
// Pool-safety panel shows actual testnet readings with mainnet Blend reputation separated.
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { axe } from 'vitest-axe'
import * as axeMatchers from 'vitest-axe/matchers'
import { PoolSafetyPanel, PoolSafetySection } from '../PoolSafetyPanel.jsx'
import {
  buildPoolSafetyView,
  initialPoolSafetyView,
  MAINNET_REPUTATION_LABEL,
} from '../../../strategy/poolSafety.js'
import { evaluateTestnetPool } from '../../../strategy/testnetPoolGate.js'

expect.extend(axeMatchers)
afterEach(cleanup)

const AS_OF = Date.parse('2026-09-01T00:00:00Z')
const ADMIN = 'GATALTGTWIOT6BUDBCZM3Q4QO4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56'
const field = (value, source = 'snapshot', asOf = AS_OF) => ({ value, source, asOf })

const MAINNET_FACTS = {
  tvl: field(127_174_055),
  audit: field('audited'),
  oracleType: field('circuit_breaker'),
  adminKey: field('timelock_multisig'),
  poolClass: field('curated'),
  collateralLiquidityDepthUsd: field(1_000_000),
  supplierConcentrationPct: field(25),
}

const okRead = (over = {}) => ({
  ok: true,
  readAt: AS_OF,
  state: {
    vaultPaused: false,
    lifeboatDerisked: false,
    poolStatus: 0,
    usdcEnabled: true,
    utilizationBps: 6532,
    poolCash: 100_0000000n,
    strategyBalance: 90_0000000n,
    poolAdmin: ADMIN,
    adminKeyType: 'single_key',
    ...over,
  },
})

const fullSafety = (over = {}) => {
  const read = over.read ?? okRead()
  return buildPoolSafetyView({
    facts: MAINNET_FACTS,
    testnetPoolRead: read,
    evaluation: evaluateTestnetPool(read),
    ...over,
  })
}

describe('PoolSafetyPanel — testnet readings', () => {
  it('renders actual testnet pool readings and separates mainnet reputation', () => {
    render(<PoolSafetyPanel safety={fullSafety()} />)
    expect(screen.getByText('Pool safety · Blend USDC (Stellar testnet)')).toBeTruthy()
    expect(screen.getByText('Active (status 0)')).toBeTruthy()
    expect(screen.getByText('Enabled')).toBeTruthy()
    expect(screen.getByText('65.32%')).toBeTruthy()
    expect(screen.getByText('$100.00')).toBeTruthy()
    expect(screen.getByText('$90.00')).toBeTruthy()
    expect(screen.getByText('No')).toBeTruthy()
    expect(screen.getByText('Not engaged')).toBeTruthy()
    expect(screen.getByText(/Single key \(Horizon\)/)).toBeTruthy()
    expect(screen.getByText('Open')).toBeTruthy()
    const text = document.body.textContent
    expect(text).toContain(MAINNET_REPUTATION_LABEL)
    expect(text).toMatch(/Audited \(mainnet Blend only, not this testnet pool\)/)
    expect(text).not.toContain('$127.2M')
    expect(text).not.toMatch(/TVL from snapshot/i)
    expect(text).not.toMatch(/Audited, TVL/i)
  })

  it('has zero axe violations for a populated panel', async () => {
    const { container } = render(<PoolSafetyPanel safety={fullSafety()} />)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('keeps mainnet reputation visibly separate from testnet pool readings', () => {
    render(<PoolSafetyPanel safety={fullSafety()} />)
    const rep = screen.getByText(MAINNET_REPUTATION_LABEL).closest('section')
    expect(rep).toBeTruthy()
    expect(within(rep).getAllByText(/not this testnet pool/i).length).toBeGreaterThan(0)
    expect(within(rep).queryByText('Current testnet pool')).toBeNull()
  })
})

describe('PoolSafetyPanel — partial data', () => {
  it('renders Unavailable rows (never a guessed number) when reads fail', () => {
    render(
      <PoolSafetyPanel
        safety={fullSafety({ read: { ok: false, missing: ['x'], readAt: AS_OF } })}
      />
    )
    expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0)
    expect(
      screen.getByText('Pool condition cannot be checked right now. Please try again shortly.')
    ).toBeTruthy()
    expect(screen.queryByText(/READ_FAILED/)).toBeNull()
  })

  it('renders nothing when safety itself is absent', () => {
    const { container } = render(<PoolSafetyPanel safety={null} />)
    expect(container.textContent).toBe('')
  })
})

describe('PoolSafetySection — explicit live refresh', () => {
  it('mounts without fetching and does not present mainnet TVL as testnet pool data', () => {
    const loadSafety = vi.fn(async () => fullSafety())
    render(<PoolSafetySection loadSafety={loadSafety} />)
    expect(loadSafety).not.toHaveBeenCalled()
    expect(screen.queryByText('$127.2M')).toBeNull()
    expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0)
  })

  it('refreshes live testnet readings on click', async () => {
    const loadSafety = vi.fn(async () => fullSafety())
    render(<PoolSafetySection loadSafety={loadSafety} />)
    fireEvent.click(screen.getByRole('button', { name: /Refresh live figures/ }))
    expect(loadSafety).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('65.32%')).toBeTruthy()
    expect(screen.getByText('Open')).toBeTruthy()
  })

  it('a failed live fetch keeps the previous rows — the review never crashes', async () => {
    const loadSafety = vi.fn(async () => {
      throw new Error('rpc down')
    })
    render(<PoolSafetySection loadSafety={loadSafety} />)
    fireEvent.click(screen.getByRole('button', { name: /Refresh live figures/ }))
    expect((await screen.findAllByText('Unavailable')).length).toBeGreaterThan(0)
    expect(screen.getByText('Pool safety · Blend USDC (Stellar testnet)')).toBeTruthy()
  })
})

describe('initialPoolSafetyView', () => {
  it('has no old mainnet snapshot metric in the initial panel', () => {
    const view = initialPoolSafetyView()
    expect(JSON.stringify(view)).not.toContain('$127.2M')
  })
})
