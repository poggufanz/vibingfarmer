// frontend/src/components/money/WithdrawDialog.test.jsx
// My Money Task 12. WithdrawDialog is a pure preview -- it plans (money/ownerActions.js's
// planFullExit/planPartialExit, real functions, not mocked) and calls the caller's
// onConfirmFull/onConfirmPartial/onConfirmBase; it never touches the chain itself.
// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { axe } from 'vitest-axe'
import * as axeMatchers from 'vitest-axe/matchers'
import { WithdrawDialog } from '../WithdrawDialog.jsx'

expect.extend(axeMatchers)
afterEach(cleanup)

const here = path.dirname(fileURLToPath(import.meta.url))

function amt(units, decimals = 7) {
  return { token: 'USDC', units: String(units), decimals }
}

// A real OwnerDiscoveryV1-shaped envelope (ownerDiscovery.js), the exact shape planFullExit reads
// (discovery.status/agents[].address/scopeReadStatus/revoked/expiry) -- not a hand-waved stub.
function discoveryWith(rows, status = 'complete') {
  return { status, agents: rows }
}

function activeRow(address) {
  return { address, scopeReadStatus: 'ok', revoked: false, expiry: 0 }
}

function revokedFundedRow(address) {
  return { address, scopeReadStatus: 'ok', revoked: true, expiry: 0 }
}

function positionAgent(address, units, location = 'stellar-vault', decimals = 7) {
  const amount = amt(units, decimals)
  return {
    address,
    amount,
    custody: { location },
    custodyBreakdown: [{ location, amount }],
    // Real readOwnerMoney rows carry current proof for both Stellar legs. Keep the shared
    // fixture production-shaped so amount-only rows can be tested explicitly below.
    vaultShares: { state: 'known', amount, checkedAt: 1_725_000_000_000 },
    idleToken: { state: 'known', amount: amt(0, decimals), checkedAt: 1_725_000_000_000 },
  }
}

const gAccount = { kind: 'G', address: 'GOWNER' }
const cAccount = { kind: 'C', address: 'COWNERCONTRACT' }

describe('WithdrawDialog — full exit, exact known-vs-partial target set', () => {
  it('renders partial-withdraw presets only when a verified preset view is supplied', () => {
    const onSelect = vi.fn()
    render(
      <WithdrawDialog
        open
        agents={[]}
        onClose={() => {}}
        presetWithdraw={{ state: 'unavailable', onSelect }}
      />
    )

    expect(screen.getByRole('button', { name: '25%' }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Max' }).disabled).toBe(true)
    expect(screen.getByText(/Preset amounts are unavailable/)).toBeTruthy()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('lists every target agent with its real state, never a flattened "all active" set', () => {
    const discovery = discoveryWith([activeRow('CAGENT1'), revokedFundedRow('CAGENT2')])
    const agents = [positionAgent('CAGENT1', 100_0000000n), positionAgent('CAGENT2', 50_0000000n)]
    render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    const list = screen.getByRole('list', { name: /agents in this exit/i })
    const items = within(list).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    // Mutation guard: a formulation that labels every row identically (e.g. always "active") would
    // still pass a weaker "2 items rendered" check -- this asserts the SPECIFIC, DIFFERENT state
    // text ownerActions.js's targetState() computes for each real row.
    expect(items[0].textContent).toMatch(/CAGE.*1/i)
    expect(items[0].textContent).toMatch(/active/i)
    expect(items[1].textContent).toMatch(/CAGE.*2/i)
    expect(items[1].textContent).toMatch(/revoked, still holds a confirmed balance/i)
  })

  it('never under-counts the known total: one target with an unread amount demotes the WHOLE total to Unavailable', () => {
    const discovery = discoveryWith([activeRow('CAGENT1'), activeRow('CAGENT2')])
    // CAGENT2 carries no `.amount` at all (an unread balance) -- the sum must not silently skip it.
    const agents = [
      positionAgent('CAGENT1', 100_0000000n),
      { address: 'CAGENT2', custody: { location: 'stellar-vault' }, custodyBreakdown: [] },
    ]
    render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    // Mutation guard: a formulation that sums only the KNOWN rows (silently treating the missing
    // one as 0) would render "100 USDC" here -- a confident-looking but wrong under-count. This
    // requires the honest "Unavailable" instead.
    expect(screen.getByText(/known amount across every target agent: unavailable/i)).toBeTruthy()
  })

  it('does not offer a partial withdraw when the selected vault amount has no decimals proof', async () => {
    const discovery = discoveryWith([activeRow('CAGENT1')])
    render(
      <WithdrawDialog
        open
        agents={[
          {
            ...positionAgent('CAGENT1', 100_0000000n),
            amount: { token: 'USDC', units: '100000000' },
            custodyBreakdown: [
              { location: 'stellar-vault', amount: { token: 'USDC', units: '100000000' } },
            ],
          },
        ]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
        onConfirmPartial={() => {}}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
    fireEvent.click(await screen.findByLabelText(/CAGE.*1/i))
    expect(screen.queryByRole('button', { name: /withdraw this amount/i })).toBeNull()
  })

  // Fix loop 1, I1 regression -- the reviewer's exact reproduction: a target whose `amount.units`
  // is PRESENT but unparseable. The pre-fix gate (`row?.amount?.units != null`) let this row
  // through, then the reducer's own try/catch silently dropped it, rendering a confident-looking
  // "Known amount across every target agent: 100 USDC" for a destructive full-exit preview instead
  // of the honest "Unavailable" -- the second agent's balance vanished with no marker at all.
  it('never under-counts the known total: one target with an UNPARSEABLE (not missing) amount also demotes the WHOLE total to Unavailable', () => {
    const discovery = discoveryWith([activeRow('CAGENT1'), activeRow('CAGENT2')])
    const agents = [
      positionAgent('CAGENT1', 100_0000000n),
      {
        address: 'CAGENT2',
        amount: { token: 'USDC', units: 'not-a-number', decimals: 7 },
        custody: { location: 'stellar-vault' },
        custodyBreakdown: [],
      },
    ]
    render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    // Mutation guard: reverting the gate to `row?.amount?.units != null` (a null check instead of a
    // parse check) passes this row -- `units` IS present -- then the reducer's catch silently drops
    // it, rendering "100 USDC" instead of "Unavailable".
    expect(screen.getByText(/known amount across every target agent: unavailable/i)).toBeTruthy()
  })

  // Fix loop 1, M2 regression -- the total's display decimals must come from the target rows'
  // own amounts, not a hardcoded 7. A 6-decimal token (e.g. a non-SAC asset) summed at the real
  // decimals reads correctly; read at a hardcoded 7 it would silently mis-scale by 10x.
  // Fix loop 2, M6 -- `BigInt('')` returns `0n` rather than throwing, so an EMPTY units string
  // passed the fix loop 1 parse gate and was silently summed as a confirmed zero: a leg with an
  // unknown balance read as a KNOWN zero rather than demoting the whole total. No production
  // producer emits this shape (readOwnerMoney.js's amountOf always `String(bigint)`), but it is
  // one condition in the same parse check already fixed here.
  it('never reads an EMPTY units string as a confirmed zero: it also demotes the WHOLE total to Unavailable', () => {
    const discovery = discoveryWith([activeRow('CAGENT1'), activeRow('CAGENT2')])
    const agents = [
      positionAgent('CAGENT1', 100_0000000n),
      {
        address: 'CAGENT2',
        amount: { token: 'USDC', units: '', decimals: 7 },
        custody: { location: 'stellar-vault' },
        custodyBreakdown: [],
      },
    ]
    render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    // Mutation guard: a bare `BigInt(units)` parse attempt (fix loop 1's gate, without rejecting
    // blank strings first) lets this row through -- `BigInt('') === 0n` never throws -- then sums
    // it as a confirmed zero, rendering "100 USDC" instead of "Unavailable".
    expect(screen.getByText(/known amount across every target agent: unavailable/i)).toBeTruthy()
  })

  it("formats the known total using the TARGET ROWS' own decimals, not a hardcoded assumption", () => {
    const discovery = discoveryWith([activeRow('CAGENT1'), activeRow('CAGENT2')])
    const agents = [
      positionAgent('CAGENT1', 100000000n, 'stellar-vault', 6),
      positionAgent('CAGENT2', 100000000n, 'stellar-vault', 6),
    ]
    render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    // Mutation guard: a hardcoded `unitsToDisplay(knownTotal.toString(), 7)` would render "20 USDC"
    // here (200000000 units / 10^7) -- an order-of-magnitude-wrong figure for a real 6-decimal
    // token. The correct, decimals-derived total is 200.
    expect(screen.getByText(/known amount across every target agent: 200 usdc/i)).toBeTruthy()
    expect(screen.queryByText(/known amount across every target agent: 20 usdc/i)).toBeNull()
  })

  it('a partial-discovery envelope shows the honest "known agents only" limitation, not a false "exit all"', () => {
    const discovery = discoveryWith([activeRow('CAGENT1')], 'partial')
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    expect(screen.getByRole('button', { name: /exit known agents/i })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^exit all$/i })).toBeNull()
    expect(screen.getByText(/not a guaranteed full-account sweep/i)).toBeTruthy()
  })

  it('keeps revoke/stop access distinct from withdrawal', () => {
    const discovery = discoveryWith([activeRow('CAGENT1')])
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    expect(screen.getByText(/revoke\/stop access is not withdrawal/i)).toBeTruthy()
    expect(screen.getByText(/only stops future access/i)).toBeTruthy()
  })
})

describe('WithdrawDialog — G-direct vs C-sponsored fee language, and hedged confirmation counts', () => {
  const discovery = discoveryWith([activeRow('CAGENT1')])
  const agents = [positionAgent('CAGENT1', 10_0000000n)]

  it('a G owner is told they sign and pay the fee themselves', () => {
    render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    expect(
      screen.getByText(/you sign and submit directly.*pay the small network fee/i)
    ).toBeTruthy()
    expect(screen.queryByText(/relay sponsors the network fee/i)).toBeNull()
  })

  it('a C owner is told the relay sponsors the fee, never that they pay it', () => {
    render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={cAccount}
        onClose={() => {}}
      />
    )
    expect(screen.getByText(/network fee sponsored by fee-bump relay/i)).toBeTruthy()
    expect(screen.queryByText(/pay the small network fee yourself/i)).toBeNull()
  })

  it('never states an exact, unhedged confirmation count -- only a floor', () => {
    render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    // Mutation guard: a formulation that drops the "at least"/"can split" hedge while keeping the
    // same number would still satisfy a bare `/1 wallet confirmation/` match -- this requires the
    // hedge phrase to be present too.
    expect(screen.getByText(/at least 1 wallet confirmation/i)).toBeTruthy()
    expect(screen.getByText(/can still split it into more/i)).toBeTruthy()
  })
})

describe('WithdrawDialog — Cancel alongside the destructive action, disabled while pending', () => {
  it('renders Cancel and the primary exit button together, and disables both while pending', () => {
    const discovery = discoveryWith([activeRow('CAGENT1')])
    const { rerender } = render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
        onConfirmFull={() => {}}
        pending={false}
      />
    )
    const cancel = screen.getByRole('button', { name: /cancel/i })
    const confirm = screen.getByRole('button', { name: /exit all/i })
    expect(cancel).toBeTruthy()
    expect(confirm.disabled).toBe(false)

    rerender(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
        onConfirmFull={() => {}}
        pending
      />
    )
    expect(screen.getByRole('button', { name: /cancel/i }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: /withdrawing/i }).disabled).toBe(true)
  })

  it('does not close on Escape while pending (submission in flight), but does once idle', () => {
    const onClose = vi.fn()
    const { rerender } = render(
      <WithdrawDialog
        open
        agents={[]}
        discovery={discoveryWith([])}
        account={gAccount}
        onClose={onClose}
        pending
      />
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()

    rerender(
      <WithdrawDialog
        open
        agents={[]}
        discovery={discoveryWith([])}
        account={gAccount}
        onClose={onClose}
        pending={false}
      />
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('confirming calls the real plan through, never a fabricated substitute', () => {
    const onConfirmFull = vi.fn()
    const discovery = discoveryWith([activeRow('CAGENT1')])
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
        onConfirmFull={onConfirmFull}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /exit all/i }))
    expect(onConfirmFull).toHaveBeenCalledTimes(1)
    const plan = onConfirmFull.mock.calls[0][0]
    expect(plan.ok).toBe(true)
    expect(plan.targets.map((t) => t.address)).toEqual(['CAGENT1'])
  })

  it('starts from the initial choices again after close and reopen', () => {
    const discovery = discoveryWith([activeRow('CAGENT1')])
    const props = {
      agents: [positionAgent('CAGENT1', 10_0000000n)],
      discovery,
      account: gAccount,
      onClose: () => {},
    }
    const { rerender } = render(<WithdrawDialog open {...props} />)

    fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
    fireEvent.click(screen.getByLabelText(/CAGE.*1/i))
    fireEvent.change(screen.getByRole('textbox', { name: /amount/i }), { target: { value: '5' } })
    expect(screen.getByRole('textbox', { name: /amount/i }).value).toBe('5')

    rerender(<WithdrawDialog open={false} {...props} />)
    rerender(<WithdrawDialog open {...props} />)

    expect(screen.getByRole('tab', { name: /full exit/i }).getAttribute('aria-selected')).toBe(
      'true'
    )
    expect(screen.queryByRole('textbox', { name: /amount/i })).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
    const agentRadio = screen.getByLabelText(/CAGE.*1/i)
    expect(agentRadio.checked).toBe(false)
    fireEvent.click(agentRadio)
    expect(screen.getByRole('textbox', { name: /amount/i }).value).toBe('')
  })
})

// Fix loop 1 -- this copy existed in the component (both full and partial mode) but had ZERO test
// coverage: nothing would fail if it were deleted, watered down, or reworded to claim the opposite.
// Money-truth table row "What happens after partial failure" depends on this copy actually being
// present and actually saying what it claims.
describe('WithdrawDialog — partial-failure consequences, honest expectation-setting (fix loop 1)', () => {
  it('full exit: states plainly that a partial failure is rechecked against the chain, never assumed done or zero', () => {
    const discovery = discoveryWith([activeRow('CAGENT1')])
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    // Mutation guard: a version that drops this paragraph, or waters it down to "we'll retry" /
    // "your funds are safe" (an assurance, not the actual "we recheck the chain" mechanism) would
    // fail this specific text match, not just a "some copy exists" check.
    expect(screen.getByText(/never assume the rest is done or the position is zero/i)).toBeTruthy()
    expect(
      screen.getByText(/recheck the real chain balance before calling it complete/i)
    ).toBeTruthy()
  })

  it('partial exit: states plainly that no amount is assumed withdrawn until the chain confirms it', async () => {
    const discovery = discoveryWith([activeRow('CAGENT1')])
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
    fireEvent.click(await screen.findByLabelText(/CAGE.*1/i))
    // Mutation guard: a version that drops this paragraph, or claims a partial failure "keeps the
    // remainder safe" without the "no amount is assumed withdrawn" claim, would fail this specific
    // text match.
    expect(
      screen.getByText(/no amount is assumed withdrawn until the chain confirms it/i)
    ).toBeTruthy()
  })
})

describe('WithdrawDialog — partial exit, delegates its correctness gate to planPartialExit', () => {
  const discovery = discoveryWith([activeRow('CAGENT1')])

  it('an amount over the confirmed balance is rejected with the real max, not silently allowed', async () => {
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
    fireEvent.click(await screen.findByLabelText(/CAGE.*1/i))
    // Defect: a numeric input coerces the raw decimal before the shared parser sees it.
    fireEvent.change(screen.getByRole('textbox', { name: /amount/i }), { target: { value: '11' } })
    expect(screen.getByText(/exceeds this agent's confirmed balance \(10 usdc\)/i)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /withdraw this amount/i })).toBeNull()
  })

  it('a revoked agent falls back to full exit, offered explicitly rather than silently blocked', async () => {
    const revokedDiscovery = discoveryWith([revokedFundedRow('CAGENT1')])
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={revokedDiscovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
    fireEvent.click(await screen.findByLabelText(/CAGE.*1/i))
    // Defect: a numeric input coerces the raw decimal before the shared parser sees it.
    fireEvent.change(screen.getByRole('textbox', { name: /amount/i }), { target: { value: '1' } })
    expect(screen.getByText(/exit-signer can no longer act on it/i)).toBeTruthy()
    expect(screen.getByRole('button', { name: /use full exit instead/i })).toBeTruthy()
  })

  it("a valid amount confirms through planPartialExit's own real output", async () => {
    const onConfirmPartial = vi.fn()
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
        onConfirmPartial={onConfirmPartial}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
    fireEvent.click(await screen.findByLabelText(/CAGE.*1/i))
    // Defect: a numeric input coerces the raw decimal before the shared parser sees it.
    fireEvent.change(screen.getByRole('textbox', { name: /amount/i }), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: /withdraw this amount/i }))
    expect(onConfirmPartial).toHaveBeenCalledTimes(1)
    const plan = onConfirmPartial.mock.calls[0][0]
    expect(plan.ok).toBe(true)
    expect(plan.mode).toBe('partial')
    expect(plan.agentAddress).toBe('CAGENT1')
  })

  // Defect: Number/Math.round changes integer units above Number.MAX_SAFE_INTEGER.
  it('preserves a raw text amount and confirms the exact canonical integer units', async () => {
    const onConfirmPartial = vi.fn()
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_000_000_000_000_000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
        onConfirmPartial={onConfirmPartial}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
    fireEvent.click(await screen.findByLabelText(/CAGE.*1/i))
    const input = screen.getByRole('textbox', { name: /amount/i })
    expect(input.type).toBe('text')
    expect(input.inputMode).toBe('decimal')
    fireEvent.change(input, { target: { value: '0900719925.4740993' } })
    expect(input.value).toBe('0900719925.4740993')
    fireEvent.click(screen.getByRole('button', { name: /withdraw this amount/i }))
    expect(onConfirmPartial).toHaveBeenCalledTimes(1)
    expect(onConfirmPartial.mock.calls[0][0].amount).toEqual({
      token: 'USDC',
      units: '9007199254740993',
      decimals: 7,
    })
  })

  // Defect: the dialog can apply Stellar's seven-decimal scale to a selected six-decimal leg.
  it('routes the selected Stellar-vault leg decimals through parsing and planning', async () => {
    const onConfirmPartial = vi.fn()
    const sixDecimalAmount = { token: 'USDC', units: '12345678', decimals: 6 }
    const agent = {
      address: 'CAGENT1',
      amount: sixDecimalAmount,
      custody: { location: 'stellar-vault' },
      custodyBreakdown: [{ location: 'stellar-vault', amount: sixDecimalAmount }],
    }
    render(
      <WithdrawDialog
        open
        agents={[agent]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
        onConfirmPartial={onConfirmPartial}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
    fireEvent.click(await screen.findByLabelText(/CAGE.*1/i))
    const input = screen.getByRole('textbox', { name: /amount/i })
    fireEvent.change(input, { target: { value: '12.345678' } })
    fireEvent.click(screen.getByRole('button', { name: /withdraw this amount/i }))
    expect(onConfirmPartial.mock.calls[0][0].amount).toEqual({
      token: 'USDC',
      units: '12345678',
      decimals: 6,
    })
  })

  // Defect: excess fractional digits are rounded and submitted instead of being rejected.
  it('rejects input more precise than the selected Stellar-vault leg', async () => {
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
    fireEvent.click(await screen.findByLabelText(/CAGE.*1/i))
    fireEvent.change(screen.getByRole('textbox', { name: /amount/i }), {
      target: { value: '1.00000001' },
    })
    expect(screen.getByText(/more than 7 decimal places/i)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /withdraw this amount/i })).toBeNull()
  })
})

describe('WithdrawDialog — Base full unwind: honest known set + knownPool exit semantics, full-unwind only', () => {
  const discovery = discoveryWith([activeRow('CAGENT1')])
  const agents = [positionAgent('CAGENT1', 1_0000000n)]

  it('no Base tab at all when basePlan is absent -- fails closed, no dead button', () => {
    render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    expect(screen.queryByRole('tab', { name: /base/i })).toBeNull()
  })

  it('keeps historical Base positions represented but disables the tab and CTA under the deployment gate', () => {
    const onConfirmBase = vi.fn()
    render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
        basePlan={{
          available: false,
          unavailableReason:
            'Base cross-chain actions are temporarily unavailable while the hardened deployment is verified.',
          positions: [{ pool: '0xPOOL1', poolName: 'Historical Aave USDC', assets: 5_000000 }],
        }}
        onConfirmBase={onConfirmBase}
      />
    )

    const tab = screen.getByRole('tab', { name: /base full unwind/i })
    expect(tab.disabled).toBe(true)
    expect(tab.getAttribute('aria-describedby')).toBe('withdraw-base-unavailable')
    expect(screen.getByRole('status').textContent).toMatch(/temporarily unavailable/i)
    expect(screen.queryByRole('button', { name: /withdraw everything from base/i })).toBeNull()
    fireEvent.click(tab)
    expect(onConfirmBase).not.toHaveBeenCalled()
  })

  it('explains that disabling new deposits does not block a knownPool exit', () => {
    const basePlan = {
      available: true,
      positions: [{ pool: '0xPOOL1', poolName: 'Aave USDC', assets: 5_000000n }],
    }
    render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
        basePlan={basePlan}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /base full unwind/i }))
    expect(screen.getByText(/aave usdc/i)).toBeTruthy()
    expect(screen.getByText(/5 usdc/i)).toBeTruthy()
    expect(screen.getByText(/known.pool record/i)).toBeTruthy()
    expect(screen.getByText(/disabled pool remains sweepable/i)).toBeTruthy()
    expect(screen.queryByText(/skips that pool/i)).toBeNull()
    expect(screen.getByText(/partial base withdrawal is not available/i)).toBeTruthy()
    expect(screen.getByText(/Destination: Stellar testnet/i)).toBeTruthy()
  })

  it('falls back from a stale Base mode when Base positions disappear', () => {
    const props = {
      open: true,
      agents,
      discovery,
      account: gAccount,
      onClose: () => {},
    }
    const { rerender } = render(
      <WithdrawDialog
        {...props}
        basePlan={{
          available: true,
          positions: [{ pool: '0xPOOL1', poolName: 'Aave USDC', assets: 5_000000n }],
        }}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /base full unwind/i }))
    expect(
      screen.getByRole('tab', { name: /base full unwind/i }).getAttribute('aria-selected')
    ).toBe('true')

    rerender(<WithdrawDialog {...props} basePlan={{ available: true, positions: [] }} />)

    expect(screen.queryByRole('tab', { name: /base full unwind/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /withdraw everything from base/i })).toBeNull()
    expect(document.getElementById('withdraw-panel-base')).toBeNull()
    expect(screen.queryByText(/partial Base withdrawal is not available/i)).toBeNull()
    expect(screen.getByRole('tab', { name: /full exit/i }).getAttribute('aria-selected')).toBe(
      'true'
    )
  })

  it('confirming Base calls onConfirmBase with no arguments claiming a guaranteed amount', () => {
    const onConfirmBase = vi.fn()
    const basePlan = { available: true, positions: [{ pool: '0xPOOL1', assets: 1_000000n }] }
    render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
        basePlan={basePlan}
        onConfirmBase={onConfirmBase}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /base full unwind/i }))
    fireEvent.click(screen.getByRole('button', { name: /withdraw everything from base/i }))
    expect(onConfirmBase).toHaveBeenCalledTimes(1)
  })
})

describe('WithdrawDialog — canonical full-exit proof gate and Base truth (Task 6)', () => {
  it('connects each withdraw mode tab to its labelled panel', () => {
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 100_0000000n)]}
        discovery={discoveryWith([activeRow('CAGENT1')])}
        account={gAccount}
        onClose={() => {}}
        basePlan={{ available: true, positions: [{ pool: '0xPOOL1', assets: '5000000' }] }}
      />
    )
    for (const mode of ['full', 'partial', 'base']) {
      const tab = screen.getByRole('tab', {
        name:
          mode === 'full' ? /full exit/i : mode === 'partial' ? /partial/i : /base full unwind/i,
      })
      const panel = document.getElementById(tab.getAttribute('aria-controls'))
      expect(panel).toBeTruthy()
      expect(panel.getAttribute('aria-labelledby')).toBe(tab.id)
    }
  })

  it('does not enable Exit all from a canonical amount without a current source proof', () => {
    const discovery = discoveryWith([activeRow('CAGENT1')])
    const onConfirmFull = vi.fn()
    render(
      <WithdrawDialog
        open
        agents={[
          {
            address: 'CAGENT1',
            amount: amt('9007199254740993'),
            custody: { location: 'stellar-vault' },
            custodyBreakdown: [{ location: 'stellar-vault', amount: amt('9007199254740993') }],
          },
        ]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
        onConfirmFull={onConfirmFull}
      />
    )
    const confirm = screen.getByRole('button', { name: /exit all/i })
    expect(confirm.disabled).toBe(true)
    fireEvent.click(confirm)
    expect(onConfirmFull).not.toHaveBeenCalled()
  })

  it('keeps Exit all enabled for a production-shaped current proof row', () => {
    const onConfirmFull = vi.fn()
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 100_0000000n)]}
        discovery={discoveryWith([activeRow('CAGENT1')])}
        account={gAccount}
        onClose={() => {}}
        onConfirmFull={onConfirmFull}
      />
    )
    const confirm = screen.getByRole('button', { name: /exit all/i })
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)
    expect(onConfirmFull).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['full exit', 'full'],
    ['fallback full exit', 'fallback-full-exit'],
  ])('does not enable %s without its destructive handler', async (_label, mode) => {
    const discovery = discoveryWith([revokedFundedRow('CAGENT1')])
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 100_0000000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    if (mode === 'fallback-full-exit') {
      fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
      fireEvent.click(await screen.findByLabelText(/CAGE.*1/i))
      fireEvent.change(screen.getByRole('textbox', { name: /amount/i }), {
        target: { value: '1' },
      })
    }
    const label = mode === 'full' ? /exit all/i : /use full exit instead/i
    expect(screen.getByRole('button', { name: label }).disabled).toBe(true)
  })

  it('does not enable a valid partial withdrawal without its destructive handler', async () => {
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 100_0000000n)]}
        discovery={discoveryWith([activeRow('CAGENT1')])}
        account={gAccount}
        onClose={() => {}}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
    fireEvent.click(await screen.findByLabelText(/CAGE.*1/i))
    fireEvent.change(screen.getByRole('textbox', { name: /amount/i }), {
      target: { value: '1' },
    })
    expect(screen.getByRole('button', { name: /withdraw this amount/i }).disabled).toBe(true)
  })

  it('does not enable a valid Base withdrawal without its destructive handler', () => {
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 100_0000000n)]}
        discovery={discoveryWith([activeRow('CAGENT1')])}
        account={gAccount}
        onClose={() => {}}
        basePlan={{
          available: true,
          positions: [{ pool: '0xPOOL1', assets: '5000000', decimals: 6, token: 'USDC' }],
        }}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /base full unwind/i }))
    expect(screen.getByRole('button', { name: /withdraw everything from base/i }).disabled).toBe(
      true
    )
  })

  it.each([
    ['missing assets', { pool: '0xPOOL1', decimals: 6, token: 'USDC' }],
    ['blank assets', { pool: '0xPOOL1', assets: '', decimals: 6, token: 'USDC' }],
    ['negative assets', { pool: '0xPOOL1', assets: '-1', decimals: 6, token: 'USDC' }],
    ['numeric assets', { pool: '0xPOOL1', assets: 5_000_000, decimals: 6, token: 'USDC' }],
    ['wrong token', { pool: '0xPOOL1', assets: '5000000', decimals: 6, token: 'EUR' }],
    ['undefined token', { pool: '0xPOOL1', assets: '5000000', decimals: 6, token: undefined }],
    ['wrong decimals', { pool: '0xPOOL1', assets: '5000000', decimals: 7, token: 'USDC' }],
    [
      'undefined decimals',
      { pool: '0xPOOL1', assets: '5000000', decimals: undefined, token: 'USDC' },
    ],
    ['missing pool', { assets: '5000000', decimals: 6, token: 'USDC' }],
  ])('disables Base withdrawal for %s position proof', (_label, position) => {
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 100_0000000n)]}
        discovery={discoveryWith([activeRow('CAGENT1')])}
        account={gAccount}
        onClose={() => {}}
        basePlan={{ available: true, positions: [position] }}
        onConfirmBase={() => {}}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /base full unwind/i }))
    const action = screen.queryByRole('button', { name: /withdraw everything from base/i })
    expect(action).toBeTruthy()
    expect(action.disabled).toBe(true)
  })

  it('documents the fixed Base USDC source contract for omitted token and decimals', () => {
    const source = fs.readFileSync(
      path.resolve(here, '../../../base/dashboardPositions.js'),
      'utf8'
    )
    expect(source).toMatch(
      /const BASE_USDC\s*=\s*['"]0x036CbD53842c5426634e7929541eC2318f3dCF7e['"]/
    )
    expect(source).toMatch(/return positions\.map\(\(pos\)\s*=>\s*\{[\s\S]*\.\.\.pos,/)
    const fixedSourcePosition = { pool: '0xPOOL1', assets: '5000000' }
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 100_0000000n)]}
        discovery={discoveryWith([activeRow('CAGENT1')])}
        account={gAccount}
        onClose={() => {}}
        basePlan={{ available: true, positions: [fixedSourcePosition] }}
        onConfirmBase={() => {}}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /base full unwind/i }))
    expect(screen.getByText(/5 usdc/i)).toBeTruthy()
    expect(screen.getByRole('button', { name: /withdraw everything from base/i }).disabled).toBe(
      false
    )
  })

  it.each([
    [
      'mixed tokens',
      [
        { token: 'USDC', units: '100000000', decimals: 7 },
        { token: 'EUR', units: '2000000', decimals: 6 },
      ],
    ],
    [
      'mixed decimals',
      [
        { token: 'USDC', units: '100000000', decimals: 7 },
        { token: 'USDC', units: '2000000', decimals: 6 },
      ],
    ],
    [
      'stale proof',
      [
        { token: 'USDC', units: '100000000', decimals: 7, state: 'stale' },
        { token: 'USDC', units: '2000000', decimals: 7 },
      ],
    ],
    ['missing proof', [{ token: 'USDC', units: '100000000', decimals: 7 }, null]],
  ])(
    'fails closed for %s instead of treating the target set as one current token',
    (_label, rows) => {
      const discovery = discoveryWith([activeRow('CAGENT1'), activeRow('CAGENT2')])
      const agents = rows.map((amount, index) =>
        amount
          ? {
              ...positionAgent(`CAGENT${index + 1}`, amount.units),
              amount,
              custodyBreakdown: [{ location: 'stellar-vault', amount }],
              vaultShares: { state: amount.state || 'known', amount, checkedAt: 1_725_000_000_000 },
            }
          : { address: 'CAGENT2', custody: { location: 'stellar-vault' }, custodyBreakdown: [] }
      )
      render(
        <WithdrawDialog
          open
          agents={agents}
          discovery={discovery}
          account={gAccount}
          onClose={() => {}}
        />
      )
      expect(screen.getByText(/known amount across every target agent: unavailable/i)).toBeTruthy()
      const confirm = screen.getByRole('button', { name: /exit all/i })
      expect(confirm.disabled).toBe(true)
    }
  )

  it('keeps a 30-digit Base amount exact and places the required custody disclosure beside it', () => {
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 1_0000000n)]}
        discovery={discoveryWith([activeRow('CAGENT1')])}
        account={gAccount}
        onClose={() => {}}
        basePlan={{
          available: true,
          positions: [
            {
              pool: '0xPOOL1',
              poolName: 'Base custody vault',
              assets: 9007199254740993n,
              decimals: 6,
              token: 'USDC',
            },
          ],
        }}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /base full unwind/i }))
    expect(screen.getByText(/9007199254\.740993 usdc/i)).toBeTruthy()
    expect(screen.getByText('Base Sepolia proxy. Custody only. No protocol yield.')).toBeTruthy()
    expect(
      screen.getByText(/does not confirm that money moved until receipt and reconciliation/i)
    ).toBeTruthy()
  })

  it.each([
    ['explicitly missing decimals', { decimals: undefined }],
    ['wrong decimals', { decimals: 7 }],
    ['non-integer decimals', { decimals: '6' }],
    ['out-of-range decimals', { decimals: 39 }],
    ['wrong token', { decimals: 6, token: 'EUR' }],
  ])('renders Base position as Unavailable for %s precision metadata', (_label, metadata) => {
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 1_0000000n)]}
        discovery={discoveryWith([activeRow('CAGENT1')])}
        account={gAccount}
        onClose={() => {}}
        basePlan={{
          available: true,
          positions: [
            { pool: '0xPOOL1', poolName: 'Malformed Base position', assets: 5_000000, ...metadata },
          ],
        }}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /base full unwind/i }))
    expect(screen.getByText(/malformed base position: unavailable/i)).toBeTruthy()
  })

  it('does not expose visible dash separators in money copy', () => {
    const { container } = render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discoveryWith([activeRow('CAGENT1')])}
        account={gAccount}
        onClose={() => {}}
      />
    )
    expect(container.textContent).not.toMatch(/[—–]|--/)
  })

  it('removes visible dash separators from C-owner fee copy too', () => {
    const discovery = discoveryWith([activeRow('CAGENT1')])
    const { container } = render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discovery}
        account={cAccount}
        onClose={() => {}}
      />
    )
    expect(container.textContent).not.toMatch(/[—–]|--/)
  })
})

describe('WithdrawDialog — action error feedback', () => {
  it('shows the friendly error and safely swallows a rejected confirm callback', () => {
    const onConfirmFull = vi.fn(() => Promise.reject(new Error('rejected')))
    render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discoveryWith([activeRow('CAGENT1')])}
        account={gAccount}
        error="You rejected the transaction in your wallet."
        onClose={() => {}}
        onConfirmFull={onConfirmFull}
      />
    )
    expect(screen.getByRole('alert').textContent).toContain(
      'You rejected the transaction in your wallet.'
    )
    fireEvent.click(screen.getByRole('button', { name: /exit all/i }))
    expect(onConfirmFull).toHaveBeenCalledTimes(1)
  })
})

describe('WithdrawDialog — accessibility', () => {
  it('has no axe violations in the full-exit state', async () => {
    const discovery = discoveryWith([activeRow('CAGENT1')])
    const { container } = render(
      <WithdrawDialog
        open
        agents={[positionAgent('CAGENT1', 10_0000000n)]}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})

// ---------------------------------------------------------------------------------------------
// Real-browser 320px layout guard, per dialog state -- same launch mechanism MyMoneyRoute.test.jsx
// already uses (jsdom never runs layout; scrollWidth/getBoundingClientRect are inert there).
// ---------------------------------------------------------------------------------------------
const POCKET_CREW_CSS = fs.readFileSync(
  path.resolve(here, '../../../design/pocket-crew.css'),
  'utf8'
)
const MY_MONEY_CSS = fs.readFileSync(path.resolve(here, '../my-money.css'), 'utf8')
const REAL_STYLESHEET = [POCKET_CREW_CSS, MY_MONEY_CSS].join('\n')
const LEGACY_STYLESHEET = fs.readFileSync(path.resolve(here, '../../../../style.css'), 'utf8')
const GEIST_FONT_HREF =
  'file://' + path.resolve(here, '../../../../node_modules/@fontsource-variable/geist/index.css')

function buildLayoutHarnessHtml(bodyHtml) {
  // Final-review MUST-FIX 2: this harness used to inject `<div class="pc-my-money-route">` around
  // the body, claiming it matched the real MyMoneyRoute.jsx tree. app.jsx renders this dialog as a
  // SIBLING of <MyMoneyRoute> and Primitives.jsx's Dialog uses no portal, so no such ancestor ever
  // existed in production and the wrapper activated CSS that was dead on the shipped surface. The
  // scope now travels on the dialog's own `pc-money-dialog` class, so the body below is exactly
  // what React rendered and nothing about the cascade is supplied by this file.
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
  throw new Error(
    `Layout guard: no usable Chromium binary found for real-layout measurement (${lastErr?.message})`
  )
}

describe('WithdrawDialog — real-browser 320px layout guard, per state', () => {
  // Defect: changing the amount control can introduce horizontal overflow in the partial state.
  it('creates no horizontal overflow at 320px for full/partial/base states', async () => {
    const discovery = discoveryWith([activeRow('CAGENT1'), revokedFundedRow('CAGENT2')])
    const agents = [positionAgent('CAGENT1', 100_0000000n), positionAgent('CAGENT2', 50_0000000n)]
    const basePlan = {
      available: true,
      positions: [
        {
          pool: '0xLONGPOOLADDRESSFORLAYOUT00000000000000001',
          poolName: 'Aave USDC',
          assets: 5_000000,
        },
      ],
    }

    const states = []
    const full = render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    states.push(['full', full.container.innerHTML])
    full.unmount()

    const partial = render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={gAccount}
        onClose={() => {}}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /partial/i }))
    fireEvent.click(screen.getByLabelText(/CAGE.*1/i))
    fireEvent.change(screen.getByRole('textbox', { name: /amount/i }), { target: { value: '5' } })
    states.push(['partial', partial.container.innerHTML])
    partial.unmount()

    const withBase = render(
      <WithdrawDialog
        open
        agents={agents}
        discovery={discovery}
        account={cAccount}
        onClose={() => {}}
        basePlan={basePlan}
      />
    )
    fireEvent.click(screen.getByRole('tab', { name: /base full unwind/i }))
    states.push(['base', withBase.container.innerHTML])
    withBase.unmount()

    const browser = await launchRealChromium()
    try {
      const page = await browser.newPage()
      await page.setViewportSize({ width: 320, height: 1400 })
      for (const [label, html] of states) {
        await page.setContent(buildLayoutHarnessHtml(html))
        const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
        expect(scrollWidth, `${label} @320px scrollWidth`).toBe(320)
      }
    } finally {
      await browser.close()
    }
  }, 60000)
})
