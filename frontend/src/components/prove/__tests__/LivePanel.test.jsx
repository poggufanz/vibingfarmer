// @vitest-environment jsdom
import { afterEach, it, expect, vi } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { LivePanel } from '../LivePanel.jsx'
import { defaultProveApi } from '../proveClient.js'
import { DEFAULT_PLAYBOOK } from '../../../strategy/playbookDefaults.js'
afterEach(() => {
  cleanup()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})
const active = {
  owner: 'Gtest',
  permission_id: 'b'.repeat(64),
  agent_address: 'Cagent',
  status: 'active',
  mode: 'rules-only',
  mandate_ceiling_units: '100000',
  initial_per_execution_max_units: '10000',
  runs: [],
}
const digest = 'a'.repeat(64)
const hash = 'c'.repeat(64)
const proof = {
  permission_id: active.permission_id,
  tx_hash: hash,
  swept_amount_units: '9007199254740993',
}
const config = { pinsVerified: true, router: 'r', guard: 'g' }
const allowed = {
  allowed: true,
  owner: active.owner,
  permission_id: active.permission_id,
  playbook_digest: digest,
  mode: active.mode,
}
it('requires an explicit minimum and one grant signature, then syncs owner controls', async () => {
  const grant = {
    ...active,
    authority: {
      level: 1,
      remaining_in_level: '100',
      remaining_in_mandate: '200',
      next_enter_ts: 1,
    },
    runs: [
      {
        run_id: 'run',
        status: 'UNKNOWN',
        decision_digest: digest,
        tx_hash: 'tx',
        events: [{ step: 0, status: 'SUBMITTED' }],
      },
    ],
  }
  const api = {
    listGrants: vi.fn(async () => ({ grants: [grant] })).mockResolvedValueOnce({ grants: [] }),
    issueSigners: vi.fn(async () => ({ signer_set_id: 'keys' })),
    registerGrant: vi.fn(),
    checkPlaybook: vi.fn(async () => allowed),
    syncAction: vi.fn(async () => proof),
  }
  const send = vi.fn(async () => 'c'.repeat(64))
  render(
    <LivePanel
      jwt="token"
      owner="Gtest"
      api={api}
      output={{ compiled: { digest }, playbook: DEFAULT_PLAYBOOK, rules: { eligible: true } }}
      config={config}
      send={send}
    />
  )
  const activate = screen.getByRole('button', { name: 'Activate on testnet' })
  fireEvent.change(screen.getByLabelText('Mandate ceiling'), { target: { value: '100000' } })
  expect(activate.disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('Minimum tranche'), { target: { value: '10' } })
  fireEvent.click(activate)
  await screen.findByText(/Authority level 1/)
  expect(send).toHaveBeenCalledOnce()
  expect(api.registerGrant).toHaveBeenCalledWith(
    'token',
    expect.objectContaining({ signer_set_id: 'keys', grant_tx_hash: 'c'.repeat(64) })
  )
  expect(screen.getByText(/UNKNOWN · Decision/)).toBeTruthy()
  for (const [name, action] of [
    ['Pause', 'pause'],
    ['Unpause', 'unpause'],
    ['Lower level to 0', 'lower'],
    ['Update / Rollback playbook', 'set_playbook'],
    ['Revoke', 'revoke_h'],
    ['Emergency withdraw', 'owner_withdraw'],
  ]) {
    fireEvent.click(screen.getByRole('button', { name }))
    await waitFor(() =>
      expect(api.syncAction).toHaveBeenCalledWith(
        'token',
        active.permission_id,
        expect.objectContaining({ action })
      )
    )
  }
  expect(api.issueSigners).toHaveBeenCalledOnce()
  expect(api.checkPlaybook).toHaveBeenCalledOnce()
})
it('retries only withdrawal verification after a failed sync and a grant refresh', async () => {
  const grant = { ...active }
  const api = {
    listGrants: vi.fn(async () => ({ grants: [grant] })),
    syncAction: vi
      .fn()
      .mockRejectedValueOnce(Error('offline'))
      .mockImplementationOnce(async () => {
        grant.agent_revoked = 1
        grant.router_status = 'active'
        return proof
      }),
  }
  const send = vi.fn(async () => 'c'.repeat(64))
  render(<LivePanel api={api} jwt="test" owner={grant.owner} send={send} />)
  fireEvent.click((await screen.findAllByText('Emergency withdraw')).at(-1))
  await screen.findByText('Retry withdrawal sync')
  fireEvent.click(screen.getAllByText('Refresh grants').at(-1))
  fireEvent.click(await screen.findByText('Retry withdrawal sync'))
  await screen.findByText(/Agent revoked/)
  expect(send).toHaveBeenCalledOnce()
  expect(api.syncAction.mock.calls[0]).toEqual(api.syncAction.mock.calls[1])
})

function rotationProps(grant = active) {
  return {
    jwt: 'owner-jwt',
    owner: active.owner,
    config,
    output: { compiled: { digest }, playbook: DEFAULT_PLAYBOOK, rules: { eligible: true } },
    api: {
      listGrants: vi.fn(async () => ({ grants: [grant] })),
      checkPlaybook: defaultProveApi.checkPlaybook,
      issueSigners: vi.fn(),
      syncAction: vi.fn(async () => ({ permission_id: grant.permission_id })),
    },
    send: vi.fn(async () => hash),
  }
}
async function requestRotation() {
  fireEvent.change(screen.getByLabelText('Minimum tranche'), { target: { value: '10' } })
  fireEvent.click(await screen.findByRole('button', { name: 'Update / Rollback playbook' }))
}

it.each([
  ['stale', 409, { reason_code: 'needs_recomparison' }],
  ['not found', 404, {}],
  ['offline', 0, null],
  ['missing verdict', 200, {}],
  ['denied', 200, { ...allowed, allowed: false }],
  ['wrong account', 200, { ...allowed, owner: 'Gother' }],
  ['wrong permission', 200, { ...allowed, permission_id: '9'.repeat(64) }],
  ['wrong mode', 200, { ...allowed, mode: 'with-model' }],
  ['wrong digest', 200, { ...allowed, playbook_digest: 'd'.repeat(64) }],
])('never requests a signature for a playbook check that is %s', async (_, status, data) => {
  const props = rotationProps()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      if (!status) throw new Error('offline')
      return Response.json(data, { status })
    })
  )
  render(<LivePanel {...props} />)
  await requestRotation()
  await screen.findByText(/Could not verify this playbook/)
  expect(fetch).toHaveBeenCalledOnce()
  expect(props.send).not.toHaveBeenCalled()
  expect(props.api.syncAction).not.toHaveBeenCalled()
  expect(props.api.issueSigners).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Emergency withdraw' }).disabled).toBe(false)
})

it.each(['update', 'rollback'])(
  'checks the grant mode and owner before signing a playbook %s',
  async (kind) => {
    const mode = 'with-model'
    const props = rotationProps({ ...active, mode })
    props.output.model = { eligible: kind === 'update' }
    const request = vi.fn(async () => Response.json({ ...allowed, mode }))
    vi.stubGlobal('fetch', request)
    render(<LivePanel {...props} />)
    await requestRotation()
    await screen.findByText('Transaction confirmed.')
    expect(request).toHaveBeenCalledWith(
      `/api/harness/grants/${active.permission_id}/playbook-eligibility?playbook_digest=${digest}&mode=${mode}`,
      expect.objectContaining({ headers: { Authorization: 'Bearer owner-jwt' }, cache: 'no-store' })
    )
    expect(request.mock.invocationCallOrder[0]).toBeLessThan(props.send.mock.invocationCallOrder[0])
    expect(props.send).toHaveBeenCalledOnce()
    expect(props.send).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'set_playbook', digest })
    )
    expect(props.api.issueSigners).not.toHaveBeenCalled()
    expect(props.api.syncAction).toHaveBeenCalledWith(
      props.jwt,
      active.permission_id,
      expect.objectContaining({
        action: 'set_playbook',
        mode,
        playbook_digest: digest,
        tx_hash: hash,
      })
    )
  }
)

it('does not use a late approval after the candidate changes', async () => {
  const props = rotationProps()
  let resolve
  props.api.checkPlaybook = vi.fn(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  const view = render(<LivePanel {...props} />)
  await requestRotation()
  view.rerender(
    <LivePanel {...props} output={{ ...props.output, compiled: { digest: 'd'.repeat(64) } }} />
  )
  resolve(allowed)
  await screen.findByText(/Could not verify this playbook/)
  expect(props.send).not.toHaveBeenCalled()
})

it('rechecks an ambiguous withdrawal after remount only for the same owner and agent, then retries sync without signing', async () => {
  const pending = { hash, innerHash: 'd'.repeat(64) }
  const send = vi.fn(async ({ onWithdrawalPending }) => {
    onWithdrawalPending(pending)
    throw new Error('RPC offline')
  })
  const recheck = vi.fn().mockResolvedValueOnce('PENDING').mockResolvedValue('SUCCESS')
  const syncAction = vi
    .fn()
    .mockResolvedValueOnce({ ...proof, tx_hash: 'e'.repeat(64) })
    .mockResolvedValueOnce({ ...proof, swept_amount_units: '0' })
    .mockResolvedValueOnce(proof)
  const mount = (grant) =>
    render(
      <LivePanel
        api={{ listGrants: async () => ({ grants: [grant] }), syncAction }}
        jwt="token"
        owner={grant.owner}
        send={send}
        recheck={recheck}
      />
    )
  const view = mount(active)
  fireEvent.click(await screen.findByText('Emergency withdraw'))
  await screen.findByText(/Retry sync without signing again/)
  expect(syncAction).not.toHaveBeenCalled()
  view.unmount()
  for (const other of [
    { owner: 'Gother' },
    { agent_address: 'Canother' },
    { permission_id: 'f'.repeat(64) },
  ]) {
    const otherView = mount({ ...active, ...other })
    expect((await screen.findByText('Emergency withdraw')).disabled).toBe(false)
    otherView.unmount()
  }
  mount(active)
  const retry = async () => {
    fireEvent.click(await screen.findByText('Retry withdrawal sync'))
    await screen.findByText(/Retry sync without signing again/)
    expect(screen.queryByText('Transaction confirmed.')).toBeNull()
  }
  await retry()
  expect(recheck).toHaveBeenCalledWith(pending)
  expect(syncAction).not.toHaveBeenCalled()
  await retry()
  await retry()
  fireEvent.click(screen.getByText('Retry withdrawal sync'))
  await screen.findByText('Transaction confirmed.')
  expect(recheck).toHaveBeenCalledTimes(2)
  expect(syncAction).toHaveBeenCalledTimes(3)
  for (const [jwt, id, request] of syncAction.mock.calls) {
    expect([jwt, id]).toEqual(['token', active.permission_id])
    expect(request).toMatchObject({ action: 'owner_withdraw', tx_hash: hash })
  }
  expect(send).toHaveBeenCalledOnce()
  expect(sessionStorage.length).toBe(0)
})

it('keeps a signed withdrawal envelope when the relay loses its outer hash and resumes without signing again', async () => {
  let walletSignatures = 0
  const send = vi.fn(async ({ onWithdrawalPending, resumeXdr }) => {
    if (!resumeXdr) {
      walletSignatures += 1
      onWithdrawalPending({ hash: null, innerHash: 'd'.repeat(64), xdr: 'signed-owner-envelope' })
    }
    throw Error('relay outcome unknown')
  })
  const mount = () =>
    render(
      <LivePanel
        api={{ listGrants: async () => ({ grants: [active] }), syncAction: vi.fn() }}
        jwt="token"
        owner={active.owner}
        send={send}
      />
    )
  const first = mount()
  fireEvent.click(await screen.findByText('Emergency withdraw'))
  await screen.findByText(/Retry sync without signing again/)
  first.unmount()
  mount()
  fireEvent.click(await screen.findByText('Retry withdrawal sync'))
  await screen.findByText(/Retry sync without signing again/)
  expect(walletSignatures).toBe(1)
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[1][0].resumeXdr).toBe('signed-owner-envelope')
})

it.each(['FAILED', 'MISMATCH'])(
  'keeps emergency withdrawal available after %s without confirming a wrong receipt',
  async (status) => {
    const props = rotationProps({ ...active, status: 'revoked' })
    props.send = vi.fn(async ({ onWithdrawalPending }) => {
      onWithdrawalPending({ hash, innerHash: 'd'.repeat(64) })
      throw new Error('timeout')
    })
    render(<LivePanel {...props} config={{}} output={null} recheck={async () => status} />)
    fireEvent.click(await screen.findByText('Emergency withdraw'))
    await screen.findByText(/Retry sync without signing again/)
    fireEvent.click(screen.getByText('Retry withdrawal sync'))
    expect((await screen.findByText('Emergency withdraw')).disabled).toBe(false)
    expect(props.api.syncAction).not.toHaveBeenCalled()
    expect(props.send).toHaveBeenCalledOnce()
    expect(screen.queryByText('Transaction confirmed.')).toBeNull()
  }
)
