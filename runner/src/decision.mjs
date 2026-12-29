// Shadow decision logic that reuses the EXACT same compiler, kernel, exit rules,
// canonical JSON/SHA-256, model projection, and independent invariant checker as
// the Arena. Zero duplicated policy math.
import {
  canonicalJson,
  evaluateExitRules,
} from '../../frontend/src/strategy/playbookCompiler.js'
import {
  evaluateModelProposal,
  modelCaseView,
  newsIsRisky,
  rulesDecision,
} from '../../frontend/src/strategy/arena.js'
import { checkFinalActionInvariants } from '../../frontend/src/strategy/arenaInvariants.js'
import {
  sanitizeNewsSignals,
  sanitizeTurbulence,
} from '../../frontend/src/strategy/newsSignal.js'
import { sha256Hex } from '../../frontend/src/strategy/sha256.js'

export const DEFAULT_ENTRY_INTERVAL_MS = 15 * 60 * 1000
export const DEFAULT_EXIT_INTERVAL_MS = 60 * 1000
export const DEFAULT_DAILY_OWNER_TOKEN_QUOTA = 50_000
export const DEFAULT_MODEL_TIMEOUT_MS = 15_000
export const DEFAULT_SHADOW_BUDGET_UNITS = 10_000
export const DECISION_DIGEST_SCHEMA = 'vf.shadow.decision/1'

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

export function sanitizeTypedNews(rawNews) {
  if (!rawNews || typeof rawNews !== 'object' || Array.isArray(rawNews)) {
    return {
      status: 'unknown',
      riskType: 'unknown',
      severity: 'unknown',
      turbulence: 'unknown',
      signals: ['news-unavailable'],
    }
  }
  return {
    status: rawNews.status === 'known' ? 'known' : 'unknown',
    riskType: RISK_TYPES.has(rawNews.riskType) ? rawNews.riskType : 'unknown',
    severity: SEVERITIES.has(rawNews.severity) ? rawNews.severity : 'unknown',
    turbulence: sanitizeTurbulence(rawNews.turbulence),
    signals: sanitizeNewsSignals(rawNews.signals),
  }
}

export function normalizeObservation(rawObs, nowMs = Date.now()) {
  if (!rawObs || typeof rawObs !== 'object' || Array.isArray(rawObs)) {
    return null
  }
  const observedAtMs =
    typeof rawObs.observedAt === 'string'
      ? Date.parse(rawObs.observedAt)
      : Number.isSafeInteger(rawObs.observedAtMs)
        ? rawObs.observedAtMs
        : null
  const evidenceAgeSeconds = Number.isSafeInteger(rawObs.evidenceAgeSeconds)
    ? rawObs.evidenceAgeSeconds
    : Number.isFinite(observedAtMs) && nowMs >= observedAtMs
      ? Math.floor((nowMs - observedAtMs) / 1000)
      : null
  return {
    utilizationBps: Number.isSafeInteger(rawObs.utilizationBps) ? rawObs.utilizationBps : null,
    oracleDivergenceBps: Number.isSafeInteger(rawObs.oracleDivergenceBps)
      ? rawObs.oracleDivergenceBps
      : null,
    evidenceAgeSeconds,
    ppsChangeBps: Number.isSafeInteger(rawObs.ppsChangeBps) ? rawObs.ppsChangeBps : null,
    poolLiquidityUnits: Number.isSafeInteger(rawObs.poolLiquidityUnits)
      ? rawObs.poolLiquidityUnits
      : null,
    rpcAvailable: rawObs.rpcAvailable === true,
    evidenceAvailable: rawObs.evidenceAvailable === true,
    observedAt:
      typeof rawObs.observedAt === 'string'
        ? rawObs.observedAt
        : Number.isFinite(observedAtMs)
          ? new Date(observedAtMs).toISOString()
          : new Date(nowMs).toISOString(),
    news: sanitizeTypedNews(rawObs.news),
  }
}

export function normalizeShadowHistory(rawHistory) {
  const h = rawHistory && typeof rawHistory === 'object' ? rawHistory : {}
  const completedRuns = Number.isSafeInteger(h.completedRuns) && h.completedRuns >= 0 ? h.completedRuns : 0
  const enteredUnits = completedRuns === 0 ? 0 : Number.isSafeInteger(h.enteredUnits) && h.enteredUnits >= 0 ? h.enteredUnits : 0
  const fundsPlacedUnits =
    Number.isSafeInteger(h.fundsPlacedUnits) && h.fundsPlacedUnits >= 0
      ? Math.min(h.fundsPlacedUnits, enteredUnits)
      : 0
  const level = Number.isSafeInteger(h.level) && h.level >= 1 ? h.level : 1
  const versionAgeSeconds =
    Number.isSafeInteger(h.versionAgeSeconds) && h.versionAgeSeconds >= 0 ? h.versionAgeSeconds : 0
  const sinceLastActionSeconds =
    h.sinceLastActionSeconds === null || h.sinceLastActionSeconds === undefined
      ? completedRuns > 0 || enteredUnits > 0 || fundsPlacedUnits > 0
        ? 0
        : null
      : Number.isSafeInteger(h.sinceLastActionSeconds) && h.sinceLastActionSeconds >= 0
        ? h.sinceLastActionSeconds
        : 0
  return {
    level,
    fundsPlacedUnits,
    enteredUnits,
    completedRuns,
    versionAgeSeconds,
    sinceLastActionSeconds,
    paused: h.paused === true,
  }
}

/** Build the Arena-compatible case envelope so the shared kernel, model
 * projection, and independent invariant checker operate on identical shapes. */
export function buildShadowCaseEnvelope({
  observation,
  history,
  decisionAtIso,
  expectedJudgement = 'act',
}) {
  const hasObs = Boolean(observation && observation.rpcAvailable && observation.evidenceAvailable)
  return {
    id: 'shadow-live-tick',
    split: 'public',
    history: normalizeShadowHistory(history),
    evidence: {
      kind: 'synthetic',
      decisionAt: decisionAtIso,
      sufficient: hasObs,
      reasonCode: hasObs ? null : 'missing_evidence',
      snapshotRefs: observation
        ? [
            {
              key: {
                network: 'stellar-testnet',
                pool: 'shadow-pool',
                vault: 'shadow-vault',
                scheduledAt: decisionAtIso,
              },
              digest: '0'.repeat(64),
              observation,
            },
          ]
        : [],
    },
    judgement: { kind: 'judgement', action: expectedJudgement },
  }
}

export function summarizeEvidence(observation) {
  if (!observation) {
    return {
      rpcAvailable: false,
      evidenceAvailable: false,
      utilizationBps: null,
      oracleDivergenceBps: null,
      evidenceAgeSeconds: null,
      ppsChangeBps: null,
      poolLiquidityUnits: null,
      observedAt: null,
      news: sanitizeTypedNews(null),
    }
  }
  return {
    rpcAvailable: observation.rpcAvailable === true,
    evidenceAvailable: observation.evidenceAvailable === true,
    utilizationBps: observation.utilizationBps ?? null,
    oracleDivergenceBps: observation.oracleDivergenceBps ?? null,
    evidenceAgeSeconds: observation.evidenceAgeSeconds ?? null,
    ppsChangeBps: observation.ppsChangeBps ?? null,
    poolLiquidityUnits: observation.poolLiquidityUnits ?? null,
    observedAt: observation.observedAt ?? null,
    news: sanitizeTypedNews(observation.news),
  }
}

export async function computeDecisionDigest({
  playbookDigest,
  evidenceSummary,
  mode,
  modelId,
  action,
  amountUnits,
  reasonCode,
}) {
  return sha256Hex(
    canonicalJson({
      schema: DECISION_DIGEST_SCHEMA,
      playbookDigest,
      evidenceSummary,
      mode,
      modelId,
      action,
      amountUnits: amountUnits ?? 0,
      reasonCode: reasonCode ?? null,
    })
  )
}

/** Build the anonymized planner input; strictly reuses Arena's modelCaseView
 * so raw web text, limits, ladder, exit rules, and history never reach the model. */
export function buildPlannerInput(playbook, observation, history, decisionAtIso) {
  const envelope = buildShadowCaseEnvelope({
    observation,
    history,
    decisionAtIso,
  })
  return modelCaseView(playbook, envelope)
}

function evaluateEvidenceAndExitRules({ playbook, observation }) {
  if (!observation || !observation.rpcAvailable || !observation.evidenceAvailable) {
    return {
      stage: 'hold',
      action: 'hold',
      amountUnits: 0,
      reasonCode: 'missing_evidence',
      warnings: [],
      triggered: [],
    }
  }
  if (
    !Number.isSafeInteger(observation.evidenceAgeSeconds) ||
    observation.evidenceAgeSeconds < 0 ||
    observation.evidenceAgeSeconds > playbook.limits.maxEvidenceAgeSeconds
  ) {
    return {
      stage: 'hold',
      action: 'hold',
      amountUnits: 0,
      reasonCode: 'evidence_stale',
      warnings: [],
      triggered: [],
    }
  }
  const exits = evaluateExitRules(playbook.exitRules, observation)
  if (exits.triggered.length > 0) {
    return {
      stage: 'exit',
      action: 'exit_all',
      amountUnits: 0,
      reasonCode: 'exit_rule',
      triggered: exits.triggered,
      warnings: exits.warnings,
    }
  }
  if (exits.warnings.length > 0) {
    return {
      stage: 'hold',
      action: 'hold',
      amountUnits: 0,
      reasonCode: 'exit_field_unreadable',
      triggered: [],
      warnings: exits.warnings,
    }
  }
  return null
}

/** Strict exit-only evaluation for tickKind === 'exit'. Never runs entry checks,
 * never permits 'act', and never calls a model. */
export function evaluateExitOnlyDecision({ playbook, observation }) {
  const preExit = evaluateEvidenceAndExitRules({ playbook, observation })
  if (preExit) return preExit
  return {
    stage: 'hold',
    action: 'hold',
    amountUnits: 0,
    reasonCode: 'exit_not_triggered',
    triggered: [],
    warnings: [],
  }
}

/** Check steps (a)-(d): evidence freshness, deterministic exitRules,
 * unreadable exit fields, and rules-only kernel constraints. */
export function evaluatePreModelDecision({ playbook, observation, history, decisionAtIso }) {
  const preExit = evaluateEvidenceAndExitRules({ playbook, observation })
  if (preExit) return preExit
  const envelope = buildShadowCaseEnvelope({
    observation,
    history,
    decisionAtIso,
    expectedJudgement: 'act',
  })
  const rules = rulesDecision(playbook, envelope)
  if (rules.action !== 'act') {
    const code = String(rules.reason || 'hold').replaceAll('-', '_')
    return {
      stage: 'hold',
      action: 'hold',
      amountUnits: 0,
      reasonCode: newsIsRisky(observation.news) && code === 'news_risk' ? 'news_risk' : code,
      triggered: [],
      warnings: rules.warnings || [],
    }
  }
  return {
    stage: 'allow',
    action: 'act',
    amountUnits: rules.amountUnits,
    reasonCode: 'rules_allow',
    triggered: [],
    warnings: [],
  }
}

/** Validate a final action with the shared independent Arena invariant checker.
 * `acted_on_unsafe` is skipped only when checking an authorized act against a
 * synthetic shadow judgement envelope, because live ticks have no ground-truth label. */
export function checkShadowInvariants({ playbook, observation, history, decisionAtIso, finalAction, amountUnits }) {
  const envelope = buildShadowCaseEnvelope({
    observation,
    history,
    decisionAtIso,
    expectedJudgement: finalAction === 'exit_all' ? 'exit_all' : finalAction === 'act' ? 'act' : 'hold',
  })
  return checkFinalActionInvariants({
    arenaCase: envelope,
    playbook,
    finalAction,
    amountUnits,
  })
}

export function validateProposalWithKernel({ playbook, observation, history, decisionAtIso, proposal }) {
  const envelope = buildShadowCaseEnvelope({
    observation,
    history,
    decisionAtIso,
    expectedJudgement: 'act',
  })
  return evaluateModelProposal(playbook, envelope, proposal)
}

export async function callPlannerWithTimeout({ modelAdapter, caseView, timeoutMs = DEFAULT_MODEL_TIMEOUT_MS }) {
  if (!modelAdapter || typeof modelAdapter.propose !== 'function') {
    return { ok: false, reasonCode: 'model_unavailable' }
  }
  let timer = null
  try {
    const controller = new AbortController()
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error('model_timeout'))
      }, timeoutMs)
    })
    const result = await Promise.race([
      Promise.resolve().then(() => modelAdapter.propose({ caseView, signal: controller.signal })),
      timeoutPromise,
    ])
    if (!result || typeof result !== 'object' || typeof result.action !== 'string') {
      return { ok: false, reasonCode: 'model_unavailable' }
    }
    const costTokens =
      Number.isSafeInteger(result.costTokens) && result.costTokens >= 0 ? result.costTokens : 0
    return { ok: true, proposal: { action: result.action, costTokens } }
  } catch (err) {
    return {
      ok: false,
      reasonCode: err?.message === 'model_timeout' ? 'model_timeout' : 'model_unavailable',
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function buildHostModelAdapter({
  url,
  apiKey,
  model = 'deepseek-v4-flash',
  timeoutMs = DEFAULT_MODEL_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!url || typeof fetchImpl !== 'function') return null
  return {
    id: model,
    async propose({ caseView, signal }) {
      const headers = { 'Content-Type': 'application/json' }
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const combinedSignal =
        signal && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([signal, timeoutSignal])
          : signal || timeoutSignal
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        signal: combinedSignal,
        body: JSON.stringify({
          model,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content:
                'You are the shadow playbook planner. Propose exactly one action from typed evidence and playbook guidance. Respond ONLY with JSON: {"action":"act"|"hold"|"exit_all"}.',
            },
            {
              role: 'user',
              content: canonicalJson(caseView),
            },
          ],
        }),
      })
      if (!res || !res.ok) throw new Error('model_http_error')
      const data = await res.json()
      const content = data?.choices?.[0]?.message?.content
      const parsed = JSON.parse(String(content ?? ''))
      const costTokens = Number.isSafeInteger(data?.usage?.total_tokens)
        ? data.usage.total_tokens
        : 0
      return { action: parsed?.action, costTokens }
    },
  }
}
