import { describe, expect, it, vi } from 'vitest'
import { toPagesFunction } from './_pagesAdapter.js'

const LIMIT = 64 * 1024

async function invoke(handler, { method = 'POST', body, headers = {}, env = {} } = {}) {
  const request = new Request('https://app.example/api/test?x=a%2Bb', {
    method,
    headers,
    ...(body === undefined ? {} : { body, duplex: 'half' }),
  })
  return toPagesFunction(handler)({ request, env })
}

describe('Cloudflare Pages Node-style adapter', () => {
  it('keeps Pages bindings request-local and preserves the exact request URL', async () => {
    const binding = { prepare: vi.fn() }
    let seen
    const response = await invoke(
      (req, res) => {
        seen = req
        res.end('{}')
      },
      { method: 'GET', env: { VF_DB: binding } }
    )

    expect(response.status).toBe(200)
    expect(seen.env.VF_DB).toBe(binding)
    expect(process.env.VF_DB).toBeUndefined()
    expect(seen.url).toBe('https://app.example/api/test?x=a%2Bb')
  })

  it('overwrites spoofed x-real-ip with Cloudflare’s authoritative client IP', async () => {
    let seen
    await invoke(
      (req, res) => {
        seen = req
        res.end('{}')
      },
      {
        method: 'GET',
        headers: {
          'x-real-ip': '198.51.100.99',
          'cf-connecting-ip': '203.0.113.7',
        },
      }
    )
    expect(seen.headers['x-real-ip']).toBe('203.0.113.7')
    expect(seen.headers['cf-connecting-ip']).toBe('203.0.113.7')
  })

  it('keeps multiple Set-Cookie values independent and ordered', async () => {
    const response = await invoke(
      (_req, res) => {
        res.setHeader('Set-Cookie', ['a=1; Path=/', 'b=2; Path=/'])
        res.end('{}')
      },
      { method: 'GET' }
    )
    expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/'])
  })

  it('preserves ordinary header array behavior', async () => {
    const response = await invoke(
      (_req, res) => {
        res.setHeader('X-Example', ['one', 'two'])
        res.end('{}')
      },
      { method: 'GET' }
    )
    expect(response.headers.get('x-example')).toBe('one,two')
  })

  it('rejects a declared body over the edge byte ceiling before invoking the handler', async () => {
    const handler = vi.fn()
    const response = await invoke(handler, {
      body: JSON.stringify({ value: 'x'.repeat(LIMIT) }),
      headers: { 'content-length': String(LIMIT + 1) },
    })
    expect(response.status).toBe(413)
    expect(response.headers.get('content-type')).toMatch(/application\/json/)
    expect(await response.json()).toEqual({ error: 'Request body too large' })
    expect(handler).not.toHaveBeenCalled()
  })

  it('stops a chunked body when streamed bytes exceed the ceiling', async () => {
    const handler = vi.fn()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(LIMIT)))
        controller.enqueue(new TextEncoder().encode('y'))
        controller.close()
      },
    })
    const request = new Request('https://app.example/api/test', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    })
    const response = await toPagesFunction(handler)({ request, env: {} })
    expect(response.status).toBe(413)
    expect(handler).not.toHaveBeenCalled()
  })

  it('still returns 413 when cancelling an over-limit stream rejects', async () => {
    const handler = vi.fn((_req, res) => res.end('{}'))
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(LIMIT)))
        controller.enqueue(new TextEncoder().encode('y'))
      },
      cancel() {
        return Promise.reject(new Error('stream cancellation failed'))
      },
    })
    const request = new Request('https://app.example/api/test', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    })
    const response = await toPagesFunction(handler)({ request, env: {} })
    expect(response.status).toBe(413)
    expect(handler).not.toHaveBeenCalled()
  })

  it('fails closed on a stream read error without invoking the handler', async () => {
    const handler = vi.fn((_req, res) => res.end('{}'))
    const stream = new ReadableStream({
      pull() {
        throw new Error('stream read failed')
      },
    })
    const request = new Request('https://app.example/api/test', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    })
    const response = await toPagesFunction(handler)({ request, env: {} })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Invalid request' })
    expect(handler).not.toHaveBeenCalled()
  })

  it('counts UTF-8 bytes rather than JavaScript characters', async () => {
    let seen
    const body = JSON.stringify({ value: 'é'.repeat(20_000) })
    expect(new TextEncoder().encode(body).byteLength).toBeLessThan(LIMIT)
    const response = await invoke(
      (req, res) => {
        seen = req.body
        res.end('{}')
      },
      { body }
    )
    expect(response.status).toBe(200)
    expect(seen.value).toHaveLength(20_000)
  })

  it('parses valid JSON at the byte ceiling and invokes the handler once', async () => {
    let calls = 0
    const value = 'z'.repeat(LIMIT - 15)
    const body = JSON.stringify({ value })
    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(LIMIT)
    const response = await invoke(
      (req, res) => {
        calls += 1
        expect(req.body.value).toBe(value)
        res.end('{}')
      },
      { body }
    )
    expect(response.status).toBe(200)
    expect(calls).toBe(1)
  })

  it('rejects malformed JSON under the ceiling before invoking the handler', async () => {
    const handler = vi.fn((_req, res) => res.end('{}'))
    const response = await invoke(handler, { body: '{not-json' })
    expect(response.status).toBe(400)
    expect(response.headers.get('content-type')).toMatch(/application\/json/)
    expect(await response.json()).toEqual({ error: 'Invalid request' })
    expect(handler).not.toHaveBeenCalled()
  })

  it('does not read a GET body', async () => {
    let seen
    const response = await invoke(
      (req, res) => {
        seen = req.body
        res.end('{}')
      },
      { method: 'GET' }
    )
    expect(response.status).toBe(200)
    expect(seen).toBeUndefined()
  })

  it('never copies request env strings into process.env or leaks them across requests', async () => {
    delete process.env.VF_TEST_SECRET
    const seen = []
    const handler = (req, res) => {
      seen.push(req.env.VF_TEST_SECRET ?? null)
      res.end('{}')
    }
    await invoke(handler, { method: 'GET', env: { VF_TEST_SECRET: 'first-secret' } })
    expect(process.env.VF_TEST_SECRET).toBeUndefined()
    const rejected = await invoke(handler, {
      method: 'POST',
      body: '{bad',
      env: { VF_TEST_SECRET: 'rejected-secret' },
    })
    expect(rejected.status).toBe(400)
    expect(process.env.VF_TEST_SECRET).toBeUndefined()
    await invoke(handler, { method: 'GET', env: {} })
    expect(process.env.VF_TEST_SECRET).toBeUndefined()
    expect(seen).toEqual(['first-secret', null])
  })

  it('keeps concurrent Pages requests isolated by their own req.env', async () => {
    delete process.env.VF_TEST_SECRET
    const handler = (req, res) => {
      setTimeout(() => res.end(req.env.VF_TEST_SECRET || 'missing'), req.env.DELAY_MS || 0)
    }
    const request = () => new Request('https://app.example/api/test', { method: 'GET' })
    const run = (secret, delay, env) =>
      toPagesFunction(handler)({
        request: request(secret, delay),
        env: { ...env, VF_TEST_SECRET: secret, DELAY_MS: delay },
      }).then((r) => r.text())
    const [one, two] = await Promise.all([
      run('one', 10, { VF_TEST_SECRET: 'one' }),
      run('two', 0, { VF_TEST_SECRET: 'two' }),
    ])
    expect(one).toBe('one')
    expect(two).toBe('two')
    expect(process.env.VF_TEST_SECRET).toBeUndefined()
  })

  it('returns a generic JSON error when the handler throws', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await invoke(
      () => {
        throw new Error('secret internal detail')
      },
      { method: 'GET' }
    )
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: 'Server error' })
    expect(logged).toHaveBeenCalledWith('[pages-fn] PAGE_HANDLER_FAILED')
    expect(JSON.stringify(logged.mock.calls)).not.toContain('secret internal detail')
    logged.mockRestore()
  })
})

it('binds optional waitUntil to the Pages request context', async () => {
  const job = Promise.resolve()
  const context = {
    request: new Request('https://app.example/'),
    waitUntil: vi.fn(function (task) {
      expect(this).toBe(context)
      expect(task).toBe(job)
    }),
  }
  await toPagesFunction((req, res) => {
    req.waitUntil(job)
    res.end('{}')
  })(context)
  expect(context.waitUntil).toHaveBeenCalledOnce()
})
