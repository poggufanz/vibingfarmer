// frontend/src/strategy/newsSignal.js
// Typed news boundary. Web text is classified locally into a closed-vocabulary
// record; raw answers/snippets/titles never travel past this module. Only a
// validated https URL (for display) and an ISO fetch time are kept alongside
// typed risk fields. Failed/empty/malformed reads become status 'unknown', never
// 'calm'.

export const NEWS_SCHEMA = 'vf.news/1'
export const NO_RELEVANT_NEWS = 'no-relevant-news'

// Unicode word edges keep names embedded in words like “préBlend” out.
const RUNNER_NEWS_ENTITY =
  /(?<!\p{ID_Continue})(?:USDC|USD[\p{Zs}\t]+Coin|Circle|Stellar|XLM|Soroban|Blend|BLND|YieldBlox)(?!\p{ID_Continue})/iu

const SAFE_NEWS_TERMS = [
  'hackathon',
  'hackathons',
  'hack-a-thon',
  'hackerone',
  'hackernoon',
  'hacker news',
  'hacker house',
  'hacker houses',
  'drainage',
]
const TURBULENT_KEYWORDS = ['exploit', 'hack', 'depeg', 'collapse', 'insolven', 'drain', 'attack']
const ELEVATED_KEYWORDS = [
  'volatil',
  'uncertain',
  'compress',
  'caution',
  'outflow',
  'liquidat',
  'downturn',
]
const GOVERNANCE_KEYWORDS = ['governance', 'proposal', 'admin key', 'upgrade']
const RISK_TYPES = new Set([
  'none',
  'exploit',
  'depeg',
  'governance',
  'volatility',
  'market',
  'unknown',
])
const SEVERITIES = new Set(['none', 'low', 'medium', 'high', 'unknown'])
const TURBULENCES = new Set(['calm', 'elevated', 'turbulent', 'unknown'])
const ALLOWED_SIGNALS = new Set([
  ...TURBULENT_KEYWORDS,
  ...ELEVATED_KEYWORDS,
  'governance',
  'gas-spike',
  'news-unavailable',
])

export function unknownNewsRecord({
  now = Date.now(),
  reason = 'unavailable',
  source = 'tavily',
} = {}) {
  return {
    schema: NEWS_SCHEMA,
    status: 'unknown',
    source,
    fetchedAt: new Date(now).toISOString(),
    riskType: 'unknown',
    severity: 'unknown',
    turbulence: 'unknown',
    signals: ['news-unavailable'],
    sourceCount: 0,
    sources: [],
    reasonCode: typeof reason === 'string' ? reason.slice(0, 40) : 'unavailable',
  }
}

export function sanitizeHttpsUrl(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw || raw.length > 500) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:') return null
    if (!parsed.hostname || parsed.username || parsed.password) return null
    return parsed.toString()
  } catch {
    return null
  }
}

function classifyCorpus(text) {
  let lower = String(text || '').toLowerCase()
  for (const term of SAFE_NEWS_TERMS) lower = lower.split(term).join(' ')
  lower = lower
    .replace(/(?<![a-z0-9])de[-–—‑−﹣\s]+peg(?:s|ged)?/g, 'depeg')
    .replace(/collaps(?:e|ed|ing)/g, 'collapse')
  const turbulent = TURBULENT_KEYWORDS.filter((k) => lower.includes(k))
  const elevated = ELEVATED_KEYWORDS.filter((k) => lower.includes(k))
  const governance = GOVERNANCE_KEYWORDS.filter((k) => lower.includes(k))
  if (turbulent.length) {
    const riskType = turbulent.some((k) => ['depeg', 'collapse', 'insolven'].includes(k))
      ? 'depeg'
      : turbulent.some((k) => ['exploit', 'hack', 'drain', 'attack'].includes(k))
        ? 'exploit'
        : 'market'
    return {
      riskType,
      severity: 'high',
      turbulence: 'turbulent',
      signals: [...new Set(turbulent)],
    }
  }
  if (elevated.length) {
    return {
      riskType: 'volatility',
      severity: elevated.some((k) => ['liquidat', 'downturn', 'outflow'].includes(k))
        ? 'medium'
        : 'low',
      turbulence: 'elevated',
      signals: [...new Set(elevated)],
    }
  }
  if (governance.length) {
    return {
      riskType: 'governance',
      severity: 'medium',
      turbulence: 'elevated',
      signals: ['governance'],
    }
  }
  return { riskType: 'none', severity: 'none', turbulence: 'calm', signals: [] }
}

function relevantArticleText(title, content) {
  if (RUNNER_NEWS_ENTITY.test(title)) return title + '. ' + content

  const selected = []
  // Tavily can join unrelated excerpts. Only a direct mention carries over
  // to the following sentence, and never past a gap or line break.
  for (const chunk of content.split(/\[\.\.\.\]|[\r\n\u2028\u2029]+/)) {
    if (!RUNNER_NEWS_ENTITY.test(chunk)) continue
    // “U.S. dollar” stays together, but “in the U.S. Volume rose.” still splits.
    const sentences = chunk
      .replace(/\b([A-Za-z]\.[A-Za-z])\.(?=\s+[a-z])/g, '$1')
      .split(/(?<=[.!?])["'”’)\]]*\s+/)
    let previousMention = false
    for (const sentence of sentences) {
      const mentionsEntity = RUNNER_NEWS_ENTITY.test(sentence)
      if (mentionsEntity || previousMention) selected.push(sentence)
      previousMention = mentionsEntity
    }
  }
  return selected.join('. ')
}

/** Convert raw search payload (Tavily-shaped) into a typed record, dropping all raw prose. */
export function typedNewsFromSearchData(
  data,
  { now = Date.now(), source = 'tavily', runnerRelevantOnly = false } = {}
) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return unknownNewsRecord({ now, reason: 'malformed', source })
  }
  const results = Array.isArray(data.results) ? data.results : []
  const parts = []
  if (!runnerRelevantOnly && typeof data.answer === 'string') parts.push(data.answer)
  for (const r of results.slice(0, 5)) {
    const title = typeof r?.title === 'string' ? r.title : ''
    const content = typeof r?.content === 'string' ? r.content : ''
    if (runnerRelevantOnly) parts.push(relevantArticleText(title, content))
    else parts.push(title, content)
  }
  const corpus = parts
    .filter(Boolean)
    .join(runnerRelevantOnly ? '. ' : ' ')
    .trim()
  if (!corpus)
    return unknownNewsRecord({
      now,
      reason: runnerRelevantOnly ? NO_RELEVANT_NEWS : 'empty',
      source,
    })
  const cls = classifyCorpus(corpus)
  const sources = [...new Set(results.map((r) => sanitizeHttpsUrl(r?.url)).filter(Boolean))].slice(
    0,
    3
  )
  return {
    schema: NEWS_SCHEMA,
    status: 'known',
    source,
    fetchedAt: new Date(now).toISOString(),
    riskType: cls.riskType,
    severity: cls.severity,
    turbulence: cls.turbulence,
    signals: cls.signals,
    sourceCount: sources.length,
    sources,
  }
}

export function isTypedNewsRecord(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.schema === NEWS_SCHEMA &&
    (value.status === 'known' || value.status === 'unknown')
  )
}

/** Legacy raw strings/booleans are NOT trusted as calm news; they become unknown. */
export function coerceTypedNews(value, context = {}) {
  if (value == null || value === false) return null
  if (isTypedNewsRecord(value)) return value
  return unknownNewsRecord({ ...context, reason: 'legacy-shape' })
}

export function sanitizeTurbulence(value) {
  return TURBULENCES.has(value) ? value : 'unknown'
}

export function sanitizeNewsSignals(values) {
  return Array.isArray(values) ? values.filter((s) => ALLOWED_SIGNALS.has(s)) : []
}

export function typedNewsSignals(record) {
  if (!record || record.status !== 'known') return ['news-unavailable']
  return sanitizeNewsSignals(record.signals)
}

export function typedNewsTurbulence(record) {
  if (!record || record.status !== 'known') return 'unknown'
  return sanitizeTurbulence(record.turbulence)
}

/**
 * Model-safe summary: allowlisted enum fields only. No raw prose, no URLs.
 */
export function formatTypedNewsPrompt(record) {
  const news =
    record == null || record === false
      ? null
      : isTypedNewsRecord(record)
        ? record
        : unknownNewsRecord({ reason: 'legacy-shape' })
  if (!news) return null
  const status = news.status === 'known' ? 'known' : 'unknown'
  const turbulence = typedNewsTurbulence(news)
  const riskType = RISK_TYPES.has(news.riskType) ? news.riskType : 'unknown'
  const severity = SEVERITIES.has(news.severity) ? news.severity : 'unknown'
  const signals = typedNewsSignals(news)
  const lines = [
    '## TYPED MARKET CONTEXT',
    `Status: ${status}`,
    `Turbulence: ${turbulence}`,
    `Risk type: ${riskType}`,
    `Severity: ${severity}`,
    `Signals: ${signals.length ? signals.join(', ') : 'none'}`,
    `Source count: ${Number.isSafeInteger(news.sourceCount) ? news.sourceCount : 0}`,
    status === 'known'
      ? 'Only these typed fields may be used; raw web prose and URLs are not provided.'
      : 'Market news is unavailable. Treat it as unknown, not calm.',
  ]
  return lines.join('\n')
}

/** Public display shape: validated https URLs only. */
export function newsSourcesForDisplay(record) {
  if (!isTypedNewsRecord(record) || !Array.isArray(record.sources)) return []
  return record.sources.map(sanitizeHttpsUrl).filter(Boolean)
}
