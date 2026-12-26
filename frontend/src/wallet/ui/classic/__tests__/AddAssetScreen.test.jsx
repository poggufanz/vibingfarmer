// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import AddAssetScreen from '../AddAssetScreen.jsx'
import { KNOWN_ASSETS } from '../../../trustline.js'
import { WalletShell } from '../../WalletShell.jsx'
import { sweep320 } from '../../testSupport/sweep320.js'
import { checkWalletStyles, withPopupStyles } from '../../testSupport/walletStyles.js'

afterEach(() => {
  cleanup()
})

describe('AddAssetScreen', () => {
  it('renders a supplied success notice and a named quick-action class', () => {
    const { container } = render(<AddAssetScreen onAddAsset={vi.fn()} success="Trustline added" />)
    expect(screen.getByText('Trustline added')).toBeTruthy()
    expect(container.querySelector('.pc-asset-quick-actions')).toBeTruthy()
    expect(container.querySelector('[style]')).toBeNull()
  })

  it('quick-add chip fills code + issuer, enabling the button', () => {
    const onAddAsset = vi.fn()
    render(<AddAssetScreen onAddAsset={onAddAsset} />)
    const chipName = KNOWN_ASSETS[0].label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    fireEvent.click(screen.getByRole('button', { name: new RegExp(chipName) }))
    expect(screen.getByLabelText(/asset code/i).value).toBe(KNOWN_ASSETS[0].code)
    expect(screen.getByLabelText(/issuer/i).value).toBe(KNOWN_ASSETS[0].issuer)
    fireEvent.click(screen.getByRole('button', { name: /^add asset$/i }))
    expect(onAddAsset).toHaveBeenCalledWith(KNOWN_ASSETS[0].code, KNOWN_ASSETS[0].issuer)
  })

  it('shows an inline error and disables the button for an invalid code', () => {
    const onAddAsset = vi.fn()
    render(<AddAssetScreen onAddAsset={onAddAsset} />)
    fireEvent.change(screen.getByLabelText(/asset code/i), { target: { value: 'BAD CODE' } })
    fireEvent.change(screen.getByLabelText(/issuer/i), {
      target: { value: KNOWN_ASSETS[0].issuer },
    })
    expect(screen.getByText(/alphanumeric/i)).toBeTruthy()
    expect(screen.getByRole('button', { name: /^add asset$/i }).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /^add asset$/i }))
    expect(onAddAsset).not.toHaveBeenCalled()
  })

  it('disables the button while busy even with a valid entry', () => {
    render(<AddAssetScreen onAddAsset={vi.fn()} busy error="" />)
    fireEvent.change(screen.getByLabelText(/asset code/i), { target: { value: 'USDC' } })
    fireEvent.change(screen.getByLabelText(/issuer/i), {
      target: { value: KNOWN_ASSETS[0].issuer },
    })
    expect(screen.getByRole('button', { name: /adding/i }).disabled).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------
// VF Wallet Task 12, Part A3 (owner-authorized: the brief's Files list omitting this file was an
// inconsistency, since Step 4's own verification command references it). AddAssetScreen.jsx is a
// historical Acid Yield surface only recomposed onto pc-* classes in VF Wallet Task 11 -- it has
// never had a 320px or rejection-checklist real-Chromium guard of its own, and item 5 (friendly
// copy rendered in monospace) has already failed twice elsewhere in this leg from exactly this
// kind of blind spot (a screen nobody re-checked after recomposing it onto shared primitives).
// Rendered wrapped in WalletShell exactly as popup.jsx actually mounts it (`classic-add-asset`) --
// AddAssetScreen carries no `.pc-wallet`/stylesheet of its own, so an unwrapped render would test
// nothing real.
// ---------------------------------------------------------------------------------------------
const ADD_ASSET_ACCOUNT = {
  kind: 'G',
  address: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXY',
}

function AddAssetInShell(props) {
  return (
    <WalletShell heading="Add asset" account={ADD_ASSET_ACCOUNT} onBack={() => {}}>
      <AddAssetScreen onAddAsset={() => {}} {...props} />
    </WalletShell>
  )
}

function buildAddAssetStates() {
  const results = []

  {
    const { container, unmount } = render(<AddAssetInShell />)
    results.push(['empty', container.innerHTML])
    unmount()
  }

  {
    const { container, unmount } = render(<AddAssetInShell />)
    fireEvent.change(within(container).getByLabelText(/asset code/i), {
      target: { value: 'BAD CODE' },
    })
    fireEvent.change(within(container).getByLabelText(/issuer/i), {
      target: { value: KNOWN_ASSETS[0].issuer },
    })
    results.push(['invalid-code', container.innerHTML])
    unmount()
  }

  {
    const { container, unmount } = render(<AddAssetInShell busy error="" />)
    results.push(['busy', container.innerHTML])
    unmount()
  }

  {
    const { container, unmount } = render(
      <AddAssetInShell error="Could not reach the network. Try again." />
    )
    results.push(['server-error', container.innerHTML])
    unmount()
  }

  if (KNOWN_ASSETS.length > 0) {
    const { container, unmount } = render(<AddAssetInShell />)
    const chipName = KNOWN_ASSETS[0].label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    fireEvent.click(within(container).getByRole('button', { name: new RegExp(chipName) }))
    results.push(['quick-fill', container.innerHTML])
    unmount()
  }

  return results
}

it('fits every Add asset state in a 320px wallet', async () => {
  await sweep320(withPopupStyles(buildAddAssetStates()), { logPrefix: 'AddAssetScreen' })
}, 60000)

it('keeps the issuer in monospace, friendly copy in body text and the form still', async () => {
  await checkWalletStyles(withPopupStyles(buildAddAssetStates()), {
    async inspect(page, label) {
      const issuerFont = await page.evaluate(
        () => getComputedStyle(document.querySelector('#add-asset-issuer')).fontFamily
      )
      expect(issuerFont, label).toMatch(/jetbrains mono/i)
    },
  })
}, 60000)
