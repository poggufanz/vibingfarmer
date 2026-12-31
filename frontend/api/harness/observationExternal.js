import {
  NO_RELEVANT_NEWS,
  typedNewsFromSearchData,
  unknownNewsRecord,
  sanitizeNewsSignals,
} from '../../src/strategy/newsSignal.js'

const PRICE_TTL = 60
const NEWS_TTL = 7200
const FAILURE_TTL = 3600
const NEWS_KEY = 'news-v3'
// Per-isolate markers only. Never share request-bound I/O between Pages events.
const refreshingNews = new Set()
const positive = (n) => Number.isFinite(n) && n > 0

// Provider strings never accept exponents. Only finite JS numbers and the
// validated oracle can introduce exponents into units().
function amount(s, limit = 96) {
  return typeof s === 'string' && s.length <= limit && /^\d+(?:\.\d+)?$/.test(s) && /[1-9]/.test(s)
    ? s
    : null
}

function referenceAmount(value) {
  if (positive(value)) return value
  // Allow room for a numeric sample's fractional digits and the half-unit median.
  return value && typeof value === 'object' && Object.keys(value).length === 1
    ? amount(value.decimal, 430)
    : null
}

function units(values) {
  const parts = values.map((value) => {
    const [base, exponent = '0'] = String(value).split('e')
    const [whole, fraction = ''] = base.split('.')
    return [BigInt(whole + fraction), fraction.length - Number(exponent)]
  })
  const scale = Math.max(0, ...parts.map(([, digits]) => digits))
  return { scale, atoms: parts.map(([n, digits]) => n * 10n ** BigInt(scale - digits)) }
}

export function computeDivergenceBps(oracle, referenceValue) {
  const { price, decimals, timestamp } = oracle ?? {}
  const reference = referenceAmount(referenceValue)
  if (
    !reference ||
    typeof price !== 'string' ||
    !/^\d{1,39}$/.test(price) ||
    BigInt(price) === 0n ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 255 ||
    !Number.isSafeInteger(timestamp) ||
    timestamp <= 0
  )
    return null
  const {
    atoms: [a, b],
  } = units([price + 'e-' + decimals, reference])
  const delta = a > b ? a - b : b - a
  const result = Number((delta * 10000n + b - 1n) / b)
  return Number.isSafeInteger(result) ? result : null
}

// Race even transports that ignore AbortSignal. Cache operations have no native signal.
async function bounded(parent, ms, work) {
  if (parent?.aborted) return null
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timeout = new Promise((resolve) =>
    controller.signal.addEventListener('abort', () => resolve(null), { once: true })
  )
  parent?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, ms)
  try {
    return await Promise.race([timeout, work(controller.signal)])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener('abort', abort)
  }
}

async function json(response, signal, reviver) {
  if (!response) return null
  let reader
  const cancel = async () => {
    try {
      if (reader) await reader.cancel()
      else await response.body?.cancel()
    } catch {
      /* locked by json(); fetch signal cancels the reader */
    }
  }
  if (signal.aborted || !response.ok || response.status !== 200) {
    void cancel()
    return null
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    // Cache responses are independent of fetch's AbortSignal. Keep the reader
    // so an abort can also stop a locked stream, and bound untrusted payloads.
    if (!response.body?.getReader) return reviver ? null : await response.json()
    reader = response.body.getReader()
    const decoder = new TextDecoder()
    let text = ''
    let bytes = 0
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) return signal.aborted ? null : JSON.parse(text + decoder.decode(), reviver)
      bytes += value.byteLength
      if (bytes > 512 * 1024) {
        void cancel()
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
    return null
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

function request({ fetchImpl = fetch, signal }, url, { timeoutMs = 1200, ...init } = {}, reviver) {
  return bounded(signal, timeoutMs, async (local) =>
    json(await fetchImpl(url, { ...init, redirect: 'manual', signal: local }), local, reviver)
  )
}

function key({ origin = 'https://vibing-farmer.pages.dev' }, kind) {
  return new Request(new URL('/__shadow/v1/' + kind, new URL(origin).origin))
}
async function read(options, kind) {
  const { cache, signal, now } = options
  if (!cache) return null
  return bounded(signal, 50, async (local) => {
    const entry = await json(await cache.match(key(options, kind)), local)
    if (
      !Number.isSafeInteger(entry?.fetchedAt) ||
      entry.fetchedAt < 0 ||
      entry.fetchedAt > now ||
      !Number.isSafeInteger(entry.ttl) ||
      now - entry.fetchedAt >= entry.ttl * 1000
    )
      return null
    return entry
  })
}
async function write(options, kind, ttl, data) {
  const { cache, signal, now } = options
  if (!cache) return
  await bounded(signal, 50, () =>
    cache.put(
      key(options, kind),
      Response.json(
        { ...data, fetchedAt: now, ttl },
        { headers: { 'Cache-Control': 'public, max-age=' + ttl } }
      )
    )
  )
}

const feeds = [
  [
    'https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=usd',
    (d) => d?.['usd-coin']?.usd ?? null,
    // Only a positive finite JSON number can supply a source token. Together
    // with the length cap this bounds the exponent used by units().
    (key, value, context) => {
      if (key !== 'usd') return value
      if (!positive(value)) return null
      const token = context?.source ?? String(value)
      return token.length <= 96 ? token.toLowerCase() : null
    },
  ],
  [
    'https://api.kraken.com/0/public/Ticker?pair=USDCUSD',
    (d) => {
      const trades = d?.result?.USDCUSD?.c
      return Array.isArray(d?.error) && !d.error.length && Array.isArray(trades)
        ? amount(trades[0])
        : null
    },
  ],
  [
    'https://api.coinbase.com/v2/prices/USDC-USD/spot',
    (d) => {
      const data = d?.data
      return data?.currency === 'USD' && (data.base === undefined || data.base === 'USDC')
        ? amount(data.amount)
        : null
    },
  ],
]

export async function getReferencePrice(options) {
  const cached = await read(options, 'price-v3')
  if (cached?.ttl === PRICE_TTL && referenceAmount(cached.value))
    return { value: cached.value, reason: null }
  const samples = await Promise.all(
    feeds.map(async ([url, parse, reviver]) => parse(await request(options, url, {}, reviver)))
  )
  const valid = samples.filter((sample) => sample !== null)
  if (valid.length < 2 || options.signal?.aborted)
    return { value: null, reason: 'reference-unavailable' }
  const { scale, atoms } = units(valid)
  atoms.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const low = atoms[0],
    high = atoms.at(-1)
  const twiceMedian = atoms.length === 2 ? low + high : 2n * atoms[1]
  if ((high - low) * 200n > twiceMedian) return { value: null, reason: 'reference-disagreement' }
  // Keep the numeric interface whenever its shortest decimal is exact.
  const digits = String(twiceMedian * 5n).padStart(scale + 2, '0')
  const decimal = digits.slice(0, -scale - 1) + '.' + digits.slice(-scale - 1)
  const numeric = Number(decimal)
  const {
    atoms: [exact, roundTrip],
  } = units([decimal, numeric])
  const value = exact === roundTrip ? numeric : { decimal }
  await write(options, 'price-v3', PRICE_TTL, { value })
  return { value, reason: null }
}

function newsResult(news) {
  return { news, reason: news.status === 'known' ? null : 'news-unavailable' }
}

// Rebuild cached records from the closed signal vocabulary. Never forward arbitrary
// cache fields, even URLs (which can contain credentials or echoed prose).
function cachedNews(entry) {
  if (!entry?.news) return null
  const { news, ttl, fetchedAt: now } = entry
  let expected
  if (ttl === FAILURE_TTL) {
    const reason = news.reasonCode === NO_RELEVANT_NEWS ? NO_RELEVANT_NEWS : undefined
    expected = unknownNewsRecord({ now, reason })
  } else if (ttl === NEWS_TTL && Array.isArray(news.signals)) {
    const signals = sanitizeNewsSignals(news.signals)
    expected = typedNewsFromSearchData({ answer: signals.join(' ') || 'quiet' }, { now })
  } else return null
  return Object.keys(news).length === Object.keys(expected).length &&
    Object.keys(expected).every((k) => JSON.stringify(expected[k]) === JSON.stringify(news[k]))
    ? expected
    : null
}

export async function getTypedNews(options) {
  const { apiKey, signal } = options
  const unknown = unknownNewsRecord({ now: options.now })
  if (typeof apiKey !== 'string' || !apiKey.trim() || signal?.aborted) return newsResult(unknown)
  const marker = key(options, NEWS_KEY).url
  const leader = !refreshingNews.has(marker)
  if (leader) refreshingNews.add(marker)
  try {
    const cached = cachedNews(await read(options, NEWS_KEY))
    if (cached) return newsResult(cached)
    if (!leader) return newsResult(unknown)
    return await refreshNews(options, unknown)
  } finally {
    if (leader) refreshingNews.delete(marker)
  }
}

async function refreshNews(options, unknown) {
  const { now, apiKey, signal } = options
  const data = await request(options, 'https://api.tavily.com/search', {
    timeoutMs: 5000,
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: 'USDC Circle Stellar Blend Protocol updates',
      time_range: 'week',
      filter_by_published_date: true,
      search_depth: 'basic',
      topic: 'news',
      max_results: 5,
    }),
  })
  // Require actual article text. A standalone generated answer is not evidence.
  const typed =
    Array.isArray(data?.results) && !signal?.aborted
      ? typedNewsFromSearchData(data, { now, runnerRelevantOnly: true })
      : unknown
  const news = { ...typed, sources: [], sourceCount: 0 }
  await write(options, NEWS_KEY, news.status === 'known' ? NEWS_TTL : FAILURE_TTL, { news })
  return newsResult(news)
}
