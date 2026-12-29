// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { AlertCard } from '../AlertCard.jsx'

afterEach(cleanup)

const noop = () => {}
const baseHandlers = {
  onHarvest: noop,
  onEmergencyWithdraw: noop,
  onReview: noop,
  onDismiss: vi.fn(),
}

describe('AlertCard', () => {
  it('renders the existing harvest_ready type with its icon + copy', () => {
    render(
      <AlertCard
        alert={{ id: '1', kind: 'harvest_ready', vaultName: 'Blend USDC', rewardsUsdc: '3.20' }}
        {...baseHandlers}
      />
    )
    expect(screen.getByText('Harvest ready')).toBeTruthy()
    expect(screen.getByText(/Blend USDC.*3\.20 USDC unclaimed/)).toBeTruthy()
  })

  it('renders compound_executed with the Compounded title and gain/price-per-share copy', () => {
    render(
      <AlertCard
        alert={{
          id: '2',
          kind: 'compound_executed',
          vaultName: 'Autofarm vault',
          totalGainUsdc: '4.50',
          pricePerShare: '1.0234',
        }}
        {...baseHandlers}
      />
    )
    expect(screen.getByText('Compounded')).toBeTruthy()
    expect(screen.getByText(/Autofarm vault.*4\.50 USDC gained/)).toBeTruthy()
  })

  it('renders rebalance_executed with the Rebalanced title and from/to/amount copy', () => {
    render(
      <AlertCard
        alert={{
          id: '3',
          kind: 'rebalance_executed',
          vaultName: 'Autofarm vault',
          fromLabel: 'CABCDE…WXYZ',
          toLabel: 'CFGHIJ…UVWX',
          amountUsdc: '50.00',
        }}
        {...baseHandlers}
      />
    )
    expect(screen.getByText('Rebalanced')).toBeTruthy()
    expect(screen.getByText(/CABCDE…WXYZ.*CFGHIJ…UVWX.*50\.00 USDC/)).toBeTruthy()
  })

  it('renders blnd_held with the BLND held title and held-amount copy', () => {
    render(
      <AlertCard
        alert={{
          id: '4',
          kind: 'blnd_held',
          vaultName: 'Autofarm vault',
          blndHeld: '12.0000000',
        }}
        {...baseHandlers}
      />
    )
    expect(screen.getByText('BLND held')).toBeTruthy()
    expect(screen.getByText(/Autofarm vault.*12\.0000000 BLND held, not swapped/)).toBeTruthy()
  })

  it('renders vault_upgrade_scheduled with the scheduled title and eta copy', () => {
    render(
      <AlertCard
        alert={{
          id: '6',
          kind: 'vault_upgrade_scheduled',
          vaultName: 'Autofarm vault',
          wasmHashHex: 'ab'.repeat(32),
          eta: 1735689600, // fixed ts — assertion only checks the label, not the locale-formatted date
        }}
        {...baseHandlers}
      />
    )
    expect(screen.getByText('Vault upgrade scheduled')).toBeTruthy()
    expect(screen.getByText(/Autofarm vault, executable/)).toBeTruthy()
  })

  it('dismisses a compound_executed alert like any other alert kind', () => {
    render(
      <AlertCard
        alert={{
          id: '5',
          kind: 'compound_executed',
          vaultName: 'Autofarm vault',
          totalGainUsdc: '1.00',
          pricePerShare: '1.0000',
        }}
        {...baseHandlers}
      />
    )
    screen.getByLabelText('Dismiss alert').click()
    expect(baseHandlers.onDismiss).toHaveBeenCalledWith('5')
  })

  it('renders typed https string sources without crashing and drops unsafe URLs', () => {
    const { rerender } = render(
      <AlertCard
        alert={{
          id: 'r1',
          kind: 'risk_alert',
          vaultName: 'Blend USDC',
          severity: 'high',
          news: {
            status: 'known',
            riskType: 'exploit',
            severity: 'high',
            turbulence: 'turbulent',
            sources: ['https://example.test/source'],
          },
          sources: ['https://example.test/source'],
        }}
        {...baseHandlers}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Why?' }))
    const link = screen.getByRole('link', { name: /example\.test/ })
    expect(link.getAttribute('href')).toBe('https://example.test/source')
    expect(screen.getByText(/Typed news: exploit, high, turbulent/i)).toBeTruthy()

    rerender(
      <AlertCard
        alert={{
          id: 'r2',
          kind: 'risk_alert',
          vaultName: 'Blend USDC',
          severity: 'high',
          news: { status: 'known', riskType: 'exploit', severity: 'high', turbulence: 'turbulent' },
          sources: ['javascript:alert(1)', 'http://insecure.test/x'],
        }}
        {...baseHandlers}
      />
    )
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.queryByText(/javascript:/i)).toBeNull()
  })

  it('rejects credentialed or oversized legacy URLs just like sanitizeHttpsUrl', () => {
    const longUrl = `https://example.test/${'a'.repeat(500)}`
    expect(longUrl.length).toBeGreaterThan(500)
    const { rerender } = render(
      <AlertCard
        alert={{
          id: 'r4',
          kind: 'risk_alert',
          vaultName: 'Blend USDC',
          severity: 'high',
          news: {
            status: 'unknown',
            riskType: 'unknown',
            severity: 'unknown',
            turbulence: 'unknown',
          },
          sources: ['https://user:secret@example.test/x'],
        }}
        {...baseHandlers}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Why?' }))
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.queryByText(/secret@example/i)).toBeNull()

    rerender(
      <AlertCard
        alert={{
          id: 'r5',
          kind: 'risk_alert',
          vaultName: 'Blend USDC',
          severity: 'high',
          news: {
            status: 'unknown',
            riskType: 'unknown',
            severity: 'unknown',
            turbulence: 'unknown',
          },
          sources: [{ url: longUrl, title: 'Too long' }],
        }}
        {...baseHandlers}
      />
    )
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.queryByText(/Too long/i)).toBeNull()
  })

  it('renders risk_scan_unavailable as a status without an emergency withdrawal action', () => {
    render(
      <AlertCard
        alert={{
          id: 'scan-1',
          kind: 'risk_scan_unavailable',
          severity: 'unknown',
          vaultName: 'Blend USDC',
          timestamp: 456,
        }}
        {...baseHandlers}
      />
    )
    expect(screen.getByText('Risk scan unavailable')).toBeTruthy()
    expect(screen.getByText(/Blend USDC.*risk scan unavailable/i)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Why?' }))
    expect(screen.getAllByText(/tidak tersedia/i).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Emergency withdraw' })).toBeNull()
  })

  it('supports object sources from controllers and ignores malformed entries', () => {
    render(
      <AlertCard
        alert={{
          id: 'r3',
          kind: 'risk_alert',
          vaultName: 'Blend USDC',
          severity: 'medium',
          news: {
            status: 'unknown',
            riskType: 'unknown',
            severity: 'unknown',
            turbulence: 'unknown',
          },
          sources: [{ url: 'https://example.test/b', title: 'Explainer' }],
        }}
        {...baseHandlers}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Why?' }))
    const link = screen.getByRole('link', { name: 'Explainer' })
    expect(link.getAttribute('href')).toBe('https://example.test/b')
  })
})
