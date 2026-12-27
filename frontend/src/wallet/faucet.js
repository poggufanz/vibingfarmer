// frontend/src/wallet/faucet.js
// Client helper for the in-wallet "Get test USDC" button. The /api/faucet endpoint dispenses at
// most 100 USDC per call (server CAP_BASE_UNITS); a "top-up 300" therefore loops it. Sequential
// on purpose — the server's per-IP rate limit AND per-recipient daily accounting both assume one
// request at a time; Promise.all would race the daily reservation and trip the limiter.
//
// ponytail: client loop over the 100-cap endpoint. If 3 round-trips ever matters, the upgrade path
// is a server-side 'topup' action that dispenses up to the daily cap in one tx — raise CAP there.
import { FAUCET_PROXY_URL } from '../stellar/config.js'

// 7-decimal token. Mirrors the server's CAP_BASE_UNITS (100 USDC) — the most a single call yields.
export const PER_CALL_BASE_UNITS = 100n * 10n ** 7n

export class FaucetClientError extends Error {
  constructor(
    message,
    { status = null, code = 'VF_FAUCET_FAILED', retryAfterSeconds = null } = {}
  ) {
    super(message)
    this.name = 'FaucetClientError'
    this.status = status
    this.code = code
    this.retryAfterSeconds = retryAfterSeconds
  }
}

function parsePositiveSeconds(value) {
  if (value == null || value === '') return null
  const secs = Math.ceil(Number(value))
  return Number.isSafeInteger(secs) && secs >= 1 ? secs : null
}

function readRetryAfterHeader(res) {
  const headers = res?.headers
  if (!headers) return null
  const raw =
    typeof headers.get === 'function'
      ? (headers.get('Retry-After') ?? headers.get('retry-after'))
      : (headers['Retry-After'] ?? headers['retry-after'])
  return parsePositiveSeconds(raw)
}

function defaultCodeForStatus(status) {
  if (status === 429) return 'FAUCET_RATE_LIMITED'
  if (status === 503) return 'FAUCET_UNAVAILABLE'
  if (status === 400) return 'FAUCET_BAD_REQUEST'
  return 'VF_FAUCET_FAILED'
}

async function parseErrorPayload(res) {
  let rawText = ''
  let parsed = null
  if (typeof res?.text === 'function') {
    rawText = await res.text()
    if (rawText) {
      try {
        const candidate = JSON.parse(rawText)
        if (candidate && typeof candidate === 'object') parsed = candidate
      } catch {
        // Plain-text error body; keep rawText as fallback message.
      }
    }
  } else if (typeof res?.json === 'function') {
    try {
      const candidate = await res.json()
      if (candidate && typeof candidate === 'object') parsed = candidate
    } catch {
      // Ignore malformed JSON.
    }
  }
  const code =
    typeof parsed?.code === 'string' && parsed.code.length > 0
      ? parsed.code
      : defaultCodeForStatus(res?.status)
  const retryAfterSeconds =
    parsePositiveSeconds(parsed?.retryAfterSeconds) ?? readRetryAfterHeader(res)
  const detail = parsed?.error || rawText || code
  return { code, retryAfterSeconds, detail, parsed }
}

/**
 * Dispense `amount` (base units, bigint) of test USDC to `to` (G or C address) by looping the
 * 100-cap faucet. Stops early when the server reports its daily cap / rate limit (HTTP 429).
 * Never throws on a reached-cap — returns what was dispensed plus `code` and `retryAfterSeconds`
 * so the UI can show partial success and cooldown guidance.
 *
 * @returns {Promise<{
 *   dispensed: bigint,
 *   calls: number,
 *   lastHash: string|null,
 *   capped: boolean,
 *   code?: string,
 *   retryAfterSeconds?: number|null
 * }>}
 * @throws {FaucetClientError} on non-429 HTTP failures (including 400 NO_USDC_TRUSTLINE, 503
 *   FAUCET_GLOBAL_DAILY_CAP / FAUCET_NOT_CONFIGURED, 502) with `status`, `code`, and
 *   `retryAfterSeconds` populated.
 */
export async function getTestUsdc({ to, amount = PER_CALL_BASE_UNITS, fetchImpl = fetch }) {
  let target = typeof amount === 'bigint' ? amount : BigInt(amount)
  if (target <= 0n) target = PER_CALL_BASE_UNITS
  let dispensed = 0n
  let calls = 0
  let lastHash = null

  while (dispensed < target) {
    const perCall =
      target - dispensed < PER_CALL_BASE_UNITS ? target - dispensed : PER_CALL_BASE_UNITS
    const res = await fetchImpl(FAUCET_PROXY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'dispense', to, amount: perCall.toString() }),
    })
    if (res.status === 429) {
      const { code, retryAfterSeconds } = await parseErrorPayload(res)
      return { dispensed, calls, lastHash, capped: true, code, retryAfterSeconds }
    }
    if (!res.ok) {
      const { code, retryAfterSeconds, detail } = await parseErrorPayload(res)
      throw new FaucetClientError(`Faucet failed (${res.status}): ${detail}`, {
        status: res.status,
        code,
        retryAfterSeconds,
      })
    }
    const out = await res.json()
    if (out?.configured === false) {
      throw new FaucetClientError('Faucet is not configured on this server.', {
        status: res.status,
        code: out?.code ?? 'FAUCET_NOT_CONFIGURED',
        retryAfterSeconds:
          parsePositiveSeconds(out?.retryAfterSeconds) ?? readRetryAfterHeader(res),
      })
    }
    if (out?.status !== 'SUCCESS') {
      throw new FaucetClientError(
        `Faucet transfer was not confirmed (${out?.status ?? 'unknown'}).`,
        {
          status: res.status,
          code: 'VF_FAUCET_UNCONFIRMED',
          retryAfterSeconds: null,
        }
      )
    }
    dispensed += perCall
    calls += 1
    lastHash = out?.hash ?? lastHash
  }
  return { dispensed, calls, lastHash, capped: false }
}
