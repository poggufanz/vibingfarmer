import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/chain.js', () => ({ readPoolObservation: vi.fn() }))

import { readPoolObservation } from '../src/chain.js'
import { buildPoolSnapshotBody, recordPoolSnapshot } from '../src/poolSnapshot.js'

const ENV = {
  AGENT_INDEX_URL: 'https://app.example/api/agent-index',
  AGENT_INDEX_INGEST_SECRET: 'topsecret',
  NETWORK_ID: 'stellar-testnet',
  POOL_1: 'CPOOL',
  VAULT_ADDRESS: 'CVAULT',
  USDC_DECIMALS: '7',
}
const SCHEDULED = Date.UTC(2026, 0, 1, 0, 0, 0)
const NOW = () => Date.UTC(2026, 0, 1, 0, 0, 5)

const observation = (over = {}) => ({
  networkId: 'stellar-testnet',
  poolAddress: 'CPOOL',
  vaultAddress: 'CVAULT',
  utilizationBps: 9440,
  freeBalanceUnits: '123456789012345678901234567890',
  freeBalanceDecimals: 7,
  freeBalanceReason: null,
  utilizationReason: null,
  ppsUnits: '10123456',
  ppsDecimals: 7,
  ppsReason: null,
  ledgerSeq: 12345,
  ledgerReason: null,
  ...over,
})

function parseLogs(spy) {
  return spy.mock.calls.map(([line]) => JSON.parse(line))
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('buildPoolSnapshotBody', () => {
  it('keeps raw integer strings, decimals, UTC times, source, and explicit null reasons', () => {
    const body = buildPoolSnapshotBody(
      ENV,
      observation({ utilizationBps: null, utilizationReason: 'utilization-unavailable', ppsUnits: null, ppsReason: 'pps-unavailable', ledgerSeq: null, ledgerReason: 'ledger-unavailable', freeBalanceUnits: null, freeBalanceReason: 'free-balance-unavailable' }),
      { scheduledAt: SCHEDULED, observedAt: NOW() }
    )
    expect(body).toMatchObject({
      networkId: 'stellar-testnet',
      poolAddress: 'CPOOL',
      vaultAddress: 'CVAULT',
      scheduledAt: '2026-01-01T00:00:00.000Z',
      observedAt: '2026-01-01T00:00:05.000Z',
      source: 'keeper-cron',
      utilizationBps: null,
      utilizationReason: 'utilization-unavailable',
      freeBalanceUnits: null,
      freeBalanceDecimals: 7,
      freeBalanceReason: 'free-balance-unavailable',
      ppsUnits: null,
      ppsDecimals: 7,
      ppsReason: 'pps-unavailable',
      ledgerSeq: null,
      ledgerReason: 'ledger-unavailable',
    })
    expect(buildPoolSnapshotBody(ENV, observation(), { scheduledAt: SCHEDULED, observedAt: NOW() })).toMatchObject({
      freeBalanceUnits: '123456789012345678901234567890',
      ppsUnits: '10123456',
      utilizationReason: null,
      freeBalanceReason: null,
    })
  })
})

describe('buildPoolSnapshotBody decimal validation', () => {
  it('falls back to 7 for invalid observation/env decimals and preserves explicit 0 and valid env scales', () => {
    const badEnv = { ...ENV, USDC_DECIMALS: '', VAULT_DECIMALS: '   ' }
    const invalidObs = buildPoolSnapshotBody(
      badEnv,
      observation({ freeBalanceDecimals: -1, ppsDecimals: 19 }),
      { scheduledAt: SCHEDULED, observedAt: NOW() }
    )
    expect(invalidObs.freeBalanceDecimals).toBe(7)
    expect(invalidObs.ppsDecimals).toBe(7)
    expect(invalidObs.freeBalanceUnits).toBe('123456789012345678901234567890')

    for (const invalid of [null, false, true, undefined, -1, 19, 1.5, ' 7 ', '19', '1.5']) {
      const body = buildPoolSnapshotBody(
        { ...ENV, USDC_DECIMALS: invalid, VAULT_DECIMALS: invalid },
        observation({ freeBalanceDecimals: invalid, ppsDecimals: invalid }),
        { scheduledAt: SCHEDULED, observedAt: NOW() }
      )
      expect(body.freeBalanceDecimals, String(invalid)).toBe(7)
      expect(body.ppsDecimals, String(invalid)).toBe(7)
    }

    const explicitZero = buildPoolSnapshotBody(
      { ...ENV, USDC_DECIMALS: '18', VAULT_DECIMALS: '18' },
      observation({ freeBalanceDecimals: 0, ppsDecimals: 0 }),
      { scheduledAt: SCHEDULED, observedAt: NOW() }
    )
    expect(explicitZero.freeBalanceDecimals).toBe(0)
    expect(explicitZero.ppsDecimals).toBe(0)

    const envFallback = buildPoolSnapshotBody(
      { ...ENV, USDC_DECIMALS: '8', VAULT_DECIMALS: '6' },
      observation({ freeBalanceDecimals: -1, ppsDecimals: 19 }),
      { scheduledAt: SCHEDULED, observedAt: NOW() }
    )
    expect(envFallback.freeBalanceDecimals).toBe(8)
    expect(envFallback.ppsDecimals).toBe(6)
  })
})

describe('recordPoolSnapshot', () => {
  it('skips without fetch when URL or secret is missing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const fetchImpl = vi.fn()
    await recordPoolSnapshot({ POOL_1: 'CPOOL', VAULT_ADDRESS: 'CVAULT' }, { fetchImpl, readObservation: vi.fn() })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(parseLogs(log)[0]).toMatchObject({ tick: 'pool-snapshot-skip', reason: 'not-configured' })
  })

  it('POSTs action=pool-snapshot with the ingest bearer and logs the insert outcome', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    readPoolObservation.mockResolvedValue(observation())
    const fetchImpl = vi.fn(async (url, init) => {
      expect(url).toBe('https://app.example/api/agent-index?action=pool-snapshot')
      expect(init.method).toBe('POST')
      expect(init.headers.Authorization).toBe('Bearer topsecret')
      expect(JSON.parse(init.body)).toMatchObject({
        poolAddress: 'CPOOL',
        vaultAddress: 'CVAULT',
        scheduledAt: '2026-01-01T00:00:00.000Z',
        utilizationBps: 9440,
      })
      return { ok: true, status: 200, json: async () => ({ ok: true, inserted: true, duplicate: false }) }
    })
    await recordPoolSnapshot(ENV, { fetchImpl, now: NOW, scheduledAt: SCHEDULED })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(parseLogs(log)[0]).toMatchObject({
      tick: 'pool-snapshot-recorded',
      pool: 'CPOOL',
      inserted: true,
      duplicate: false,
    })
  })

  it('times out a slow endpoint, aborts it, and only logs', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    readPoolObservation.mockResolvedValue(observation())
    let signal
    const fetchImpl = vi.fn((_url, init) => {
      signal = init.signal
      return new Promise(() => {})
    })
    await expect(
      recordPoolSnapshot(ENV, { fetchImpl, now: NOW, scheduledAt: SCHEDULED, timeoutMs: 10 })
    ).resolves.toBeUndefined()
    expect(signal.aborted).toBe(true)
    expect(parseLogs(log)[0]).toMatchObject({ tick: 'pool-snapshot-error', error: expect.stringMatching(/timed out/) })
  })

  it('logs endpoint errors and thrown fetches without throwing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    readPoolObservation.mockResolvedValue(observation())
    await recordPoolSnapshot(ENV, {
      now: NOW,
      scheduledAt: SCHEDULED,
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({ error: 'table missing' }) }),
    })
    expect(parseLogs(log)[0]).toMatchObject({ tick: 'pool-snapshot-failed', status: 503 })
    log.mockClear()
    await recordPoolSnapshot(ENV, {
      now: NOW,
      scheduledAt: SCHEDULED,
      fetchImpl: async () => {
        throw new Error('network down')
      },
    })
    expect(parseLogs(log)[0]).toMatchObject({ tick: 'pool-snapshot-error', error: 'network down' })
  })

  it('logs a read failure and sends no request; one failed pool does not stop another', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const env = { ...ENV, POOL_1: 'P1', POOL_2: 'P2' }
    readPoolObservation.mockImplementation(async (_env, pool) => {
      if (pool === 'P1') throw new Error('rpc down')
      return observation({ poolAddress: 'P2' })
    })
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, inserted: true }) }))
    await recordPoolSnapshot(env, { fetchImpl, now: NOW, scheduledAt: SCHEDULED })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const logs = parseLogs(log)
    expect(logs.some((l) => l.tick === 'pool-snapshot-read-failed' && l.pool === 'P1')).toBe(true)
    expect(logs.some((l) => l.tick === 'pool-snapshot-recorded' && l.pool === 'P2')).toBe(true)
  })
})

describe('pool snapshot times and read timeout', () => {
  it('rejects missing, malformed, calendar-invalid, and backwards timestamps instead of substituting now', () => {
    const base = observation()
    expect(() =>
      buildPoolSnapshotBody(ENV, base, { scheduledAt: undefined, observedAt: NOW() })
    ).toThrow(/scheduledAt/)
    expect(() =>
      buildPoolSnapshotBody(ENV, base, { scheduledAt: SCHEDULED, observedAt: 'not-a-date' })
    ).toThrow(/observedAt/)
    expect(() =>
      buildPoolSnapshotBody(ENV, base, {
        scheduledAt: '2026-02-30T00:00:00.000Z',
        observedAt: NOW(),
      })
    ).toThrow(/scheduledAt/)
    expect(() =>
      buildPoolSnapshotBody(ENV, base, {
        scheduledAt: SCHEDULED,
        observedAt: '2025-12-31T23:59:59.000Z',
      })
    ).toThrow(/precedes/)
    expect(() =>
      buildPoolSnapshotBody(ENV, base, {
        scheduledAt: '2024-02-29T00:00:00.000Z',
        observedAt: '2024-02-29T00:00:05.000Z',
      })
    ).not.toThrow()
  })

  it('logs invalid scheduledAt and invalid observedAt and sends no request', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const fetchImpl = vi.fn()
    const read = vi.fn(async () => observation())
    await recordPoolSnapshot(ENV, { fetchImpl, readObservation: read, scheduledAt: undefined, now: NOW })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(parseLogs(log)[0]).toMatchObject({ tick: 'pool-snapshot-invalid-time', field: 'scheduledAt' })
    log.mockClear()
    await recordPoolSnapshot(ENV, {
      fetchImpl,
      readObservation: read,
      scheduledAt: SCHEDULED,
      now: () => 'not-a-date',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(parseLogs(log)[0]).toMatchObject({ tick: 'pool-snapshot-invalid-time', pool: 'CPOOL' })
  })

  it('times out a slow observation read, logs it, and never posts', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const fetchImpl = vi.fn()
    const readObservation = vi.fn(() => new Promise(() => {}))
    await expect(
      recordPoolSnapshot(ENV, {
        fetchImpl,
        readObservation,
        scheduledAt: SCHEDULED,
        now: NOW,
        timeoutMs: 10,
      })
    ).resolves.toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(parseLogs(log)[0]).toMatchObject({
      tick: 'pool-snapshot-read-failed',
      error: expect.stringMatching(/timed out/),
    })
  })
})
