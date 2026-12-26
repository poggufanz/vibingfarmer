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

  it('keeps direct BYOK and proxy entries separate', async () => {
    const proxy = await fetchMarketContext('high')
    loadSettings.mockReturnValue({ tavilyApiKey: 'user-key' })
    const direct = await fetchMarketContext('high')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(proxy).toBe(direct)
    expect(fetch.mock.calls[0][0]).toBe('/api/search')
    expect(fetch.mock.calls[1][0]).toBe('https://api.tavily.com/search')
  })

  it('refetches expired entries', async () => {
    await fetchMarketContext('low')
    vi.advanceTimersByTime(10 * 60 * 1000)
    await fetchMarketContext('low')
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
