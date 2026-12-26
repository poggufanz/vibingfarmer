import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchDeFiLlamaVaults } from './defiLlama.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('fetchDeFiLlamaVaults', () => {
  it('shares one in-flight request across concurrent callers', async () => {
    let resolveResponse
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveResponse = resolve
        })
    )
    vi.stubGlobal('fetch', fetchMock)

    const first = fetchDeFiLlamaVaults()
    const second = fetchDeFiLlamaVaults()

    expect(second).toBe(first)
    expect(fetchMock).toHaveBeenCalledOnce()

    resolveResponse({
      ok: true,
      json: async () => ({ data: [] }),
    })
    await expect(first).resolves.toEqual(expect.any(Array))
  })
})
