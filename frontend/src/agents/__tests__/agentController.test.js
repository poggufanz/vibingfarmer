import { describe, it, expect, vi, beforeEach } from 'vitest'

// The exit router is deployed, so the ONE-signature sweep is the default. Flipping this to '' is
// the production rollback lever (unset VITE_SOROBAN_EXIT_ROUTER_ADDRESS), so both paths are
// exercised here. Everything else in config.js stays real — the module graph depends on it.
let exitRouter = 'CDGDIPHBN3MSNURDX33IZBXXQTJPT7THAXSMVBAIOIXLOA6OF32IRS2J'
vi.mock('../../stellar/config.js', async (importOriginal) => ({
  ...(await importOriginal()),
  get SOROBAN_EXIT_ROUTER_ADDRESS() {
    return exitRouter
  },
}))
vi.mock('../../stellar/exit.js', () => ({
  ownerWithdraw: vi.fn(async () => ({ hash: 'h1', status: 'SUCCESS' })),
  sweepAgents: vi.fn(async () => ({ swept: [], txHashes: [], errors: [] })),
}))
vi.mock('../transactionStore.js', () => ({ saveTransaction: vi.fn() }))

import { ownerWithdraw, sweepAgents } from '../../stellar/exit.js'
import {
  withdrawFromVault as productionWithdrawFromVault,
  withdrawAllFromVault as productionWithdrawAllFromVault,
} from '../agentController.js'

const USER = 'GCIOUP4UJAAFDBJNP5DY5CFJHBLEKGLHZ5E2AYRIIQ5VOZFVSTPRYHNS'
const AGENT = 'CDWHNHIHYQ7YSJXFSNVKRJRAJNBS6XXQBGKB5UUFQAEXKFVHMOFKM77A'
const VAULT = 'CDWHNHIHYQ7YSJXFSNVKRJRAJNBS6XXQBGKB5UUFQAEXKFVHMOFKM77A'
const AGENTS = ['CA_ONE', 'CA_TWO', 'CA_THREE']
const ACTIVE = Object.freeze({
  version: 1,
  kind: 'G',
  address: USER,
  networkPassphrase: 'Test SDF Network ; September 2015',
  connectorId: 'freighter',
  epoch: 9,
})
const ownerAuth = () => ({ activeAccount: ACTIVE, getCurrentActiveAccount: () => ACTIVE })
const withdrawFromVault = (vault, amount, user, agent, auth = ownerAuth()) =>
  productionWithdrawFromVault(vault, amount, user, agent, auth)
const withdrawAllFromVault = (vault, user, agents, progress, auth = ownerAuth()) =>
  productionWithdrawAllFromVault(vault, user, agents, progress, auth)

beforeEach(() => {
  exitRouter = 'CDGDIPHBN3MSNURDX33IZBXXQTJPT7THAXSMVBAIOIXLOA6OF32IRS2J'
  ownerWithdraw.mockClear()
  ownerWithdraw.mockResolvedValue({ hash: 'h1', status: 'SUCCESS' })
  sweepAgents.mockClear()
  sweepAgents.mockResolvedValue({ swept: [], txHashes: [], errors: [] })
})

describe('background agent worker routing', () => {
  it('emits a risk_fact event for a worker RISK_FACT message', async () => {
    const instances = []
    class FakeWorker {
      constructor() {
        this.onmessage = null
        instances.push(this)
      }
      postMessage() {}
      terminate() {}
    }
    vi.stubGlobal('Worker', FakeWorker)
    try {
      const { startBackgroundAgent, stopBackgroundAgent, onAgentEvent } =
        await import('../agentController.js')
      const events = []
      const off = onAgentEvent((event) => events.push(event))
      startBackgroundAgent({ userAddress: USER, activeVaults: [], thresholds: {} })
      const worker = instances.at(-1)
      const payload = {
        vaultName: 'Autofarm',
        vaultAddress: 'CVAULT',
        protocol: 'blend-usdc',
        state: 'known',
        apy: 7.5,
        tvlUsd: 100,
        source: 'defillama',
        checkedAt: 123,
      }
      await worker.onmessage({ data: { type: 'RISK_FACT', payload } })
      expect(events).toContainEqual({ kind: 'risk_fact', ...payload })
      off()
      stopBackgroundAgent()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shapes typed RISK_SCAN_RESULT sources as validated https objects for AlertCard', async () => {
    const instances = []
    class FakeWorker {
      constructor() {
        this.onmessage = null
        instances.push(this)
      }
      postMessage() {}
      terminate() {}
    }
    vi.stubGlobal('Worker', FakeWorker)
    try {
      const { startBackgroundAgent, stopBackgroundAgent, onAgentEvent } =
        await import('../agentController.js')
      const events = []
      const off = onAgentEvent((event) => events.push(event))
      startBackgroundAgent({ userAddress: USER, activeVaults: [], thresholds: {} })
      const worker = instances.at(-1)
      const payload = {
        vaultName: 'Autofarm',
        vaultAddress: 'CVAULT',
        protocol: 'blend-usdc',
        source: 'tavily',
        checkedAt: 123,
        timestamp: 456,
        classification: 'high',
        news: {
          schema: 'vf.news/1',
          status: 'known',
          source: 'tavily',
          fetchedAt: '2026-01-01T00:00:00.000Z',
          riskType: 'exploit',
          severity: 'high',
          turbulence: 'turbulent',
          signals: ['exploit'],
          sourceCount: 3,
          sources: [
            'https://example.test/source',
            'http://insecure.test/drop',
            'javascript:alert(1)',
          ],
        },
      }
      await worker.onmessage({ data: { type: 'RISK_SCAN_RESULT', payload } })
      const alert = events.find((e) => e.kind === 'risk_alert')
      expect(alert).toBeTruthy()
      expect(alert.sources).toEqual([{ url: 'https://example.test/source' }])
      expect(alert.news.sources).toEqual(['https://example.test/source'])
      off()
      stopBackgroundAgent()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('emits a non-push risk_scan_unavailable status for unknown classification and nothing for none', async () => {
    const instances = []
    class FakeWorker {
      constructor() {
        this.onmessage = null
        instances.push(this)
      }
      postMessage() {}
      terminate() {}
    }
    vi.stubGlobal('Worker', FakeWorker)
    try {
      const { startBackgroundAgent, stopBackgroundAgent, onAgentEvent } =
        await import('../agentController.js')
      const events = []
      const off = onAgentEvent((event) => events.push(event))
      startBackgroundAgent({ userAddress: USER, activeVaults: [], thresholds: {} })
      const worker = instances.at(-1)
      const base = {
        vaultName: 'Autofarm',
        vaultAddress: 'CVAULT',
        protocol: 'blend-usdc',
        source: 'tavily',
        checkedAt: 123,
        timestamp: 456,
      }
      await worker.onmessage({
        data: { type: 'RISK_SCAN_RESULT', payload: { ...base, classification: 'none' } },
      })
      expect(events).toEqual([])
      await worker.onmessage({
        data: {
          type: 'RISK_SCAN_RESULT',
          payload: {
            ...base,
            classification: 'unknown',
            news: {
              status: 'known',
              riskType: 'exploit',
              severity: 'high',
              turbulence: 'turbulent',
            },
          },
        },
      })
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        kind: 'risk_scan_unavailable',
        severity: 'unknown',
        scanStatus: 'unavailable',
        vaultName: 'Autofarm',
        vaultAddress: 'CVAULT',
        protocol: 'blend-usdc',
      })
      expect(events.some((event) => event.kind === 'risk_alert')).toBe(false)
      off()
      stopBackgroundAgent()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('withdrawFromVault', () => {
  it('sweeps the agent the caller names, to the user wallet', async () => {
    ownerWithdraw.mockResolvedValueOnce({ hash: 'h1', status: 'SUCCESS', channel: 'direct' })
    const result = await withdrawFromVault(VAULT, '1000', USER, AGENT)
    expect(ownerWithdraw).toHaveBeenCalledWith(
      expect.objectContaining({ owner: USER, agentAddress: AGENT, to: USER, activeAccount: ACTIVE })
    )
    expect(result).toMatchObject({ txHash: 'h1', status: 'SUCCESS', channel: 'direct' })
  })

  it('throws instead of falling back to a hardcoded demo agent', async () => {
    // The demo agent is owned by vf-deployer and holds none of the user's funds. Defaulting to it
    // made every withdraw target a stranger's account, fail on-chain, and report success.
    await expect(withdrawFromVault(VAULT, '1000', USER)).rejects.toThrow(/agent/i)
    expect(ownerWithdraw).not.toHaveBeenCalled()
  })

  it('forwards the owner-authorization model (activeAccount/getRelayerAddress/kit) to ownerWithdraw', async () => {
    const activeAccount = ACTIVE
    const getCurrentActiveAccount = () => activeAccount
    const getRelayerAddress = vi.fn()
    const kit = {}
    await withdrawFromVault(VAULT, '1000', USER, AGENT, {
      activeAccount,
      getCurrentActiveAccount,
      getRelayerAddress,
      kit,
    })
    expect(ownerWithdraw).toHaveBeenCalledWith(
      expect.objectContaining({ activeAccount, getCurrentActiveAccount, getRelayerAddress, kit })
    )
  })

  it('fails closed without a complete V1 browser capability', async () => {
    await expect(productionWithdrawFromVault(VAULT, '1000', USER, AGENT)).rejects.toMatchObject({
      code: 'ACTIVE_ACCOUNT_CHANGED',
    })
    expect(ownerWithdraw).not.toHaveBeenCalled()
  })

  it('drops a completion when the account changes while ownerWithdraw is in flight', async () => {
    let current = ACTIVE
    ownerWithdraw.mockImplementationOnce(async () => {
      current = Object.freeze({ ...ACTIVE, address: 'GOTHER', epoch: 10 })
      return { hash: 'stale', status: 'SUCCESS' }
    })
    await expect(
      productionWithdrawFromVault(VAULT, '1000', USER, AGENT, {
        activeAccount: ACTIVE,
        getCurrentActiveAccount: () => current,
      })
    ).rejects.toMatchObject({ code: 'ACTIVE_ACCOUNT_CHANGED' })
  })
})

describe('withdrawAllFromVault — one-signature sweep', () => {
  it('sweeps every agent in ONE call, not one per agent', async () => {
    // The whole point: the deposit side costs one signature, so the exit side must too.
    sweepAgents.mockResolvedValue({
      swept: [10n, 20n, 30n],
      txHashes: ['sweep1', 'sweep1', 'sweep1'],
      channels: ['relay', 'relay', 'relay'],
      errors: [],
    })
    const out = await withdrawAllFromVault(VAULT, USER, AGENTS)
    expect(sweepAgents).toHaveBeenCalledTimes(1)
    expect(sweepAgents).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: USER,
        agentAddresses: AGENTS,
        to: USER,
        activeAccount: ACTIVE,
      })
    )
    expect(ownerWithdraw).not.toHaveBeenCalled()
    expect(out).toEqual([
      { agentAddress: 'CA_ONE', ok: true, txHash: 'sweep1', channel: 'relay' },
      { agentAddress: 'CA_TWO', ok: true, txHash: 'sweep1', channel: 'relay' },
      { agentAddress: 'CA_THREE', ok: true, txHash: 'sweep1', channel: 'relay' },
    ])
  })

  it('reports an agent that swept nothing as failed, not as done', async () => {
    // The tx succeeding says only that SOME agent paid out. Calling the 0-amount agent ok is how a
    // half-done withdraw reports "Position updated" and then has its balance reappear on reconcile.
    sweepAgents.mockResolvedValue({
      swept: [10n, 0n, 30n],
      txHashes: ['sweep1', 'sweep1', 'sweep1'],
      errors: [],
    })
    const out = await withdrawAllFromVault(VAULT, USER, AGENTS)
    expect(out.map((r) => r.ok)).toEqual([true, false, true])
    expect(out[1].error).toMatch(/nothing to sweep|refused/i)
  })

  it("passes the chain's own reason through instead of a blanket 'nothing to sweep'", async () => {
    // A transient RPC failure and an empty agent both land as 0. Reporting both as "nothing to
    // sweep" tells the user to give up on a withdraw that would have worked on a retry.
    sweepAgents.mockResolvedValue({
      swept: [10n, 0n, 0n],
      txHashes: ['sweep1', undefined, undefined],
      errors: [undefined, 'RPC rejected the transaction: txBadSeq', undefined],
    })
    const out = await withdrawAllFromVault(VAULT, USER, AGENTS)
    expect(out[1].error).toMatch(/txBadSeq/)
    expect(out[2].error).toMatch(/nothing to sweep|refused/i)
  })

  it('reports every agent as failed when the chain returns no per-agent result', async () => {
    // A missing retval means we cannot tell what moved — claiming success for all is the lie.
    sweepAgents.mockResolvedValue({ swept: [], txHashes: [], errors: [] })
    const out = await withdrawAllFromVault(VAULT, USER, AGENTS)
    expect(out.every((r) => !r.ok)).toBe(true)
  })

  it('throws when there is no agent to sweep rather than doing nothing quietly', async () => {
    await expect(withdrawAllFromVault(VAULT, USER, [])).rejects.toThrow(/at least one agent/i)
    expect(sweepAgents).not.toHaveBeenCalled()
  })

  it('Fix 1 (fix loop 1): passes a structured sweepAgents error straight through, not flattened to a string', async () => {
    // exit.js's sweepChunk now reports {message, code, submission} instead of a bare string
    // (Fix 1) so a post-sign relay loss survives to reach ownerActionOutcome. This is a pure
    // passthrough here — errors[i] || <default string> — so it needed no code change, only this
    // regression guard.
    const structuredError = {
      message: 'Lost contact with the relay after signing.',
      code: 'VF_SUBMISSION_UNKNOWN',
      submission: 'unknown',
    }
    sweepAgents.mockResolvedValue({
      swept: [0n, 20n, 30n],
      txHashes: [undefined, 'sweep1', 'sweep1'],
      errors: [structuredError, undefined, undefined],
    })
    const out = await withdrawAllFromVault(VAULT, USER, AGENTS)
    expect(out[0].error).toBe(structuredError)
  })

  it('forwards the owner-authorization model (activeAccount/getRelayerAddress/kit) to sweepAgents', async () => {
    const activeAccount = ACTIVE
    const getCurrentActiveAccount = () => activeAccount
    const getRelayerAddress = vi.fn()
    const kit = {}
    await withdrawAllFromVault(VAULT, USER, AGENTS, undefined, {
      activeAccount,
      getCurrentActiveAccount,
      getRelayerAddress,
      kit,
    })
    expect(sweepAgents).toHaveBeenCalledWith(
      expect.objectContaining({ activeAccount, getCurrentActiveAccount, getRelayerAddress, kit })
    )
  })
})

describe('withdrawAllFromVault — per-agent fallback (exit router unset)', () => {
  beforeEach(() => {
    exitRouter = ''
  })

  it('sweeps every agent, sequentially, and reports each one', async () => {
    ownerWithdraw
      .mockResolvedValueOnce({ hash: 'h1', status: 'SUCCESS' })
      .mockResolvedValueOnce({ hash: 'h2', status: 'SUCCESS' })
      .mockResolvedValueOnce({ hash: 'h3', status: 'SUCCESS' })
    const out = await withdrawAllFromVault(VAULT, USER, AGENTS)
    expect(sweepAgents).not.toHaveBeenCalled()
    expect(ownerWithdraw).toHaveBeenCalledTimes(3)
    expect(out).toEqual([
      { agentAddress: 'CA_ONE', ok: true, txHash: 'h1' },
      { agentAddress: 'CA_TWO', ok: true, txHash: 'h2' },
      { agentAddress: 'CA_THREE', ok: true, txHash: 'h3' },
    ])
  })

  it('keeps sweeping after one agent fails, so the rest are not stranded', async () => {
    ownerWithdraw
      .mockResolvedValueOnce({ hash: 'h1', status: 'SUCCESS' })
      .mockRejectedValueOnce(new Error('The exit was not confirmed: FAILED.'))
      .mockResolvedValueOnce({ hash: 'h3', status: 'SUCCESS' })
    const out = await withdrawAllFromVault(VAULT, USER, AGENTS)
    expect(ownerWithdraw).toHaveBeenCalledTimes(3)
    expect(out.map((r) => r.ok)).toEqual([true, false, true])
    expect(out[1].error.message).toMatch(/not confirmed/i)
  })

  it('Fix 3 (fix loop 2): passes a structured owner_withdraw error straight through on the per-agent fallback too, not flattened to a string', async () => {
    // Dormant on the shipped config (a real exitRouter is pinned), but this fallback is a live UI
    // mode (WithdrawModal.jsx quotes N signatures for it) — a channel-level error here deserves the
    // same code/submission fidelity Fix 1 (fix loop 1) already gave the sweep-router path, so
    // ownerActionOutcome can still tell an unproven channel loss apart from a confirmed failure.
    const structuredErr = Object.assign(new Error('Lost contact with the relay after signing.'), {
      code: 'VF_SUBMISSION_UNKNOWN',
      submission: 'unknown',
    })
    ownerWithdraw
      .mockResolvedValueOnce({ hash: 'h1', status: 'SUCCESS' })
      .mockRejectedValueOnce(structuredErr)
      .mockResolvedValueOnce({ hash: 'h3', status: 'SUCCESS' })
    const out = await withdrawAllFromVault(VAULT, USER, AGENTS)
    expect(out[1].error).toMatchObject({ code: 'VF_SUBMISSION_UNKNOWN', submission: 'unknown' })
  })

  it('reports progress before each wallet popup', async () => {
    const seen = []
    await withdrawAllFromVault(VAULT, USER, AGENTS, (p) => seen.push(p))
    expect(seen).toEqual([
      { index: 0, total: 3, agentAddress: 'CA_ONE' },
      { index: 1, total: 3, agentAddress: 'CA_TWO' },
      { index: 2, total: 3, agentAddress: 'CA_THREE' },
    ])
  })
})
