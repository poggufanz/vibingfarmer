// strategist.js — multi-provider AI strategist (role module, not a vendor brand).
// Providers are pluggable: Venice (optional BYOK) → DeepSeek (BYOK/host proxy) →
// deterministic equal-split fallback. Naming the file after one vendor implied sponsorship;
// the product role is "strategist". Venice-specific URLs/constants remain under VENICE_* in config.

import {
  VENICE_BASE_URL,
  VENICE_MODEL,
  VENICE_TIMEOUT_MS,
  DEEPSEEK_BASE_URL,
  DEEPSEEK_MODEL,
  AI_PROXY_URL,
  VAULT_CATALOG,
  BASE_POOL_CATALOG,
} from '../config.js'
import { loadVaultSkill } from '../skills/skillLoader.js'
import { toBaseUnits } from '../stellar/format.js'
import { fetchMarketContext } from './marketSearch.js'
import { runStrategyFetchDag } from './fetchDag.js'
import {
  coerceTypedNews,
  formatTypedNewsPrompt,
  typedNewsSignals,
  typedNewsTurbulence,
  sanitizeTurbulence,
  unknownNewsRecord,
} from './newsSignal.js'
import { saveStrategy, saveReasoning } from '../history/history.js'
import { loadSettings } from '../store/settingsStore.js'
import { hashStrategy } from './attestation.js'
import {
  buildStrategyState,
  enforceActionSpace,
  scoreReward,
  riskCeiling,
  normalizeRisk,
  RISK_RANK,
} from './mdp.js'
import { expandAgentSlots } from './planModel.js'
import { venueYield } from './venueTruth.js'

const DISPLAY_PROSE_RULE =
  'Write user-facing prose as one plain sentence in sentence case. Do not use em dashes, en dashes, middle dots, emoji, headings, hype, or filler.'
const HYPE_REPLACEMENTS = [
  [/\b(?:cutting-edge|game-changing|groundbreaking|revolutionary|transformative)\b/gi, 'useful'],
  [/\bseamless\b/gi, 'straightforward'],
  [/\brobust\b/gi, 'reliable'],
  [/\bpivotal\b/gi, 'important'],
  [/\b(?:leverage|utilize|harness)\b/gi, 'use'],
  [/\bunlock\b/gi, 'allow'],
]

export function normalizeDisplayProse(value) {
  let text = String(value ?? '')
    .replace(/\s*[\u2014\u2013]\s*/g, '. ')
    .replace(/\s*\u00b7\s*/g, ', ')
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]/gu, '')
  for (const [pattern, replacement] of HYPE_REPLACEMENTS) {
    text = text.replace(pattern, replacement)
  }
  text = text
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim()
  return text
    .replace(/[A-Za-z]/, (c) => c.toUpperCase())
    .replace(/([.!?]\s+)([a-z])/g, (_, prefix, c) => prefix + c.toUpperCase())
}

const withDisplayProseRule = (prompt) => `${prompt}\n\n${DISPLAY_PROSE_RULE}`

// AI provider priority (BYOK-first): Venice key → DeepSeek key → host proxy → hardcoded
// Venice key:     Settings-supplied Bearer token → real Venice endpoint (BYOK)
// DeepSeek key:   Settings-supplied OpenAI-compat key → direct DeepSeek call (BYOK)
// Host proxy:     operator's key in the deploy env, never bundled. Unset on a
//                 lockdown deploy → 503 → fallback (no stranger spends the host key)
// Fallback:       hardcoded equal split — always works (in generateStrategy catch)
// modelPreference (Settings) selects the order; see resolveProvider below.

/**
 * Track and save token usage to localStorage.
 */
function trackTokenUsage(model, usage) {
  if (!usage) return
  try {
    const raw = localStorage.getItem('yv_token_telemetry')
    const history = raw ? JSON.parse(raw) : []
    history.push({
      timestamp: Date.now(),
      model,
      promptTokens: usage.prompt_tokens || 0,
      completionTokens: usage.completion_tokens || 0,
      totalTokens: usage.total_tokens || 0,
    })
    // Keep only the last 200 items to prevent storage bloat
    if (history.length > 200) history.shift()
    localStorage.setItem('yv_token_telemetry', JSON.stringify(history))
  } catch (e) {
    console.warn('[Telemetry] Failed to save token usage:', e)
  }
  console.log(
    `[AI TELEMETRY] Model: ${model} | Prompt: ${usage.prompt_tokens} | Completion: ${usage.completion_tokens} | Total: ${usage.total_tokens}`
  )
}

export function getTokenUsageHistory() {
  try {
    const raw = localStorage.getItem('yv_token_telemetry')
    return raw ? JSON.parse(raw) : []
  } catch {
    return []
  }
}

export function clearTokenUsageHistory() {
  try {
    localStorage.removeItem('yv_token_telemetry')
  } catch {}
}

/**
 * Combine an optional caller AbortSignal with the AI wall-clock timeout. The timeout always
 * applies; a caller signal (including an already-aborted one) still cancels immediately.
 * Every caller MUST invoke cleanup() in finally so no timer or listener survives the request.
 * @param {AbortSignal|null|undefined} externalSignal
 * @returns {{ signal: AbortSignal, cleanup: () => void }}
 */
function createAiRequestSignal(externalSignal) {
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort()
  let listening = false
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort()
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      listening = true
    }
  }
  const timer = setTimeout(() => controller.abort(), VENICE_TIMEOUT_MS)
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer)
      if (listening) externalSignal.removeEventListener('abort', onExternalAbort)
    },
  }
}

/**
 * Call an OpenAI-compatible chat completions endpoint.
 * @param {string} baseUrl
 * @param {string} model
 * @param {object} headers - Authorization Bearer header (BYOK) or empty (host proxy)
 * @param {Array} messages
 * @param {boolean} isVenice - include venice_parameters when true
 * @param {AbortSignal} signal
 * @param {number} [temperature] - optional temperature override
 */
async function callChatCompletions(url, model, headers, messages, isVenice, signal, temperature) {
  const body = {
    model,
    response_format: { type: 'json_object' },
    messages,
  }
  if (temperature != null) body.temperature = temperature
  if (isVenice) body.venice_parameters = { include_venice_system_prompt: false }

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    signal,
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`API ${response.status}`)
  const data = await response.json()

  if (data.usage) {
    trackTokenUsage(model, data.usage)
  }

  const content = data.choices?.[0]?.message?.content
  if (!content) throw new Error('Empty response')
  return content
}

const veniceProvider = (headers, name) => ({
  url: `${VENICE_BASE_URL}/chat/completions`,
  model: VENICE_MODEL,
  headers,
  isVenice: true,
  name,
})
const veniceKey = (key) => veniceProvider({ Authorization: `Bearer ${key}` }, 'venice-key')
const deepseekKey = (key) => ({
  url: `${DEEPSEEK_BASE_URL}/chat/completions`,
  model: DEEPSEEK_MODEL,
  headers: { Authorization: `Bearer ${key}` },
  isVenice: false,
  name: 'deepseek-ai',
})
// Host-funded server proxy — last resort. The key lives ONLY in the deploy's
// env (api/ai.js). On a BYOK lockdown deploy that env var is unset, so this 503s
// and the caller degrades to the deterministic fallback — a stranger never spends
// the operator's key.
const hostProxy = () => ({
  url: AI_PROXY_URL,
  model: DEEPSEEK_MODEL,
  headers: {},
  isVenice: false,
  name: 'deepseek-proxy',
})

/**
 * Pick the AI provider from user-supplied BYOK keys + preference.
 * Never returns null: the host proxy is always the final rung (and 503s cleanly on
 * a lockdown deploy → fallback). Honors modelPreference so the Settings radio is real.
 * @param {{veniceApiKey?:string|null, deepseekApiKey?:string|null, modelPreference?:'auto'|'venice'|'deepseek'}} args
 */
export function resolveProvider({
  veniceApiKey = null,
  deepseekApiKey = null,
  modelPreference = 'auto',
} = {}) {
  // Forced Venice: prefer the user's Venice key; skip DeepSeek; degrade to host proxy.
  if (modelPreference === 'venice') return veniceApiKey ? veniceKey(veniceApiKey) : hostProxy()

  // Forced DeepSeek: prefer the user's DeepSeek key; degrade to host proxy.
  if (modelPreference === 'deepseek')
    return deepseekApiKey ? deepseekKey(deepseekApiKey) : hostProxy()

  // Auto: Venice key → DeepSeek key → host proxy.
  if (veniceApiKey) return veniceKey(veniceApiKey)
  if (deepseekApiKey) return deepseekKey(deepseekApiKey)
  return hostProxy()
}

/**
 * Resolve a provider from persisted Settings (BYOK keys + model preference),
 * letting an optional dev-panel key take precedence. Single source of truth so
 * every AI entry point — foreground strategy and background agents — honors the
 * user's keys instead of silently hitting the host proxy.
 * @param {{devApiKey?:string|null}} [over]
 */
function resolveProviderFromSettings({ devApiKey = null } = {}) {
  const s = loadSettings()
  return resolveProvider({
    veniceApiKey: s.veniceApiKey || null,
    deepseekApiKey: devApiKey || s.deepseekApiKey || null,
    modelPreference: s.modelPreference || 'auto',
  })
}

/**
 * Generate multi-vault allocation strategy.
 * @param {object} params
 * @param {number} params.amount
 * @param {'low'|'medium'|'high'} params.riskLevel
 * @param {number} params.numVaults
 * @param {string|null} params.devApiKey - DeepSeek API key for dev mode
 */
export async function generateStrategy({
  amount,
  riskLevel,
  numVaults,
  devApiKey,
  signal,
  address = null,
  baseAvailable = false,
}) {
  const settings = loadSettings()
  const useStaticVaults = settings.vaultDataSource === 'static'
  const marketContextEnabled = settings.marketContext !== false

  // EvoAgentX-style DAG: skill + market + pools + gas + positions fetch concurrently.
  // Cap wall time so a hung RPC/network node cannot freeze the thinking spinner.
  const DAG_TIMEOUT_MS = 15_000
  const fallbackSkill = async () => ({
    content:
      'You are a DeFi yield advisor. Recommend vaults from this catalog based on user risk level.\n\n[VAULT_CATALOG_JSON]\n\nRespond in JSON only.',
    source: 'fallback',
  })

  if (signal?.aborted) {
    return {
      ...buildFallbackForParams(amount, riskLevel),
      skillSource: 'fallback',
      marketContextUsed: false,
      vaultDataSource: 'fallback',
      vaultsUsed: VAULT_CATALOG,
      dagTimings: { aborted: true },
      dagWallMs: 0,
    }
  }

  let dag
  let dagTimer
  try {
    dag = await Promise.race([
      runStrategyFetchDag({
        riskLevel,
        address,
        useStaticVaults,
        marketContextEnabled,
        loadVaultSkill,
        fetchMarketContext,
      }),
      new Promise((_, reject) => {
        dagTimer = setTimeout(
          () => reject(new Error(`strategy DAG exceeded ${DAG_TIMEOUT_MS}ms`)),
          DAG_TIMEOUT_MS
        )
      }),
    ])
  } catch (err) {
    console.warn(
      '[ai] Strategy DAG failed/timed out - continuing with static catalog:',
      err?.message || err
    )
    const timedOut = /exceeded/i.test(String(err?.message || ''))
    dag = {
      skill: await fallbackSkill(),
      marketContext: marketContextEnabled
        ? unknownNewsRecord({ reason: timedOut ? 'dag-timeout' : 'dag-failed' })
        : null,
      pools: null,
      gas: null,
      positions: null,
      signals: null,
      timings: { timedOut: true },
      wallMs: DAG_TIMEOUT_MS,
    }
  } finally {
    if (dagTimer) clearTimeout(dagTimer)
  }
  const skill = dag.skill
  const marketContext = coerceTypedNews(
    marketContextEnabled && dag.marketContext == null
      ? unknownNewsRecord({ reason: 'news-unavailable' })
      : dag.marketContext
  )
  const liveVaults = dag.pools
  console.log(
    `[Venice] strategy DAG, wall ${Math.round(dag.wallMs)}ms, nodes ${JSON.stringify(dag.timings)}`
  )

  // Awaited HERE (after the DAG fetch above), not by the caller: the caller (app.jsx, via
  // mergeFlowHelpers.resolveBaseAvailability) hands us the relayer health-check PROMISE, started
  // before the DAG fetch, so its ~3s wait overlaps the DAG's own network wait instead of adding to
  // it. `await` on a plain boolean (the default `baseAvailable = false`, and every existing caller
  // that still passes a boolean) is a no-op, so this stays backward compatible.
  const baseAvailableResolved = await baseAvailable

  // Real DeFiLlama vaults when available, else the static VAULT_CATALOG; merged with the
  // chain-tagged Base pool catalog when the cross-chain relayer is up (baseAvailableResolved).
  const { buildMergedCatalog } = await import('./mergedCatalog.js')
  const vaultData = buildMergedCatalog({ baseAvailable: baseAvailableResolved, liveVaults })
  const vaultDataSource = liveVaults && liveVaults.length > 0 ? 'defiLlama' : 'fallback'
  const dataSource =
    vaultDataSource === 'defiLlama'
      ? `live DeFiLlama data (${new Date().toUTCString()})`
      : 'static fallback catalog'

  // System prompt: skill + real vault catalog + injected live market context (if available).
  // Legacy flat yield fields (apy, yield_source, drawdown) never reach the prompt: they read as
  // "confirmed current yield" to a model, but only `yield.state`/`yield.apy` (venueTruth.js) is
  // ever actually live -- everything else must come from that field, never a bare number.
  const serializableVaultData = vaultData.map((v) => {
    const { apy: _apy, yield_source: _yieldSource, drawdown: _drawdown, ...rest } = v
    return rest
  })
  let systemPrompt = skill.content.replace(
    '[VAULT_CATALOG_JSON]',
    JSON.stringify(serializableVaultData, null, 2)
  )
  if (baseAvailableResolved) {
    systemPrompt +=
      '\nEntries with "chain":"base" ("venueKind":"base-custody-proxy") live on Base (bridged via CCTP, higher latency, one extra user signature). They are custody-only: no protocol yield exists behind them yet, so their `proxyTarget` name (e.g. "aave-v3") is a planned mainnet integration only, never a live position or its APY -- report expected_apy: null for them.'
  }
  const typedNewsPrompt = formatTypedNewsPrompt(marketContext)
  if (typedNewsPrompt) {
    systemPrompt = systemPrompt + '\n\n' + typedNewsPrompt
    console.log('[Venice] Typed market context injected')
  } else {
    console.log('[Venice] No market context - using static knowledge only')
  }
  systemPrompt = withDisplayProseRule(systemPrompt)

  const safeNumVaults = Math.min(numVaults, vaultData.length) // fixes high-risk fallback bug

  // BYOK-first: Settings Venice key / Settings DeepSeek key / host proxy.
  const provider = resolveProviderFromSettings({ devApiKey })
  if (!provider) {
    console.warn('[ai] No provider - using fallback strategy')
    return {
      ...buildFallbackForParams(amount, riskLevel, {
        marketContext,
        gas: dag.gas,
      }),
      skillSource: skill.source,
      marketContextUsed: marketContext !== null,
      vaultDataSource,
      vaultsUsed: vaultData,
      dagTimings: dag.timings,
      dagWallMs: Math.round(dag.wallMs),
    }
  }

  const userPrompt = `User profile:
- Amount: ${amount} USDC
- Risk tolerance: ${riskLevel}
- Requested vault count: ${safeNumVaults}
- Current date: ${new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
- Vault data source: ${dataSource}

Select optimal vault(s) from the catalog above. Trust only each entry's \`yield\` field for its return: {state:'live', apy} is a real current figure; {state:'none'|'unavailable', apy:null} means no live yield exists, so report expected_apy as null for it rather than inventing a number. TVL reflects DeFiLlama where present. A "base-custody-proxy" entry's name/proxyTarget references a planned mainnet protocol only, never a live position or its yield. Consider live market context if present. Respond in JSON only.`

  // Always hard-timeout the AI call. Caller may also pass a signal (user "Use default");
  // link both so neither path can hang the thinking UI forever.
  const { signal: sig, cleanup: cleanupSignal } = createAiRequestSignal(signal)

  try {
    const content = await callChatCompletions(
      provider.url,
      provider.model,
      provider.headers,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      provider.isVenice,
      sig
    )
    const parsed = validateStrategyResponse(JSON.parse(content), vaultData)
    console.log(
      `[ai] Strategy via ${provider.name}, skill: ${skill.source}, vaults: ${vaultDataSource}`
    )

    // --- Formal MDP: State -> Action -> Reward (FinRL framing) ---
    // STATE: snapshot what the strategist observed.
    const mdpFullState = buildStrategyState({
      amountUsdc: amount,
      riskLevel,
      numVaults: safeNumVaults,
      vaultData,
      marketContext,
    })
    // ACTION: clamp the AI's proposed allocation to the risk ceiling, renormalize to 1.0.
    const { allocations, violations } = enforceActionSpace(parsed.selected_vaults, mdpFullState)
    if (!allocations.length) {
      const detail = violations.length ? violations.join(' ') : 'No vault meets the risk limit.'
      const err = new Error(`No eligible vault allocation: ${detail}`)
      err.code = 'NO_ELIGIBLE_VAULT'
      throw err
    }
    parsed.selected_vaults = allocations.map((al) => {
      const orig =
        parsed.selected_vaults.find(
          (v) => String(v.address).toLowerCase() === String(al.address).toLowerCase()
        ) || {}
      return {
        ...orig,
        address: al.address,
        allocation: al.allocation,
        risk_tier: al.risk_tier || orig.risk_tier,
      }
    })
    // REWARD: project a risk-adjusted score for the enforced allocation.
    const reward = scoreReward(parsed.selected_vaults, mdpFullState)
    // Compact state summary for the UI (full universe is too heavy to carry/attest).
    // Prefer the DAG's combined on-chain signals (market context + live gas) over the
    // market-text-only turbulence baked into mdpFullState. Falls back to the baseline
    // when the signals node failed (null).
    const combined = dag.signals || {
      turbulence: mdpFullState.market.turbulence,
      signals: mdpFullState.market.signals,
    }
    const mdpState = {
      turbulence: combined.turbulence,
      signals: combined.signals,
      gasGwei: dag.gas ? dag.gas.gwei : null,
      gasLevel: dag.gas ? dag.gas.level : null,
      universeSize: mdpFullState.universe.length,
      riskCeiling: riskCeiling(mdpFullState),
      profileRisk: mdpFullState.profile.riskLevel,
      capitalUsdc: mdpFullState.capital.amountUsdc,
      actionViolations: violations,
    }
    if (violations.length) console.log('[mdp] action-space violations:', violations)

    // Deterministic tamper-proof hash of the ENFORCED strategy (for on-chain attestation)
    const strategyHash = hashStrategy({ ...parsed, generatedBy: provider.name })
    const entryFor = (vault) => {
      const address = String(vault?.address || '').toLowerCase()
      const protocol = String(vault?.protocol || '').toLowerCase()
      const matches = vaultData.filter((entry) => entry.address?.toLowerCase() === address)
      if (protocol) {
        return matches.find((entry) => entry.protocol?.toLowerCase() === protocol)
      }
      return matches.length === 1 ? matches[0] : undefined
    }
    const matchedYieldFor = (vault) => {
      const entry = entryFor(vault)
      if (!entry) return null
      const state = venueYield(entry)
      return state.state === 'live' ? state.apy : null
    }
    const matchedApys = parsed.selected_vaults.map(matchedYieldFor)
    const strategyYieldEvidence =
      parsed.selected_vaults.length > 0 && matchedApys.every((apy) => apy !== null)
        ? 'live-venue'
        : null
    const blendedApy =
      strategyYieldEvidence === 'live-venue'
        ? matchedApys
            .reduce((sum, apy, i) => sum + apy * (parsed.selected_vaults[i].allocation || 0), 0)
            .toFixed(2)
        : null
    // Persist strategy session + per-vault AI reasoning to history (localStorage)
    saveStrategy({
      amountUsdc: amount,
      riskLevel,
      numVaults: safeNumVaults,
      vaultsSelected: parsed.selected_vaults.map((v, i) => ({
        name: v.name,
        protocol: v.protocol,
        apy: matchedApys[i],
        allocation: v.allocation,
      })),
      strategySource: provider.name,
      skillSource: skill.source,
      vaultDataSource,
      marketContextUsed: marketContext !== null,
      blendedApy,
      yieldEvidence: strategyYieldEvidence,
      strategyHash,
      dagTimings: dag.timings,
      dagWallMs: Math.round(dag.wallMs),
    })
    parsed.selected_vaults.forEach((v, i) => {
      if (v.reasoning)
        saveReasoning({
          vaultName: v.name,
          protocol: v.protocol,
          riskTier: v.risk_tier,
          yieldSource: v.yield_source_type,
          reasoning: v.reasoning,
          expectedApy: matchedApys[i],
          yieldEvidence: matchedApys[i] !== null ? 'live-venue' : null,
          amountUsdc: amount,
          riskLevel,
          modelUsed: provider.model,
        })
    })
    return {
      ...parsed,
      generatedBy: provider.name,
      skillSource: skill.source,
      marketContextUsed: marketContext !== null,
      vaultDataSource,
      vaultsUsed: vaultData,
      strategyHash,
      attestation: null,
      reward,
      mdpState,
      dagTimings: dag.timings,
      dagWallMs: Math.round(dag.wallMs),
    }
  } catch (err) {
    if (err?.code === 'NO_ELIGIBLE_VAULT') throw err
    console.warn(`[ai] Strategy failed (${provider.name}), using fallback:`, err.message)
    return {
      ...buildFallbackForParams(amount, riskLevel, {
        marketContext,
        gas: dag.gas,
      }),
      skillSource: skill.source,
      marketContextUsed: marketContext !== null,
      vaultDataSource,
      vaultsUsed: vaultData,
      dagTimings: dag.timings,
      dagWallMs: Math.round(dag.wallMs),
    }
  } finally {
    cleanupSignal()
  }
}

/**
 * Generate skill JSON for a single agent.
 * @param {object} params
 * @param {string} params.agentId
 * @param {string} params.vault
 * @param {number} params.amount
 * @param {string|null} params.devApiKey
 */
export async function generateAgentSkills({ agentId, vault, amount, devApiKey }) {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600

  const fallback = {
    agentId,
    vaultAddress: vault,
    // Agents are deposit-only (no on-chain swap in the money path), so the fallback grants only a
    // deposit skill — no vestigial mock swap. The AI-generated path may still emit a swap skill for
    // the user to review, but nothing dereferences skills.swap at runtime.
    skills: {
      deposit: { maxAmount: toBaseUnits(amount).toString(), vaultAddress: vault, expiresAt },
    },
    generatedBy: 'fallback',
    approvedByUser: false,
  }

  const provider = resolveProviderFromSettings({ devApiKey })
  if (!provider) return fallback

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), VENICE_TIMEOUT_MS)

  try {
    const content = await callChatCompletions(
      provider.url,
      provider.model,
      provider.headers,
      [
        {
          role: 'system',
          content: 'You generate DeFi agent skill configurations. Respond ONLY with valid JSON.',
        },
        {
          role: 'user',
          content: `Generate skill config for agent ${agentId} depositing ${amount} USDC to vault ${vault}.
Respond with JSON schema:
{
  "agentId": "${agentId}",
  "vaultAddress": "${vault}",
  "skills": {
    "swap": { "required": false, "maxSlippage": 0.5, "dexPreference": "uniswap-v3", "maxRetries": 2, "timeoutSeconds": 30 },
    "deposit": { "maxAmount": "${toBaseUnits(amount)}", "vaultAddress": "${vault}", "expiresAt": ${expiresAt} }
  },
  "generatedBy": "${provider.name}",
  "approvedByUser": false
}`,
        },
      ],
      provider.isVenice,
      controller.signal
    )
    const result = JSON.parse(content)
    console.log(`[ai] Skills via ${provider.name}`)
    return result
  } catch (err) {
    console.warn(`[ai] Skill gen failed (${provider.name}), using fallback:`, err.message)
    return { ...fallback, error: 'AI skill generation failed. The fallback skill will be used.' }
  } finally {
    clearTimeout(timeout)
  }
}

/** 'low'/'high' pass through; app.jsx always normalizes its short 'med' to 'medium' before it
 * reaches generateStrategy's riskLevel — map back to planModel's RISK_PROFILES key. */
function shortRisk(riskLevel) {
  return riskLevel === 'medium' ? 'med' : riskLevel
}

/**
 * One truthful destination allocation (100% to the sole live Stellar venue — the deterministic
 * fallback never assumes Base is available) followed by real crew expansion. Replaces the old
 * `VAULT_CATALOG.slice(0, count)` protocol-persona hack, which silently collapsed every request
 * to exactly 1 vault once VAULT_CATALOG stopped pretending to hold several distinct venues
 * (Task 1) — `expandAgentSlots` is the one place that decides agent cardinality (approved ruling).
 */
export function buildFallbackForParams(amount, riskLevel, options = {}) {
  const vaultData = options.vaultData ?? VAULT_CATALOG
  const state = buildStrategyState({
    amountUsdc: Number(amount) || 0,
    riskLevel,
    numVaults: 1,
    vaultData,
    marketContext: options.marketContext ?? null,
    gas: options.gas ?? null,
  })
  const ceiling = riskCeiling(state)
  const ceilingRank = RISK_RANK[ceiling]
  const venue = [...vaultData]
    .map((v) => ({ v, rank: RISK_RANK[normalizeRisk(v.risk ?? v.risk_tier)] }))
    .filter(({ rank }) => rank <= ceilingRank)
    .sort((a, b) => a.rank - b.rank)[0]?.v
  if (!venue) {
    throw new Error(
      `No vault meets the ${ceiling} risk limit, so no fallback deposit was prepared.`
    )
  }
  const yieldState = venueYield(venue)
  const agents = expandAgentSlots({
    risk: shortRisk(riskLevel),
    stellarUnits: toBaseUnits(amount),
    destination: venue?.destination || venue?.name,
  })
  const count = agents.length || 1
  const vaults = agents.map(() => ({
    address: venue?.address,
    name: venue?.name,
    allocation: 1 / count,
    expectedApy: yieldState.state === 'live' ? yieldState.apy : null,
  }))
  return {
    selected_vaults: vaults,
    vaults,
    rationale:
      'No model response was available, so funds are split evenly across the truthful venue.',
    generatedBy: 'fallback',
  }
}

const VALID_RISK_TIERS = new Set(['low', 'medium', 'high'])

/** Validate AI strategy JSON (allowlist addresses, allocation, risk_tier, APY). */
export function validateStrategyResponse(response, vaultData = VAULT_CATALOG) {
  const allowedAddresses = new Set(vaultData.map((v) => v.address.toLowerCase()))
  const entryFor = (addr) =>
    vaultData.find((c) => c.address.toLowerCase() === String(addr).toLowerCase())

  if (!response.selected_vaults || !Array.isArray(response.selected_vaults)) {
    throw new Error('Missing selected_vaults array')
  }
  for (const key of ['strategy_summary', 'rationale']) {
    if (typeof response[key] === 'string') response[key] = normalizeDisplayProse(response[key])
  }

  response.selected_vaults.forEach((v, i) => {
    if (!allowedAddresses.has(v.address?.toLowerCase())) {
      throw new Error(`Vault ${i}: hallucinated address ${v.address}`)
    }
    v.reasoning = normalizeDisplayProse(v.reasoning)
    if (v.reasoning.length < 20) {
      throw new Error(`Vault ${i}: reasoning missing or too short`)
    }
    // Truth from the allowlisted catalog always overwrites whatever the model echoed back: a
    // custody-only Base proxy NEVER carries a real APY, no matter what number the model supplied
    // (it has nothing to hallucinate from — the legacy flat apy field is stripped before the
    // catalog is ever serialized to it, see generateStrategy's serializableVaultData).
    const isProxy = entryFor(v.address)?.venueKind === 'base-custody-proxy'
    if (isProxy) {
      v.expected_apy = null
    } else if (v.expected_apy === null) {
      // Allowed: an unavailable/no-yield venue may legitimately have no live figure to report.
    } else if (typeof v.expected_apy !== 'number' || v.expected_apy <= 0 || v.expected_apy > 100) {
      throw new Error(`Vault ${i}: invalid expected_apy: ${v.expected_apy}`)
    }
    if (typeof v.allocation !== 'number' || v.allocation <= 0 || v.allocation > 1) {
      throw new Error(`Vault ${i}: invalid allocation: ${v.allocation}`)
    }
    if (!VALID_RISK_TIERS.has(v.risk_tier)) {
      throw new Error(`Vault ${i}: invalid risk_tier: ${v.risk_tier}`)
    }
  })

  const total = response.selected_vaults.reduce((s, v) => s + v.allocation, 0)
  if (Math.abs(total - 1.0) > 0.01) {
    throw new Error(`Allocation sum ${total.toFixed(2)} !== 1.0`)
  }

  // Cap to catalog size
  if (response.selected_vaults.length > vaultData.length) {
    response.selected_vaults = response.selected_vaults.slice(0, vaultData.length)
  }

  // Chain-aware: stamp each selected vault with its chain/venue truth from the matching catalog
  // entry (case-insensitive address match) — overwritten, never trusted from the model. Defaults
  // to 'stellar'/'stellar-live' for the non-merged-catalog (legacy/generic) callers.
  response.selected_vaults.forEach((v) => {
    const entry = entryFor(v.address)
    // Snap to the CATALOG's canonical address string: LLMs mangle hex casing, and a mixed-case
    // 0x address that fails EIP-55 is rejected by viem at the first contract read (live
    // 2026-07-20, mandate stage: "Address must match its checksum counterpart"). The allowlist
    // above already proved membership — never keep the model's spelling of it.
    if (entry) v.address = entry.address
    v.chain = entry?.chain || 'stellar'
    v.venueKind = entry?.venueKind || 'stellar-live'
    v.proxyTarget = entry?.venueKind === 'base-custody-proxy' ? entry.proxyTarget : undefined
    // Risk class always comes from the catalog, never the model's label.
    v.risk_tier = normalizeRisk(entry?.risk ?? entry?.risk_tier)
  })

  return response
}

/**
 * Classify whether a security search result is a real threat to deposited funds.
 * Uses the default server-side AI proxy (no auth) so the background agent needs no keys.
 * Fail-safe: returns 'none' on any error — never alarms the user on a classification failure.
 * @param {string} searchAnswer - Tavily answer/summary text
 * @param {string} protocol - protocol name (e.g. 'morpho-blue')
 * @returns {Promise<'high'|'medium'|'low'|'none'>}
 */
export async function classifyRisk(newsRecord, protocol) {
  // Raw web prose is never accepted into this prompt. Only typed, allowlisted
  // fields from the news boundary are shown; legacy strings become unknown.
  const news = coerceTypedNews(newsRecord, { reason: 'legacy-risk-input' })
  if (!news) return 'none'
  const riskTypes = ['none', 'exploit', 'depeg', 'governance', 'volatility', 'market', 'unknown']
  const severities = ['none', 'low', 'medium', 'high', 'unknown']
  const typed = {
    status: news.status,
    riskType: riskTypes.includes(news.riskType) ? news.riskType : 'unknown',
    severity: severities.includes(news.severity) ? news.severity : 'unknown',
    turbulence: typedNewsTurbulence(news),
    signals: typedNewsSignals(news).slice(0, 8),
  }
  if (news.status !== 'known') {
    return typed.severity === 'unknown' ? 'none' : typed.severity
  }

  const provider = resolveProviderFromSettings()
  const messages = [
    {
      role: 'system',
      content:
        'You are a DeFi security analyst. Respond ONLY with JSON: {"severity":"high|medium|low|none"}.',
    },
    {
      role: 'user',
      content: `Typed news record about ${protocol}:
status=${typed.status} riskType=${typed.riskType} severity=${typed.severity} turbulence=${typed.turbulence} signals=${typed.signals.join(',') || 'none'}

Classify the threat level for a user with funds deposited in ${protocol}:
- high: active exploit, hack, or depeg happening now
- medium: vulnerability disclosed, governance concern, unusual activity
- low: minor concern, speculation
- none: no real threat or irrelevant`,
    },
  ]

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), VENICE_TIMEOUT_MS)
  try {
    const content = await callChatCompletions(
      provider.url,
      provider.model,
      provider.headers,
      messages,
      provider.isVenice,
      controller.signal
    )
    const word = String(JSON.parse(content).severity || '').toLowerCase()
    return ['high', 'medium', 'low', 'none'].includes(word) ? word : 'none'
  } catch {
    return ['high', 'medium', 'low', 'none'].includes(typed.severity) ? typed.severity : 'none'
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Council conflict resolution — TradingAgents synthesis fallback. Called ONLY
 * when the 3 deterministic specialists are split. Returns the deciding signal.
 * Mirrors classifyRisk: server proxy, JSON-only, timeout, safe fallback.
 * @param {Array<{role:string, signal:string, confidence:number, concerns:string[]}>} verdicts
 * @param {{turbulence:string}} market
 * @returns {Promise<'DEPOSIT'|'HOLD'|'WITHDRAW'>}
 */
export async function resolveCouncilConflict(verdicts, market) {
  const provider = resolveProviderFromSettings()
  const messages = [
    {
      role: 'system',
      content:
        'You are the synthesis agent of a DeFi AI Council. Three specialists disagree. Weigh them and respond ONLY with JSON: {"signal":"DEPOSIT|HOLD|WITHDRAW"}. Safety first: if risk is high, prefer HOLD or WITHDRAW.',
    },
    {
      role: 'user',
      content: `Market regime: ${market?.turbulence ? sanitizeTurbulence(market.turbulence) : 'unknown'}.
Specialist verdicts:
${verdicts.map((v) => `- ${v.role}: ${v.signal} (conf ${v.confidence}) concerns: ${(v.concerns || []).join('; ') || 'none'}`).join('\n')}

Pick the final signal for whether to proceed with the proposed rebalance/harvest.`,
    },
  ]
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), VENICE_TIMEOUT_MS)
  try {
    const content = await callChatCompletions(
      provider.url,
      provider.model,
      provider.headers,
      messages,
      provider.isVenice,
      controller.signal
    )
    const sig = String(JSON.parse(content).signal || '').toUpperCase()
    return ['DEPOSIT', 'HOLD', 'WITHDRAW'].includes(sig) ? sig : 'HOLD'
  } catch {
    return 'HOLD' // safe default — conflict unresolved → discard
  } finally {
    clearTimeout(timeout)
  }
}

const VALID_SIGNALS = new Set(['DEPOSIT', 'HOLD', 'WITHDRAW'])

/**
 * Pure parser/validator for a council specialist's JSON verdict. Drops cited
 * rules that aren't in the role's allowed set (anti-hallucination, mirrors
 * validateStrategyResponse's address check). Throws on structural problems so the
 * caller can fall back to the deterministic specialist.
 * @param {object} raw parsed JSON from the model
 * @param {'yield'|'risk'|'market'} role
 * @param {string[]} allowedRuleIds rule ids this role may cite
 * @returns {import('./strategy/councilReview.js').SpecialistVerdict}
 */
export function parseSpecialistVerdict(raw, role, allowedRuleIds = []) {
  const signal = String(raw?.signal || '').toUpperCase()
  if (!VALID_SIGNALS.has(signal)) throw new Error(`invalid signal: ${raw?.signal}`)
  const reasoning = normalizeDisplayProse(raw?.reasoning)
  if (!reasoning) throw new Error('reasoning missing')
  const conf = Math.max(0, Math.min(1, +Number(raw.confidence).toFixed(3)))
  const allowed = new Set(allowedRuleIds)
  const citedRules = Array.isArray(raw.citedRules)
    ? raw.citedRules.filter((id) => allowed.has(id))
    : []
  const concerns = Array.isArray(raw.concerns)
    ? raw.concerns.map(normalizeDisplayProse).filter(Boolean).slice(0, 4)
    : []
  return {
    role,
    signal,
    confidence: Number.isFinite(conf) ? conf : 0,
    reasoning,
    citedRules,
    concerns,
    source: 'ai',
  }
}

/**
 * Run ONE council specialist as a Venice AI call. Server-proxy by default (the
 * wallet is not connected at wizard step 01). Returns null on any failure so the
 * caller substitutes the deterministic fallback — the council never blocks.
 * @param {{role:string, systemPrompt:string, userPrompt:string, allowedRuleIds:string[], devApiKey?:string|null, signal?:AbortSignal}} args
 * @returns {Promise<import('./strategy/councilReview.js').SpecialistVerdict|null>}
 */
export async function councilSpecialistVerdict({
  role,
  systemPrompt,
  userPrompt,
  allowedRuleIds,
  devApiKey = null,
  signal,
}) {
  const provider = resolveProviderFromSettings({ devApiKey })
  const { signal: sig, cleanup: cleanupSignal } = createAiRequestSignal(signal)
  try {
    const content = await callChatCompletions(
      provider.url,
      provider.model,
      provider.headers,
      [
        { role: 'system', content: withDisplayProseRule(systemPrompt) },
        { role: 'user', content: userPrompt },
      ],
      provider.isVenice,
      sig
    )
    return parseSpecialistVerdict(JSON.parse(content), role, allowedRuleIds)
  } catch (err) {
    console.warn(`[council] ${role} specialist failed (${provider.name}):`, err.message)
    return null
  } finally {
    cleanupSignal()
  }
}

/**
 * Parse a proposer verdict: { proposal: {action, reasoning, confidence}, arguments, citedRules }.
 * @param {object} raw parsed JSON
 * @param {string[]} allowedRuleIds
 */
export function parseProposerVerdict(raw, allowedRuleIds = []) {
  const action = String(raw?.proposal?.action || '').toUpperCase()
  if (!VALID_SIGNALS.has(action))
    throw new Error(`invalid proposer action: ${raw?.proposal?.action}`)
  const reasoning = normalizeDisplayProse(raw?.proposal?.reasoning)
  if (!reasoning) throw new Error('proposer reasoning missing')
  const conf = Math.max(0, Math.min(1, +Number(raw.proposal.confidence).toFixed(3)))
  const allowed = new Set(allowedRuleIds)
  const citedRules = Array.isArray(raw.citedRules)
    ? raw.citedRules.filter((id) => allowed.has(id))
    : []
  const arguments_ = Array.isArray(raw.arguments)
    ? raw.arguments.map(normalizeDisplayProse).filter(Boolean).slice(0, 5)
    : []
  return {
    role: 'proposer',
    action,
    confidence: Number.isFinite(conf) ? conf : 0,
    reasoning,
    arguments: arguments_,
    citedRules,
    source: 'ai',
    temperature: 0.9,
  }
}

/**
 * Parse a risk-compliance assessment: { assessment: {action, confidence}, violationsFound, regulationsCited, concerns, compliancePass }.
 * @param {object} raw parsed JSON
 * @param {string[]} allowedRuleIds
 */
export function parseRiskComplianceVerdict(raw, allowedRuleIds = []) {
  const action = String(raw?.assessment?.action || '').toUpperCase()
  if (!VALID_SIGNALS.has(action))
    throw new Error(`invalid risk-compliance action: ${raw?.assessment?.action}`)
  const conf = Math.max(0, Math.min(1, +Number(raw.assessment.confidence).toFixed(3)))
  const allowed = new Set(allowedRuleIds)
  const citedRules = Array.isArray(raw.regulationsCited)
    ? raw.regulationsCited.filter((id) => allowed.has(id))
    : []
  const violations = Array.isArray(raw.violationsFound)
    ? raw.violationsFound.map(normalizeDisplayProse).filter(Boolean).slice(0, 5)
    : []
  const concerns = Array.isArray(raw.concerns)
    ? raw.concerns.map(normalizeDisplayProse).filter(Boolean).slice(0, 4)
    : []
  return {
    role: 'risk-compliance',
    action,
    confidence: Number.isFinite(conf) ? conf : 0,
    violationsFound: violations,
    regulationsCited: citedRules,
    concerns,
    compliancePass: raw.compliancePass === true,
    source: 'ai',
    temperature: 0.0,
  }
}

/**
 * Parse a validator verdict: { consistent, VaRAcceptable, CVaRAcceptable, simMatches, concerns, confidence }.
 * @param {object} raw parsed JSON
 */
export function parseValidatorVerdict(raw) {
  const conf = Math.max(0, Math.min(1, +Number(raw.confidence).toFixed(3)))
  const concerns = Array.isArray(raw.concerns)
    ? raw.concerns.map(normalizeDisplayProse).filter(Boolean).slice(0, 4)
    : []
  return {
    role: 'validator',
    consistent: raw.consistent === true,
    VaRAcceptable: raw.VaRAcceptable === true,
    CVaRAcceptable: raw.CVaRAcceptable === true,
    simMatches: raw.simMatches === true,
    concerns,
    confidence: Number.isFinite(conf) ? conf : 0,
    source: 'ai',
    temperature: 0.0,
  }
}

/**
 * Run the Proposer specialist — high temperature, creative yield-seeking.
 * Responds to risk-compliance feedback when retrying.
 * @param {{systemPrompt:string, userPrompt:string, allowedRuleIds:string[], devApiKey?:string|null, signal?:AbortSignal}} args
 * @returns {Promise<ProposerVerdict|null>}
 */
export async function proposerVerdict({
  systemPrompt,
  userPrompt,
  allowedRuleIds,
  devApiKey = null,
  signal,
}) {
  const provider = resolveProviderFromSettings({ devApiKey })
  const { signal: sig, cleanup: cleanupSignal } = createAiRequestSignal(signal)
  try {
    const content = await callChatCompletions(
      provider.url,
      provider.model,
      provider.headers,
      [
        { role: 'system', content: withDisplayProseRule(systemPrompt) },
        { role: 'user', content: userPrompt },
      ],
      provider.isVenice,
      sig,
      0.9
    )
    return parseProposerVerdict(JSON.parse(content), allowedRuleIds)
  } catch (err) {
    console.warn(`[council] proposer failed (${provider.name}):`, err.message)
    return null
  } finally {
    cleanupSignal()
  }
}

/**
 * Run the Risk/Compliance specialist — temperature 0.0, strict regulator.
 * Receives proposer's output and RAG compliance rules.
 * @param {{systemPrompt:string, userPrompt:string, allowedRuleIds:string[], devApiKey?:string|null, signal?:AbortSignal}} args
 * @returns {Promise<RiskComplianceVerdict|null>}
 */
export async function riskComplianceVerdict({
  systemPrompt,
  userPrompt,
  allowedRuleIds,
  devApiKey = null,
  signal,
}) {
  const provider = resolveProviderFromSettings({ devApiKey })
  const { signal: sig, cleanup: cleanupSignal } = createAiRequestSignal(signal)
  try {
    const content = await callChatCompletions(
      provider.url,
      provider.model,
      provider.headers,
      [
        { role: 'system', content: withDisplayProseRule(systemPrompt) },
        { role: 'user', content: userPrompt },
      ],
      provider.isVenice,
      sig,
      0.0
    )
    return parseRiskComplianceVerdict(JSON.parse(content), allowedRuleIds)
  } catch (err) {
    console.warn(`[council] risk-compliance failed (${provider.name}):`, err.message)
    return null
  } finally {
    cleanupSignal()
  }
}

/**
 * Run the Validator specialist — temperature 0.0, checks proposal vs simulation.
 * @param {{systemPrompt:string, userPrompt:string, devApiKey?:string|null, signal?:AbortSignal}} args
 * @returns {Promise<ValidatorVerdict|null>}
 */
export async function validatorVerdict({ systemPrompt, userPrompt, devApiKey = null, signal }) {
  const provider = resolveProviderFromSettings({ devApiKey })
  const { signal: sig, cleanup: cleanupSignal } = createAiRequestSignal(signal)
  try {
    const content = await callChatCompletions(
      provider.url,
      provider.model,
      provider.headers,
      [
        { role: 'system', content: withDisplayProseRule(systemPrompt) },
        { role: 'user', content: userPrompt },
      ],
      provider.isVenice,
      sig,
      0.0
    )
    return parseValidatorVerdict(JSON.parse(content))
  } catch (err) {
    console.warn(`[council] validator failed (${provider.name}):`, err.message)
    return null
  } finally {
    cleanupSignal()
  }
}

/**
 * Generic strategist JSON call — system + user prompt in, parsed JSON object out.
 * Resolves multi-provider chain (Venice / DeepSeek / host proxy). Used by the ACE
 * Curator to propose new playbook rules. Throws on any failure so callers can
 * fall back / no-op (mirrors the contract `proposeRule` expects).
 * @param {{system:string, user:string, devApiKey?:string|null, signal?:AbortSignal}} args
 * @returns {Promise<object>}
 */
export async function askStrategistJson({ system, user, devApiKey = null, signal }) {
  const provider = resolveProviderFromSettings({ devApiKey })
  const { signal: sig, cleanup: cleanupSignal } = createAiRequestSignal(signal)
  try {
    const content = await callChatCompletions(
      provider.url,
      provider.model,
      provider.headers,
      [
        { role: 'system', content: withDisplayProseRule(system) },
        { role: 'user', content: user },
      ],
      provider.isVenice,
      sig
    )
    const parsed = JSON.parse(content)
    if (typeof parsed?.text === 'string') parsed.text = normalizeDisplayProse(parsed.text)
    return parsed
  } finally {
    cleanupSignal()
  }
}

/** @deprecated Use {@link askStrategistJson} — kept as alias so external/old imports do not break. */
export const askVeniceJson = askStrategistJson

/** @deprecated Use {@link validateStrategyResponse} — kept as alias so external/old imports do not break. */
export const validateVeniceResponse = validateStrategyResponse

const BASE_MANDATE_TTL_SECONDS = 3600
// USDC-denominated ERC-4626 pools priced ~1:1 at deposit time; this is a STRATEGY-TIME estimate
// only. The authoritative minShares used in the real deposit call is recomputed live from the
// pool's convertToShares() right before dispatch (see base/quotes.js, Task 3.4) — pool share
// price can drift between allocation and execution, and this fallback does not track that.
const STRATEGY_TIME_SLIPPAGE_BPS = 50 // 0.5%

function estimateMinSharesAtStrategyTime(amount) {
  const units = BigInt(Math.round(amount * 1_000_000)) // 6dp, Base-side
  return (units * BigInt(10_000 - STRATEGY_TIME_SLIPPAGE_BPS)) / 10_000n
}

function buildBasePoolSkill(pool, amount) {
  const units = BigInt(Math.round(amount * 1_000_000))
  return {
    vaultAddress: pool,
    maxAmount: units.toString(),
    expiresAt: Math.floor(Date.now() / 1000) + BASE_MANDATE_TTL_SECONDS,
  }
}

/**
 * @deprecated (2026-07-17) Cross-chain allocation now happens inside generateStrategy via the
 * chain-tagged merged catalog (see buildMergedCatalog). This is an equal-split shim kept only
 * because screens/tests still import it (migrates off in Task 9/10) — no AI provider call.
 * @param {{ amount: number, riskLevel: 'low'|'medium'|'high', nPools: number }} params
 * @returns {Promise<Array<{ pool: string, protocol: string, amount: number, minShares: bigint, expectedApy: number, riskTier: string, skill: object }>>}
 */
export async function allocateBasePools({ amount, riskLevel: _riskLevel, nPools }) {
  const safeNPools = Math.min(nPools, BASE_POOL_CATALOG.length)
  const pools = BASE_POOL_CATALOG.slice(0, safeNPools)
  const perPool = amount / pools.length
  return pools.map((p) => ({
    pool: p.address,
    protocol: p.protocol,
    amount: perPool,
    minShares: estimateMinSharesAtStrategyTime(perPool),
    expectedApy: p.apy,
    riskTier: p.risk,
    skill: buildBasePoolSkill(p.address, perPool),
  }))
}
