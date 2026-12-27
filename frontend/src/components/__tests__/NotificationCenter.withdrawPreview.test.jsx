// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import NotificationCenter from '../NotificationCenter.jsx'

afterEach(cleanup)

describe('NotificationCenter emergency withdraw preview', () => {
  it('uses the tracked position balance and connected wallet address for a risk alert', () => {
    const alert = {
      id: 'risk-1',
      kind: 'risk_alert',
      severity: 'high',
      vaultName: 'Autofarm Vault',
      vaultAddress: 'CVAULT',
      searchAnswer: 'signal',
      timestamp: 111,
    }
    render(
      <NotificationCenter
        alerts={[alert]}
        positions={{ CVAULT: { vaultName: 'Autofarm Vault', balance: '1234500000' } }}
        userAddress="GABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
        onEmergencyWithdraw={vi.fn()}
        onDismiss={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Emergency withdraw' }))
    expect(screen.getByText(/123\.45 USDC \(100%\)/)).toBeTruthy()
    expect(screen.getByText(/GABC…4567 \(your wallet\)/)).toBeTruthy()
    expect(screen.queryByText(/your wallet \(your wallet\)/)).toBeNull()
    expect(screen.queryByText(/- USDC/)).toBeNull()
  })
})
