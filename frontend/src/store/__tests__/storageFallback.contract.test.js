// Storage-failure contracts for the store modules that use the shared fallback helper.
// Locks valid, corrupt, read/write failure, and unavailable-storage behavior.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadCachedAgents, saveCachedAgent } from '../../stellar/agentCache.js'
import { loadEventCache, saveEventCache } from '../../stellar/allowanceEventStore.js'
import {
  buildGrantReceiptV1,
  loadGrantReceipt,
  saveGrantReceipt,
} from '../../stellar/grantReceiptStore.js'
import { RUN_MILESTONES, appendMilestone, loadRunJournal } from '../../strategy/runJournal.js'
import { loadRisksAck, saveRisksAck } from '../../strategy/risksAck.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

const makeStorage = () => {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  }
}

const readFailStorage = () => ({
  getItem: () => {
    throw new Error('read denied')
  },
  setItem: () => {},
  removeItem: () => {},
})

const writeFailStorage = () => ({
  getItem: () => null,
  setItem: () => {
    throw new Error('write denied')
  },
  removeItem: () => {},
})

const AGENT = 'CAGENT_STORAGE_CONTRACT'
const OWNER = 'GSTORAGECONTRACTOWNER'
const VAULT = 'CVAULT_STORAGE_CONTRACT'
const NETWORK = 'storage-contract-net'

const cachedEntry = () => ({
  agentAddress: AGENT,
  secret: 'SSECRET',
  signerPub: 'GSIGNER',
  cap: '100',
  expiry: 2_000_000_000,
  createdAt: 1,
})

describe('agentCache storage contract', () => {
  it('valid data round-trips', () => {
    const storage = makeStorage()
    expect(
      saveCachedAgent({
        owner: OWNER,
        vault: VAULT,
        network: NETWORK,
        entry: cachedEntry(),
        storage,
      })
    ).toBe(true)
    expect(
      loadCachedAgents({ owner: OWNER, vault: VAULT, network: NETWORK, storage })
    ).toHaveLength(1)
  })

  it('corrupt JSON and read failures degrade to an empty cache', () => {
    expect(
      loadCachedAgents({
        owner: OWNER,
        vault: VAULT,
        network: NETWORK,
        storage: { getItem: () => '{not json' },
      })
    ).toEqual([])
    expect(
      loadCachedAgents({ owner: OWNER, vault: VAULT, network: NETWORK, storage: readFailStorage() })
    ).toEqual([])
  })

  it('write failure reports false without throwing', () => {
    expect(
      saveCachedAgent({
        owner: OWNER,
        vault: VAULT,
        network: NETWORK,
        entry: cachedEntry(),
        storage: writeFailStorage(),
      })
    ).toBe(false)
  })

  it('unavailable localStorage uses the in-memory fallback', () => {
    vi.stubGlobal('localStorage', undefined)
    const entry = { ...cachedEntry(), agentAddress: 'CAGENT_MEMORY' }
    expect(saveCachedAgent({ owner: 'GOWNER_MEMORY', vault: VAULT, network: NETWORK, entry })).toBe(
      true
    )
    expect(
      loadCachedAgents({ owner: 'GOWNER_MEMORY', vault: VAULT, network: NETWORK })
    ).toHaveLength(1)
  })
})

describe('allowanceEventStore storage contract', () => {
  const cache = {
    indexedFromLedger: 10,
    indexedThroughLedger: 20,
    approvals: [
      {
        owner: OWNER,
        spender: 'CSPENDER',
        amount: 5n,
        expiryLedger: 99,
        ledger: 11,
        txHash: 'H',
        eventIndex: 0,
      },
    ],
  }
  const args = { owner: OWNER, router: 'CROUTER', token: 'CTOKEN', network: NETWORK }

  it('valid data round-trips (BigInt amount revived)', () => {
    const storage = makeStorage()
    saveEventCache({ ...args, cache, storage })
    expect(loadEventCache({ ...args, storage }).approvals[0].amount).toBe(5n)
  })

  it('corrupt JSON and read failures degrade to null', () => {
    expect(loadEventCache({ ...args, storage: { getItem: () => '{not json' } })).toBeNull()
    expect(loadEventCache({ ...args, storage: readFailStorage() })).toBeNull()
  })

  it('write failure does not throw', () => {
    expect(() => saveEventCache({ ...args, cache, storage: writeFailStorage() })).not.toThrow()
  })

  it('unavailable localStorage uses the in-memory fallback', () => {
    vi.stubGlobal('localStorage', undefined)
    const memoryArgs = {
      owner: 'GOWNER_MEMORY',
      router: 'CROUTER_MEMORY',
      token: 'CTOKEN',
      network: NETWORK,
    }
    saveEventCache({ ...memoryArgs, cache })
    expect(loadEventCache(memoryArgs).approvals[0].amount).toBe(5n)
  })
})

describe('grantReceiptStore storage contract', () => {
  const receipt = () =>
    buildGrantReceiptV1({
      runId: 'run-storage',
      owner: OWNER,
      router: 'CROUTER',
      txHash: 'HTX',
      confirmedLedger: 10,
      expiryLedger: 20,
      allowanceBudgets: [{ token: 'CTOKEN', units: '100', decimals: 7 }],
      agentInitFingerprint: '0x' + 'ab'.repeat(32),
      agentAddresses: [AGENT],
      confirmedAt: 1_700_000_000,
    })
  const args = { owner: OWNER, router: 'CROUTER', network: NETWORK }

  it('valid data round-trips', () => {
    const storage = makeStorage()
    saveGrantReceipt({ receipt: receipt(), ...args, storage })
    expect(loadGrantReceipt({ ...args, storage })?.runId).toBe('run-storage')
  })

  it('corrupt JSON and read failures degrade to null', () => {
    expect(loadGrantReceipt({ ...args, storage: { getItem: () => '{not json' } })).toBeNull()
    expect(loadGrantReceipt({ ...args, storage: readFailStorage() })).toBeNull()
  })

  it('write failure does not throw', () => {
    expect(() =>
      saveGrantReceipt({ receipt: receipt(), ...args, storage: writeFailStorage() })
    ).not.toThrow()
  })

  it('unavailable localStorage uses the in-memory fallback', () => {
    vi.stubGlobal('localStorage', undefined)
    const memoryArgs = { owner: 'GOWNER_MEMORY', router: 'CROUTER_MEMORY', network: NETWORK }
    const memoryReceipt = buildGrantReceiptV1({
      runId: 'run-memory',
      owner: memoryArgs.owner,
      router: memoryArgs.router,
      txHash: 'HTX',
      confirmedLedger: 10,
      expiryLedger: 20,
      allowanceBudgets: [{ token: 'CTOKEN', units: '100', decimals: 7 }],
      agentInitFingerprint: '0x' + 'ab'.repeat(32),
      agentAddresses: [AGENT],
      confirmedAt: 1_700_000_000,
    })
    saveGrantReceipt({ receipt: memoryReceipt, ...memoryArgs })
    expect(loadGrantReceipt(memoryArgs)?.runId).toBe('run-memory')
  })
})

describe('runJournal storage contract', () => {
  const args = { owner: OWNER, runId: 'run-storage-journal' }

  it('valid data round-trips', () => {
    const storage = makeStorage()
    appendMilestone({ ...args, kind: RUN_MILESTONES.PLAN_READY, storage })
    expect(loadRunJournal({ ...args, storage })?.milestones).toContain('plan-ready')
  })

  it('corrupt JSON and read failures degrade to null', () => {
    expect(loadRunJournal({ ...args, storage: { getItem: () => '{not json' } })).toBeNull()
    expect(loadRunJournal({ ...args, storage: readFailStorage() })).toBeNull()
  })

  it('write failure does not throw and leaves nothing loadable', () => {
    expect(() =>
      appendMilestone({ ...args, kind: RUN_MILESTONES.PLAN_READY, storage: writeFailStorage() })
    ).not.toThrow()
    expect(loadRunJournal({ ...args, storage: writeFailStorage() })).toBeNull()
  })

  it('unavailable localStorage uses the in-memory fallback', () => {
    vi.stubGlobal('localStorage', undefined)
    const memoryArgs = { owner: 'GOWNER_MEMORY', runId: 'run-memory-journal' }
    appendMilestone({ ...memoryArgs, kind: RUN_MILESTONES.PLAN_READY })
    expect(loadRunJournal(memoryArgs)?.milestones).toContain('plan-ready')
  })
})

describe('risksAck storage contract', () => {
  const args = { owner: OWNER, router: 'CROUTER' }

  it('valid data round-trips', () => {
    const storage = makeStorage()
    expect(saveRisksAck({ ...args, storage, nowMs: 123 })).toBe(true)
    expect(loadRisksAck({ ...args, storage })).toEqual({ ackedAt: 123 })
  })

  it('corrupt JSON and read failures degrade to null', () => {
    expect(loadRisksAck({ ...args, storage: { getItem: () => '{not json' } })).toBeNull()
    expect(loadRisksAck({ ...args, storage: readFailStorage() })).toBeNull()
  })

  it('write failure returns false without throwing', () => {
    expect(saveRisksAck({ ...args, storage: writeFailStorage(), nowMs: 123 })).toBe(false)
  })

  it('unavailable localStorage uses the in-memory fallback', () => {
    vi.stubGlobal('localStorage', undefined)
    const memoryArgs = { owner: 'GOWNER_MEMORY', router: 'CROUTER_MEMORY' }
    expect(saveRisksAck({ ...memoryArgs, nowMs: 456 })).toBe(true)
    expect(loadRisksAck(memoryArgs)).toEqual({ ackedAt: 456 })
  })
})
