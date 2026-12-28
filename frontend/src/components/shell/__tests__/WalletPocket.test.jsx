// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { WalletPocket } from '../WalletPocket.jsx'

afterEach(cleanup)

const persona = (id, name, extra = {}) => ({ id, name, children: [], totals: [], ...extra })

describe('WalletPocket', () => {
  it('offers to connect and shows no balances before a wallet is connected', () => {
    const onConnect = vi.fn()
    const { container } = render(<WalletPocket onConnect={onConnect} />)
    expect(container.querySelectorAll('.wp-card')).toHaveLength(3)
    expect(container.querySelector('.wp-card-value')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Connect a wallet' }))
    expect(onConnect).toHaveBeenCalledTimes(1)
  })

  it('says nothing about accounts that have not been read yet', () => {
    const { container } = render(<WalletPocket connected walletLabel="GABC" />)
    expect(container.querySelector('.wp-card-value')).toBeNull()
  })

  it('separates a balance, an empty persona and an unconfirmed one', () => {
    const total = { token: 'USDC', units: '6204000000', decimals: 7 }
    render(
      <WalletPocket
        connected
        walletLabel="GABC"
        personas={[
          persona('sprout', 'Sprout', { children: [{}], totals: [total] }),
          persona('clover', 'Clover'),
          persona('mochi', 'Mochi', { children: [{}] }),
        ]}
      />
    )
    expect(screen.getByRole('button', { name: 'Sprout, 620.40' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Clover, No account' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Mochi, Not confirmed' })).toBeTruthy()
  })

  it('opens the crew from a card and the account from the pocket', () => {
    const onOpenCrew = vi.fn()
    const onOpenAccount = vi.fn()
    render(
      <WalletPocket
        connected
        walletLabel="GABC"
        onOpenCrew={onOpenCrew}
        onOpenAccount={onOpenAccount}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Clover, crew member' }))
    fireEvent.click(screen.getByRole('button', { name: 'Wallet GABC, open account' }))
    expect(onOpenCrew).toHaveBeenCalledTimes(1)
    expect(onOpenAccount).toHaveBeenCalledTimes(1)
  })
})
