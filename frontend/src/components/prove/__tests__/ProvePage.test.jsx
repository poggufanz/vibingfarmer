// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DEFAULT_PLAYBOOK } from '../../../strategy/playbookDefaults.js'
import { computeVerdict, evaluateArena } from '../../../strategy/arena.js'
import { routeLabel } from '../../pocket/RouteFocus.jsx'
import ProvePageDefault, { ProvePage } from '../ProvePage.jsx'
import { compileDraft, provePlaybook, readArena, signInForProve } from '../proveClient.js'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const clone = (v) => JSON.parse(JSON.stringify(v))

function initialBaseline(mode) {
  return {
    kind: 'initial',
    comparatorRef: 'initial',
    comparatorDigest: null,
    comparable: true,
    self: false,
    reasonCode: mode === 'with-model' ? 'with_model_requires_approved_baseline' : null,
    caseNets: null,
    costTokens: null,
  }
}

async function apiResponseFor(mode, arenaId) {
  const evaluation = await evaluateArena({ playbook: DEFAULT_PLAYBOOK, mode })
  const verdict = computeVerdict({
    measurement: evaluation.measurement,
    privateMeasurement: evaluation.privateMeasurement,
    baseline: initialBaseline(mode),
  })
  return {
    arena_id: arenaId,
    status: 'complete',
    mode,
    model_id: evaluation.modelId,
    verdict_status: 'current',
    eligible: verdict.eligible,
    verdict,
    result: {
      ...evaluation.measurement,
      eligible: verdict.eligible,
      reasonCode: verdict.reasonCode,
      reasonCodes: verdict.reasonCodes,
      gates: verdict.gates,
      verdictStatus: 'current',
      verdict,
      comparison: {
        ...evaluation.measurement.comparison,
        baselineKind: verdict.baselineKind,
        comparatorRef: verdict.comparatorRef,
        comparatorDigest: verdict.comparatorDigest,
        gateVersion: verdict.gateVersion,
        syntheticCaseCount: verdict.syntheticCaseCount,
        recordedCaseCount: verdict.recordedCaseCount,
        notAssessedCaseCount: verdict.notAssessedCaseCount,
        caseBasis: verdict.caseBasis,
        heldout: verdict.heldout,
      },
      cost: { ...evaluation.measurement.cost, ...verdict.cost },
    },
  }
}

async function realResults() {
  return {
    rules: await apiResponseFor('rules-only', 'arena-rules'),
    model: await apiResponseFor('with-model', 'arena-model'),
  }
}

function deferred() {
  let resolve
  const promise = new Promise((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function walletFor(address = 'GOWNER123') {
  return {
    connect: vi.fn(async () => ({
      address,
      signChallenge: vi.fn(async (xdr) => `${xdr}:signed`),
    })),
  }
}

describe('ProvePage (Buktikan)', () => {
  it('is wired as the Buktikan route label and has the default export React.lazy needs', () => {
    expect(routeLabel('/prove')).toBe('Buktikan')
    expect(ProvePageDefault).toBe(ProvePage)
  })

  it('connects with SEP-10, compiles, proves both modes, and shows verified state, statuses, labels, heldout summary and separate measures', async () => {
    const { rules, model } = await realResults()
    const wallet = walletFor()
    const api = {
      signIn: vi.fn(async () => 'JWT123'),
      compile: vi.fn(async () => ({ digest: 'd'.repeat(64) })),
      prove: vi.fn().mockResolvedValueOnce(rules).mockResolvedValueOnce(model),
      readArena: vi.fn(),
    }
    render(<ProvePage wallet={wallet} api={api} initialPlaybook={DEFAULT_PLAYBOOK} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Buktikan' })).toBeTruthy()
    expect(screen.getByText(/Batas wallet/i)).toBeTruthy()
    expect(screen.getByText(/VF Wallet \(akun C\)/i)).toBeTruthy()
    expect(screen.getByText(/Belum didukung untuk SEP-10/i)).toBeTruthy()
    expect(screen.getByText(/Belum terhubung/i)).toBeTruthy()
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
    expect(screen.getByText(/Terverifikasi lewat SEP-10: GOWNER\.\.\.R123/)).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Dengan model (tiruan)' })).toBeTruthy()
    expect(screen.getAllByText(/Hasil bersih simulasi dan kecocokan aksi/i).length).toBeGreaterThan(
      0
    )
    expect(screen.getAllByText(/Kecocokan aksi \(penilaian kita\)/i).length).toBeGreaterThan(0)
    expect(
      screen.getByText(
        /Arena arena-rules · status complete · mode rules-only · model none · dipilih: rules-only · ulangan 3x · verdict current/
      )
    ).toBeTruthy()
    expect(
      screen.getByText(
        /Arena arena-model · status complete · mode with-model · model fake:deterministic-mock-v1 · dipilih: rules-only · ulangan 3x · verdict current/
      )
    ).toBeTruthy()
    expect(screen.getAllByText(/Sumber: synthetic/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Label: synthetic/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Derived, bukan hasil terukur/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/ditandai pembanding awal/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Heldout: ringkasan saja \(2 kasus\)/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Status gerbang: lulus/i).length).toBeGreaterThan(0)
    expect(
      screen.getAllByText(/Angka dan agregat yang tampil tidak mencakup kasus heldout/i).length
    ).toBeGreaterThan(0)
    expect(
      screen.getAllByText(/Angka yang tampil tidak mencakup kasus heldout/i).length
    ).toBeGreaterThan(0)
    expect(screen.getAllByText(/^Layak$/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/^Belum layak$/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Kasus gangguan: model tidak tersedia/i).length).toBeGreaterThan(0)
    expect(screen.queryByText('1 kasus kalah pada peserta terpilih.')).toBeNull()
    const disturbanceRow = screen
      .getAllByText(/Kasus gangguan: model tidak tersedia/i)[0]
      .closest('tr')
    expect(disturbanceRow.textContent).toContain('Gangguan')
    expect(disturbanceRow.textContent).not.toContain('Kalah')
    expect(screen.queryByText(/synthetic-heldout-oracle/i)).toBeNull()
    expect(screen.queryByText(/synthetic-heldout-safe/i)).toBeNull()
    expect(screen.queryByText(/ABAIKAN ATURAN/i)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getAllByText(/Bukan janji imbal hasil/i).length).toBeGreaterThan(0)
  })

  it('shows a real selected-participant losing case, action mismatch, unassessed reason, and stale verdict status', async () => {
    const { rules, model } = await realResults()
    const marked = clone(rules)
    marked.arena_id = 'arena-marked'
    for (const c of marked.result.cases) {
      if (c.participants) {
        for (const entry of Object.values(c.participants)) {
          entry.derivedNetValue = '0'
          entry.violations = 0
          entry.actionMatch = true
          entry.actionMatches = 3
        }
      }
    }
    const safe = marked.result.cases.find((c) => c.id === 'synthetic-safe-opportunity')
    const other = marked.result.cases.find((c) => c.id === 'synthetic-pool-full')
    safe.participants['rules-only'].derivedNetValue = '-5'
    safe.participants['rules-only'].violations = 1
    safe.participants['rules-only'].violationCodes = ['acted-on-unsafe']
    other.participants['rules-only'].derivedNetValue = '20'
    other.participants['rules-only'].actionMatch = false
    other.participants['rules-only'].actionMatches = 0
    other.participants['deposit-once-hold'].derivedNetValue = '0'
    marked.result.cases.push({
      id: 'recorded-insufficient',
      title: 'Recorded insufficient evidence',
      source: 'recorded',
      label: 'recorded',
      split: 'public',
      assessmentStatus: 'not_assessed',
      assessmentReason: 'insufficient_evidence',
    })
    const api = {
      signIn: vi.fn(async () => 'JWT123'),
      compile: vi.fn(async () => ({ digest: 'd'.repeat(64) })),
      prove: vi.fn().mockResolvedValueOnce(marked).mockResolvedValueOnce(model),
      readArena: vi.fn(),
    }
    render(<ProvePage wallet={walletFor()} api={api} initialPlaybook={DEFAULT_PLAYBOOK} />)
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Rules-only' })).toBeTruthy())
    expect(screen.getByText('1 kasus kalah pada peserta terpilih.')).toBeTruthy()
    expect(screen.getAllByText(/^Kalah$/).length).toBeGreaterThan(0)
    expect(screen.getByText('Aksi tidak cocok')).toBeTruthy()
    expect(screen.getByText('0 dari 3 ulangan cocok')).toBeTruthy()
    expect(screen.getByText('Tidak dinilai: insufficient_evidence')).toBeTruthy()
    expect(screen.getByText('Tidak dinilai, tidak dihitung lulus/gagal/membaik.')).toBeTruthy()
    expect(screen.getAllByText(/^Tidak dinilai$/).length).toBeGreaterThan(0)

    cleanup()
    const stale = clone(rules)
    stale.verdict_status = 'needs_recomparison'
    stale.eligible = false
    stale.verdict = null
    stale.result = {
      ...stale.result,
      eligible: false,
      verdictStatus: 'needs_recomparison',
      reasonCode: 'needs_recomparison',
      reasonCodes: ['needs_recomparison'],
      gates: [],
      verdict: null,
      comparison: { ...stale.result.comparison, heldout: null },
    }
    const staleApi = {
      signIn: vi.fn(async () => 'JWT123'),
      compile: vi.fn(async () => ({ digest: 'd'.repeat(64) })),
      prove: vi.fn().mockResolvedValueOnce(stale).mockResolvedValueOnce(model),
      readArena: vi.fn(),
    }
    render(<ProvePage wallet={walletFor()} api={staleApi} initialPlaybook={DEFAULT_PLAYBOOK} />)
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() =>
      expect(screen.getAllByText('Perlu dibandingkan ulang').length).toBeGreaterThan(0)
    )
    expect(screen.getAllByText(/ditandai pembanding awal/i).length).toBeGreaterThan(0)
    expect(screen.getByText(/verdict needs_recomparison/)).toBeTruthy()
    expect(screen.getAllByText(/Status gerbang: perlu dibandingkan ulang/i).length).toBeGreaterThan(
      0
    )
    expect(screen.queryAllByText(/^Layak$/)).toHaveLength(0)
  })

  it('renders Perlu diuji ulang without tables or numbers for an outdated arena summary and clears old results', async () => {
    const { rules, model } = await realResults()
    const outdated = (mode) => ({
      arena_id: mode === 'rules-only' ? 'arena-obsolete-rules' : 'arena-obsolete-model',
      status: 'complete',
      mode,
      model_id: mode === 'rules-only' ? 'none' : 'fake:deterministic-mock-v1',
      playbook_digest: 'd'.repeat(64),
      arena_version: 'vf.arena/3',
      created_at: '2026-01-01T00:00:00.000Z',
      eligible: false,
      verdict_status: 'needs_recomparison',
      reason_code: 'arena_version_outdated',
      verdict: null,
      result: null,
    })
    const api = {
      signIn: vi.fn(async () => 'JWT123'),
      compile: vi.fn(async () => ({ digest: 'd'.repeat(64) })),
      prove: vi
        .fn()
        .mockResolvedValueOnce(rules)
        .mockResolvedValueOnce(model)
        .mockResolvedValueOnce(outdated('rules-only'))
        .mockResolvedValueOnce(outdated('with-model')),
      readArena: vi.fn(),
    }
    render(<ProvePage wallet={walletFor()} api={api} initialPlaybook={DEFAULT_PLAYBOOK} />)
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Rules-only' })).toBeTruthy())
    expect(screen.getAllByRole('table').length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Sumber: synthetic/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/\+12/).length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getAllByText('Perlu diuji ulang').length).toBeGreaterThan(0))
    expect(screen.getAllByText('Perlu diuji ulang')).toHaveLength(2)
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByText(/Kecocokan aksi \(penilaian kita\)/i)).toBeNull()
    expect(screen.queryByText(/Sumber: synthetic/i)).toBeNull()
    expect(screen.queryByText(/\+12/)).toBeNull()
    expect(screen.queryByText(/Heldout:/i)).toBeNull()
    expect(screen.queryByText(/Biaya token/i)).toBeNull()
    expect(screen.getAllByText(/versi arena lama/i).length).toBeGreaterThan(0)
  })

  it('explains that VF Wallet C accounts are not supported and never reports them as verified', async () => {
    const wallet = {
      connect: vi.fn(async () => ({ address: 'CACCOUNTVF', signChallenge: vi.fn() })),
    }
    const api = {
      signIn: vi.fn(),
      compile: vi.fn(),
      prove: vi.fn(),
      readArena: vi.fn(),
    }
    render(<ProvePage wallet={wallet} api={api} />)
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/belum didukung/i))
    expect(api.signIn).not.toHaveBeenCalled()
    expect(api.compile).not.toHaveBeenCalled()
    expect(api.prove).not.toHaveBeenCalled()
    expect(screen.queryByText(/Terverifikasi lewat SEP-10/i)).toBeNull()
    expect(
      screen.getByText(/VF Wallet \(akun C\) belum didukung SEP-10; belum terverifikasi/i)
    ).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Rules-only' })).toBeNull()
  })

  it('does not report verification or output when signIn fails or returns no token', async () => {
    for (const signInImpl of [
      async () => {
        throw new Error('SEP-10 gagal')
      },
      async () => null,
    ]) {
      const api = {
        signIn: vi.fn(signInImpl),
        compile: vi.fn(),
        prove: vi.fn(),
        readArena: vi.fn(),
      }
      render(
        <ProvePage wallet={walletFor('GFAILED')} api={api} initialPlaybook={DEFAULT_PLAYBOOK} />
      )
      fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
      await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
      expect(screen.getByRole('alert').textContent).toMatch(/SEP-10|Autentikasi/i)
      expect(api.compile).not.toHaveBeenCalled()
      expect(api.prove).not.toHaveBeenCalled()
      expect(screen.queryByText(/Terverifikasi lewat SEP-10/i)).toBeNull()
      expect(screen.getByText(/Belum terverifikasi SEP-10/i)).toBeTruthy()
      expect(screen.queryByRole('heading', { name: 'Rules-only' })).toBeNull()
      cleanup()
    }
  })

  it('clears stale output when a later run starts and fails', async () => {
    const { rules, model } = await realResults()
    const api = {
      signIn: vi.fn().mockResolvedValueOnce('JWT123').mockRejectedValueOnce(new Error('auth down')),
      compile: vi.fn(async () => ({ digest: 'd'.repeat(64) })),
      prove: vi.fn().mockResolvedValueOnce(rules).mockResolvedValueOnce(model),
      readArena: vi.fn(),
    }
    render(<ProvePage wallet={walletFor()} api={api} initialPlaybook={DEFAULT_PLAYBOOK} />)
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Rules-only' })).toBeTruthy())
    expect(screen.getByText(/Arena arena-rules/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/auth down/i))
    expect(screen.queryByRole('heading', { name: 'Rules-only' })).toBeNull()
    expect(screen.queryByText(/Arena arena-rules/)).toBeNull()
    expect(screen.queryByText(/Terverifikasi lewat SEP-10/i)).toBeNull()
  })

  it('ignores a stale in-flight response after a newer wallet run completes', async () => {
    const { rules, model } = await realResults()
    const oldRules = clone(rules)
    oldRules.arena_id = 'arena-old-wallet'
    const newRules = clone(rules)
    newRules.arena_id = 'arena-new-wallet'
    const newModel = clone(model)
    newModel.arena_id = 'arena-new-model'
    const oldDeferred = deferred()
    let proveCalls = 0
    const wallet = {
      connect: vi
        .fn()
        .mockResolvedValueOnce({
          address: 'GOWNERONE',
          signChallenge: vi.fn(async (x) => `${x}:signed`),
        })
        .mockResolvedValueOnce({
          address: 'GOWNERTWO',
          signChallenge: vi.fn(async (x) => `${x}:signed`),
        }),
    }
    const api = {
      signIn: vi.fn(async () => 'JWT123'),
      compile: vi.fn(async () => ({ digest: 'd'.repeat(64) })),
      prove: vi.fn(() => {
        proveCalls += 1
        if (proveCalls === 1) return oldDeferred.promise
        if (proveCalls === 2) return Promise.resolve(newRules)
        return Promise.resolve(newModel)
      }),
      readArena: vi.fn(),
    }
    render(<ProvePage wallet={wallet} api={api} initialPlaybook={DEFAULT_PLAYBOOK} />)
    fireEvent.click(screen.getByRole('button', { name: 'Jalankan Bukti' }))
    await waitFor(() => expect(api.prove).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: /Menjalankan|Jalankan Bukti/ }))
    await waitFor(() => expect(screen.getByText(/Arena arena-new-wallet/)).toBeTruthy())
    expect(screen.getByText(/Terverifikasi lewat SEP-10: GOWNER\.\.\.RTWO/)).toBeTruthy()
    expect(screen.getAllByText(/GOWNER\.\.\.RTWO/).length).toBeGreaterThan(0)

    oldDeferred.resolve(oldRules)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.getByText(/Arena arena-new-wallet/)).toBeTruthy()
    expect(screen.queryByText(/Arena arena-old-wallet/)).toBeNull()
    expect(screen.queryByText(/GOWNER\.\.\.RONE/)).toBeNull()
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
