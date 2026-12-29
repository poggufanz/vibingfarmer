import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  readState: vi.fn(),
  decide: vi.fn(),
  syncAgentIndex: vi.fn(),
  recordPoolSnapshot: vi.fn(),
}))
vi.mock('../src/chain.js', () => ({ readState: mocks.readState, submit: vi.fn() }))
vi.mock('../src/decide.js', () => ({ decide: mocks.decide }))
vi.mock('../src/agentIndex.js', () => ({ syncAgentIndex: mocks.syncAgentIndex }))
vi.mock('../src/poolSnapshot.js', () => ({ recordPoolSnapshot: mocks.recordPoolSnapshot }))

import worker from '../src/index.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('scheduled wiring', () => {
  it('runs agent index and pool snapshots via independent waitUntil even when money read fails', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    mocks.readState.mockRejectedValue(new Error('rpc down'))
    mocks.syncAgentIndex.mockResolvedValue(undefined)
    mocks.recordPoolSnapshot.mockResolvedValue(undefined)
    const pending = []
    await worker.scheduled(
      { scheduledTime: 1767225600000 },
      { NETWORK_ID: 'stellar-testnet' },
      { waitUntil: (p) => pending.push(p) }
    )
    expect(pending).toHaveLength(2)
    await Promise.all(pending)
    expect(mocks.syncAgentIndex).toHaveBeenCalledTimes(1)
    expect(mocks.recordPoolSnapshot).toHaveBeenCalledWith(
      { NETWORK_ID: 'stellar-testnet' },
      { scheduledAt: 1767225600000 }
    )
    expect(mocks.decide).not.toHaveBeenCalled()
    expect(log.mock.calls.some(([line]) => String(line).includes('read-state-failed'))).toBe(true)
  })

  it('logs a rejected pool recorder without rejecting waitUntil or blocking the money path', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    mocks.readState.mockResolvedValue({ idle: 0n, strategies: [] })
    mocks.decide.mockReturnValue([])
    mocks.syncAgentIndex.mockResolvedValue(undefined)
    mocks.recordPoolSnapshot.mockRejectedValue(new Error('snapshot exploded'))
    const pending = []
    await worker.scheduled(
      { scheduledTime: 1767225700000 },
      { NETWORK_ID: 'stellar-testnet' },
      { waitUntil: (p) => pending.push(p) }
    )
    await expect(Promise.all(pending)).resolves.toBeDefined()
    expect(mocks.decide).toHaveBeenCalledTimes(1)
    expect(log.mock.calls.some(([line]) => String(line).includes('pool-snapshot-uncaught'))).toBe(true)
  })
})
