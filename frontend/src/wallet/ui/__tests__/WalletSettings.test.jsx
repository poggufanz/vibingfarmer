// frontend/src/wallet/ui/WalletSettings.test.jsx
// VF Wallet Task 11 -- WalletSettings wires WalletShell (account chip, "Stellar testnet" text,
// beginner nav) around classic/SettingsScreen.jsx (Standard only) plus the shared Base-mandate
// summary and Advanced/Testnet link. The central-truth guard: this surface must never claim a
// synced Base mandate status or offer a working revoke control, and must never imply that
// revoking on the web app destroys the underlying key everywhere.
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { WalletSettings } from '../WalletSettings.jsx'
import { renderStatesToHtml, sweep320 } from '../testSupport/sweep320.js'
import { checkWalletStyles, withPopupStyles } from '../testSupport/walletStyles.js'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const G_ACCOUNT = {
  kind: 'G',
  address: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXY',
}
const C_ACCOUNT = {
  kind: 'C',
  address: 'CZYXWVUTSRQPONMLKJIHGFEDCBA234567ZYXWVUTSRQPONMLKJIHGFEDCB',
}

describe('WalletSettings — shell wiring', () => {
  it('shows the active account type and the Stellar testnet text', () => {
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    expect(screen.getByText('Stellar testnet')).toBeTruthy()
    expect(screen.getByTestId('wallet-account-chip').textContent).toContain('Standard')
  })

  it('renders exactly the Home/Activity/Settings nav with Settings current', () => {
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    const bar = screen.getByRole('navigation')
    expect(
      within(bar)
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(['Home', 'Activity', 'Settings'])
    expect(within(bar).getByText('Settings').getAttribute('aria-current')).toBe('page')
  })

  it('fires onNav with the tapped tab id', () => {
    const onNav = vi.fn()
    render(<WalletSettings account={G_ACCOUNT} onNav={onNav} onOpenAdvanced={() => {}} />)
    fireEvent.click(screen.getByText('Home'))
    expect(onNav).toHaveBeenCalledWith('home')
  })

  it('renders the caller-supplied security label only when supplied', () => {
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    expect(screen.queryByTestId('wallet-security-state')).toBeNull()

    render(
      <WalletSettings
        account={G_ACCOUNT}
        onNav={() => {}}
        onOpenAdvanced={() => {}}
        securityLabel="Locked"
      />
    )
    expect(screen.getByTestId('wallet-security-state').textContent).toBe('Locked')
  })
})

describe('WalletSettings — Standard (G) account-model controls', () => {
  it('renders Lock/auto-lock/export/reset when the caller supplies real support (onLock)', () => {
    render(
      <WalletSettings
        account={G_ACCOUNT}
        onNav={() => {}}
        onOpenAdvanced={() => {}}
        onLock={() => {}}
        onExport={() => {}}
        onReset={() => {}}
        autoLockMin={10}
        onSetAutoLock={() => {}}
      />
    )
    expect(screen.getByRole('button', { name: 'Lock now' })).toBeTruthy()
    expect(screen.getByLabelText('Auto-lock (minutes)')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Export secret' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reset wallet' })).toBeTruthy()
  })

  it('does not render classic security controls for a Passkey (C) account (no dead button)', () => {
    render(
      <WalletSettings
        account={C_ACCOUNT}
        onNav={() => {}}
        onOpenAdvanced={() => {}}
        onLock={() => {}}
        onExport={() => {}}
        onReset={() => {}}
      />
    )
    expect(screen.queryByRole('button', { name: 'Lock now' })).toBeNull()
    expect(screen.queryByLabelText('Auto-lock (minutes)')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Export secret' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reset wallet' })).toBeNull()
    expect(screen.queryByText(/seed|password/i)).toBeNull()
  })

  it('does not render classic security controls when the caller supplies no lock handler', () => {
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    expect(screen.queryByRole('button', { name: 'Lock now' })).toBeNull()
  })
})

describe('WalletSettings — account switch', () => {
  it('renders no switch control when none is supplied', () => {
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    expect(screen.queryByRole('button', { name: /switch/i })).toBeNull()
  })

  it('renders the caller-supplied switch label and fires onSwitchAccount once per click', () => {
    const onSwitchAccount = vi.fn()
    render(
      <WalletSettings
        account={C_ACCOUNT}
        onNav={() => {}}
        onOpenAdvanced={() => {}}
        onSwitchAccount={onSwitchAccount}
        switchLabel="Switch to classic wallet / Reset"
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Switch to classic wallet / Reset' }))
    expect(onSwitchAccount).toHaveBeenCalledTimes(1)
  })
})

describe('WalletSettings — Advanced/Testnet link', () => {
  it('fires onOpenAdvanced exactly once per click', () => {
    const onOpenAdvanced = vi.fn()
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={onOpenAdvanced} />)
    fireEvent.click(screen.getByRole('button', { name: /advanced.*testnet/i }))
    expect(onOpenAdvanced).toHaveBeenCalledTimes(1)
  })
})

describe('WalletSettings — Base mandate: no unverifiable status claim, no unsupported revoke control', () => {
  it('stays on the serving pages.dev origin (passkey RP_ID is per-hostname, xyz would strand the user)', () => {
    vi.stubGlobal('location', { protocol: 'https:', origin: 'https://vibing-farmer.pages.dev' })
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    const link = screen.getByRole('link', { name: /manage base mandate on the web app/i })
    expect(link.getAttribute('href')).toBe(
      'https://vibing-farmer.pages.dev/settings?tab=wallet#base-mandate'
    )
    expect(link.getAttribute('target')).toBe('_blank')
    expect(screen.queryByText(/kernel address|relayer status|revoke mandate/i)).toBeNull()
  })

  it('stays on the serving apex origin when the web app runs on xyz', () => {
    vi.stubGlobal('location', { protocol: 'https:', origin: 'https://vibingfarmer.xyz' })
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    const link = screen.getByRole('link', { name: /manage base mandate on the web app/i })
    expect(link.getAttribute('href')).toBe(
      'https://vibingfarmer.xyz/settings?tab=wallet#base-mandate'
    )
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.className).toContain('pc-external-link')
    expect(link.hasAttribute('style')).toBe(false)
    expect(screen.queryByText(/kernel address|relayer status|revoke mandate/i)).toBeNull()
  })

  it('falls back to the canonical apex (passkey RP_ID domain) from the chrome-extension popup', () => {
    vi.stubGlobal('location', { protocol: 'chrome-extension:', origin: 'null' })
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    const link = screen.getByRole('link', { name: /manage base mandate on the web app/i })
    expect(link.getAttribute('href')).toBe(
      'https://vibingfarmer.xyz/settings?tab=wallet#base-mandate'
    )
    expect(link.getAttribute('target')).toBe('_blank')
    expect(screen.queryByText(/kernel address|relayer status|revoke mandate/i)).toBeNull()
  })

  it('never renders a mandate status value (active/expired/revoked) it cannot verify', () => {
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    const summary = screen.getByTestId('base-mandate-summary')
    expect(summary.textContent).not.toMatch(/\bstatus:\s*(active|expired|revoked)\b/i)
  })

  it('never renders a revoke button here (no authoritative write path from the extension)', () => {
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    expect(screen.queryByRole('button', { name: /revoke/i })).toBeNull()
  })

  it('states plainly that this extension cannot revoke and has no synced copy of the status', () => {
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    const summary = screen.getByTestId('base-mandate-summary')
    expect(summary.textContent).toMatch(/no synced copy/i)
    expect(summary.textContent).toMatch(/no working revoke control/i)
  })

  it('does not claim that web-app revocation destroys the key everywhere (Task 7 worst-case copy)', () => {
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    const summary = screen.getByTestId('base-mandate-summary')
    expect(summary.textContent).not.toMatch(/destroys? (the )?key everywhere/i)
    expect(summary.textContent).not.toMatch(/wipes? this wallet/i)
    expect(summary.textContent).toMatch(/does not guarantee the key is destroyed everywhere/i)
  })

  it('keeps visible settings copy free of em/en-dash separators', () => {
    const { container } = render(
      <WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />
    )
    expect(container.textContent).not.toMatch(/[—–]/)
  })
})

describe('WalletSettings — honesty labels and extra children', () => {
  it('always renders the global honesty labels', () => {
    render(<WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />)
    expect(screen.getByTestId('honesty-global')).toBeTruthy()
  })

  it('renders extra children after its own content', () => {
    render(
      <WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}}>
        <p data-testid="extra">extra</p>
      </WalletSettings>
    )
    expect(screen.getByTestId('extra')).toBeTruthy()
  })
})

// ---------------------------------------------------------------------------------------------
// Real-browser guards (320px layout via the shared sweep320 helper -- VF Wallet Task 12, Part A1
// -- and items 5/6/7 as jsdom cannot compute any of them reliably): same launch mechanism
// WalletOnboarding.test.jsx's guard already uses, reused verbatim rather than reinvented (see
// that file's header for why jsdom's getComputedStyle cannot answer either question). WalletShell
// carries its own <style>, so `container.innerHTML` after a render already includes the real,
// complete stylesheet -- no separate CSS file to concatenate. This surface is the text-heaviest
// one this task ships (Settings prose, Base mandate summary), so item 5 (friendly copy in
// monospace) gets its own dedicated check here, not just a shared assumption from WalletShell's
// guard.
// ---------------------------------------------------------------------------------------------
function StandardSettingsWithResetOpen() {
  return (
    <WalletSettings
      account={G_ACCOUNT}
      onNav={() => {}}
      onOpenAdvanced={() => {}}
      onLock={() => {}}
      onExport={() => {}}
      onReset={() => {}}
      autoLockMin={10}
      onSetAutoLock={() => {}}
    />
  )
}

const SETTINGS_STATES = [
  [
    'standard-default',
    <WalletSettings account={G_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />,
  ],
  ['standard-with-security-controls', <StandardSettingsWithResetOpen />],
  [
    'passkey-default',
    <WalletSettings account={C_ACCOUNT} onNav={() => {}} onOpenAdvanced={() => {}} />,
  ],
  [
    'passkey-with-switch-link',
    <WalletSettings
      account={C_ACCOUNT}
      onNav={() => {}}
      onOpenAdvanced={() => {}}
      onSwitchAccount={() => {}}
      switchLabel="Switch to classic wallet / Reset"
    />,
  ],
]

it('fits every Settings state in a 320px wallet', async () => {
  await sweep320(withPopupStyles(renderStatesToHtml(SETTINGS_STATES, render)), {
    logPrefix: 'WalletSettings',
  })
}, 60000)

it('uses body text throughout Settings and disables motion when confirming reset', async () => {
  const states = renderStatesToHtml(SETTINGS_STATES, render)
  const { container, unmount } = render(<StandardSettingsWithResetOpen />)
  fireEvent.click(within(container).getByRole('button', { name: 'Reset wallet' }))
  states.push(['reset-confirm', container.innerHTML])
  unmount()

  await checkWalletStyles(withPopupStyles(states), {
    critical: (label) => label === 'reset-confirm',
  })
}, 60000)
