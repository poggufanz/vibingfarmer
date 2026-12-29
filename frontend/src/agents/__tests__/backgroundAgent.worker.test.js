// frontend/src/agents/backgroundAgent.worker.test.js
// Pocket Crew "My money" Task 8: this worker used to match `vault.protocol` against a handful of
// Ethereum-mainnet DeFiLlama pools and, on a miss (which is EVERY real position — this product
// has no live Ethereum venue), fall back to a hardcoded per-protocol drawdown map to manufacture
// a DRAWDOWN_ALERT out of thin air. These tests pin the replacement: real facts or an honest
// 'unavailable', never a synthetic number, and no import/call of a transaction executor — the
// worker only ever detects + notifies (see its own header comment).
import { describe, it, expect, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const WORKER_PATH = fileURLToPath(new URL('../backgroundAgent.worker.js', import.meta.url))

async function loadWorker() {
  const posted = []
  const fakeSelf = {
    onmessage: null,
    postMessage: (msg) => posted.push(msg),
  }
  vi.stubGlobal('self', fakeSelf)
  vi.resetModules()
  await import('../backgroundAgent.worker.js')
  return { fakeSelf, posted }
}

async function flush() {
  // Two macrotask ticks — enough for the `await fetch(...)` + `await res.json()` chain inside
  // each monitor to resolve with the mocked fetch below.
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
}

describe('backgroundAgent.worker', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('never imports or references a transaction executor — detects + notifies only', () => {
    const src = readFileSync(WORKER_PATH, 'utf8')
    expect(src).not.toMatch(/exitExecutor|runAutonomousExit|signAgentExitEntries|buildAgentExitTx/)
    expect(src).not.toMatch(/from ['"].*exit/i)
  })

  it('never hardcodes a per-protocol drawdown map', () => {
    const src = readFileSync(WORKER_PATH, 'utf8')
    expect(src.toLowerCase()).not.toMatch(/morpho-blue['"]:\s*-?\d/)
    expect(src.toLowerCase()).not.toMatch(/pendle['"]?:\s*-?\d/)
  })

  it('posts RISK_FACT with unavailable state — never a synthetic drawdown — when no real pool matches', async () => {
    global.fetch = vi.fn(async () => ({ json: async () => ({ data: [] }) }))
    const { fakeSelf, posted } = await loadWorker()
    fakeSelf.onmessage({
      data: {
        type: 'INIT',
        payload: {
          userAddress: 'GOWNER',
          activeVaults: [{ name: 'Autofarm', address: 'CVAULT', protocol: 'blend-usdc' }],
          thresholds: { riskMonitoring: false },
        },
      },
    })
    await flush()
    fakeSelf.onmessage({ data: { type: 'STOP' } })

    const facts = posted.filter((m) => m.type === 'RISK_FACT')
    expect(facts).toHaveLength(1)
    expect(facts[0].payload).toMatchObject({
      protocol: 'blend-usdc',
      state: 'unavailable',
      apy: null,
      tvlUsd: null,
      source: 'defillama',
    })
    expect(typeof facts[0].payload.checkedAt).toBe('number')
    expect(posted.some((m) => m.type === 'DRAWDOWN_ALERT')).toBe(false)
    expect(posted.some((m) => m.type === 'APY_DRIFT')).toBe(false)
    expect(posted.some((m) => m.type === 'REBALANCE_OPPORTUNITY')).toBe(false)
  })

  // Fix 4 (review loop 1): the real vault's protocol slug is 'blend-usdc' (config.js) but
  // DeFiLlama's own project field for that protocol is 'blend' (see vaultFactsLive.js's canonical
  // slug map) — a realistic DeFiLlama pool object never carries `project: 'blend-usdc'`. This
  // fixture now matches what the real API actually returns.
  it('posts RISK_FACT with the real matched pool data via the canonical blend-usdc -> blend slug mapping', async () => {
    global.fetch = vi.fn(async () => ({
      json: async () => ({
        data: [{ project: 'blend', chain: 'Stellar', symbol: 'USDC', apy: 7.5, tvlUsd: 4_000_000 }],
      }),
    }))
    const { fakeSelf, posted } = await loadWorker()
    fakeSelf.onmessage({
      data: {
        type: 'INIT',
        payload: {
          userAddress: 'GOWNER',
          activeVaults: [{ name: 'Autofarm', address: 'CVAULT', protocol: 'blend-usdc' }],
          thresholds: { riskMonitoring: false },
        },
      },
    })
    await flush()
    fakeSelf.onmessage({ data: { type: 'STOP' } })

    const facts = posted.filter((m) => m.type === 'RISK_FACT')
    expect(facts).toHaveLength(1)
    expect(facts[0].payload).toMatchObject({
      state: 'known',
      apy: 7.5,
      tvlUsd: 4_000_000,
      source: 'defillama',
    })
  })

  it('never matches the blend project on a foreign chain — the mapping requires the Stellar pool specifically', async () => {
    global.fetch = vi.fn(async () => ({
      json: async () => ({
        data: [{ project: 'blend', chain: 'Ethereum', symbol: 'USDC', apy: 99, tvlUsd: 1 }],
      }),
    }))
    const { fakeSelf, posted } = await loadWorker()
    fakeSelf.onmessage({
      data: {
        type: 'INIT',
        payload: {
          userAddress: 'GOWNER',
          activeVaults: [{ name: 'Autofarm', address: 'CVAULT', protocol: 'blend-usdc' }],
          thresholds: { riskMonitoring: false },
        },
      },
    })
    await flush()
    fakeSelf.onmessage({ data: { type: 'STOP' } })

    const facts = posted.filter((m) => m.type === 'RISK_FACT')
    expect(facts[0].payload.state).toBe('unavailable')
  })

  it('never matches the blend project on the right chain but the wrong asset (e.g. the XLM pool)', async () => {
    global.fetch = vi.fn(async () => ({
      json: async () => ({
        data: [{ project: 'blend', chain: 'Stellar', symbol: 'XLM', apy: 15, tvlUsd: 1 }],
      }),
    }))
    const { fakeSelf, posted } = await loadWorker()
    fakeSelf.onmessage({
      data: {
        type: 'INIT',
        payload: {
          userAddress: 'GOWNER',
          activeVaults: [{ name: 'Autofarm', address: 'CVAULT', protocol: 'blend-usdc' }],
          thresholds: { riskMonitoring: false },
        },
      },
    })
    await flush()
    fakeSelf.onmessage({ data: { type: 'STOP' } })

    const facts = posted.filter((m) => m.type === 'RISK_FACT')
    expect(facts[0].payload.state).toBe('unavailable')
  })

  it('never attributes a stranger pool to a legacy protocol slug this app has no confirmed venue for', async () => {
    // 'aave-v3' is a real DeFiLlama project name with real pools across many chains/assets — this
    // app never invested in any specific one of them (see vaultFactsSnapshot.js's own header: no
    // Stellar catalog entry keys into it any more). A vault still carrying that legacy slug (e.g.
    // an older held position) must never get an unrelated real-world pool's APY labelled 'known'.
    global.fetch = vi.fn(async () => ({
      json: async () => ({
        data: [{ project: 'aave-v3', chain: 'Ethereum', symbol: 'USDC', apy: 12.3, tvlUsd: 999 }],
      }),
    }))
    const { fakeSelf, posted } = await loadWorker()
    fakeSelf.onmessage({
      data: {
        type: 'INIT',
        payload: {
          userAddress: 'GOWNER',
          activeVaults: [{ name: 'Legacy', address: 'CLEGACY', protocol: 'aave-v3' }],
          thresholds: { riskMonitoring: false },
        },
      },
    })
    await flush()
    fakeSelf.onmessage({ data: { type: 'STOP' } })

    const facts = posted.filter((m) => m.type === 'RISK_FACT')
    expect(facts).toHaveLength(1)
    expect(facts[0].payload.state).toBe('unavailable')
    expect(facts[0].payload.apy).toBeNull()
  })

  // Fix 5 (minor, review loop 2): findRealPool short-circuits to null at :53 for any protocol
  // that isn't the one real yield venue, before it ever looks at `pools` — fetching the whole
  // yields.llama.fi/pools response was pure waste on every 10-minute tick when no active vault
  // carries 'blend-usdc'. This pins that the fetch itself is skipped, not just its result ignored.
  it('skips the DeFiLlama fetch entirely when no active vault carries the real yield venue protocol', async () => {
    global.fetch = vi.fn(async () => ({ json: async () => ({ data: [] }) }))
    const { fakeSelf, posted } = await loadWorker()
    fakeSelf.onmessage({
      data: {
        type: 'INIT',
        payload: {
          userAddress: 'GOWNER',
          activeVaults: [{ name: 'Legacy', address: 'CLEGACY', protocol: 'aave-v3' }],
          thresholds: { riskMonitoring: false },
        },
      },
    })
    await flush()
    fakeSelf.onmessage({ data: { type: 'STOP' } })

    expect(global.fetch).not.toHaveBeenCalled()
    const facts = posted.filter((m) => m.type === 'RISK_FACT')
    expect(facts).toHaveLength(1)
    expect(facts[0].payload).toMatchObject({ state: 'unavailable', apy: null, tvlUsd: null })
  })

  it('posts MONITOR_ERROR, never throws, when the facts fetch fails', async () => {
    global.fetch = vi.fn(async () => {
      throw new Error('network down')
    })
    const { fakeSelf, posted } = await loadWorker()
    expect(() =>
      fakeSelf.onmessage({
        data: {
          type: 'INIT',
          payload: {
            userAddress: 'GOWNER',
            activeVaults: [{ name: 'Autofarm', address: 'CVAULT', protocol: 'blend-usdc' }],
            thresholds: { riskMonitoring: false },
          },
        },
      })
    ).not.toThrow()
    await flush()
    fakeSelf.onmessage({ data: { type: 'STOP' } })

    expect(posted.some((m) => m.type === 'MONITOR_ERROR' && m.payload.monitor === 'facts')).toBe(
      true
    )
  })

  it('runRiskCheck still posts RISK_SCAN_RESULT with source + freshness for a real position', async () => {
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('yields.llama.fi')) return { json: async () => ({ data: [] }) }
      return {
        json: async () => ({
          answer: 'no known issues',
          results: [{ title: 'T', url: 'https://x' }],
        }),
      }
    })
    const { fakeSelf, posted } = await loadWorker()
    fakeSelf.onmessage({
      data: {
        type: 'INIT',
        payload: {
          userAddress: 'GOWNER',
          activeVaults: [{ name: 'Autofarm', address: 'CVAULT', protocol: 'blend-usdc' }],
          thresholds: {},
        },
      },
    })
    await flush()
    fakeSelf.onmessage({ data: { type: 'STOP' } })

    const scans = posted.filter((m) => m.type === 'RISK_SCAN_RESULT')
    expect(scans).toHaveLength(1)
    expect(scans[0].payload.source).toBe('tavily')
    expect(typeof scans[0].payload.checkedAt).toBe('number')
  })

  it('keeps successful risk search results when one search fails and does not report the failed one as safe', async () => {
    global.fetch = vi.fn(async (url, init) => {
      if (String(url).includes('yields.llama.fi')) return { json: async () => ({ data: [] }) }
      const body = JSON.parse(init.body)
      if (body.query.includes('blend-usdc')) throw new Error('search unavailable')
      return {
        json: async () => ({
          answer: 'reported exploit exposure needs review',
          results: [{ title: 'T', url: 'https://x' }],
        }),
      }
    })
    const { fakeSelf, posted } = await loadWorker()
    fakeSelf.onmessage({
      data: {
        type: 'INIT',
        payload: {
          userAddress: 'GOWNER',
          activeVaults: [
            { name: 'Autofarm', address: 'CVAULT1', protocol: 'blend-usdc' },
            { name: 'Legacy', address: 'CVAULT2', protocol: 'aave-v3' },
          ],
          thresholds: {},
        },
      },
    })
    await flush()
    await flush()
    fakeSelf.onmessage({ data: { type: 'STOP' } })

    const scans = posted.filter((m) => m.type === 'RISK_SCAN_RESULT')
    expect(scans).toHaveLength(1)
    expect(scans[0].payload).toMatchObject({
      protocol: 'aave-v3',
      source: 'tavily',
      news: {
        schema: 'vf.news/1',
        status: 'known',
        riskType: 'exploit',
        severity: 'high',
        turbulence: 'turbulent',
      },
    })
    expect(JSON.stringify(scans[0].payload)).not.toContain('reported exploit exposure')
    expect(scans[0].payload).not.toHaveProperty('searchAnswer')
    expect(
      posted.some((m) => m.type === 'RISK_SCAN_RESULT' && m.payload.protocol === 'blend-usdc')
    ).toBe(false)
    expect(posted.some((m) => m.type === 'MONITOR_ERROR' && m.payload.monitor === 'risk')).toBe(
      true
    )
  })

  it('calls the isolated classifier with untrusted raw text only in its user message and never leaks canary to payload/URLs/logs', async () => {
    const CANARY = 'CANARY_RAW_SEARCH_7f2a9'
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('yields.llama.fi'))
        return { ok: true, json: async () => ({ data: [] }) }
      if (String(url).includes('/api/search')) {
        return {
          ok: true,
          json: async () => ({
            answer: `No exploit or hack of Blend has been reported. ${CANARY}`,
            results: [
              {
                title: `Title ${CANARY}`,
                content: `Body ${CANARY}`,
                url: 'https://example.test/news',
              },
            ],
          }),
        }
      }
      if (String(url).includes('/api/ai')) {
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: '{"severity":"none"}' } }] }),
        }
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    const { fakeSelf, posted } = await loadWorker()
    fakeSelf.onmessage({
      data: {
        type: 'INIT',
        payload: {
          userAddress: 'GOWNER',
          activeVaults: [{ name: 'Autofarm', address: 'CVAULT', protocol: 'blend-usdc' }],
          thresholds: {},
        },
      },
    })
    for (let i = 0; i < 6; i += 1) await flush()
    fakeSelf.onmessage({ data: { type: 'STOP' } })

    const calls = global.fetch.mock.calls
    const searchCall = calls.find(([url]) => String(url).includes('/api/search'))
    const classifierCall = calls.find(([url]) => String(url).includes('/api/ai'))
    expect(searchCall).toBeTruthy()
    expect(classifierCall).toBeTruthy()
    expect(String(searchCall[0])).not.toContain(CANARY)
    expect(JSON.stringify(searchCall[1])).not.toContain(CANARY)
    expect(String(classifierCall[0])).not.toContain(CANARY)
    const body = JSON.parse(classifierCall[1].body)
    expect(body).not.toHaveProperty('tools')
    expect(body).not.toHaveProperty('tool_choice')
    expect(body.messages[0].role).toBe('system')
    expect(body.messages[0].content).not.toContain(CANARY)
    expect(body.messages[1].role).toBe('user')
    expect(body.messages[1].content).toMatch(/untrusted/i)
    expect(body.messages[1].content).toContain(CANARY)
    const scans = posted.filter((m) => m.type === 'RISK_SCAN_RESULT')
    expect(scans).toHaveLength(1)
    expect(scans[0].payload.classification).toBe('none')
    expect(JSON.stringify(posted)).not.toContain(CANARY)
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(CANARY)
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(CANARY)
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(CANARY)
  })

  it.each([
    [
      'invalid enum',
      async () => ({
        ok: true,
        json: async () => ({ choices: [{ message: { content: '{"severity":"critical"}' } }] }),
      }),
    ],
    [
      'model failure',
      async () => {
        throw new Error('classifier unavailable')
      },
    ],
  ])('marks risk scan classification unknown on %s', async (_label, classifierResponse) => {
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('yields.llama.fi'))
        return { ok: true, json: async () => ({ data: [] }) }
      if (String(url).includes('/api/search')) {
        return { ok: true, json: async () => ({ answer: 'Blend exploit warning', results: [] }) }
      }
      if (String(url).includes('/api/ai')) return classifierResponse()
      throw new Error(`unexpected fetch ${url}`)
    })
    const { fakeSelf, posted } = await loadWorker()
    fakeSelf.onmessage({
      data: {
        type: 'INIT',
        payload: {
          userAddress: 'GOWNER',
          activeVaults: [{ name: 'Autofarm', address: 'CVAULT', protocol: 'blend-usdc' }],
          thresholds: {},
        },
      },
    })
    for (let i = 0; i < 6; i += 1) await flush()
    fakeSelf.onmessage({ data: { type: 'STOP' } })
    const scan = posted.find((m) => m.type === 'RISK_SCAN_RESULT')
    expect(scan).toBeTruthy()
    expect(scan.payload.classification).toBe('unknown')
    expect(scan.payload.scanStatus).toBe('unavailable')
  })

  it('STOP clears every interval that INIT started', async () => {
    global.fetch = vi.fn(async () => ({ json: async () => ({ data: [] }) }))
    const setSpy = vi.spyOn(global, 'setInterval')
    const clearSpy = vi.spyOn(global, 'clearInterval')
    const { fakeSelf } = await loadWorker()
    fakeSelf.onmessage({
      data: {
        type: 'INIT',
        payload: { userAddress: 'GOWNER', activeVaults: [], thresholds: {} },
      },
    })
    const startedCount = setSpy.mock.calls.length
    expect(startedCount).toBeGreaterThan(0)
    fakeSelf.onmessage({ data: { type: 'STOP' } })
    expect(clearSpy.mock.calls.length).toBe(startedCount)
  })

  it('applies AI key updates and deletions immediately on UPDATE_CONFIG without keeping old keys', async () => {
    const authHeaders = []
    global.fetch = vi.fn(async (url, opts) => {
      if (String(url).includes('yields.llama.fi')) {
        return { ok: true, json: async () => ({ data: [] }) }
      }
      if (String(url).includes('/api/search')) {
        return { ok: true, json: async () => ({ answer: 'Blend stable', results: [] }) }
      }
      if (String(url).includes('/api/ai') || String(url).includes('ai.example')) {
        authHeaders.push(opts?.headers?.Authorization || null)
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: '{"severity":"none"}' } }] }),
        }
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    const { fakeSelf } = await loadWorker()
    fakeSelf.onmessage({
      data: {
        type: 'INIT',
        payload: {
          userAddress: 'GOWNER',
          activeVaults: [{ name: 'Autofarm', address: 'CVAULT', protocol: 'blend-usdc' }],
          riskClassifierProvider: {
            url: 'https://ai.example/v1/chat/completions',
            model: 'test-model',
            headers: { Authorization: 'Bearer sk-old-key' },
          },
          thresholds: {},
        },
      },
    })
    for (let i = 0; i < 6; i += 1) await flush()
    expect(authHeaders[0]).toBe('Bearer sk-old-key')

    // Update key
    fakeSelf.onmessage({
      data: {
        type: 'UPDATE_CONFIG',
        payload: {
          riskClassifierProvider: {
            url: 'https://ai.example/v1/chat/completions',
            model: 'test-model',
            headers: { Authorization: 'Bearer sk-new-key' },
          },
        },
      },
    })
    // Trigger another cycle cleanly via STOP+WAIT? No, verify by clearing and checking default route via fake timers
    fakeSelf.onmessage({ data: { type: 'STOP' } })
    vi.useFakeTimers()
    try {
      fakeSelf.onmessage({
        data: {
          type: 'INIT',
          payload: {
            userAddress: 'GOWNER',
            activeVaults: [{ name: 'Autofarm', address: 'CVAULT', protocol: 'blend-usdc' }],
            riskClassifierProvider: {
              url: 'https://ai.example/v1/chat/completions',
              model: 'test-model',
              headers: { Authorization: 'Bearer sk-initial' },
            },
            thresholds: {},
          },
        },
      })
      await vi.advanceTimersByTimeAsync(10)
      expect(authHeaders[authHeaders.length - 1]).toBe('Bearer sk-initial')

      // Delete key (null clears stale provider so next interval falls back to host /api/ai with NO Authorization header)
      fakeSelf.onmessage({
        data: {
          type: 'UPDATE_CONFIG',
          payload: { riskClassifierProvider: null },
        },
      })
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000 + 10)
      expect(authHeaders[authHeaders.length - 1]).toBeNull()

      // Set new key and verify next interval immediately uses it
      fakeSelf.onmessage({
        data: {
          type: 'UPDATE_CONFIG',
          payload: {
            riskClassifierProvider: {
              url: 'https://ai.example/v1/chat/completions',
              model: 'test-model',
              headers: { Authorization: 'Bearer sk-rotated' },
            },
          },
        },
      })
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000 + 10)
      expect(authHeaders[authHeaders.length - 1]).toBe('Bearer sk-rotated')
      fakeSelf.onmessage({ data: { type: 'STOP' } })
    } finally {
      vi.useRealTimers()
    }
  })
})
