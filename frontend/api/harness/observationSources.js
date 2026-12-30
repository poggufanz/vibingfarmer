import { typedNewsFromSearchData } from '../../src/strategy/newsSignal.js'
import { readContract, rpcServer } from '../../src/stellar/client.js'

export const OBSERVATION_TIMEOUT_MS = 1500
export const OBSERVATION_DEADLINE_MS = 2200
export const OBSERVATION_RETRY_COUNT = 1
export const ORACLE_MAX_AGE_SECONDS = 600
export const ORACLE_MAX_FUTURE_SECONDS = 60
export const PRICE_CACHE_TTL_SECONDS = 60
export const NEWS_CACHE_TTL_SECONDS = 7200
export const NEWS_FAILURE_TTL_SECONDS = 600
export const NEWS_QUERY = 'USDC stablecoin market risk depeg exploit'

const transient = (e) => e?.name === 'AbortError' || /timeout|network|temporar|503|502|429/i.test(String(e?.message || e))
const withTimeout = async (fn, ms = OBSERVATION_TIMEOUT_MS) => {
  const c = new AbortController(); const timer = setTimeout(() => c.abort(), ms)
  try { return await fn(c.signal) } finally { clearTimeout(timer) }
}
export async function retryRead(fn, retries = OBSERVATION_RETRY_COUNT) {
  for (let i = 0; ; i += 1) { try { return await fn() } catch (e) { if (i >= retries || !transient(e)) throw e } }
}


export function createFetchChainReader({ rpcUrl, pool, vault, oracleAddress, fetchImpl = fetch, transportFactory }) {
  let serverPromise
  const server = async () => {
    if (!serverPromise) serverPromise = transportFactory ? transportFactory({ rpcUrl, fetchImpl }) : (rpcUrl ? import('@stellar/stellar-sdk').then(({ rpc }) => new rpc.Server(rpcUrl, { allowHttp: false })) : rpcServer())
    return serverPromise
  }
  return async (name, addresses = {}) => {
    const target = name === 'oracleLastPrice' || name === 'oracleDecimals' ? oracleAddress : (name === 'poolBalance' ? (addresses.pool || pool) : (addresses.vault || vault))
    const method = name === 'poolBalance' ? 'balance' : name
    if (!target) throw new Error('missing contract address')
    const value = await readContract({ contract: target, method, args: [], server: await server() })
    return value
  }
}
export async function readChain({ chainReader, network, pool, vault, deadlineMs = OBSERVATION_DEADLINE_MS }) {
  if (!chainReader) throw new Error('chain reader unavailable')
  const calls = ['get_reserve', 'poolBalance', 'price_per_share', 'get_config', 'oracleLastPrice', 'oracleDecimals']
  const values = await Promise.race([Promise.all(calls.map((name) => retryRead(() => chainReader(name, { network, pool, vault })))), new Promise((_, reject) => setTimeout(() => reject(new Error('observation deadline')), deadlineMs))])
  const [reserve, poolBalance, pps, config, oraclePrice, oracleDecimals] = values
  const utilizationBps = Number.isSafeInteger(config?.utilizationBps) ? config.utilizationBps :
    Number.isSafeInteger(reserve?.utilizationBps) ? reserve.utilizationBps : null
  return { reserve, poolBalance, pps, config, oraclePrice, oracleDecimals, utilizationBps }
}

export function median(values) { const a = [...values].sort((x, y) => x - y); return a[Math.floor(a.length / 2)] }
export async function referencePrice({ fetchImpl = fetch, cache, now = Date.now(), deadline = Infinity }) {
  const cacheKey = typeof Request !== 'undefined' ? new Request('https://vf-cache.invalid/usdc-reference-v1') : null
  if (cache?.match && cacheKey) { const hit = await cache.match(cacheKey); if (hit) { const entry = await hit.json(); if (entry && Number.isFinite(entry.fetchedAt) && entry.fetchedAt <= now && now - entry.fetchedAt <= PRICE_CACHE_TTL_SECONDS * 1000 && entry.ttl === PRICE_CACHE_TTL_SECONDS && (entry.value === null || Number.isFinite(entry.value)) && (entry.reason === null || typeof entry.reason === 'string')) return { value: entry.value, reason: entry.reason || null } } }
  const sources = [
    ['coingecko', 'https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=usd'],
    ['kraken', 'https://api.kraken.com/0/public/Ticker?pair=USDCUSD'],
    ['coinbase', 'https://api.coinbase.com/v2/prices/USDC-USD/spot'],
  ]
  const vals = await Promise.all(sources.map(async ([name, url]) => { try { if (Date.now() >= deadline) throw Error('deadline')
    const r = await withTimeout((signal) => fetchImpl(url, { signal }), 1200); if (!r.ok) throw Error(String(r.status)); const j = await r.json()
    const n = Number(j?.usd ?? j?.result?.USDCUSD?.c?.[0] ?? j?.data?.amount); return Number.isFinite(n) && n > 0 ? { name, value: n } : null
  } catch { return null } }))
  const valid = vals.filter(Boolean).map((x) => x.value); if (valid.length < 2) return { value: null, reason: 'insufficient-reference-sources' }
  const med = median(valid); const rangeBps = ((Math.max(...valid) - Math.min(...valid)) / med) * 10000
  const out = rangeBps <= 100 ? { value: med, reason: null } : { value: null, reason: 'reference-disagreement' }
  if (cache?.put && cacheKey) await cache.put(cacheKey, new Response(JSON.stringify({ ...out, fetchedAt: now, ttl: PRICE_CACHE_TTL_SECONDS }), { headers: { 'cache-control': `max-age=${PRICE_CACHE_TTL_SECONDS}` } }))
  return out
}
export function oracleDivergenceBps(oracle, reference) { if (!(oracle > 0) || !(reference > 0)) return null; return Math.ceil(Math.abs(oracle - reference) / reference * 10000) }

export async function fetchNews({ fetchImpl = fetch, cache, apiKey, now = Date.now(), deadline = Infinity }) {
  const cacheKey = typeof Request !== 'undefined' ? new Request('https://vf-cache.invalid/news-risk-v1') : null
  if (cache?.match && cacheKey) { try { const hit = await cache.match(cacheKey); if (hit) { const entry = await hit.json(); const ttl = entry.ok ? NEWS_CACHE_TTL_SECONDS : NEWS_FAILURE_TTL_SECONDS; if (Number.isFinite(entry.fetchedAt) && entry.fetchedAt <= now && entry.ttl === ttl && now - entry.fetchedAt <= ttl * 1000 && entry.value && typeof entry.value === 'object' && (entry.value.status === 'known' || entry.value.status === 'unknown')) return entry.value } } catch {} }
  const unknown = { status: 'unknown', riskType: 'unknown', severity: 'unknown', turbulence: 'unknown', signals: ['news-unavailable'] }
  if (!apiKey) return { news: unknown, reason: 'news-unavailable' }
  try { if (Date.now() >= deadline) throw Error('deadline'); const r = await withTimeout((signal) => fetchImpl('https://api.tavily.com/search', { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ api_key: apiKey, query: NEWS_QUERY }) }), 1500); if (!r.ok) throw Error(String(r.status)); const value = typedNewsFromSearchData(await r.json(), { now, source: 'tavily' }); if (cache?.put && cacheKey) await cache.put(cacheKey, new Response(JSON.stringify({ ok: true, fetchedAt: now, ttl: NEWS_CACHE_TTL_SECONDS, value }), { headers: { 'cache-control': `max-age=${NEWS_CACHE_TTL_SECONDS}` } })); return { news: value, reason: null } } catch { if (cache?.put && cacheKey) await cache.put(cacheKey, new Response(JSON.stringify({ ok: false, fetchedAt: now, ttl: NEWS_FAILURE_TTL_SECONDS, value: unknown }), { headers: { 'cache-control': `max-age=${NEWS_FAILURE_TTL_SECONDS}` } })); return { news: unknown, reason: 'news-unavailable' } }
}
