// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { axe } from 'vitest-axe'
import * as axeMatchers from 'vitest-axe/matchers'
import OnboardingFlow from '../OnboardingFlow.jsx'

expect.extend(axeMatchers)

const ADDRESS = `G${'A'.repeat(55)}`

function setup(props = {}) {
  const handlers = {
    onConnect: vi.fn(),
    onOpenWallet: vi.fn(),
    onUseFaucet: vi.fn(),
    onComplete: vi.fn(),
  }
  const view = render(
    <OnboardingFlow
      connected={false}
      funding={{ status: 'idle', message: '' }}
      {...handlers}
      {...props}
    />
  )
  return { ...handlers, view, props: { ...handlers, ...props } }
}

const button = (name) => screen.getByRole('button', { name })
const currentStep = () =>
  screen.getByRole('list', { name: 'Getting started' }).querySelector('[aria-current="step"]')

describe('OnboardingFlow', () => {
  beforeEach(() => vi.clearAllMocks())
  afterEach(cleanup)

  it('opens on the connect step and says connecting grants no access', () => {
    setup()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Connect your wallet')
    expect(currentStep().textContent).toMatch(/Connect wallet/)
    expect(screen.getByText('Stellar testnet')).toBeTruthy()
    expect(
      screen.getByText('Connecting a wallet doesn’t give agents access to your funds.')
    ).toBeTruthy()
  })

  it('makes no yield, provenance, or balance claim before a wallet is connected', () => {
    setup()
    expect(document.body.textContent).not.toMatch(/\d\s*%|APY|Source|Checked at|Freshness|0 USDC/i)
  })

  it('routes both wallet choices and never requests funds without a recipient', () => {
    const { onConnect, onOpenWallet, onUseFaucet } = setup()
    fireEvent.click(button('Connect wallet'))
    expect(onConnect).toHaveBeenCalledTimes(1)
    fireEvent.click(button('Open VF Wallet'))
    expect(onOpenWallet).toHaveBeenCalledTimes(1)

    fireEvent.click(button('Use faucet'))
    expect(onUseFaucet).not.toHaveBeenCalled()
    expect(onConnect).toHaveBeenCalledTimes(2)
  })

  it('lets a visitor explore without a wallet', () => {
    const { onComplete } = setup()
    fireEvent.click(button('Explore without a wallet'))
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it('blocks repeat connection attempts while one is pending', () => {
    setup({ connecting: true })
    for (const name of ['Connecting…', 'Open VF Wallet', 'Use faucet', 'Explore without a wallet'])
      expect(button(name).disabled, name).toBe(true)
  })

  it('announces a failed connection and keeps the retry available', () => {
    setup({ connectError: 'Wallet connection didn’t finish. Unlock your wallet and try again.' })
    expect(screen.getByRole('alert').textContent).toMatch(/didn’t finish/)
    expect(button('Connect wallet').disabled).toBe(false)
  })

  it('moves to the funding step after connecting and moves focus to its heading', () => {
    const { view, props } = setup()
    view.rerender(
      <OnboardingFlow
        {...props}
        connected
        walletAddress={ADDRESS}
        funding={{ status: 'idle', message: '' }}
        walletBalanceUnits={{ state: 'known', units: 12_5000000n }}
      />
    )
    const heading = screen.getByRole('heading', { level: 1, name: 'Add testnet USDC' })
    expect(document.activeElement).toBe(heading)
    expect(currentStep().textContent).toMatch(/Fund wallet/)
    expect(screen.getByText(ADDRESS)).toBeTruthy()
    expect(screen.getByText('12.5 USDC')).toBeTruthy()

    fireEvent.click(button('Use faucet'))
    expect(props.onUseFaucet).toHaveBeenCalledTimes(1)
    fireEvent.click(button('Continue to Overview'))
    expect(props.onComplete).toHaveBeenCalledTimes(1)
  })

  it.each([
    [{ state: 'loading', units: null }, 'Checking…'],
    [{ state: 'unavailable', units: null }, 'Unavailable'],
    [undefined, 'Unavailable'],
  ])('never turns an unread balance into zero: %o', (walletBalanceUnits, label) => {
    setup({ connected: true, walletAddress: ADDRESS, walletBalanceUnits })
    expect(document.querySelector('.onb-balance strong').textContent).toBe(label)
  })

  it('holds the flow while a transfer is pending', () => {
    setup({
      connected: true,
      walletAddress: ADDRESS,
      funding: { status: 'pending', message: 'Waiting for the testnet transfer to confirm…' },
    })
    expect(screen.getByRole('status').textContent).toMatch(/Waiting/)
    expect(button('Requesting…').disabled).toBe(true)
    expect(button('Continue to Overview').disabled).toBe(true)
  })

  it('announces a faucet failure and shows when it can be retried', () => {
    setup({
      connected: true,
      walletAddress: ADDRESS,
      funding: {
        status: 'error',
        message: 'Too many faucet requests.',
        retryAt: Date.now() + 90_000,
      },
    })
    expect(screen.getByRole('alert').textContent).toBe('Too many faucet requests.')
    expect(button('Retry in 2m').disabled).toBe(true)
    expect(button('Continue to Overview').disabled).toBe(false)
  })

  it.each([false, true])('has no axe violations when connected is %s', async (connected) => {
    const { view } = setup({ connected, walletAddress: connected ? ADDRESS : undefined })
    expect(await axe(view.container)).toHaveNoViolations()
  })
})
