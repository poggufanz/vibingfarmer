import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { partialWithdraw } from '../partialWithdraw.js'
import { applyPartialWithdrawalOutcome, recordDepositLedger } from '../../store/positionsStore.js'

const PPS_SCALE = 10_000_000n
const SECRET = 'SANNPHPONDNLIZ7DWOSNPUSVWJF7ILLMVQWGURVNYXHI6J6QFGXLNSQM'
const OWNER = 'GOWNER'
const AGENT = 'CAGENT'

const rpcHarness = vi.hoisted(() => ({ rpcServer: vi.fn() }))

vi.mock('../client.js', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, rpcServer: (...args) => rpcHarness.rpcServer(...args) }
})

const ownerBoundary = () => {
  const activeAccount = Object.freeze({
    version: 1,
    kind: 'G',
    address: OWNER,
    networkPassphrase: 'Test SDF Network ; September 2015',
    connectorId: 'freighter',
    epoch: 1,
  })
  return { activeAccount, getCurrentActiveAccount: () => activeAccount }
}

function baseDeps() {
  return {
    getRelayerAddress: async () => 'GRELAYER',
    readVaultShares: async () => 100_000_000n,
    readPricePerShare: async () => PPS_SCALE,
    readTokenBalance: async () => 20_000_000n,
    loadExitKey: () => ({ publicKey: 'GPUB', secret: SECRET }),
    buildAgentAuthedInvoke: async ({ method }) => ({ xdr: `XDR:${method}` }),
    submitViaRelay: async ({ xdr }) => ({ hash: `H:${xdr}`, status: 'SUCCESS' }),
    waitForTx: async () => ({ status: 'SUCCESS' }),
  }
}

async function withdraw(deps) {
  return partialWithdraw({
    owner: OWNER,
    agentAddress: AGENT,
    amountUnits: 20_000_000n,
    ...ownerBoundary(),
    deps,
  })
}

describe('partialWithdraw rpcServer construction failures after submission', () => {
  let store
  let prevLocalStorage
  beforeEach(() => {
    store = new Map()
    prevLocalStorage = globalThis.localStorage
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => void store.set(k, String(v)),
      removeItem: (k) => void store.delete(k),
    }
    rpcHarness.rpcServer.mockReset()
    recordDepositLedger(OWNER, {
      agent: AGENT,
      shares: '1000000000',
      assetsIn: '1000000000',
      ppsAtDeposit: String(PPS_SCALE),
      txHash: 'HDEPOSIT',
    })
  })
  afterEach(() => {
    globalThis.localStorage = prevLocalStorage
  })

  test.each([
    ['JSON-RPC numeric', -32603],
    ['network string', 'ECONNRESET'],
  ])(
    'redeem accepted (duplicate) + rpcServer rejection %s is unknown and marks principalUnavailable',
    async (_label, code) => {
      const deps = baseDeps()
      deps.submitViaRelay = async () => ({ hash: 'HREDEEM', status: 'duplicate' })
      const cause = Object.assign(new Error('sensitive rpc init SECRET-CANARY'), { code })
      rpcHarness.rpcServer.mockRejectedValueOnce(cause)
      const error = await withdraw(deps).catch((e) => e)
      expect(error).toMatchObject({
        code: 'VF_SUBMISSION_UNKNOWN',
        submission: 'unknown',
        stage: 'redeem',
      })
      expect(error.cause).toBe(cause)
      expect(error.message).not.toContain('SECRET-CANARY')
      const ledger = applyPartialWithdrawalOutcome(OWNER, { agent: AGENT, error })
      expect(ledger[0].principalUnavailable).toBe(true)
    }
  )

  test.each([
    ['JSON-RPC numeric', -32603],
    ['network string', 'ECONNRESET'],
  ])(
    'transfer accepted + rpcServer rejection %s is unknown with redeem evidence and reduces once',
    async (_label, code) => {
      const deps = baseDeps()
      deps.submitViaRelay = async ({ xdr }) => {
        if (xdr === 'XDR:redeem') return { hash: 'HREDEEM', status: 'SUCCESS' }
        return { hash: 'HTRANSFER', status: 'duplicate' }
      }
      const cause = Object.assign(new Error('sensitive rpc init SECRET-CANARY'), { code })
      rpcHarness.rpcServer.mockRejectedValueOnce(cause)
      const error = await withdraw(deps).catch((e) => e)
      expect(error).toMatchObject({
        code: 'VF_SUBMISSION_UNKNOWN',
        submission: 'unknown',
        stage: 'transfer',
      })
      expect(error.cause).toBe(cause)
      expect(error.message).not.toContain('SECRET-CANARY')
      expect(error.sharesBefore).toBe(100_000_000n)
      expect(error.redeemedShares).toBe(20_000_000n)
      expect(error.redeemHash).toBe('HREDEEM')
      const ledger = applyPartialWithdrawalOutcome(OWNER, { agent: AGENT, error })
      expect(ledger[0].assetsIn).toBe('800000000')
      expect(applyPartialWithdrawalOutcome(OWNER, { agent: AGENT, error })[0].assetsIn).toBe(
        '800000000'
      )
    }
  )
})
