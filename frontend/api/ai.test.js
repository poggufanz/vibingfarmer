import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import handler from './ai.js'

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(k, v) {
      this.headers[k] = v
    },
    end(s) {
      this.body = s ?? ''
      return this
    },
  }
  return res
}

let ipCounter = 0
function mockReq(body, overrides = {}) {
  ipCounter += 1
  return {
    method: 'POST',
    headers: {
      origin: 'http://localhost:5173',
      'x-real-ip': `198.51.100.${(ipCounter % 200) + 1}`,
    },
    body,
    ...overrides,
  }
}

beforeEach(() => {
  process.env.DEEPSEEK_API_KEY = 'test-key'
  process.env.ALLOWED_ORIGIN = 'http://localhost:5173'
  global.fetch = vi.fn(async () => ({ status: 200, text: async () => '{"ok":true}' }))
})

afterEach(() => {
  vi.restoreAllMocks()
  delete process.env.DEEPSEEK_API_KEY
  delete process.env.ALLOWED_ORIGIN
})

describe('AI proxy message validation', () => {
  it('rejects null or non-object message items as a 400 client error', async () => {
    for (const messages of [[null], ['text'], [42], [{}]]) {
      global.fetch.mockClear()
      const res = mockRes()
      await handler(mockReq({ model: 'deepseek-v4-flash', messages }), res)
      expect(res.statusCode, JSON.stringify(messages)).toBe(400)
      expect(JSON.parse(res.body).error).toBe('Invalid messages')
      expect(global.fetch).not.toHaveBeenCalled()
    }
  })

  it('rejects object and array message content instead of bypassing the size cap', async () => {
    for (const content of [{ huge: 'x'.repeat(200_000) }, ['x'.repeat(200_000)]]) {
      global.fetch.mockClear()
      const res = mockRes()
      await handler(
        mockReq({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content }] }),
        res
      )
      expect(res.statusCode).toBe(400)
      expect(JSON.parse(res.body).error).toBe('Invalid messages')
      expect(global.fetch).not.toHaveBeenCalled()
    }
  })

  it('still rejects oversized string content and forwards a valid request', async () => {
    const tooLong = mockRes()
    await handler(
      mockReq({
        model: 'deepseek-v4-flash',
        messages: [{ role: 'user', content: 'x'.repeat(100_001) }],
      }),
      tooLong
    )
    expect(tooLong.statusCode).toBe(400)

    const ok = mockRes()
    await handler(
      mockReq({
        model: 'deepseek-v4-flash',
        messages: [{ role: 'user', content: 'hello' }],
      }),
      ok
    )
    expect(ok.statusCode).toBe(200)
    expect(global.fetch).toHaveBeenCalledOnce()
  })
})

describe('AI proxy body validation', () => {
  function rawReq(raw) {
    return {
      method: 'POST',
      headers: { origin: 'http://localhost:5173', 'x-real-ip': '198.51.100.211' },
      [Symbol.asyncIterator]: async function* () {
        yield Buffer.from(raw)
      },
    }
  }

  it.each([
    ['literal null', mockReq(null)],
    ['malformed JSON', rawReq('{not-json')],
    ['JSON null', rawReq('null')],
  ])('returns 400 for %s instead of a 502', async (_label, req) => {
    const res = mockRes()
    await handler(req, res)
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body)).toEqual({ error: 'Invalid request' })
    expect(global.fetch).not.toHaveBeenCalled()
  })
})

describe('POST /api/ai zero-server-knowledge BYOK trust boundary', () => {
  it.each([
    ['veniceApiKey', { veniceApiKey: 'user-venice-secret' }],
    ['deepseekApiKey', { deepseekApiKey: 'user-deepseek-secret' }],
    ['tavilyApiKey', { tavilyApiKey: 'user-tavily-secret' }],
    ['apiKey', { apiKey: 'user-generic-secret' }],
    ['api_key', { api_key: 'user-snake-secret' }],
    ['veniceAuth', { veniceAuth: 'siwe-header' }],
    ['authorization', { authorization: 'Bearer user-token' }],
  ])('rejects user BYOK field "%s" with 400 and never calls upstream', async (_name, extra) => {
    const res = mockRes()
    await handler(
      mockReq({
        model: 'deepseek-v4-flash',
        messages: [{ role: 'user', content: 'hello' }],
        ...extra,
      }),
      res
    )
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body)).toEqual({ error: 'User API keys are not accepted' })
    expect(res.body).not.toContain('secret')
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it.each([
    ['authorization', 'Bearer user-byok-secret'],
    ['x-api-key', 'user-byok-secret'],
    ['x-venice-api-key', 'user-venice-secret'],
    ['x-deepseek-api-key', 'user-deepseek-secret'],
    ['x-tavily-api-key', 'user-tavily-secret'],
    ['x-sign-in-with-x', 'siwe-payload'],
  ])('rejects credential header "%s" with 400 and never proxies it', async (header, value) => {
    const req = mockReq({
      model: 'deepseek-v4-flash',
      messages: [{ role: 'user', content: 'hello' }],
    })
    req.headers[header] = value

    const res = mockRes()
    await handler(req, res)
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body)).toEqual({ error: 'User API keys are not accepted' })
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('rejects unknown top-level request fields and sanitizes forwarded message properties', async () => {
    const extraFieldRes = mockRes()
    await handler(
      mockReq({
        model: 'deepseek-v4-flash',
        messages: [{ role: 'user', content: 'hello' }],
        customForwardField: 'nope',
      }),
      extraFieldRes
    )
    expect(extraFieldRes.statusCode).toBe(400)
    expect(JSON.parse(extraFieldRes.body)).toEqual({ error: 'Unexpected request field' })
    expect(global.fetch).not.toHaveBeenCalled()

    const okRes = mockRes()
    await handler(
      mockReq({
        model: 'deepseek-v4-flash',
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: 'hello', injectedKey: 'should-not-forward' }],
      }),
      okRes
    )
    expect(okRes.statusCode).toBe(200)
    expect(global.fetch).toHaveBeenCalledOnce()
    const [url, init] = global.fetch.mock.calls[0]
    expect(url).toBe('https://api.deepseek.com/v1/chat/completions')
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-key',
    })
    expect(JSON.parse(init.body)).toEqual({
      model: 'deepseek-v4-flash',
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: 'hello' }],
    })
  })
})
