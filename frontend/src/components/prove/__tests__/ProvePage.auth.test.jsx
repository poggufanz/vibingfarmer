// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DEFAULT_PLAYBOOK } from '../../../strategy/playbookDefaults.js'

const walletKit = vi.hoisted(() => ({
  getUserAddress: vi.fn(),
  connectWallet: vi.fn(),
  signTxXdr: vi.fn(),
}))

vi.mock('../../../stellar/walletKit.js', () => walletKit)

import { ProvePage } from '../ProvePage.jsx'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function apiOk() {
  return {
    signIn: vi.fn(async () => 'JWT123'),
    compile: vi.fn(async () => ({ digest: 'd'.repeat(64) })),
    prove: vi
      .fn()
      .mockResolvedValueOnce({
        arena_id: 'arena-rules',
        status: 'complete',
        mode: 'rules-only',
        model_id: 'none',
        verdict_status: 'current',
        eligible: true,
        result: {
          mode: 'rules-only',
          modelId: 'none',
          chosen: 'rules-only',
          repetitions: 3,
          cost: { rulesOnlyTokens: 0, withModelTokens: 0 },
          participants: {},
          comparison: { baselineKind: 'initial', heldout: { notWorse: true } },
          cases: [],
          heldoutSummary: { label: 'heldout', count: 0 },
          gates: [],
          verdictStatus: 'current',
          verdict: { heldout: { count: 0, notWorse: true }, baselineKind: 'initial' },
        },
      })
      .mockResolvedValueOnce({
        arena_id: 'arena-model',
        status: 'complete',
        mode: 'with-model',
        model_id: 'fake:deterministic-mock-v1',
        verdict_status: 'current',
        eligible: false,
        result: {
          mode: 'with-model',
          modelId: 'fake:deterministic-mock-v1',
          chosen: 'rules-only',
          repetitions: 3,
          cost: { rulesOnlyTokens: 0, withModelTokens: 42 },
          participants: {},
          comparison: { baselineKind: 'initial', heldout: { notWorse: true } },
          cases: [],
          heldoutSummary: { label: 'heldout', count: 0 },
          gates: [],
          verdictStatus: 'current',
          verdict: { heldout: { count: 0, notWorse: true }, baselineKind: 'initial' },
        },
      }),
    readArena: vi.fn(),
  }
}

describe('ProvePage real walletSign boundary and busy handling', () => {
  it('handles C rejection thrown by walletSign without keeping old G account/output or marking verified', async () => {
    const api = apiOk()
    walletKit.getUserAddress.mockResolvedValueOnce('GOWNER123')
    render(<ProvePage api={api} initialPlaybook={DEFAULT_PLAYBOOK} />)
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Rules-only' })).toBeTruthy())
    expect(screen.getByText(/Terverifikasi lewat SEP-10: GOWNER\.\.\.R123/)).toBeTruthy()

    walletKit.getUserAddress.mockResolvedValueOnce('CACCOUNTVF')
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/akun C/i))
    expect(screen.getByRole('alert').textContent).toMatch(/belum didukung/i)
    expect(screen.queryByRole('heading', { name: 'Rules-only' })).toBeNull()
    expect(screen.queryByText(/Terverifikasi lewat SEP-10/i)).toBeNull()
    expect(screen.queryByText(/GOWNER/)).toBeNull()
    expect(
      screen.getByText(/VF Wallet \(akun C\) belum didukung SEP-10; belum terverifikasi/i)
    ).toBeTruthy()
    expect(api.signIn).toHaveBeenCalledTimes(1)
  })

  it('clears old G account/output when wallet connection later fails generically', async () => {
    const api = apiOk()
    walletKit.getUserAddress.mockResolvedValueOnce('GOWNER123')
    render(<ProvePage api={api} initialPlaybook={DEFAULT_PLAYBOOK} />)
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Rules-only' })).toBeTruthy())

    walletKit.getUserAddress.mockRejectedValueOnce(new Error('no active wallet'))
    walletKit.connectWallet.mockRejectedValueOnce(new Error('User rejected wallet'))
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/User rejected/))
    expect(screen.queryByText(/GOWNER/)).toBeNull()
    expect(screen.queryByText(/Terverifikasi lewat SEP-10/i)).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Rules-only' })).toBeNull()
    expect(screen.getByText(/Belum terhubung/i)).toBeTruthy()
  })

  it('direct initial C account is rejected by real walletSign before signIn', async () => {
    const api = apiOk()
    walletKit.getUserAddress.mockResolvedValueOnce('CACCOUNTVF')
    render(<ProvePage api={api} initialPlaybook={DEFAULT_PLAYBOOK} />)
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/belum didukung/i))
    expect(api.signIn).not.toHaveBeenCalled()
    expect(screen.queryByText(/Terverifikasi lewat SEP-10/i)).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Rules-only' })).toBeNull()
    expect(
      screen.getByText(/VF Wallet \(akun C\) belum didukung SEP-10; belum terverifikasi/i)
    ).toBeTruthy()
  })

  it('does not remain busy when invalid JSON supersedes an in-flight run', async () => {
    let resolveConnect
    const wallet = {
      connect: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveConnect = resolve
          })
      ),
    }
    const api = { signIn: vi.fn(), compile: vi.fn(), prove: vi.fn(), readArena: vi.fn() }
    const { container } = render(
      <ProvePage wallet={wallet} api={api} initialPlaybook={DEFAULT_PLAYBOOK} />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('button').textContent).toBe('Menjalankan...'))
    fireEvent.change(screen.getByLabelText('Playbook JSON'), { target: { value: '{bad' } })
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/tidak valid/i))
    expect(container.querySelector('button.pc-button--primary').textContent).toBe('Jalankan Bukti')
    resolveConnect({ address: 'GOWNER123', signChallenge: vi.fn() })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(container.querySelector('button.pc-button--primary').textContent).toBe('Jalankan Bukti')
    expect(api.signIn).not.toHaveBeenCalled()
  })
})
