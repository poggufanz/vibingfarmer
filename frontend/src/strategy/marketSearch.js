// marketSearch.js
// Fetches real-time DeFi market context via Tavily before strategy generation.
// Output is injected into Venice AI system prompt as live market intelligence.

import { loadSettings } from '../store/settingsStore.js'

// BYOK-first: when the user pastes a Tavily key in Settings we call Tavily
// directly from the browser with their key. Otherwise we hit the host proxy,
// whose key lives only in the deploy env (api/search.js) — unset on a lockdown
// deploy → 503 → null → static knowledge only (no stranger spends the host key).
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

// Useful for callers that need a fresh session context (and for isolated tests).
export function clearMarketContextCache() {
  cacheGeneration += 1
  marketContextCache.clear()
}

/**
 * Fetches current DeFi market context relevant to stablecoin yield farming.
 * Returns a concise summary string ready to inject into Venice AI prompt.
 * Never throws — on any failure returns null (caller uses static fallback).
 *
 * @param {'low'|'medium'|'high'} riskLevel - user's risk preference
 * @returns {Promise<string|null>} market context summary or null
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
  if (result === null) {
    marketContextCache.delete(cacheKey)
  } else {
    marketContextCache.set(cacheKey, { value: result, timestamp: Date.now() })
  }
  return result
}

async function fetchMarketContextUncached(query, userKey) {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), TAVILY_TIMEOUT_MS)

  // Direct Tavily takes the api_key in the JSON body; the host proxy injects its
  // own server-side key and ignores any client-supplied one.
  const url = userKey ? TAVILY_DIRECT_URL : SEARCH_PROXY_URL
  const payload = {
    query,
    search_depth: 'basic', // basic = faster, cheaper
    max_results: 3, // 3 sources cukup untuk context
    include_answer: true, // Tavily AI summary — inject langsung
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
      return null
    }

    const data = await res.json()

    // Prefer Tavily's AI-generated answer (concise, LLM-ready)
    // Fall back to concatenated snippets from top results
    if (data.answer && data.answer.length > 20) {
      return formatMarketContext(data.answer, data.results)
    }

    if (data.results?.length > 0) {
      const snippets = data.results
        .slice(0, 3)
        .map((r) => `- ${r.title}: ${r.content?.slice(0, 150)}`)
        .join('\n')
      return formatMarketContext(snippets, data.results)
    }

    return null
  } catch (err) {
    clearTimeout(timeoutId)
    if (err.name === 'AbortError') {
      console.warn('[MarketSearch] Tavily timeout after 8s - using static context')
    } else {
      console.warn('[MarketSearch] Tavily fetch failed:', err.message)
    }
    return null
  }
}

/**
 * Formats raw Tavily output into a clean, token-efficient context block
 * ready to inject into Venice AI system prompt.
 */
function formatMarketContext(summary, results = []) {
  const sources = results
    .slice(0, 3)
    .map((r) => r.url)
    .filter(Boolean)
    .join(', ')

  return `## LIVE MARKET CONTEXT (fetched ${new Date().toUTCString()})
${summary}
${sources ? `Sources: ${sources}` : ''}
---`
}
