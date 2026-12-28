// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import NotificationCenter from '../NotificationCenter.jsx'

afterEach(cleanup)

const alert = {
  id: 'risk-1',
  kind: 'risk_alert',
  severity: 'high',
  vaultName: 'Autofarm Vault',
  vaultAddress: 'CVAULT',
  searchAnswer: 'signal',
  timestamp: 111,
  pctLabel: '25%',
  amountUsdc: '30',
  toShort: 'old wallet',
}

function openPreview(overrides = {}) {
  const props = {
    alerts: [alert],
    positions: { CVAULT: { vaultName: 'Autofarm Vault', balance: '1234500000' } },
    userAddress: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567',
    onEmergencyWithdraw: vi.fn(),
    onDismiss: vi.fn(),
    ...overrides,
  }
  const { rerender } = render(<NotificationCenter {...props} />)
  fireEvent.click(screen.getByRole('button', { name: /notifications/i }))
  fireEvent.click(screen.getByRole('button', { name: 'Emergency withdraw' }))
  const confirm = screen.getByRole('button', { name: 'Confirm withdraw' })
  return {
    submit: props.onEmergencyWithdraw,
    confirm,
    update: (changes) => rerender(<NotificationCenter {...props} {...changes} />),
  }
}

describe('NotificationCenter emergency withdraw preview', () => {
  it('confirms only the tracked balance and connected wallet, ignoring stale alert details', () => {
    const { submit, confirm } = openPreview()
    expect(screen.getByText(/123\.45 USDC \(100%\)/)).toBeTruthy()
    expect(screen.getByText(/GABC…4567 \(your wallet\)/)).toBeTruthy()
    expect(screen.queryByText(/25%|old wallet/)).toBeNull()
    expect(submit).not.toHaveBeenCalled()
    fireEvent.click(confirm)
    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit).toHaveBeenCalledWith(alert)
  })

  it('cancels without submitting a withdrawal', () => {
    const { submit } = openPreview()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('button', { name: 'Confirm withdraw' })).toBeNull()
    expect(submit).not.toHaveBeenCalled()
  })

  it.each([{}, { CVAULT: { balance: '0' } }, { CVAULT: { balance: 'invalid' } }])(
    'blocks confirmation without a positive tracked balance (%j)',
    (positions) => {
      const { submit, confirm } = openPreview({ positions })
      expect(screen.getByText('Unavailable')).toBeTruthy()
      expect(confirm.disabled).toBe(true)
      fireEvent.click(confirm)
      expect(submit).not.toHaveBeenCalled()
    }
  )

  it.each([
    { userAddress: 'GDIFFERENTWALLET' },
    { positions: { CVAULT: { balance: '999999999' } } },
  ])('blocks a stale withdrawal preview when the wallet or balance changes (%j)', (changes) => {
    const { submit, confirm, update } = openPreview()
    update(changes)
    expect(screen.getByRole('alert').textContent).toMatch(/wallet or balance changed/i)
    expect(confirm.disabled).toBe(true)
    fireEvent.click(confirm)
    expect(submit).not.toHaveBeenCalled()
  })
})
