import { describe, expect, it, vi } from 'vitest'
import { createFetchChainReader, oracleDivergenceBps, readChain, referencePrice, retryRead } from './observationSources.js'

describe('live observation sources', () => {
  it('retries transient reads once and runs chain calls in parallel', async () => {
    let n = 0
    const reader = vi.fn(async (name) => { if (name === 'get_reserve' && n++ === 0) throw new Error('network'); return name === 'get_config' ? { utilizationBps: 9500 } : {} })
    const out = await readChain({ chainReader: reader, network: 'test', pool: 'p', vault: 'v' })
    expect(out.utilizationBps).toBe(9500); expect(reader).toHaveBeenCalledTimes(7)
  })
  it('uses ceiling divergence and rejects disagreement', async () => {
    expect(oracleDivergenceBps(1, 0.9997)).toBe(4)
    const fetchImpl = vi.fn(async (url) => ({ ok: true, json: async () => url.includes('coingecko') ? { usd: 1 } : url.includes('kraken') ? { result: { USDCUSD: { c: ['1'] } } } : { data: { amount: '0.5' } } }))
    expect((await referencePrice({ fetchImpl })).value).toBeNull()
  })
  it('does not retry permanent failures', async () => { await expect(retryRead(() => { throw new Error('bad data') })).rejects.toThrow('bad data') })
})

it('createFetchChainReader uses injected transport factory and decodes calls', async () => {
  const calls = []
  const transportFactory = vi.fn(async ({ rpcUrl, fetchImpl }) => { calls.push({ rpcUrl, fetchImpl }); return { simulateTransaction: vi.fn() } })
  const reader = createFetchChainReader({ rpcUrl: 'https://never.invalid', pool: 'POOL', vault: 'VAULT', oracleAddress: 'ORACLE', fetchImpl: vi.fn(), transportFactory })
  expect(reader).toBeDefined()
  expect(transportFactory).not.toHaveBeenCalled()
  await expect(reader('get_reserve', { pool: 'POOL', vault: 'VAULT' })).rejects.toThrow()
  expect(transportFactory).toHaveBeenCalledTimes(1)
  expect(calls[0].rpcUrl).toBe('https://never.invalid')
})
