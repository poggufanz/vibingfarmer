// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEffect, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import SettingsPage, { sanitizeExportValue } from '../SettingsPage.jsx'
import { Dialog } from '../../components/pocket/Primitives.jsx'

const knownGrant = (overrides = {}) => ({
  state: 'known',
  remainingUnits: '5000000000',
  decimals: 7,
  tokenSymbol: 'USDC',
  expiryLedger: 5000,
  currentLedger: 2000,
  ledgersLeft: 3000,
  estimatedExpiryMs: Date.UTC(2026, 11, 25, 12, 0, 0),
  ...overrides,
})

const baseProps = {
  userAddress: null,
  walletPhase: 'none',
  grant: null,
  onRevokeGrant: vi.fn(),
  revokePending: false,
  revokeError: null,
  agentEnabled: false,
  setAgentEnabled: vi.fn(),
  agentSettings: {},
  setAgentSettings: vi.fn(),
  skillSource: 'default',
  language: 'en',
  onLanguageChange: vi.fn(),
  onChangeSkill: vi.fn(),
  onResetSkill: vi.fn(),
  onResetAgentSettings: vi.fn(),
  onConnect: vi.fn(),
  onDisconnect: vi.fn(),
  addLog: vi.fn(),
  mandateView: null,
  connected: false,
  busy: false,
  error: null,
  onSetup: vi.fn(),
  onRefresh: vi.fn(),
}

const readyBaseView = {
  status: 'ready',
  primaryCopy: 'Ready Base mandate source copy.',
  durationDays: 7,
  perCallCap: {
    usdc: '10,000',
    units: 10_000_000_000n,
    decimals: 6,
    cumulative: false,
    nonCumulative: true,
  },
  repeatedCalls: true,
  allowedActions: ['Circle USDC approve', 'YieldRouter deposit'],
  destination: 'allowlisted Base Sepolia custody proxies',
  sessionKeyAddress: '0x2222222222222222222222222222222222222222',
  kernelAddress: '0x1111111111111111111111111111111111111111',
  validUntilSeconds: 1_800_000_000,
  evidence: {
    stellarOwner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  },
  renewalCopy: 'Renew before expiry.',
  revokeCopy: 'Relayer copy only.',
}

function currentSettingsEntry() {
  const pathname = typeof window === 'undefined' ? '' : window.location.pathname
  if (!pathname) return '/settings'
  return `${pathname}${window.location.search}${window.location.hash}`
}

function renderSettings(props = {}) {
  return render(
    <MemoryRouter initialEntries={[currentSettingsEntry()]}>
      <SettingsPage {...baseProps} {...props} />
    </MemoryRouter>
  )
}

beforeEach(() => {
  localStorage.clear()
  window.history.replaceState({}, '', '/settings')
})

afterEach(() => cleanup())

describe('SettingsPage route tab handoff', () => {
  it('removes notification credentials from the exported agent settings', () => {
    const exported = JSON.parse(
      sanitizeExportValue(
        'yv_agent_settings',
        JSON.stringify({
          telegramToken: 'bot-secret',
          discordWebhookUrl: 'https://secret',
          telegramChatId: '123',
          newSecret: 'must not leak',
          positionInterval: { nestedToken: 'must not leak' },
        })
      )
    )
    expect(exported).toEqual({ telegramChatId: '123' })
    expect(sanitizeExportValue('yv_agent_settings', '{broken')).toBeNull()
    expect(sanitizeExportValue('yv_agent_settings', '["token"]')).toBeNull()
    expect(sanitizeExportValue('yv_agent_settings', '"token"')).toBeNull()
    expect(sanitizeExportValue('yv_agent_settings', 'null')).toBeNull()
    expect(sanitizeExportValue('yv_model_preference', 'auto')).toBe('auto')
  })

  it('explains that emergency withdrawal always sweeps the full position', () => {
    window.history.replaceState({}, '', '/settings?tab=agent')
    const setAgentSettings = vi.fn()
    renderSettings({
      agentSettings: { emergencyFull: true, emergencyPct: 50 },
      setAgentSettings,
    })
    expect(screen.queryByRole('button', { name: /full position/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /^partial$/i })).toBeNull()
    expect(screen.queryByRole('spinbutton', { name: /partial/i })).toBeNull()
    expect(screen.getByText(/confirm a withdrawal of 100% of the tracked position/i)).toBeTruthy()
  })

  it('shows the canonical Stellar testnet badge in the real Wallet & Network section', () => {
    window.history.replaceState({}, '', '/settings?tab=wallet#base-mandate')

    renderSettings()

    const walletSection = screen.getByText('Wallet & Network').closest('section')
    const label = within(walletSection).getByText('Stellar testnet', { exact: true })

    expect(label.closest('.network-badge')?.getAttribute('data-network')).toBe('stellar-testnet')
    expect(walletSection.querySelector('.network-route')).toBeNull()
  })

  it('selects Wallet and focuses the Base mandate deep-link target without rewriting the URL', async () => {
    window.history.replaceState({}, '', '/settings?tab=wallet#base-mandate')

    renderSettings()

    expect(screen.getByRole('tab', { name: 'Wallet' }).getAttribute('aria-selected')).toBe('true')
    const target = screen.getByRole('region', { name: /base mandate/i })
    expect(target.getAttribute('id')).toBe('base-mandate')
    expect(document.activeElement).toBe(target)
    expect(window.location.pathname).toBe('/settings')
    expect(window.location.search).toBe('?tab=wallet')
    expect(window.location.hash).toBe('#base-mandate')
  })

  it('keeps every tab keyboard reachable while Wallet is selected', () => {
    window.history.replaceState({}, '', '/settings?tab=wallet#base-mandate')

    renderSettings()

    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Agent',
      'Strategy',
      'Alerts',
      'Wallet',
      'Data & Privacy',
      'About',
    ])
    tabs.forEach((tab) => expect(tab.getAttribute('tabindex')).toBe('0'))
  })

  it('updates the selected tab and deep-link focus when the URL changes while mounted', async () => {
    window.history.replaceState({}, '', '/settings?tab=agent')

    renderSettings()

    expect(screen.getByRole('tab', { name: 'Agent' }).getAttribute('aria-selected')).toBe('true')

    window.history.pushState({}, '', '/settings?tab=wallet#base-mandate')
    window.dispatchEvent(new PopStateEvent('popstate'))

    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Wallet' }).getAttribute('aria-selected')).toBe('true')
    )
    const target = screen.getByRole('region', { name: /base mandate/i })
    await waitFor(() => expect(document.activeElement).toBe(target))
    expect(window.location.pathname).toBe('/settings')
    expect(window.location.search).toBe('?tab=wallet')
    expect(window.location.hash).toBe('#base-mandate')
  })

  it('keeps user focus after switching away and back with the unchanged deep-link URL', () => {
    window.history.replaceState({}, '', '/settings?tab=wallet#base-mandate')

    renderSettings()

    const walletTab = screen.getByRole('tab', { name: 'Wallet' })
    const strategyTab = screen.getByRole('tab', { name: 'Strategy' })
    fireEvent.click(strategyTab)
    strategyTab.focus()
    walletTab.focus()
    fireEvent.click(walletTab)

    expect(document.activeElement).toBe(walletTab)
  })

  it('ignores duplicate popstate and hashchange events for the unchanged URL signature', async () => {
    window.history.replaceState({}, '', '/settings?tab=wallet#base-mandate')

    renderSettings()

    const walletTab = screen.getByRole('tab', { name: 'Wallet' })
    walletTab.focus()

    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'))
      window.dispatchEvent(new Event('hashchange'))
    })

    expect(document.activeElement).toBe(walletTab)
  })

  it('focuses the Base target for a genuinely new pathname, search, or hash signature', async () => {
    window.history.replaceState({}, '', '/settings?tab=wallet#other')

    renderSettings()

    const walletTab = screen.getByRole('tab', { name: 'Wallet' })
    walletTab.focus()
    window.history.pushState({}, '', '/settings?tab=wallet#base-mandate')

    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'))
    })

    const target = screen.getByRole('region', { name: /base mandate/i })
    await waitFor(() => expect(document.activeElement).toBe(target))
  })

  it('treats a previously seen URL as new after navigating through another signature', async () => {
    window.history.replaceState({}, '', '/settings?tab=wallet#base-mandate')

    renderSettings()

    window.history.pushState({}, '', '/settings?tab=agent')
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    const walletTab = screen.getByRole('tab', { name: 'Wallet' })
    walletTab.focus()

    window.history.pushState({}, '', '/settings?tab=wallet#base-mandate')
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'))
    })

    const target = screen.getByRole('region', { name: /base mandate/i })
    await waitFor(() => expect(document.activeElement).toBe(target))
  })

  it('does not steal a user focus target when Base mandate props rerender', async () => {
    window.history.replaceState({}, '', '/settings?tab=wallet#base-mandate')

    const { rerender } = renderSettings({ mandateView: readyBaseView, connected: true })
    const target = screen.getByRole('region', { name: /base mandate/i })
    await waitFor(() => expect(document.activeElement).toBe(target))

    const walletTab = screen.getByRole('tab', { name: 'Wallet' })
    walletTab.focus()
    expect(document.activeElement).toBe(walletTab)

    rerender(
      <MemoryRouter initialEntries={['/settings?tab=wallet#base-mandate']}>
        <SettingsPage
          {...baseProps}
          mandateView={{ ...readyBaseView, primaryCopy: 'Updated source-backed mandate copy.' }}
          connected
        />
      </MemoryRouter>
    )

    expect(document.activeElement).toBe(walletTab)
  })

  it('keeps the Base handoff source-backed and read-only without inventing actions', () => {
    window.history.replaceState({}, '', '/settings?tab=wallet#base-mandate')

    renderSettings({ mandateView: readyBaseView, connected: true })

    const manager = screen.getByRole('region', { name: /base mandate/i })
    expect(manager.textContent).toContain('Base Sepolia proxy. Custody only. No protocol yield.')
    expect(manager.textContent).toContain(
      'Renewal Unavailable — this view is read-only until an app-owned Base action is supplied.'
    )
    expect(manager.textContent).toContain(
      'Revoke Unavailable — this view is read-only until an app-owned Base action is supplied.'
    )
    expect(screen.queryByRole('button', { name: 'Renew Base mandate' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Revoke Base mandate copy' })).toBeNull()
  })

  it('keeps base-mandate source-unavailable state unavailable with refresh only and no revoke inference', () => {
    window.history.replaceState({}, '', '/settings?tab=wallet#base-mandate')
    const onRefresh = vi.fn()

    renderSettings({
      mandateView: {
        status: 'unavailable',
        primaryCopy: 'Source-backed Base status is unavailable.',
      },
      connected: true,
      onRefresh,
    })

    const manager = screen.getByRole('region', { name: /base mandate/i })
    expect(screen.getByRole('status').textContent).toBe('Status: Unavailable')
    expect(manager.textContent).not.toContain('10,000 USDC')
    expect(manager.textContent).not.toContain(
      'Base Sepolia proxy. Custody only. No protocol yield.'
    )
    expect(screen.queryByRole('button', { name: 'Set up Base mandate' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Renew Base mandate' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Revoke Base mandate copy' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Base mandate' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('relates each tab to its panel and supports normal Enter and Space activation', () => {
    window.history.replaceState({}, '', '/settings?tab=agent')

    renderSettings()

    const tabs = screen.getAllByRole('tab')
    const strategyTab = screen.getByRole('tab', { name: 'Strategy' })
    const walletTab = screen.getByRole('tab', { name: 'Wallet' })
    tabs.forEach((tab) => {
      const panelId = tab.getAttribute('aria-controls')
      expect(panelId).toBe(`settings-panel-${tab.id.replace('settings-tab-', '')}`)
      expect(document.getElementById(panelId)?.getAttribute('aria-labelledby')).toBe(tab.id)
    })

    fireEvent.keyDown(strategyTab, { key: 'Enter' })
    expect(strategyTab.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(strategyTab.id)
    expect(screen.getByText('Vault Strategy')).toBeTruthy()

    fireEvent.keyDown(walletTab, { key: ' ' })
    expect(walletTab.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(walletTab.id)
  })

  it('falls back to Agent for an unknown tab without changing the route URL', () => {
    window.history.replaceState({}, '', '/settings?tab=not-a-real-tab')

    renderSettings()

    expect(screen.getByRole('tab', { name: 'Agent' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('Agent Configuration')).toBeTruthy()
    expect(window.location.pathname).toBe('/settings')
    expect(window.location.search).toBe('?tab=not-a-real-tab')
    expect(window.location.hash).toBe('')
  })

  it('preserves the current wallet controls and destructive confirmation copy', () => {
    window.history.replaceState({}, '', '/settings?tab=wallet')
    const onRevokeGrant = vi.fn()

    renderSettings({
      userAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      grant: knownGrant(),
      onRevokeGrant,
    })

    expect(screen.getByText('Active permissions')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Revoke grant' }))
    expect(onRevokeGrant).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('tab', { name: 'Data & Privacy' }))
    fireEvent.click(screen.getByRole('button', { name: 'Clear all data' }))
    expect(
      within(screen.getByRole('dialog', { name: 'Clear all data?' })).getByText(
        'This clears all history and resets settings. Continue?'
      )
    ).toBeTruthy()
  })

  it('uses the Foundation dialog contract for the existing clear-all confirmation', () => {
    window.history.replaceState({}, '', '/settings?tab=data')

    renderSettings()
    const opener = screen.getByRole('button', { name: 'Clear all data' })
    opener.focus()
    fireEvent.click(opener)

    const dialog = screen.getByRole('dialog', { name: 'Clear all data?' })
    const description = screen.getByText('This clears all history and resets settings. Continue?')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-describedby')).toBe(description.id)
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(document.body.style.overflow).toBe('hidden')
    expect(document.querySelector('.pc-settings-header[inert]')).toBeTruthy()

    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(
      within(dialog).getByRole('button', { name: 'Yes, clear all' })
    )
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Clear all data?' })).toBeNull()
    expect(document.activeElement).toBe(opener)
    expect(document.body.style.overflow).toBe('')
    expect(document.querySelector('.pc-settings-header[inert]')).toBeNull()
  })

  it('keeps the existing clear-all callback behind the explicit confirmation', () => {
    window.history.replaceState({}, '', '/settings?tab=data')
    localStorage.setItem('yv_agent_settings', JSON.stringify({ enabled: true }))
    const onResetAgentSettings = vi.fn()

    renderSettings({ onResetAgentSettings })
    const opener = screen.getByRole('button', { name: 'Clear all data' })
    fireEvent.click(opener)
    const dialog = screen.getByRole('dialog', { name: 'Clear all data?' })

    expect(onResetAgentSettings).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, clear all' }))

    expect(onResetAgentSettings).toHaveBeenCalledOnce()
    expect(localStorage.getItem('yv_agent_settings')).toBeNull()
    expect(screen.queryByRole('dialog', { name: 'Clear all data?' })).toBeNull()
  })

  it('clears sessionStorage API secrets and resets custom skill and connection test state', async () => {
    window.history.replaceState({}, '', '/settings?tab=strategy')
    sessionStorage.setItem('yv_venice_api_key', 'secret-venice')
    sessionStorage.setItem('yv_deepseek_api_key', 'secret-deepseek')
    localStorage.setItem('yv_user_skill', 'custom')
    const onResetSkill = vi.fn()
    const onResetAgentSettings = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({}) }))
    )
    try {
      renderSettings({ onResetSkill, onResetAgentSettings, skillSource: 'user-local' })
      fireEvent.click(screen.getAllByRole('button', { name: 'Test connection' })[0])
      await waitFor(() => expect(screen.getByText('Connected')).toBeTruthy())
      fireEvent.click(screen.getAllByRole('tab', { name: /Data & Privacy/i })[0])
      fireEvent.click(screen.getByRole('button', { name: 'Clear all data' }))
      const dialog = screen.getByRole('dialog', { name: 'Clear all data?' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, clear all' }))
      expect(sessionStorage.getItem('yv_venice_api_key')).toBeNull()
      expect(sessionStorage.getItem('yv_deepseek_api_key')).toBeNull()
      expect(localStorage.getItem('yv_user_skill')).toBeNull()
      expect(onResetSkill).toHaveBeenCalledOnce()
      expect(onResetAgentSettings).toHaveBeenCalledOnce()
      fireEvent.click(screen.getAllByRole('tab', { name: /Strategy/i })[0])
      expect(screen.queryByText('Connected')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('closes the clear-all confirmation through the declared backdrop and keeps the exact copy', () => {
    window.history.replaceState({}, '', '/settings?tab=data')

    renderSettings()
    const opener = screen.getByRole('button', { name: 'Clear all data' })
    opener.focus()
    fireEvent.click(opener)
    const dialog = screen.getByRole('dialog', { name: 'Clear all data?' })

    expect(
      within(dialog).getByText('This clears all history and resets settings. Continue?')
    ).toBeTruthy()
    fireEvent.click(dialog)
    expect(screen.queryByRole('dialog', { name: 'Clear all data?' })).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('keeps generic Stellar revoke isolated from the Base manager', () => {
    window.history.replaceState({}, '', '/settings?tab=wallet')
    const onRevokeGrant = vi.fn()
    const onBaseRevoke = vi.fn()

    renderSettings({
      userAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      grant: knownGrant(),
      mandateView: readyBaseView,
      connected: true,
      onRevokeGrant,
      onBaseRevoke,
    })

    fireEvent.click(screen.getByRole('button', { name: 'Revoke grant' }))
    expect(onRevokeGrant).toHaveBeenCalledTimes(1)
    expect(onBaseRevoke).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Revoke Base mandate copy' }))
    expect(onBaseRevoke).toHaveBeenCalledTimes(1)
    expect(onRevokeGrant).toHaveBeenCalledTimes(1)
  })

  describe('active grant permission states', () => {
    const owner = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

    it('shows Checking permission without a button while the grant has not loaded', () => {
      window.history.replaceState({}, '', '/settings?tab=wallet')

      renderSettings({ userAddress: owner, grant: null })

      expect(screen.getByText('Checking permission…')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Revoke grant' })).toBeNull()
      expect(screen.queryByText('No active permission.')).toBeNull()
    })

    it('shows No active permission without a button when the allowance is confirmed zero', () => {
      window.history.replaceState({}, '', '/settings?tab=wallet')

      renderSettings({ userAddress: owner, grant: { state: 'none' } })

      expect(screen.getByText('No active permission.')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Revoke grant' })).toBeNull()
    })

    it('shows the ActiveGrantCard remaining and expiry format with Revoke grant and the My Money link', () => {
      window.history.replaceState({}, '', '/settings?tab=wallet')
      const onRevokeGrant = vi.fn()

      renderSettings({ userAddress: owner, grant: knownGrant(), onRevokeGrant })

      expect(screen.getByText('Remaining: 500 USDC')).toBeTruthy()
      expect(
        screen.getByText('Expires in 3000 ledgers (≈ 4 hr), estimated 25 Dec 2026, 12:00 UTC')
      ).toBeTruthy()
      const row = screen
        .getByText(/Stops agents from taking more money from your wallet\./)
        .closest('p')
      expect(row.textContent).toContain('Money already with agents or in the vault stays there.')
      expect(row.textContent).toContain('To stop one agent, go to My Money.')
      expect(within(row).getByRole('link', { name: 'My Money' }).getAttribute('href')).toBe('/home')
      fireEvent.click(screen.getByRole('button', { name: 'Revoke grant' }))
      expect(onRevokeGrant).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('button', { name: 'Revoke all' })).toBeNull()
    })

    it('keeps the known grant format when the expiry receipt is absent', () => {
      window.history.replaceState({}, '', '/settings?tab=wallet')

      renderSettings({
        userAddress: owner,
        grant: knownGrant({
          expiryLedger: null,
          ledgersLeft: null,
          estimatedExpiryMs: null,
        }),
      })

      expect(screen.getByText('Remaining: 500 USDC')).toBeTruthy()
      expect(screen.getByText('Expires: Unavailable')).toBeTruthy()
    })

    it('shows the unavailable copy with an enabled Revoke grant button and the explanation link', () => {
      window.history.replaceState({}, '', '/settings?tab=wallet')
      const onRevokeGrant = vi.fn()

      renderSettings({ userAddress: owner, grant: { state: 'unavailable' }, onRevokeGrant })

      expect(
        screen.getByText('The network did not answer. Permission status is unknown.')
      ).toBeTruthy()
      expect(screen.getByText(/Stops agents from taking more money from your wallet/)).toBeTruthy()
      expect(screen.getByRole('link', { name: 'My Money' }).getAttribute('href')).toBe('/home')
      const button = screen.getByRole('button', { name: 'Revoke grant' })
      expect(button.disabled).toBe(false)
      fireEvent.click(button)
      expect(onRevokeGrant).toHaveBeenCalledTimes(1)
    })

    it('disables the button with Revoking… and shows the error alert while pending', () => {
      window.history.replaceState({}, '', '/settings?tab=wallet')

      renderSettings({
        userAddress: owner,
        grant: knownGrant(),
        revokePending: true,
        revokeError: 'The wallet refused the signature.',
      })

      const button = screen.getByRole('button', { name: 'Revoking…' })
      expect(button.disabled).toBe(true)
      expect(screen.getByRole('alert').textContent).toBe('The wallet refused the signature.')
      expect(screen.getByText('Remaining: 500 USDC')).toBeTruthy()
    })

    it('keeps the active grant visible with an alert after a failed revoke', () => {
      window.history.replaceState({}, '', '/settings?tab=wallet')

      renderSettings({
        userAddress: owner,
        grant: knownGrant(),
        revokeError: 'Revocation was not confirmed. Please try again.',
      })

      expect(screen.getByRole('alert').textContent).toBe(
        'Revocation was not confirmed. Please try again.'
      )
      expect(screen.getByText('Remaining: 500 USDC')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Revoke grant' }).disabled).toBe(false)
      expect(screen.queryByText('No active permission.')).toBeNull()
    })
  })

  describe('My Money navigation without a full page reload', () => {
    const owner = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

    function LocationProbe() {
      const location = useLocation()
      return <output data-testid="route-probe">{location.pathname}</output>
    }

    function MountCounter({ onMount, children }) {
      useEffect(() => {
        onMount()
      }, [onMount])
      return children
    }

    function PageNavigationHarness({ onMount }) {
      return (
        <MemoryRouter initialEntries={['/settings?tab=wallet']}>
          <MountCounter onMount={onMount}>
            <Routes>
              <Route
                path="/settings"
                element={<SettingsPage {...baseProps} userAddress={owner} grant={knownGrant()} />}
              />
              <Route path="/home" element={<LocationProbe />} />
            </Routes>
          </MountCounter>
        </MemoryRouter>
      )
    }

    function ModalNavigationHarness({ onMount }) {
      const [open, setOpen] = useState(true)
      const close = () => setOpen(false)
      return (
        <MemoryRouter initialEntries={['/settings?tab=wallet']}>
          <MountCounter onMount={onMount}>
            <Routes>
              <Route
                path="/settings"
                element={<output data-testid="settings-route">settings</output>}
              />
              <Route path="/home" element={<LocationProbe />} />
            </Routes>
            <Dialog open={open} onClose={close} label="Settings">
              <SettingsPage
                {...baseProps}
                userAddress={owner}
                grant={knownGrant()}
                onClose={close}
              />
            </Dialog>
            <output data-testid="modal-open-state">{String(open)}</output>
          </MountCounter>
        </MemoryRouter>
      )
    }

    it('navigates from the Settings page to /home without remounting the app shell', () => {
      window.history.replaceState({}, '', '/settings?tab=wallet')
      const onMount = vi.fn()

      render(<PageNavigationHarness onMount={onMount} />)

      const link = screen.getByRole('link', { name: 'My Money' })
      expect(link.getAttribute('href')).toBe('/home')
      fireEvent.click(link)

      expect(screen.getByTestId('route-probe').textContent).toBe('/home')
      expect(onMount).toHaveBeenCalledTimes(1)
    })

    it('closes the Settings modal and navigates to /home without remounting the app shell', () => {
      window.history.replaceState({}, '', '/settings?tab=wallet')
      const onMount = vi.fn()

      render(<ModalNavigationHarness onMount={onMount} />)

      expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy()
      fireEvent.click(screen.getByRole('link', { name: 'My Money' }))

      expect(screen.getByTestId('route-probe').textContent).toBe('/home')
      expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull()
      expect(screen.getByTestId('modal-open-state').textContent).toBe('false')
      expect(onMount).toHaveBeenCalledTimes(1)
    })
  })

  it('contains no JSX inline style attributes after route style migration', async () => {
    const file = await readFile(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'SettingsPage.jsx'),
      'utf8'
    )
    expect(file).not.toMatch(/style\s*=|style\s*=\s*\{/)
  })

  it('keeps VF Wallet ownership outside the web Settings component', async () => {
    const file = await readFile(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'SettingsPage.jsx'),
      'utf8'
    )
    const vfWalletComponent = ['Wallet', 'Settings'].join('')
    const vfWalletPath = ['wallet', 'ui', vfWalletComponent].join('/')
    expect(file).not.toContain(vfWalletComponent)
    expect(file).not.toContain(vfWalletPath)
  })
})

describe('SettingsPage strategy provider copy', () => {
  it('renders the opt-in device key storage controls when supplied by the settings store bridge', () => {
    window.history.replaceState({}, '', '/settings?tab=strategy')
    const onPersistKeysChange = vi.fn()
    const onClearAllSavedKeys = vi.fn()
    renderSettings({
      persistKeysOnDevice: false,
      onPersistKeysChange,
      onClearAllSavedKeys,
    })

    expect(screen.getByText('Store keys on this device')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Device' }))
    fireEvent.click(screen.getByRole('button', { name: 'Clear all saved keys' }))
    expect(onPersistKeysChange).toHaveBeenCalledWith(true)
    expect(onClearAllSavedKeys).toHaveBeenCalledOnce()
  })

  it('does not claim a working x402 wallet path when a wallet is connected', () => {
    window.history.replaceState({}, '', '/settings?tab=strategy')
    renderSettings({
      userAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })

    expect(screen.getByText('Venice AI')).toBeTruthy()
    expect(screen.queryAllByText(/x402/i)).toHaveLength(0)
  })
})
