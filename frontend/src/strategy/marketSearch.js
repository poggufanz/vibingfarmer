// marketSearch.js
// Fetches live DeFi market context via Tavily before strategy generation and
// converts it at the boundary into a TYPED record (newsSignal.js). Raw web prose
// never leaves this module; failures return status 'unknown' (never calm/no-op
// null), and the cache stores typed records only.
import { loadSettings } from '../store/settingsStore.js'
import { typedNewsFromSearchData, unknownNewsRecord } from './newsSignal.js'

const TAVILY_DIRECT_URL = 'https://api.tavily.com/search'
const SEARCH_PROXY_URL = '/api/search'
const TAVILY_TIMEOUT_MS = 8000
const MARKET_CACHE_TTL_MS = 10 * 60 * 1000
const marketContextCache = new Map()
let cacheGeneration = 0

function keyDigest(value) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16)
}

export function clearMarketContextCache() {
  cacheGeneration += 1
  marketContextCache.clear()
}

/**
 * Fetches current DeFi market context relevant to stablecoin yield farming.
 * Returns a typed news record (or null never: failure is status 'unknown').
 * Never throws.
 * @param {'low'|'medium'|'high'} riskLevel
 * @returns {Promise<object>}
 */
export async function fetchMarketContext(riskLevel) {
  const queries = {
    low: 'DeFi stablecoin lending yield safe protocols 2026 current APY',
    medium: 'DeFi yield farming USDC Morpho Aave market conditions 2026',
    high: 'DeFi high yield farming opportunities risks 2026 stablecoin',
  }

  const normalizedRisk = queries[riskLevel] ? riskLevel : 'medium'
  const query = queries[normalizedRisk]
  const userKey = loadSettings().tavilyApiKey || null
  const mode = userKey ? 'direct' : 'proxy'
  const identity = userKey ? keyDigest(userKey) : 'host'
  const cacheKey = `${normalizedRisk}:${mode}:${identity}`
  const now = Date.now()
  const cached = marketContextCache.get(cacheKey)
  if (cached) {
    if (cached.value !== undefined && now - cached.timestamp < MARKET_CACHE_TTL_MS) {
      return cached.value
    }
    if (cached.promise) return cached.promise
    marketContextCache.delete(cacheKey)
  }

  const request = fetchMarketContextUncached(query, userKey)
  const generation = cacheGeneration
  const entry = { promise: request, timestamp: now, generation }
  marketContextCache.set(cacheKey, entry)
  const result = await request
  if (cacheGeneration !== generation || marketContextCache.get(cacheKey) !== entry) {
    return result
  }
  marketContextCache.set(cacheKey, { value: result, timestamp: Date.now() })
  return result
}

async function fetchMarketContextUncached(query, userKey) {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), TAVILY_TIMEOUT_MS)

  const url = userKey ? TAVILY_DIRECT_URL : SEARCH_PROXY_URL
  const payload = {
    query,
    search_depth: 'basic',
    max_results: 3,
    include_answer: true,
  }
  if (userKey) payload.api_key = userKey

  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })

    clearTimeout(timeoutId)

    if (!res.ok) {
      console.warn('[MarketSearch] search proxy error:', res.status)
      return unknownNewsRecord({ now: Date.now(), reason: `http-${res.status}` })
    }

    const data = await res.json()
    return typedNewsFromSearchData(data, { now: Date.now(), source: 'tavily' })
  } catch (err) {
    clearTimeout(timeoutId)
    if (err.name === 'AbortError') {
      console.warn('[MarketSearch] Tavily timeout after 8s - using unknown context')
    } else {
      console.warn('[MarketSearch] Tavily fetch failed:', err.message)
    }
    return unknownNewsRecord({
      now: Date.now(),
      reason: err.name === 'AbortError' ? 'timeout' : 'network-error',
    })
  }
}
