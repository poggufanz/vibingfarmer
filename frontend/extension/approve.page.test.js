// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Account, Operation, TransactionBuilder } from '@stellar/stellar-sdk'

const mocks = vi.hoisted(() => ({
  makeKit: vi.fn(),
  connectPasskeyWallet: vi.fn(),
  signTransactionForContract: vi.fn(),
  signAuthEntryString: vi.fn(),
  unlockWallet: vi.fn(),
  withSecret: vi.fn(),
  isUnlocked: vi.fn(),
  rpcServer: vi.fn(),
  resolveActiveAccount: vi.fn(),
  sessionGet: vi.fn(),
  sendMessage: vi.fn(),
}))

vi.mock('../src/wallet/account.js', () => ({
  makeKit: mocks.makeKit,
  connectPasskeyWallet: mocks.connectPasskeyWallet,
}))
vi.mock('../src/wallet/signGeneric.js', () => ({
  signTransactionForContract: mocks.signTransactionForContract,
  signAuthEntryString: mocks.signAuthEntryString,
}))
vi.mock('../src/wallet/classicAccount.js', () => ({
  unlockWallet: mocks.unlockWallet,
  withSecret: mocks.withSecret,
}))
vi.mock('../src/wallet/session.js', () => ({ isUnlocked: mocks.isUnlocked }))
vi.mock('../src/stellar/client.js', () => ({ rpcServer: mocks.rpcServer }))
vi.mock('../src/wallet/activeAccount.js', () => ({
  resolveActiveAccount: mocks.resolveActiveAccount,
}))

import { NETWORK_PASSPHRASE } from '../src/stellar/config.js'

const ADDRESS = 'GCIOUP4UJAAFDBJNP5DY5CFJHBLEKGLHZ5E2AYRIIQ5VOZFVSTPRYHNS'
const ACCOUNT = {
  id: `stellar-testnet:${ADDRESS}`,
  address: ADDRESS,
  kind: 'G',
  signer: 'classic-ed25519',
}

function unsignedTxXdr(source = ADDRESS) {
  return new TransactionBuilder(new Account(source, '1'), {
    fee: '100',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: '2' }))
    .setTimeout(30)
    .build()
    .toXDR()
}

function snapshot(overrides = {}) {
  return {
    version: 1,
    rid: 'rid-1',
    method: 'signTransaction',
    params: { xdr: unsignedTxXdr() },
    requester: { origin: 'https://site.example', tabId: 1, frameId: null, documentId: null },
    account: ACCOUNT,
    createdAt: Date.now(),
    expiresAt: Date.now() + 5 * 60 * 1000,
    ...overrides,
  }
}

async function loadApprovePage() {
  await import('./approve.js')
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  document.body.innerHTML = `
    <main id="approval-main"><p id="status">Loading request…</p></main>
    <button id="reject">Reject</button>
    <button id="approve">Confirm</button>
  `
  window.history.replaceState({}, '', '/approve.html?rid=rid-1')
  vi.spyOn(window, 'close').mockImplementation(() => {})
  vi.stubGlobal('chrome', {
    storage: {
      session: { get: mocks.sessionGet },
      local: {},
    },
    runtime: { sendMessage: mocks.sendMessage },
    tabs: { create: vi.fn() },
  })
  mocks.sessionGet.mockResolvedValue({ 'vf_req_rid-1': snapshot() })
  mocks.resolveActiveAccount.mockResolvedValue({ status: 'ready', account: ACCOUNT })
  mocks.isUnlocked.mockResolvedValue(true)
  mocks.unlockWallet.mockResolvedValue(undefined)
  mocks.sendMessage.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('approve page initialization resilience', () => {
  it('wires Reject before loading the snapshot so a load error still lets the user reject', async () => {
    mocks.sessionGet.mockRejectedValueOnce(new Error('storage unavailable'))
    await loadApprovePage()
    await vi.waitFor(() => {
      expect(document.getElementById('reject').onclick).toBeTypeOf('function')
    })
    document.getElementById('reject').click()
    expect(mocks.sendMessage).toHaveBeenCalledWith({
      type: 'CEREMONY_RESULT',
      rid: 'rid-1',
      ok: false,
      code: -4,
      error: 'User rejected the request',
    })
    expect(window.close).toHaveBeenCalled()
  })

  it('re-renders the password prompt when a classic wallet locks before Confirm', async () => {
    await loadApprovePage()
    await vi.waitFor(() => {
      expect(document.getElementById('approve').onclick).toBeTypeOf('function')
    })
    expect(document.getElementById('pw')).toBeNull()

    mocks.isUnlocked.mockResolvedValue(false)
    document.getElementById('approve').click()
    await vi.waitFor(() => {
      expect(document.getElementById('pw')).toBeTruthy()
    })
    expect(mocks.unlockWallet).not.toHaveBeenCalled()
    expect(document.getElementById('status').textContent).not.toMatch(/Wrong password/i)

    const pw = document.getElementById('pw')
    pw.value = 'correct horse'
    mocks.unlockWallet.mockRejectedValueOnce(new Error('bad password'))
    document.getElementById('approve').click()
    await vi.waitFor(() => {
      expect(mocks.unlockWallet).toHaveBeenCalledWith(ADDRESS, 'correct horse')
    })
  })
})
