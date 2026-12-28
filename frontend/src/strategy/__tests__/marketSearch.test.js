import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../store/settingsStore.js', () => ({
  loadSettings: vi.fn(() => ({ tavilyApiKey: '' })),
}))

import { loadSettings } from '../../store/settingsStore.js'
import { clearMarketContextCache, fetchMarketContext } from '../marketSearch.js'

const response = () => ({
  ok: true,
  json: async () => ({ answer: 'A useful market answer longer than twenty chars', results: [] }),
})

describe('fetchMarketContext cache', () => {
  beforeEach(() => {
    clearMarketContextCache()
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response())
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('uses one request for sequential fresh hits', async () => {
    const first = await fetchMarketContext('low')
    const second = await fetchMarketContext('low')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(second).toBe(first)
  })

  it('coalesces concurrent calls and returns equal results', async () => {
    const [first, second] = await Promise.all([
      fetchMarketContext('medium'),
      fetchMarketContext('medium'),
    ])
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(second).toBe(first)
  })

  it('does not share entries between distinct direct BYOK keys', async () => {
    loadSettings.mockReturnValue({ tavilyApiKey: 'first-key' })
    await fetchMarketContext('low')
    loadSettings.mockReturnValue({ tavilyApiKey: 'second-key' })
    await fetchMarketContext('low')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('keeps direct BYOK and proxy entries separate', async () => {
    const proxy = await fetchMarketContext('high')
    loadSettings.mockReturnValue({ tavilyApiKey: 'user-key' })
    const direct = await fetchMarketContext('high')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(proxy).toStrictEqual(direct)
    expect(fetch.mock.calls[0][0]).toBe('/api/search')
    expect(fetch.mock.calls[1][0]).toBe('https://api.tavily.com/search')
  })

  it('normalizes unknown risk levels to the medium cache entry', async () => {
    await fetchMarketContext('unknown')
    await fetchMarketContext('medium')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('does not repopulate after the cache is cleared during a request', async () => {
    let resolveRequest
    fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRequest = resolve
        })
    )
    const pending = fetchMarketContext('low')
    clearMarketContextCache()
    resolveRequest(response())
    await pending
    await fetchMarketContext('low')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('refetches expired entries', async () => {
    await fetchMarketContext('low')
    vi.advanceTimersByTime(10 * 60 * 1000)
    await fetchMarketContext('low')
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
