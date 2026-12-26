import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../stellar/agentDeposit.js', () => ({
  runAgentDeposit: vi.fn(),
  readVaultShares: vi.fn(),
}))

import { WorkerAgent } from '../worker.js'
import { runAgentDeposit, readVaultShares } from '../../stellar/agentDeposit.js'

const sessionKey = () => ({
  rawPublicKey: new Uint8Array(32),
  sign: () => new Uint8Array(64),
  publicKey: 'GSESSION',
})

const goodToken = () => ({
  protocolSlug: 'aave-v3',
  planIndex: 0,
  eligible: true,
  verdictHash: '1',
  asOf: Date.now(),
})

function makeWorker(events, overrides = {}) {
  return new WorkerAgent({
    agentId: 'worker-mem',
    user: 'GUSER',
    vault: 'CCDX...',
    amount: 50_000_000n,
    sessionId: 's-mem',
    onEvent: (name, data) => events.push({ name, data }),
    agentAddress: 'CCRG...AGENT',
    sessionKey: sessionKey(),
    eligibilityToken: goodToken(),
    ...overrides,
  })
}

describe('WorkerAgent with the real memory store and failing localStorage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    globalThis.localStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError: storage full/blocked')
      },
      removeItem: () => {},
    }
  })

  it('a storage failure never turns a successful deposit into a failed result or event', async () => {
    runAgentDeposit.mockResolvedValue({ hash: 'TX-OK', status: 'SUCCESS', relayer: 'GREL' })
    readVaultShares.mockResolvedValueOnce(0n).mockResolvedValue(50_000_000n)
    const events = []
    const res = await makeWorker(events).execute()

    expect(res).toMatchObject({ success: true, txHash: 'TX-OK' })
    expect(events.some((e) => e.name === 'completed' && e.data.txHash === 'TX-OK')).toBe(true)
    expect(events.some((e) => e.name === 'failed')).toBe(false)
  })

  it('preserves the tx hash and unknown status on the failure path when memory writes throw', async () => {
    const unknown = new Error('active account changed after deposit dispatch')
    unknown.code = 'VF_SUBMISSION_UNKNOWN'
    unknown.custody = { location: 'unknown', confirmed: false }
    unknown.result = { hash: 'TX-UNKNOWN', status: 'PENDING' }
    runAgentDeposit.mockRejectedValue(unknown)
    const events = []
    const res = await makeWorker(events).execute()

    expect(res).toMatchObject({
      success: false,
      status: 'unknown',
      txHash: 'TX-UNKNOWN',
      custody: { location: 'unknown', confirmed: false },
    })
    expect(events.some((e) => e.name === 'failed')).toBe(true)
    expect(events.some((e) => e.name === 'completed')).toBe(false)
  })

  it('still carries the real tx hash when shares did not increase and memory writes throw', async () => {
    runAgentDeposit.mockResolvedValue({ hash: 'TX-NO-MINT', status: 'SUCCESS' })
    readVaultShares.mockResolvedValue(0n)
    const events = []
    const res = await makeWorker(events, {
      verifyAttempts: 1,
      verifyIntervalMs: 0,
    }).execute()

    expect(res).toMatchObject({
      success: false,
      txHash: 'TX-NO-MINT',
      txSuccess: true,
    })
    expect(events.some((e) => e.name === 'failed')).toBe(true)
  })
})
