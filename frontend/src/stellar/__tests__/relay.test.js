import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  submitViaRelay,
  getRelayerAddress,
  _clearRelayerAddressCache,
  RelayRejectedError,
} from '../relay.js'

describe('stellar client relay', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('POSTs action:submit + xdr and maps { hash, status, relayer }', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ hash: 'abc', status: 'SUCCESS', relayer: 'GREL' }),
    }))
    const out = await submitViaRelay({ xdr: 'AAA>>>base64' })
    expect(out).toEqual({ hash: 'abc', status: 'SUCCESS', relayer: 'GREL' })
    const body = JSON.parse(global.fetch.mock.calls[0][1].body)
    expect(body).toEqual({ action: 'submit', xdr: 'AAA>>>base64' })
    expect(global.fetch.mock.calls[0][0]).toBe('/api/stellar-relay')
  })

  it('returns null only for the real clean pre-submit unconfigured response', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: 'Stellar relay not configured', configured: false }),
    }))
    expect(await submitViaRelay({ xdr: 'x' })).toBeNull()
  })

  it.each([
    ['a bare 503', { ok: false, status: 503, body: {} }],
    ['a synthetic configured:false 200', { ok: true, status: 200, body: { configured: false } }],
  ])(
    'classifies %s as unknown rather than proven pre-submit unconfigured',
    async (_label, fixture) => {
      global.fetch = vi.fn(async () => ({
        ok: fixture.ok,
        status: fixture.status,
        json: async () => fixture.body,
      }))
      await expect(submitViaRelay({ xdr: 'x' })).rejects.toMatchObject({
        code: 'VF_SUBMISSION_UNKNOWN',
      })
    }
  )

  // Regression: a refusal used to return null, which grant.js read as "no relay" and answered by
  // billing the grant to a user who holds no XLM — a config error wearing a balance error's face.
  it('THROWS (never returns null) when the relay refuses — 403 origin', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 403,
      json: async () => ({ error: 'Forbidden' }),
    }))
    await expect(submitViaRelay({ xdr: 'x' })).rejects.toThrow(/refused.*403.*Forbidden/)
  })

  it('THROWS when the relay refuses with a 200 + error body', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ error: 'inner tx does not target the vault' }),
    }))
    await expect(submitViaRelay({ xdr: 'x' })).rejects.toThrow(/does not target the vault/)
  })

  it('THROWS with the status even when the refusal body is not JSON', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 429,
      json: async () => {
        throw new Error('not json')
      },
    }))
    await expect(submitViaRelay({ xdr: 'x' })).rejects.toThrow(/429/)
  })

  it('classifies a lost response after POST as submission-unknown, never unconfigured', async () => {
    global.fetch = vi.fn(async () => {
      throw new Error('offline')
    })
    await expect(submitViaRelay({ xdr: 'x' })).rejects.toMatchObject({
      name: 'RelaySubmissionUnknownError',
      code: 'VF_SUBMISSION_UNKNOWN',
      submission: 'unknown',
      result: null,
    })
  })

  it.each([
    [502, { error: 'poll failed', submission: 'unknown', hash: 'H502', status: 'PENDING' }],
    [
      409,
      {
        error: 'inner tx already in flight',
        submission: 'unknown',
        hash: 'H409',
        status: 'PENDING',
      },
    ],
  ])(
    'classifies producer HTTP %s ambiguity as unknown and preserves evidence',
    async (status, body) => {
      global.fetch = vi.fn(async () => ({ ok: false, status, json: async () => body }))
      await expect(submitViaRelay({ xdr: 'x' })).rejects.toMatchObject({
        code: 'VF_SUBMISSION_UNKNOWN',
        result: { hash: body.hash, status: body.status },
      })
    }
  )

  it('never accepts a backward bare duplicate as transaction success', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ hash: 'HOLD', status: 'duplicate' }),
    }))
    await expect(submitViaRelay({ xdr: 'x' })).rejects.toMatchObject({
      code: 'VF_SUBMISSION_UNKNOWN',
      result: { hash: 'HOLD', status: 'duplicate' },
    })
  })

  it.each(['SUCCESS', 'FAILED'])(
    'preserves a producer-proven cached %s duplicate',
    async (status) => {
      global.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ hash: `H${status}`, status, duplicate: true, relayer: 'GREL' }),
      }))
      await expect(submitViaRelay({ xdr: 'x' })).resolves.toEqual({
        hash: `H${status}`,
        status,
        duplicate: true,
        relayer: 'GREL',
      })
    }
  )

  it.each([
    [
      { hash: 'HPENDING', status: 'PENDING' },
      { hash: 'HPENDING', status: 'PENDING' },
    ],
    [{ hash: 'HMALFORMED' }, { hash: 'HMALFORMED' }],
    [{ status: 'SUCCESS' }, { status: 'SUCCESS' }],
  ])(
    'classifies an unproved 2xx relay body as unknown and preserves its evidence',
    async (body, result) => {
      global.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => body }))

      await expect(submitViaRelay({ xdr: 'x' })).rejects.toEqual(
        expect.objectContaining({
          name: 'RelaySubmissionUnknownError',
          code: 'VF_SUBMISSION_UNKNOWN',
          result,
        })
      )
    }
  )

  it('getRelayerAddress returns the relayer pubkey', async () => {
    _clearRelayerAddressCache()
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ address: 'GREL' }) }))
    expect(await getRelayerAddress()).toBe('GREL')
  })

  it('keeps only status and retryAfterSeconds on errors, with a human non-duplicated message', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 429,
      headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? '120' : null) },
      json: async () => ({ error: 'Too many relay requests.' }),
    }))
    let error
    try {
      await submitViaRelay({ xdr: 'x' })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(RelayRejectedError)
    expect(error).toMatchObject({
      name: 'RelayRejectedError',
      status: 429,
      retryAfterSeconds: 120,
    })
    for (const removed of ['statusCode', 'httpStatus', 'retryAfter', 'retryAfterMs']) {
      expect(error[removed], `${removed} must not be attached`).toBeUndefined()
    }
    expect(error.message).toMatch(/429.*Too many relay requests\./i)
    expect(error.message).toMatch(/Try again in 120 seconds\./)
    expect(error.message).not.toMatch(/\.\./)
    expect(global.fetch).toHaveBeenCalled()
  })

  it('parses an HTTP-date Retry-After and clamps it to an upper bound', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-27T12:00:00.000Z'))
    try {
      global.fetch = vi.fn(async () => ({
        ok: false,
        status: 429,
        headers: { 'Retry-After': new Date('2026-12-27T12:01:30.000Z').toUTCString() },
        json: async () => ({ error: 'slow down' }),
      }))
      await expect(submitViaRelay({ xdr: 'x' })).rejects.toMatchObject({
        status: 429,
        retryAfterSeconds: 90,
      })

      global.fetch = vi.fn(async () => ({
        ok: false,
        status: 503,
        headers: { 'Retry-After': '999999' },
        json: async () => ({ error: 'maintenance' }),
      }))
      await expect(submitViaRelay({ xdr: 'x' })).rejects.toMatchObject({
        name: 'RelaySubmissionUnknownError',
        status: 503,
        retryAfterSeconds: 300,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry submit automatically on unknown, 409, or 503 responses', async () => {
    for (const fixture of [
      { ok: false, status: 409, body: { submission: 'unknown', error: 'in flight' } },
      { ok: false, status: 503, body: { error: 'maintenance' } },
    ]) {
      global.fetch = vi.fn(async () => ({
        ...fixture,
        headers: { 'Retry-After': '1' },
        json: async () => ({ ...fixture.body, error: `${fixture.body.error}.` }),
      }))
      let error
      try {
        await submitViaRelay({ xdr: 'x' })
      } catch (caught) {
        error = caught
      }
      expect(error).toMatchObject({
        name: 'RelaySubmissionUnknownError',
        status: fixture.status,
        retryAfterSeconds: 1,
      })
      expect(error).not.toBeInstanceOf(RelayRejectedError)
      expect(error.name).toBe('RelaySubmissionUnknownError')
      expect(error.code).toBe('VF_SUBMISSION_UNKNOWN')
      expect(error.submission).toBe('unknown')
      for (const removed of ['statusCode', 'httpStatus', 'retryAfter', 'retryAfterMs']) {
        expect(error[removed], `${removed} must not be attached`).toBeUndefined()
      }
      expect(error.message).not.toMatch(/\.\./)
      expect(global.fetch).toHaveBeenCalledTimes(1)
    }
  })
})

describe('getRelayerAddress cache', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    _clearRelayerAddressCache()
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    _clearRelayerAddressCache()
  })

  it('caches a successful address for at most 5 minutes', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ address: 'GREL' }) }))
    expect(await getRelayerAddress()).toBe('GREL')
    expect(await getRelayerAddress()).toBe('GREL')
    expect(global.fetch).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(5 * 60_000 - 1)
    expect(await getRelayerAddress()).toBe('GREL')
    expect(global.fetch).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(1)
    expect(await getRelayerAddress()).toBe('GREL')
    expect(global.fetch).toHaveBeenCalledTimes(2)
  })

  it('coalesces concurrent requests into one fetch', async () => {
    let resolveFetch
    global.fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve
        })
    )
    const first = getRelayerAddress()
    const second = getRelayerAddress()
    expect(global.fetch).toHaveBeenCalledTimes(1)
    resolveFetch({ ok: true, json: async () => ({ address: 'GREL' }) })
    expect(await Promise.all([first, second])).toEqual(['GREL', 'GREL'])
  })

  it('never caches failures (network error, non-ok, or missing address)', async () => {
    const sleep = vi.fn(async () => {})
    global.fetch = vi.fn(async () => {
      throw new Error('offline')
    })
    expect(await getRelayerAddress({ sleep })).toBeNull()
    expect(global.fetch).toHaveBeenCalledTimes(3)

    global.fetch = vi.fn(async () => ({ ok: false, json: async () => ({}) }))
    expect(await getRelayerAddress({ sleep })).toBeNull()
    expect(global.fetch).toHaveBeenCalledTimes(1)

    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }))
    expect(await getRelayerAddress({ sleep })).toBeNull()
    expect(global.fetch).toHaveBeenCalledTimes(1)

    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ address: 'GREL' }) }))
    expect(await getRelayerAddress({ sleep })).toBe('GREL')
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it('retries the wallet read within a ~3s total Retry-After budget, then caches the recovered address', async () => {
    const sleep = vi.fn(async () => {})
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: { 'Retry-After': '2' },
        json: async () => ({ error: 'slow down' }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ address: 'GREL' }) })
    expect(await getRelayerAddress({ sleep })).toBe('GREL')
    expect(global.fetch).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledWith(2000)
    expect(await getRelayerAddress({ sleep })).toBe('GREL')
    expect(global.fetch).toHaveBeenCalledTimes(2)
  })

  it('returns null immediately when Retry-After exceeds the ~3s total wait budget', async () => {
    const sleep = vi.fn(async () => {})
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 429,
      headers: { 'Retry-After': '7' },
      json: async () => ({ error: 'slow down' }),
    }))
    expect(await getRelayerAddress({ sleep })).toBeNull()
    expect(global.fetch).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('stops retrying when the next Retry-After would exceed the total 3s budget', async () => {
    const sleep = vi.fn(async () => {})
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: { 'Retry-After': '2' },
        json: async () => ({ error: 'slow down' }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: { 'Retry-After': '2' },
        json: async () => ({ error: 'slow down again' }),
      })
    expect(await getRelayerAddress({ sleep })).toBeNull()
    expect(global.fetch).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(sleep).toHaveBeenCalledWith(2000)
  })

  it('does not let one caller signal abort the shared wallet request for other callers', async () => {
    let resolveFetch
    global.fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve
        })
    )
    const controller = new AbortController()
    const first = getRelayerAddress({ signal: controller.signal })
    const second = getRelayerAddress()
    controller.abort(new Error('caller cancelled'))
    expect(global.fetch).toHaveBeenCalledTimes(1)
    expect(global.fetch.mock.calls[0][1]).not.toHaveProperty('signal')
    resolveFetch({ ok: true, json: async () => ({ address: 'GREL' }) })
    expect(await Promise.all([first, second])).toEqual(['GREL', 'GREL'])
  })
})
