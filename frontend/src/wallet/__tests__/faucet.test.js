import { describe, it, expect, vi } from 'vitest'
import { getTestUsdc, FaucetClientError, PER_CALL_BASE_UNITS } from '../faucet.js'

const tok = (n) => BigInt(n) * 10n ** 7n
const okRes = (hash = 'H') => ({
  ok: true,
  status: 200,
  json: async () => ({ hash, status: 'SUCCESS' }),
})

describe('getTestUsdc (client loop over the 100-cap faucet)', () => {
  it('loops to reach a >100 amount, one call per 100 cap', async () => {
    const fetchImpl = vi.fn(async () => okRes('HASH'))
    const out = await getTestUsdc({ to: 'GDEST', amount: tok(300), fetchImpl })
    expect(out.dispensed).toBe(tok(300))
    expect(out.calls).toBe(3) // 100 + 100 + 100
    expect(out.capped).toBe(false)
    expect(out.lastHash).toBe('HASH')
    // Each request body never exceeds the per-call cap:
    for (const call of fetchImpl.mock.calls) {
      const body = JSON.parse(call[1].body)
      expect(BigInt(body.amount) <= PER_CALL_BASE_UNITS).toBe(true)
    }
  })

  it('sends a sub-cap remainder on the last call (250 = 100+100+50)', async () => {
    const fetchImpl = vi.fn(async () => okRes())
    const out = await getTestUsdc({ to: 'GDEST', amount: tok(250), fetchImpl })
    expect(out.calls).toBe(3)
    expect(out.dispensed).toBe(tok(250))
    expect(JSON.parse(fetchImpl.mock.calls[2][1].body).amount).toBe(tok(50).toString())
  })

  it('stops early and reports capped when the server returns 429', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(okRes())
      .mockResolvedValueOnce({ ok: false, status: 429, text: async () => 'cap' })
    const out = await getTestUsdc({ to: 'GDEST', amount: tok(300), fetchImpl })
    expect(out.capped).toBe(true)
    expect(out.dispensed).toBe(tok(100)) // only the first call landed
    expect(out.calls).toBe(1)
  })

  it('throws on a non-429 HTTP failure', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 503, text: async () => 'down' }))
    await expect(getTestUsdc({ to: 'GDEST', amount: tok(100), fetchImpl })).rejects.toThrow(/503/)
  })

  it('defaults a non-positive amount to one 100 dispense', async () => {
    const fetchImpl = vi.fn(async () => okRes())
    const out = await getTestUsdc({ to: 'GDEST', amount: 0n, fetchImpl })
    expect(out.calls).toBe(1)
    expect(out.dispensed).toBe(PER_CALL_BASE_UNITS)
  })
})

describe('getTestUsdc status verification', () => {
  it('throws on a FAILED transfer status instead of counting it as dispensed', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ hash: 'FAILED-HASH', status: 'FAILED' }),
    }))
    await expect(getTestUsdc({ to: 'GDEST', amount: tok(100), fetchImpl })).rejects.toThrow(
      /FAILED|not confirm/i
    )
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('throws on a PENDING transfer status instead of reporting success', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ hash: 'PENDING-HASH', status: 'PENDING' }),
    }))
    await expect(getTestUsdc({ to: 'GDEST', amount: tok(100), fetchImpl })).rejects.toThrow(
      /PENDING|not confirm/i
    )
  })
})

describe('getTestUsdc structured error contracts', () => {
  it('parses code and retryAfterSeconds on 429 recipient daily cap', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 429,
      headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '3600' : null) },
      text: async () =>
        JSON.stringify({
          error: 'Daily faucet cap reached',
          code: 'FAUCET_RECIPIENT_DAILY_CAP',
          retryAfterSeconds: 3600,
        }),
    }))
    const out = await getTestUsdc({ to: 'GDEST', amount: tok(100), fetchImpl })
    expect(out).toMatchObject({
      dispensed: 0n,
      calls: 0,
      capped: true,
      code: 'FAUCET_RECIPIENT_DAILY_CAP',
      retryAfterSeconds: 3600,
    })
  })

  it('falls back to Retry-After header when 429 JSON omits retryAfterSeconds', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 429,
      headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '45' : null) },
      text: async () => JSON.stringify({ error: 'Too many requests' }),
    }))
    const out = await getTestUsdc({ to: 'GDEST', amount: tok(100), fetchImpl })
    expect(out.capped).toBe(true)
    expect(out.code).toBe('FAUCET_RATE_LIMITED')
    expect(out.retryAfterSeconds).toBe(45)
  })

  it('throws FaucetClientError with code NO_USDC_TRUSTLINE and status 400', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 400,
      text: async () =>
        JSON.stringify({
          error: 'Recipient account is missing a USDC trustline',
          code: 'NO_USDC_TRUSTLINE',
        }),
    }))
    let caught
    try {
      await getTestUsdc({ to: 'GDEST', amount: tok(100), fetchImpl })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(FaucetClientError)
    expect(caught.status).toBe(400)
    expect(caught.code).toBe('NO_USDC_TRUSTLINE')
    expect(caught.retryAfterSeconds).toBeNull()
  })

  it('throws FaucetClientError with code and retryAfterSeconds on 503 global daily cap', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 503,
      headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '7200' : null) },
      text: async () =>
        JSON.stringify({
          error: 'Global daily faucet cap reached',
          code: 'FAUCET_GLOBAL_DAILY_CAP',
          retryAfterSeconds: 7200,
        }),
    }))
    let caught
    try {
      await getTestUsdc({ to: 'GDEST', amount: tok(100), fetchImpl })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(FaucetClientError)
    expect(caught.status).toBe(503)
    expect(caught.code).toBe('FAUCET_GLOBAL_DAILY_CAP')
    expect(caught.retryAfterSeconds).toBe(7200)
  })
})
