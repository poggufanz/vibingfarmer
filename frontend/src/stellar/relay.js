// Client helper for the gasless fee-bump relay. Pure fetch — no SDK, no secrets.
// The worker (sub-project 3) builds + signs the inner deposit tx and calls submitViaRelay
// with its base64 XDR. The server wraps it in a fee-bump and pays the XLM.

import { RELAY_PROXY_URL } from './config.js'

/** Upper bound applied to any parsed Retry-After value (seconds). */
export const MAX_RETRY_AFTER_SECONDS = 300

function responseHeader(res, name) {
  const headers = res?.headers
  if (!headers) return null
  if (typeof headers.get === 'function') {
    try {
      const value = headers.get(name)
      if (value != null) return value
    } catch {
      // Fall through to the plain-object shape used by test doubles.
    }
  }
  const wanted = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted && headers[key] != null) return headers[key]
  }
  return null
}

/**
 * Parse a Retry-After header value (delta-seconds or HTTP-date) into clamped whole seconds.
 * Returns null for a missing or unparseable value; never returns a negative / unbounded delay.
 */
export function parseRetryAfter(value, nowMs = Date.now()) {
  let raw = value
  if (Array.isArray(raw)) raw = raw[0]
  if (raw == null) return null
  const text = String(raw).trim()
  if (!text) return null
  let seconds
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    seconds = Math.ceil(Number(text))
  } else {
    const at = Date.parse(text)
    if (!Number.isFinite(at)) return null
    seconds = Math.ceil((at - nowMs) / 1000)
  }
  if (!Number.isFinite(seconds)) return null
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(0, Math.floor(seconds)))
}

function retryAfterFromResponse(res) {
  return parseRetryAfter(responseHeader(res, 'Retry-After'))
}

function waitHintSeconds(retryAfterSeconds, { prefix = 'Try again' } = {}) {
  if (retryAfterSeconds == null) return ''
  if (retryAfterSeconds === 0) return `${prefix} now.`
  return `${prefix} in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}.`
}

function finishMessage(base, sentence = '') {
  let message = String(base).trimEnd()
  if (sentence) {
    message = /[.!?]$/.test(message) ? `${message} ${sentence}` : `${message}. ${sentence}`
  } else if (!/[.!?]$/.test(message)) {
    message += '.'
  }
  return message
}

function attachRetryMeta(error, status, retryAfterSeconds) {
  error.status = status
  error.retryAfterSeconds = retryAfterSeconds
  return error
}

/** The relay was reachable and REFUSED this transaction. Distinct from "no relay here". */
export class RelayRejectedError extends Error {
  constructor(message, status, { retryAfterSeconds = null } = {}) {
    super(message)
    this.name = 'RelayRejectedError'
    attachRetryMeta(this, status, retryAfterSeconds)
  }
}

/** The submit POST may have reached the relay, but its chain outcome is not proven yet. */
export class RelaySubmissionUnknownError extends Error {
  constructor(message, result = null, cause, { status = null, retryAfterSeconds = null } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'RelaySubmissionUnknownError'
    this.code = 'VF_SUBMISSION_UNKNOWN'
    this.submission = 'unknown'
    this.result = result
    attachRetryMeta(this, status, retryAfterSeconds)
  }
}

/**
 * Submit an agent-signed inner Soroban transaction (base64 XDR) to the gasless relay.
 *
 * Three outcomes callers MUST NOT confuse:
 *   • null  — the relay definitively answered "unconfigured"; no submit was accepted.
 *   • RelayRejectedError — the relay explicitly refused the transaction.
 *   • RelaySubmissionUnknownError — the submit response was lost or did not prove a final result.
 *
 * A submit is NEVER retried automatically: a network error, 409, or 503 cannot prove that the
 * transaction was not accepted, so retrying could submit the same movement twice. Callers decide
 * after checking the chain.
 *
 * These used to both return null, so a policy refusal silently became a user-paid submit that the
 * user could never afford — surfacing as a bogus balance error while destroying the real reason.
 * @param {{ xdr: string, signal?: AbortSignal }} p
 * @returns {Promise<{ hash: string, status: string, relayer?: string } | null>}
 * @throws {RelayRejectedError|RelaySubmissionUnknownError}
 */
export async function submitViaRelay({ xdr, signal }) {
  let res
  try {
    res = await fetch(RELAY_PROXY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'submit', xdr }),
      ...(signal ? { signal } : {}),
    })
  } catch (cause) {
    throw new RelaySubmissionUnknownError(
      'Lost contact with the Stellar relay after submission. Check the chain before retrying.',
      null,
      cause
    )
  }
  let d = null
  try {
    d = await res.json()
  } catch {
    d = null // a non-JSON body must not mask the status code below
  }
  const status = Number.isInteger(res.status) ? res.status : null
  const retryAfterSeconds = retryAfterFromResponse(res)
  const result = Object.fromEntries(
    ['hash', 'status', 'relayer', 'duplicate']
      .filter((field) => Object.prototype.hasOwnProperty.call(d || {}, field))
      .map((field) => [field, d[field]])
  )
  const cleanUnconfigured =
    res.status === 503 &&
    d?.configured === false &&
    d?.error === 'Stellar relay not configured' &&
    Object.keys(d).length === 2
  if (cleanUnconfigured) return null

  const unknown = (message) =>
    new RelaySubmissionUnknownError(
      message,
      Object.keys(result).length > 0 ? result : null,
      undefined,
      { status, retryAfterSeconds }
    )

  if (!res.ok && res.status >= 400 && res.status < 500 && res.status !== 409) {
    throw new RelayRejectedError(
      finishMessage(
        `The Stellar relay refused this transaction (HTTP ${res.status}): ${
          d?.error || 'no reason given'
        }`,
        waitHintSeconds(retryAfterSeconds)
      ),
      res.status,
      { retryAfterSeconds }
    )
  }
  if (!res.ok || d?.submission === 'unknown' || d?.error || d?.configured === false) {
    const wait =
      retryAfterSeconds == null
        ? ''
        : `The relay asked to wait ${retryAfterSeconds} second${
            retryAfterSeconds === 1 ? '' : 's'
          } before the next request.`
    throw unknown(
      finishMessage(
        `The Stellar relay returned an unproved submission outcome (HTTP ${
          status ?? 'unknown'
        }): ${d?.error || 'no terminal result'}`,
        ['Check the chain before retrying.', wait].filter(Boolean).join(' ')
      )
    )
  }
  const hashProven = typeof result.hash === 'string' && result.hash.length > 0
  if (!hashProven || !['SUCCESS', 'FAILED'].includes(result.status)) {
    throw unknown(
      finishMessage(
        `The Stellar relay returned an unproved submission outcome${
          result.status ? ` (${result.status})` : ''
        }`,
        'Check the chain before retrying.'
      )
    )
  }
  return result
}

const RELAYER_ADDRESS_CACHE_MS = 5 * 60_000
const RELAYER_ADDRESS_MAX_ATTEMPTS = 3
const RELAYER_ADDRESS_RETRY_DELAY_MS = 250
const RELAYER_ADDRESS_MAX_WAIT_MS = 3000
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let relayerAddressCache = null // { address, at }
let relayerAddressInFlight = null

/** Test helper: drop the cached relayer address and any shared in-flight request. */
export function _clearRelayerAddressCache() {
  relayerAddressCache = null
  relayerAddressInFlight = null
}

/**
 * Relayer (fee source) public key — fund it with testnet XLM. null if unconfigured.
 * Successful results are cached for at most 5 minutes; concurrent callers share one fetch.
 * Failures are never cached so the next call can retry. This is a read-only action, so transient
 * network/429/5xx failures are retried automatically (bounded attempts, honoring Retry-After).
 * @param {{ sleep?: (ms:number) => Promise<void> }} [options]
 * @returns {Promise<string | null>}
 */
export async function getRelayerAddress(options = {}) {
  const { sleep = defaultSleep } = options || {}
  const now = Date.now()
  if (relayerAddressCache) {
    const age = now - relayerAddressCache.at
    if (age >= 0 && age < RELAYER_ADDRESS_CACHE_MS) return relayerAddressCache.address
  }
  if (relayerAddressInFlight) return relayerAddressInFlight

  let pending
  pending = (async () => {
    let waitedMs = 0
    try {
      for (let attempt = 1; attempt <= RELAYER_ADDRESS_MAX_ATTEMPTS; attempt += 1) {
        try {
          const res = await fetch(RELAY_PROXY_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'wallet' }),
          })
          if (res.ok) {
            const d = await res.json()
            const address = d?.address || null
            if (address) relayerAddressCache = { address, at: Date.now() }
            return address
          }
          const retryAfterSeconds = retryAfterFromResponse(res)
          const retryable = res.status === 429 || (res.status >= 500 && res.status <= 599)
          if (!retryable || attempt >= RELAYER_ADDRESS_MAX_ATTEMPTS) return null
          const delayMs =
            retryAfterSeconds != null
              ? retryAfterSeconds * 1000
              : RELAYER_ADDRESS_RETRY_DELAY_MS * attempt
          if (delayMs > RELAYER_ADDRESS_MAX_WAIT_MS - waitedMs) return null
          await sleep(delayMs)
          waitedMs += delayMs
        } catch {
          if (attempt >= RELAYER_ADDRESS_MAX_ATTEMPTS) return null
          const delayMs = RELAYER_ADDRESS_RETRY_DELAY_MS * attempt
          if (delayMs > RELAYER_ADDRESS_MAX_WAIT_MS - waitedMs) return null
          await sleep(delayMs)
          waitedMs += delayMs
        }
      }
      return null
    } finally {
      if (relayerAddressInFlight === pending) relayerAddressInFlight = null
    }
  })()
  relayerAddressInFlight = pending
  return pending
}
