import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import handler from './search.js'

function mockRes() {
  return {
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
}

function rawReq(raw) {
  return {
    method: 'POST',
    headers: { origin: 'http://localhost:5173', 'x-real-ip': '198.51.100.212' },
    [Symbol.asyncIterator]: async function* () {
      yield Buffer.from(raw)
    },
  }
}

beforeEach(() => {
  process.env.TAVILY_API_KEY = 'test-key'
  process.env.ALLOWED_ORIGIN = 'http://localhost:5173'
  global.fetch = vi.fn()
})

afterEach(() => {
  delete process.env.TAVILY_API_KEY
  delete process.env.ALLOWED_ORIGIN
  vi.restoreAllMocks()
})

describe('search proxy body validation', () => {
  it.each([
    [
      'literal null',
      {
        method: 'POST',
        headers: { origin: 'http://localhost:5173', 'x-real-ip': '198.51.100.212' },
        body: null,
      },
    ],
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
