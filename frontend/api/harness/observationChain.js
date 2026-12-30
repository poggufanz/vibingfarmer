import {
  Account,
  Address,
  Contract,
  Networks,
  TransactionBuilder,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk/base'
import { utilizationBps } from '../../../keeper/src/apr.js'
import { STELLAR_NETWORK, SOROBAN_BLEND_USDC_ADDRESS as usdc } from '../../src/stellar/config.js'

// Two sequential stages (config -> oracle), each with at most two attempts.
// The shared deadline may cut any attempt short, leaving other fields intact.
const ATTEMPT_MS = 1500
const RETRY = Symbol('retry')
const SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const address = (id) => new Address(id).toScVal()

async function request(fetchImpl, url, body, signal) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal,
    redirect: 'manual',
  })
  if (signal.aborted || response.status !== 200) {
    // Release the connection without waiting for a discarded body or retrying a redirect.
    response.body?.cancel().catch(() => {})
    return !signal.aborted && [408, 429, 500, 502, 503, 504].includes(response.status)
      ? RETRY
      : null
  }
  const reply = await response.json()
  if (reply?.jsonrpc !== '2.0' || reply.id !== 1) return null
  const { result, error } = reply
  if (error != null || result?.error != null) {
    const message = error?.message ?? result?.error
    return typeof message === 'string' && /preflight queue (?:is )?full/i.test(message)
      ? RETRY
      : null
  }
  const encoded = result?.results?.[0]?.xdr
  if (
    !Array.isArray(result?.results) ||
    result.results.length !== 1 ||
    typeof encoded !== 'string' ||
    result.restorePreamble
  )
    return null
  try {
    return xdr.ScVal.fromXDR(encoded, 'base64')
  } catch {
    return null
  }
}

async function attempt(fetchImpl, url, body, signal) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, ATTEMPT_MS)
  let onAbort
  try {
    // Some injected transports ignore abort while consuming the body.
    const expired = new Promise((resolve) => {
      onAbort = () => resolve(RETRY)
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    return await Promise.race([expired, request(fetchImpl, url, body, controller.signal)])
  } catch (error) {
    return error instanceof SyntaxError || error?.name === 'AbortError' ? null : RETRY
  } finally {
    clearTimeout(timer)
    controller.signal.removeEventListener('abort', onAbort)
    signal.removeEventListener('abort', abort)
  }
}

function field(value, key) {
  if (value?.switch().name !== 'scvMap') return null
  return value
    .map()
    ?.find(
      (entry) => entry.key().switch().name === 'scvSymbol' && entry.key().sym().toString() === key
    )
    ?.val()
}

function integer(value, min = 0n) {
  if (value?.switch().name !== 'scvI128') return null
  const n = scValToNative(value)
  return n >= min ? n : null
}

function utilization(reserve) {
  const data = field(reserve, 'data')
  const asset = field(reserve, 'asset')
  if (asset?.switch().name !== 'scvAddress' || scValToNative(asset) !== usdc) return null
  const parsed = {}
  for (const key of ['b_supply', 'd_supply', 'b_rate', 'd_rate']) {
    parsed[key] = integer(field(data, key), key === 'd_supply' ? 0n : 1n)
    if (parsed[key] === null) return null
  }
  const bps = utilizationBps({ data: parsed })
  return Number.isInteger(bps) && bps >= 0 && bps <= 10000 ? bps : null
}

const unavailable = { oracle: null, oracleReason: 'oracle-unavailable' }

async function readOracle(call, pool, now) {
  const target = field(await call(pool, 'get_config'), 'oracle')
  if (target?.switch().name !== 'scvAddress') return unavailable
  const id = scValToNative(target)
  if (!id.startsWith('C')) return unavailable
  const asset = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), address(usdc)])
  const [quote, scale] = await Promise.all([call(id, 'lastprice', asset), call(id, 'decimals')])
  const price = integer(field(quote, 'price'), 1n)
  const time = field(quote, 'timestamp')
  if (price === null || time?.switch().name !== 'scvU64' || scale?.switch().name !== 'scvU32')
    return unavailable
  const decimals = scale.u32()
  const timestamp = Number(time.u64().toString())
  if (
    decimals > 255 ||
    !Number.isSafeInteger(timestamp) ||
    timestamp <= 0 ||
    !Number.isSafeInteger(now)
  )
    return unavailable
  const age = Math.floor(now / 1000) - timestamp
  if (age > 600 || age < -60) return { oracle: null, oracleReason: 'stale' }
  return { oracle: { price: String(price), decimals, timestamp }, oracleReason: null }
}

export async function readLivePool({ rpcUrl, network, pool, vault, fetchImpl, signal, now }) {
  if (network !== 'stellar-testnet' || STELLAR_NETWORK !== 'testnet' || signal.aborted || !rpcUrl) {
    return { utilizationBps: null, freeBalanceUnits: null, ppsUnits: null, ...unavailable }
  }
  async function call(id, method, ...args) {
    if (signal.aborted) return null
    // Simulation only. A fresh placeholder sequence avoids any account lookup.
    let body
    try {
      const transaction = new TransactionBuilder(new Account(SOURCE, '0'), {
        networkPassphrase: Networks.TESTNET,
        fee: '100',
      })
        .addOperation(new Contract(id).call(method, ...args))
        .setTimeout(0)
        .build()
        .toXDR()
      body = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'simulateTransaction',
        params: { transaction },
      })
    } catch {
      return null
    }
    for (let i = 0; i < 2 && !signal.aborted; i++) {
      const value = await attempt(fetchImpl, rpcUrl, body, signal)
      if (signal.aborted) return null
      if (value !== RETRY) return value
    }
    return null
  }
  const [reserve, balance, pps, oracle] = await Promise.all([
    call(pool, 'get_reserve', address(usdc)),
    call(usdc, 'balance', address(pool)),
    call(vault, 'price_per_share'),
    readOracle(call, pool, now).catch(() => unavailable),
  ])
  return {
    utilizationBps: utilization(reserve),
    freeBalanceUnits: integer(balance)?.toString() ?? null,
    ppsUnits: integer(pps, 1n)?.toString() ?? null,
    ...oracle,
  }
}
