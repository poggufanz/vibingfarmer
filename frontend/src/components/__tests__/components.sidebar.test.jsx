// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { Sidebar, TopBar } from '../../components.jsx'
import { launchRealChromium } from '../../wallet/ui/testSupport/sweep320.js'

afterEach(cleanup)

// Strategy Task 14 fix loop N -- owner report item 10 (app shell top bar, not Strategy's own
// files). jsdom draws no layout/cascade-paint at all, so a real Chromium binary is launched here,
// the same technique PlanStage.test.jsx's own G1/item-1/2/5/9 guards already use in this repo.
const here = path.dirname(fileURLToPath(import.meta.url))
// style.css ships with a leading UTF-8 BOM (harmless for the real app -- Vite serves it as an
// external stylesheet, and browsers strip a BOM during charset detection for those). Concatenated
// as raw text into an INLINE <style> tag for this synthetic harness, that BOM becomes a literal
// stray character before the first rule and silently broke the whole `:root` block's custom
// properties in a real Chromium parse (measured: `--bg-base`/`--text-muted` both read back as ''
// with the BOM present, resolving correctly once stripped) -- a test-harness embedding hazard,
// not a production defect, so the fix is here, not in the shipped file.
// 2026-07-29: style.css is no longer self-sufficient for colour. Its :root token block (and the
// three dead [data-palette] blocks beside it) was deleted when Pocket Crew became the single source
// of truth for colour/radius/font tokens, so rendering style.css alone now leaves every var()
// unresolved -- which is what this guard measured as a 1:1 ratio. Both real entry points
// (src/main.jsx:9-10, visual/main.jsx:38-39) load style.css and THEN pocket-crew.css, so the harness
// has to do the same to reproduce production. Order matters: pocket-crew.css must come second.
const LEGACY_STYLESHEET = [
  fs.readFileSync(path.resolve(here, '../../../style.css'), 'utf8'),
  fs.readFileSync(path.resolve(here, '../../design/pocket-crew.css'), 'utf8'),
  fs.readFileSync(path.resolve(here, '../../design/vf-soft.css'), 'utf8'),
  fs.readFileSync(path.resolve(here, '../../design/vf-soft-routes.css'), 'utf8'),
  fs.readFileSync(path.resolve(here, '../../design/vf-soft-screens.css'), 'utf8'),
]
  .join('\n')
  .replace(/^\uFEFF/, '')
  .replaceAll('\uFEFF', '')

const shellSource = fs.readFileSync(path.resolve(here, '../../app.jsx'), 'utf8')
const shellStyle = fs.readFileSync(path.resolve(here, '../../../style.css'), 'utf8')
const pocketShellStyle = fs.readFileSync(path.resolve(here, '../../design/pocket-crew.css'), 'utf8')

// Keep browser startup outside the individual geometry checks. Each page gets
// a fresh context and cannot inherit storage or styles from the previous case.
let browser
beforeAll(async () => {
  browser = await launchRealChromium()
})
afterAll(async () => {
  await browser?.close()
})

function _contrastFromRgb(rgbA, rgbB) {
  const toLum = (rgbStr) => {
    const [r, g, b] = rgbStr.match(/[\d.]+/g).map(Number)
    const lin = (c) => {
      const v = c / 255
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
  }
  const l1 = toLum(rgbA)
  const l2 = toLum(rgbB)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

describe('Sidebar', () => {
  it('exposes the four primary navigation labels without changing their routes', () => {
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended onToggle={() => {}} />
      </MemoryRouter>
    )

    expect(screen.getByRole('button', { name: /overview/i })).toBeTruthy()
    expect(screen.getByRole('button', { name: /put to work/i })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^crew$/i })).toBeTruthy()
    expect(screen.getByRole('button', { name: /history/i })).toBeTruthy()
    // Developers remains in the account panel. Settings and Docs are shell footer links.
    expect(screen.queryByRole('button', { name: /developers/i })).toBeNull()
    expect(screen.getByRole('button', { name: 'Open Settings page' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Docs' })).toBeTruthy()
  })

  it('marks the shared navigation landmark for the Pocket Crew shell', () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended onToggle={() => {}} />
      </MemoryRouter>
    )

    const navigation = screen.getByRole('navigation', { name: 'Primary navigation' })
    expect(navigation).toBe(container.querySelector('[data-pocket-primary-nav]'))
    expect(navigation.hasAttribute('data-pocket-sidebar')).toBe(true)
  })

  it('keeps collapse state and current-page semantics available to assistive technology', () => {
    const onToggle = vi.fn()
    const { rerender } = render(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended={false} onToggle={onToggle} />
      </MemoryRouter>
    )

    expect(screen.getByRole('button', { name: 'Overview' }).getAttribute('aria-current')).toBe(
      'page'
    )
    const expand = screen.getByRole('button', { name: 'Expand sidebar' })
    expect(expand.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(expand)
    expect(onToggle).toHaveBeenCalledOnce()

    rerender(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended onToggle={onToggle} />
      </MemoryRouter>
    )
    expect(
      screen.getByRole('button', { name: 'Collapse sidebar' }).getAttribute('aria-expanded')
    ).toBe('true')
  })

  it('labels the Prove route in English and marks it current on /prove', () => {
    render(
      <MemoryRouter initialEntries={['/prove']}>
        <Sidebar extended onToggle={() => {}} />
      </MemoryRouter>
    )
    const item = screen.getByRole('button', { name: 'Prove' })
    expect(item.getAttribute('aria-current')).toBe('page')
    expect(item.textContent).toContain('Prove')
    expect(screen.queryByText('Buktikan')).toBeNull()
  })

  it('renders the "Put to work" label routing to /strategy, current when active', () => {
    render(
      <MemoryRouter initialEntries={['/strategy']}>
        <Sidebar extended onToggle={() => {}} />
      </MemoryRouter>
    )
    const item = screen.getByRole('button', { name: 'Put to work' })
    expect(item.getAttribute('aria-current')).toBe('page')
  })

  it('navigates to /strategy when "Put to work" is activated', () => {
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended onToggle={() => {}} />
      </MemoryRouter>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Put to work' }))
    // aria-current flips to the newly active item once React Router's location updates.
    expect(screen.getByRole('button', { name: 'Put to work' }).getAttribute('aria-current')).toBe(
      'page'
    )
  })

  it('renders the "Crew" label routing to /agent, current when active', () => {
    render(
      <MemoryRouter initialEntries={['/agent']}>
        <Sidebar extended onToggle={() => {}} />
      </MemoryRouter>
    )
    const item = screen.getByRole('button', { name: 'Crew' })
    expect(item.getAttribute('aria-current')).toBe('page')
  })

  it('navigates to /agent when "Crew" is activated', () => {
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended onToggle={() => {}} />
      </MemoryRouter>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Crew' }))
    expect(screen.getByRole('button', { name: 'Crew' }).getAttribute('aria-current')).toBe('page')
  })

  // Task 10 (IA remap) -- brief's own Step 1 test, plus the zero-count/absence side.
  it('renders the pocket-crew sidebar labels with the crew badge', () => {
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended onToggle={() => {}} agentCount={3} />
      </MemoryRouter>
    )
    expect(screen.getByRole('button', { name: /overview/i })).toBeTruthy()
    expect(screen.getByRole('button', { name: /put to work/i })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^crew/i }).textContent).toContain('3')
    expect(screen.queryByRole('button', { name: /new deposit/i })).toBeNull()
  })

  // Fix round 1, F6: the count must be announced as part of the BUTTON's own accessible name --
  // a bare aria-label on the descendant <span> is never read (an author aria-label on the button
  // wins the accname computation over all descendant content), and the digit itself is
  // aria-hidden so it is never announced twice.
  it("folds the active-agent count into the crew button's own accessible name, and hides the digit from assistive tech", () => {
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended onToggle={() => {}} agentCount={3} />
      </MemoryRouter>
    )
    const crew = screen.getByRole('button', { name: 'Crew, 3 active' })
    expect(crew.querySelector('.sb-badge').getAttribute('aria-hidden')).toBe('true')
  })

  it('renders no badge on "Crew" when there are zero active agents', () => {
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended onToggle={() => {}} agentCount={0} />
      </MemoryRouter>
    )
    const crew = screen.getByRole('button', { name: /^crew$/i })
    expect(crew.querySelector('.sb-badge')).toBeNull()
    expect(crew.textContent).not.toMatch(/\d/)
  })

  it('renders a compact BrandLockup for the sidebar mark', () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended onToggle={() => {}} />
      </MemoryRouter>
    )
    expect(container.querySelector('.pc-brand-lockup--compact')).toBeTruthy()
  })

  it('raises the mobile sidebar stacking context while More is open', () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended onToggle={() => {}} />
      </MemoryRouter>
    )
    const more = screen.getByRole('button', { name: 'More' })
    expect(
      container.querySelector('[data-pocket-sidebar]').classList.contains('is-more-open')
    ).toBe(false)
    fireEvent.click(more)
    expect(
      container.querySelector('[data-pocket-sidebar]').classList.contains('is-more-open')
    ).toBe(true)
    expect(screen.getByRole('dialog', { name: 'More navigation' })).toBeTruthy()
  })

  it('lets a mobile pointer hit the More sheet instead of the content bay', async () => {
    const sidebarRender = render(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended onToggle={() => {}} />
      </MemoryRouter>
    )
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    const sidebarHtml = sidebarRender.container.innerHTML
    sidebarRender.unmount()

    const page = await browser.newPage()
    try {
      await page.setViewportSize({ width: 360, height: 800 })
      await page.setContent(
        `<!doctype html><html data-theme="forest"><head><meta charset="utf-8"><style>${LEGACY_STYLESHEET}</style></head>` +
          `<body><div class="app" data-pocket-shell>${sidebarHtml}<main data-pocket-main><div style="height: 800px">content</div></main></div></body></html>`
      )
      const hit = await page.evaluate(() => {
        const item = document.querySelector('.sb-more-sheet button')
        const rect = item.getBoundingClientRect()
        const target = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2
        )
        return target?.closest('.sb-more-sheet') != null
      })
      expect(hit).toBe(true)
    } finally {
      await page.close()
    }
  }, 20000)
})

describe('TopBar', () => {
  const baseProps = { onReset: () => {} }
  // TopBar now owns in-shell navigation (its account panel routes to /settings), so it must be
  // rendered inside a Router. MemoryRouter renders no DOM node of its own, so the container markup
  // -- including the innerHTML handed to the real-Chromium harness below -- is unchanged.
  const renderTopBar = (props) => render(<MemoryRouter>{<TopBar {...props} />}</MemoryRouter>)

  it('marks the shared header landmark for the Pocket Crew shell', () => {
    renderTopBar(baseProps)
    expect(screen.getByRole('banner').hasAttribute('data-pocket-topbar')).toBe(true)
  })

  it('includes the network in the account control’s accessible name', () => {
    const { container } = renderTopBar(baseProps)
    const trigger = container.querySelector('.header-wallet-trigger')
    // The disconnected trigger is just the wallet icon plus "Not connected" -- no decorative
    // network mark. The network identity lives in the accessible name and the panel rows, so
    // nobody has to open the panel to learn which chain this account is on.
    expect(trigger.getAttribute('aria-label')).toBe('Wallet not connected on Stellar testnet')
    expect(trigger.querySelector('img.header-wallet-netmark')).toBeNull()
    expect(trigger.textContent).toBe('Not connected')
    expect(trigger.querySelector('svg')).toBeTruthy()
  })

  it('renders the brand as a BrandLockup', () => {
    const { container } = renderTopBar(baseProps)
    expect(container.querySelector('.pc-brand-lockup')).toBeTruthy()
  })

  it('shows the page breadcrumb on the left and orders the right cluster quick actions, bell, plan, account', () => {
    const { container } = renderTopBar({
      ...baseProps,
      notifications: <button className="icon-btn" aria-label="Notifications" />,
    })
    // The breadcrumb names the page; the compact mark replaces it on narrow screens. Neither
    // carries a network mark, which would read as part of the product name.
    const left = [...container.querySelector('.topbar-left').children]
    expect(left.map((element) => element.className)).toEqual(['vf-breadcrumb', 'vf-mobile-logo'])
    expect(container.querySelector('.topbar-left .network-badge')).toBeNull()
    const right = [...container.querySelector('.topbar-right').children]
    // Exactly one disclosure in the right cluster. Network details live in the account panel.
    expect(right.map((element) => element.className)).toEqual([
      'vf-quick-trigger',
      'icon-btn',
      'vf-new-plan',
      'header-wallet',
    ])
    expect(right.map((element) => element.tagName)).toEqual([
      'BUTTON',
      'BUTTON',
      'BUTTON',
      'DETAILS',
    ])
  })

  it('offers the network choice inside the account panel, with only the undeployed mainnet as an alternative', () => {
    const { container } = renderTopBar(baseProps)
    const menu = container.querySelector('.header-wallet-menu')
    expect(menu).toBeTruthy()
    const current = menu.querySelector('.header-network-option.is-current')
    expect(current.textContent).toBe('Stellar testnet Current')
    expect(current.closest('.header-wallet-menu')).toBe(menu)
    const mainnet = menu.querySelector('[data-network="stellar-mainnet"]')
    expect(mainnet.disabled).toBe(true)
    expect(mainnet.textContent).toBe('Stellar mainnet Not deployed yet')
    expect(mainnet.getAttribute('title')).toMatch(/not deployed yet/i)
    expect(container.textContent).not.toContain('Base Sepolia')

    // The current-network row is a no-op that closes the panel it lives in, so choosing the
    // network you are already on never leaves the popover hanging open.
    fireEvent.click(screen.getByTitle('Connect wallet'))
    expect(container.querySelector('.header-wallet').open).toBe(true)
    fireEvent.click(current)
    expect(container.querySelector('.header-wallet').open).toBe(false)
  })

  it('keeps the header to one disclosure, closed by Escape or an outside pointerdown', () => {
    const { container } = renderTopBar({
      ...baseProps,
      walletPhase: 'upgraded',
      walletAddress: `G${'A'.repeat(55)}`,
      walletLabel: 'GAAAAA…AAAA',
    })
    expect(container.querySelectorAll('.topbar details')).toHaveLength(1)
    const accountTrigger = screen.getByTitle('Session keys active')
    const account = accountTrigger.closest('details')

    fireEvent.click(accountTrigger)
    expect(account.open).toBe(true)

    // Escape belongs to the panel it was pressed in, and focus returns to that panel's trigger.
    fireEvent.keyDown(account, { key: 'Escape' })
    expect(account.open).toBe(false)
    expect(document.activeElement).toBe(accountTrigger)

    fireEvent.click(accountTrigger)
    fireEvent.pointerDown(container.querySelector('.topbar-left'))
    expect(account.open).toBe(false)

    // Reopening after an outside dismissal still works: no leftover open/close crossover from the
    // removed sibling pill may close this panel the instant it opens.
    fireEvent.click(accountTrigger)
    expect(account.open).toBe(true)
  })

  it('wires the account panel actions and the disconnected panel to the shell handlers', () => {
    const onConnect = vi.fn()
    const onDisconnect = vi.fn()
    const { container } = renderTopBar({
      ...baseProps,
      language: 'en',
      onConnect,
      onDisconnect,
    })

    // Visited without a wallet: the same disclosure, reachable and actionable from the keyboard --
    // and its accessible name still states the network even though it is not connected to one.
    const disconnectedTrigger = screen.getByTitle('Connect wallet')
    expect(disconnectedTrigger.getAttribute('aria-label')).toBe(
      'Wallet not connected on Stellar testnet'
    )
    disconnectedTrigger.focus()
    expect(document.activeElement).toBe(disconnectedTrigger)
    fireEvent.click(disconnectedTrigger)
    expect(disconnectedTrigger.closest('details').open).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Connect wallet' }))
    expect(onConnect).toHaveBeenCalledOnce()
    expect(onDisconnect).not.toHaveBeenCalled()
    // No Log out without a wallet to log out of.
    expect(screen.queryByRole('button', { name: 'Log out' })).toBeNull()
    expect(container.querySelector('.header-wallet-action[href]').getAttribute('href')).toBe(
      'https://vibingfarmer.gitbook.io/vibingfarmer/'
    )
    expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
  })

  it('logs out from the connected account panel', () => {
    const onDisconnect = vi.fn()
    renderTopBar({
      ...baseProps,
      walletPhase: 'upgraded',
      walletAddress: `G${'A'.repeat(55)}`,
      walletLabel: 'GAAAAA…AAAA',
      onDisconnect,
    })
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }))
    expect(onDisconnect).toHaveBeenCalledOnce()
  })

  it('routes the disconnected account panel to Developers without a Log out row', () => {
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route path="/home" element={<TopBar {...baseProps} />} />
          <Route path="/developers" element={<span>Developers page</span>} />
        </Routes>
      </MemoryRouter>
    )
    // Shared panel: Connect wallet stays, Log out is absent, Developers navigates in-app.
    expect(screen.getByRole('button', { name: 'Connect wallet' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Log out' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Developers' }))
    expect(screen.getByText('Developers page')).toBeTruthy()
  })

  it('routes the connected account panel to Developers without a Connect row', () => {
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route
            path="/home"
            element={
              <TopBar
                {...baseProps}
                walletPhase="upgraded"
                walletAddress={`G${'A'.repeat(55)}`}
                walletLabel="GAAAAA…AAAA"
              />
            }
          />
          <Route path="/developers" element={<span>Developers page</span>} />
        </Routes>
      </MemoryRouter>
    )
    expect(screen.queryByRole('button', { name: 'Connect wallet' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Log out' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Developers' }))
    expect(screen.getByText('Developers page')).toBeTruthy()
  })

  it('opens Settings via onOpenSettings when provided, else falls back to /settings', () => {
    const onOpenSettings = vi.fn()
    const { unmount } = render(
      <MemoryRouter initialEntries={['/home']}>
        <TopBar {...baseProps} onOpenSettings={onOpenSettings} />
      </MemoryRouter>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(onOpenSettings).toHaveBeenCalledOnce()
    unmount()

    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route path="/home" element={<TopBar {...baseProps} />} />
          <Route path="/settings" element={<span>Settings page</span>} />
        </Routes>
      </MemoryRouter>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(screen.getByText('Settings page')).toBeTruthy()
  })

  it('renders the connected wallet account control in the header without an info-rail toggle', () => {
    const address = `G${'A'.repeat(55)}`
    const { container } = renderTopBar({
      ...baseProps,
      walletPhase: 'upgraded',
      walletAddress: address,
      walletLabel: 'GAAAAA…AAAA',
    })
    expect(screen.getByText('GAAAAA…AAAA')).toBeTruthy()
    expect(screen.getByText('Session keys active')).toBeTruthy()
    // The connected trigger names the network too, and carries its mark: the account pill is the
    // header's only network identity now.
    const trigger = container.querySelector('.header-wallet-trigger')
    expect(trigger.getAttribute('aria-label')).toBe('Wallet GAAAAA…AAAA on Stellar testnet')
    expect(trigger.querySelectorAll('img.header-wallet-netmark')).toHaveLength(1)
    expect(container.querySelector('.header-wallet-menu .header-wallet-netmark')).toBeNull()
    expect(container.querySelector('.header-wallet-action[href]').getAttribute('href')).toContain(
      address
    )
    expect(screen.queryByRole('button', { name: /info panel/i })).toBeNull()
  })

  it('keeps the connected account control inside a 320px header', async () => {
    const { container } = renderTopBar({
      ...baseProps,
      walletPhase: 'upgraded',
      walletAddress: `G${'A'.repeat(55)}`,
      walletLabel: 'GAAAAA…AAAA',
    })
    const page = await browser.newPage()
    try {
      await page.setViewportSize({ width: 320, height: 800 })
      await page.setContent(
        `<!doctype html><html data-theme="forest"><head><meta charset="utf-8"><style>${LEGACY_STYLESHEET}</style></head>` +
          `<body><div class="app sb-minimized"><main class="main">${container.innerHTML}</main></div></body></html>`
      )
      const metrics = await page.evaluate(() => {
        const topbar = document.querySelector('.topbar')
        return {
          pageWidth: document.documentElement.scrollWidth,
          topbarWidth: topbar.scrollWidth,
          topbarClientWidth: topbar.clientWidth,
        }
      })
      expect(metrics.pageWidth).toBe(320)
      expect(metrics.topbarWidth).toBeLessThanOrEqual(metrics.topbarClientWidth)
    } finally {
      await page.close()
    }
  })

  it('labels the flow restart action as New plan and requires the shell handler', () => {
    const onReset = vi.fn()
    renderTopBar({ ...baseProps, onReset })
    expect(screen.queryByRole('button', { name: 'New deposit' })).toBeNull()
    const newPlan = screen.getByRole('button', { name: 'New plan' })
    fireEvent.click(newPlan)
    expect(onReset).toHaveBeenCalledOnce()
  })

  it('keeps relay telemetry out of the primary shell header', () => {
    const { container } = renderTopBar(baseProps)
    expect(container.querySelector('.topbar-meta')).toBeNull()
  })
})

describe('Pocket Crew shared shell geometry contract', () => {
  it('keeps the documented desktop/tablet/mobile tokens and breakpoint boundaries', () => {
    expect(pocketShellStyle).toMatch(/--pc-sidebar-width:\s*248px/)
    expect(pocketShellStyle).toMatch(/--pc-sidebar-compact-width:\s*80px/)
    expect(pocketShellStyle).toMatch(/--pc-topbar-height:\s*64px/)
    expect(pocketShellStyle).toMatch(/--pc-shell-max:\s*1240px/)
    expect(pocketShellStyle).toMatch(/--pc-route-gutter:\s*clamp\(20px,\s*4vw,\s*48px\)/)
    expect(pocketShellStyle).toMatch(/@media\s*\(min-width:\s*1024px\)/)
    expect(pocketShellStyle).toMatch(
      /@media\s*\(min-width:\s*768px\)\s*and\s*\(max-width:\s*1023px\)/
    )
    expect(pocketShellStyle).toMatch(/@media\s*\(max-width:\s*767px\)/)

    const shellRules = `${shellStyle}\n${pocketShellStyle}`
    expect(shellRules).not.toMatch(/\.sidebar[^{]*\{[^}]*width:\s*(?:58|180|52|160)px/u)
    expect(shellRules).not.toMatch(
      /\.app\.sb-extended \.sidebar[^{]*\{[^}]*width:\s*(?:180|160)px/u
    )
    expect(shellRules).not.toMatch(/@media\s*\(max-width:\s*860px\)/u)
  })

  it('uses the 44px touch target for shared shell controls', () => {
    expect(pocketShellStyle).toMatch(/--pc-touch-target:\s*44px/)
    expect(pocketShellStyle).toMatch(/\.sb-item[^{]*\{[^}]*min-height:\s*var\(--pc-touch-target\)/s)
    expect(pocketShellStyle).toMatch(
      /\[data-pocket-topbar\] \.icon-btn[^{]*\{[^}]*min-width:\s*var\(--pc-touch-target\)/s
    )
  })

  it('keeps named navigation/header/main landmarks and the shared main id at the app boundary', () => {
    expect(shellSource).toMatch(/<Sidebar[\s\S]*?\/>/s)
    expect(shellSource).toMatch(
      /<main\s+id="main-content"[\s\S]*?data-pocket-main[\s\S]*?data-route-heading/s
    )
    expect(shellSource).toMatch(/<main\s+id="main-content"/)
    expect(shellSource).toMatch(/data-pocket-shell/)
  })

  it('keeps the skip link target and visible layer geometry tokenized', () => {
    render(
      <div>
        <a href="#main-content" className="pc-skip-link">
          Skip to content
        </a>
        <main id="main-content" />
      </div>
    )
    expect(screen.getByRole('link', { name: 'Skip to content' }).getAttribute('href')).toBe(
      '#main-content'
    )
    const skipRule = pocketShellStyle.match(/\.pc-skip-link:focus\s*\{([\s\S]*?)\}/s)?.[1] || ''
    expect(skipRule).toMatch(/top:\s*var\(--pc-space-3\)/)
    expect(skipRule).toMatch(/left:\s*var\(--pc-space-3\)/)
    expect(skipRule).toMatch(/padding:\s*var\(--pc-space-2\)\s+var\(--pc-space-4\)/)
    expect(skipRule).toMatch(/border-radius:\s*var\(--pc-radius-control\)/)
    expect(skipRule).toMatch(/transition:\s*[^;]*var\(--pc-duration-fast\)/)
    expect(skipRule).toMatch(/z-index:\s*var\(--pc-z-skip-link\)/)
  })

  it('keeps the mobile bottom nav on one row at 390x844 with the final content reachable above it', async () => {
    const { container, unmount } = render(
      <MemoryRouter initialEntries={['/home']}>
        <Sidebar extended onToggle={() => {}} agentCount={2} />
      </MemoryRouter>
    )
    const sidebarHtml = container.innerHTML
    unmount()
    const page = await browser.newPage()
    try {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.setContent(
        `<!doctype html><html data-theme="forest"><head><meta charset="utf-8"><style>${LEGACY_STYLESHEET}</style></head>` +
          '<body><div class="app sb-extended" data-pocket-shell>' +
          sidebarHtml +
          '<main class="main" data-pocket-main><div class="pc-route">' +
          '<div class="tall-content" style="height:1400px"></div>' +
          '<section class="last-content">Last content</section>' +
          '</div></main></div></body></html>'
      )
      const before = await page.evaluate(() => {
        const nav = document.querySelector('[data-pocket-sidebar]')
        const items = [...document.querySelectorAll('[data-pocket-sidebar] .sb-item')].filter(
          (el) => el.getClientRects().length > 0
        )
        const rects = items.map((el) => el.getBoundingClientRect())
        return {
          nav: nav.getBoundingClientRect().toJSON(),
          rows: new Set(rects.map((r) => Math.round(r.top))).size,
          maxRight: Math.max(...rects.map((r) => r.right)),
          scrollWidth: document.documentElement.scrollWidth,
          viewportWidth: document.documentElement.clientWidth,
        }
      })
      expect(before.rows).toBe(1)
      expect(before.maxRight).toBeLessThanOrEqual(before.viewportWidth + 0.5)
      expect(before.scrollWidth).toBe(before.viewportWidth)
      expect(before.nav.height).toBeLessThanOrEqual(96)

      const after = await page.evaluate(async () => {
        const main = document.querySelector('[data-pocket-main]')
        main.scrollTop = main.scrollHeight
        await new Promise((resolve) => requestAnimationFrame(() => resolve()))
        const nav = document.querySelector('[data-pocket-sidebar]').getBoundingClientRect()
        const last = document.querySelector('.last-content').getBoundingClientRect()
        const mainRect = main.getBoundingClientRect()
        return {
          lastBottom: last.bottom,
          navTop: nav.top,
          mainBottom: mainRect.bottom,
        }
      })
      expect(after.lastBottom).toBeLessThanOrEqual(after.navTop - 1)
      expect(after.lastBottom).toBeLessThanOrEqual(after.mainBottom - 1)
    } finally {
      await page.close()
    }
  }, 20000)

  it('collapses both mobile shell states to one column instead of keeping the compact rail width', async () => {
    const page = await browser.newPage()
    try {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.setContent(
        `<!doctype html><html data-theme="forest"><head><meta charset="utf-8"><style>${LEGACY_STYLESHEET}</style></head>` +
          '<body>' +
          '<div class="app sb-minimized" data-pocket-shell id="collapsed"><nav data-pocket-sidebar></nav><main data-pocket-main></main></div>' +
          '<div class="app sb-extended" data-pocket-shell id="expanded"><nav data-pocket-sidebar></nav><main data-pocket-main></main></div>' +
          '</body></html>'
      )

      const columns = await page.evaluate(() => {
        const collapsed = getComputedStyle(document.querySelector('#collapsed')).gridTemplateColumns
        const expanded = getComputedStyle(document.querySelector('#expanded')).gridTemplateColumns
        return { collapsed, expanded }
      })

      expect(columns.collapsed).toBe(columns.expanded)
      expect(columns.collapsed.split(/\s+/)).toHaveLength(1)
      expect(columns.collapsed).not.toMatch(/^80px\b/)
    } finally {
      await page.close()
    }
  }, 20000)

  it('keeps the 768px tablet icon rail free of clipped labels, avoids topbar collisions, and hides desktop More', async () => {
    const sidebarRender = render(
      <MemoryRouter initialEntries={['/strategy']}>
        <Sidebar extended onToggle={() => {}} agentCount={2} />
      </MemoryRouter>
    )
    const sidebarHtml = sidebarRender.container.innerHTML
    sidebarRender.unmount()

    const topbarRender = render(
      <MemoryRouter initialEntries={['/strategy']}>
        <TopBar
          onReset={() => {}}
          notifications={<button className="icon-btn" aria-label="Notifications" />}
        />
      </MemoryRouter>
    )
    const topbarHtml = topbarRender.container.innerHTML
    topbarRender.unmount()

    const page = await browser.newPage()
    try {
      await page.setViewportSize({ width: 768, height: 800 })
      await page.setContent(
        `<!doctype html><html data-theme="forest"><head><meta charset="utf-8"><style>${LEGACY_STYLESHEET}</style></head>` +
          '<body><div class="app sb-extended" data-pocket-shell>' +
          sidebarHtml +
          `<main class="main" data-pocket-main>${topbarHtml}</main></div></body></html>`
      )
      const tablet = await page.evaluate(() => {
        const visibleLabels = [
          ...document.querySelectorAll(
            '[data-pocket-sidebar] .sb-label, [data-pocket-sidebar] .sb-logo-text'
          ),
        ].filter((el) => el.getClientRects().length > 0 && Number(getComputedStyle(el).opacity) > 0)
        const left = document.querySelector('.topbar-left').getBoundingClientRect()
        const right = document.querySelector('.topbar-right').getBoundingClientRect()
        const moreVisible =
          document.querySelector('[data-pocket-sidebar] .sb-more').getClientRects().length > 0
        const docsUnderline = getComputedStyle(
          document.querySelector('[data-pocket-sidebar] a.sb-item')
        ).textDecorationLine.includes('underline')
        return {
          visibleLabels: visibleLabels.length,
          topbarOverlap: left.right > right.left - 4,
          moreVisible,
          docsUnderline,
        }
      })
      expect(tablet).toEqual({
        visibleLabels: 0,
        topbarOverlap: false,
        moreVisible: false,
        docsUnderline: false,
      })
    } finally {
      await page.close()
    }
  }, 20000)
})
