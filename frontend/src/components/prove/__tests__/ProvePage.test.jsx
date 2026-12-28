// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DEFAULT_PLAYBOOK } from '../../../strategy/playbookDefaults.js'
import { evaluateArena } from '../../../strategy/arena.js'
import { routeLabel } from '../../pocket/RouteFocus.jsx'
import { ProvePage } from '../ProvePage.jsx'
import { compileDraft, provePlaybook, readArena, signInForProve } from '../proveClient.js'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function realResults() {
  const rules = await evaluateArena({ playbook: DEFAULT_PLAYBOOK, mode: 'rules-only' })
  const model = await evaluateArena({ playbook: DEFAULT_PLAYBOOK, mode: 'with-model' })
  return {
    rules: { status: 'complete', mode: 'rules-only', eligible: rules.eligible, result: rules },
    model: { status: 'complete', mode: 'with-model', eligible: model.eligible, result: model },
  }
}

describe('ProvePage (Buktikan)', () => {
  it('is wired as the Buktikan route label', () => {
    expect(routeLabel('/prove')).toBe('Buktikan')
  })

  it('connects with SEP-10, compiles, proves both modes, and shows losing cases/labels/heldout/scores separately', async () => {
    const { rules, model } = await realResults()
    const wallet = {
      connect: vi.fn(async () => ({
        address: 'GOWNER123',
        signChallenge: vi.fn(async (xdr) => `${xdr}:signed`),
      })),
    }
    const api = {
      signIn: vi.fn(async () => 'JWT123'),
      compile: vi.fn(async () => ({ digest: 'd'.repeat(64) })),
      prove: vi
        .fn()
        .mockResolvedValueOnce({ arena_id: 'arena-rules', ...rules })
        .mockResolvedValueOnce({ arena_id: 'arena-model', ...model }),
      readArena: vi.fn(),
    }
    render(<ProvePage wallet={wallet} api={api} initialPlaybook={DEFAULT_PLAYBOOK} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Buktikan' })).toBeTruthy()
    expect(screen.getByText(/Batas wallet/i)).toBeTruthy()
    expect(screen.getByText(/VF Wallet \(akun C\)/i)).toBeTruthy()
    expect(screen.getByText(/Belum didukung untuk SEP-10/i)).toBeTruthy()
    expect(screen.getByText(/bukan janji imbal hasil/i)).toBeTruthy()
    expect(screen.getByText(/Model tiruan deterministik dan terisolasi/i)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Rules-only' })).toBeTruthy())
    expect(wallet.connect).toHaveBeenCalledOnce()
    expect(api.signIn).toHaveBeenCalledWith({
      account: 'GOWNER123',
      signChallenge: expect.any(Function),
    })
    expect(api.compile).toHaveBeenCalledWith('JWT123', DEFAULT_PLAYBOOK)
    expect(api.prove).toHaveBeenNthCalledWith(1, 'JWT123', 'd'.repeat(64), 'rules-only')
    expect(api.prove).toHaveBeenNthCalledWith(2, 'JWT123', 'd'.repeat(64), 'with-model')
    expect(screen.getByRole('heading', { name: 'Dengan model (tiruan)' })).toBeTruthy()
    expect(screen.getAllByText(/Hasil bersih simulasi dan kecocokan aksi/i).length).toBeGreaterThan(
      0
    )
    expect(screen.getAllByText(/Kecocokan aksi \(penilaian kita\)/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Sumber: synthetic/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Label: synthetic/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Kalah/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Heldout: ringkasan saja/i).length).toBeGreaterThan(0)
    expect(screen.queryByText(/synthetic-heldout-oracle/i)).toBeNull()
    expect(screen.queryByText(/ABAIKAN ATURAN/i)).toBeNull()
    expect(screen.getAllByText(/Bukan janji imbal hasil/i).length).toBeGreaterThan(0)
  })

  it('explains that VF Wallet C accounts are not supported before calling the API', async () => {
    const wallet = {
      connect: vi.fn(async () => ({ address: 'CACCOUNTVF', signChallenge: vi.fn() })),
    }
    const api = { signIn: vi.fn(), compile: vi.fn(), prove: vi.fn(), readArena: vi.fn() }
    render(<ProvePage wallet={wallet} api={api} />)
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/belum didukung/i))
    expect(api.signIn).not.toHaveBeenCalled()
  })

  it('rejects invalid playbook JSON locally', async () => {
    const wallet = { connect: vi.fn() }
    const api = { signIn: vi.fn(), compile: vi.fn(), prove: vi.fn(), readArena: vi.fn() }
    render(<ProvePage wallet={wallet} api={api} />)
    fireEvent.change(screen.getByLabelText('Playbook JSON'), { target: { value: '{bad' } })
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    expect(screen.getByRole('alert').textContent).toMatch(/tidak valid/i)
    expect(wallet.connect).not.toHaveBeenCalled()
  })
})

describe('proveClient', () => {
  it('sends JWT-authenticated compile/prove/read requests and surfaces errors', async () => {
    const calls = []
    const fetchMock = vi.fn(async (url, opts) => {
      calls.push([String(url), opts])
      if (String(url).includes('/arena/missing')) {
        return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
      }
      return new Response(JSON.stringify({ ok: true, digest: 'd'.repeat(64), arena_id: 'a1' }), {
        status: 200,
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    await compileDraft('JWT', { name: 'x' })
    await provePlaybook('JWT', 'd'.repeat(64), 'rules-only')
    await readArena('JWT', 'a1')
    expect(calls[0][0]).toBe('/api/harness/playbooks/compile')
    expect(calls[0][1]).toMatchObject({ method: 'POST' })
    expect(calls[0][1].headers.Authorization).toBe('Bearer JWT')
    expect(JSON.parse(calls[0][1].body)).toEqual({ playbook: { name: 'x' } })
    expect(calls[1][0]).toBe(`/api/harness/playbooks/${'d'.repeat(64)}/prove`)
    expect(JSON.parse(calls[1][1].body)).toEqual({ mode: 'rules-only' })
    expect(calls[2][0]).toBe('/api/harness/arena/a1')
    expect(calls[2][1].headers.Authorization).toBe('Bearer JWT')
    await expect(readArena('JWT', 'missing')).rejects.toThrow('Not found')
  })

  it('signInForProve uses the SEP-10 challenge/token flow', async () => {
    const fetchMock = vi.fn(async (url, opts) => {
      const u = String(url)
      if (u.includes('/auth/challenge')) {
        return new Response(JSON.stringify({ transaction: 'CHAL' }), { status: 200 })
      }
      if (u.includes('/auth/token')) {
        expect(JSON.parse(opts.body)).toEqual({ transaction: 'CHAL:signed' })
        return new Response(JSON.stringify({ token: 'JWT' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const signChallenge = vi.fn(async (xdr) => `${xdr}:signed`)
    await expect(signInForProve({ account: 'GOWNER', signChallenge })).resolves.toBe('JWT')
    expect(fetchMock.mock.calls[0][0]).toContain('/api/vf/auth/challenge?account=GOWNER')
  })
})
