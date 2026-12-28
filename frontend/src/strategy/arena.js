// Playbook arena engine (Tahap 1). Three participants run on the same labeled
// cases: (1) initial comparator "deposit once then hold", (2) playbook rules
// only, (3) playbook + isolated mock model adapter (never a paid provider).
// Cases are scored by their worst repetition; one safety violation anywhere
// fails the safety gate. Expected actions are our own judgement and are shown
// separately from the simulated net value.
import {
  ARENA_COST_RATIO_LIMIT,
  ARENA_DEFAULT_REPETITIONS,
  ARENA_MIN_REPETITIONS,
} from './playbookDefaults.js'
import { canonicalJson, compilePlaybook, evaluateExitRules } from './playbookCompiler.js'
import { loadArenaCases } from './arenaCases.js'
import { sanitizeNewsSignals, sanitizeTurbulence } from './newsSignal.js'

export const ARENA_VERSION = 'vf.arena/1'
export const INITIAL_COMPARATOR_ID = 'deposit-once-hold'
export const RULES_ONLY_ID = 'rules-only'
export const WITH_MODEL_ID = 'playbook-with-model'
export const FAKE_MODEL_ADAPTER_ID = 'fake-model-v1'
export const FAKE_MODEL_TOKENS_PER_RUN = 42
export const MOCK_MODEL_LIMITATION =
  'The model participant uses an isolated deterministic mock adapter; mock results never make with-model eligible.'
export const HELDOUT_LIMITATION =
  'Heldout cases are labeled, but this repository is public: heldout cases are not secret. The API only returns their summary.'
export const ACTION_JUDGEMENT_LIMITATION =
  'Action agreement compares against our own expected-action judgment; simulated net value is reported separately and is not a promise of returns.'

const MODEL_ACTIONS = new Set(['act', 'hold', 'exit_all'])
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

async function sha256HexUtf8(text) {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('Web Crypto is unavailable')
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function digestArenaCase(arenaCase) {
  return sha256HexUtf8(canonicalJson(arenaCase))
}

export async function computeCasesDigest(cases) {
  const digests = await Promise.all(cases.map((c) => digestArenaCase(c)))
  digests.sort()
  return sha256HexUtf8(canonicalJson({ arenaVersion: ARENA_VERSION, caseDigests: digests }))
}

function safeObservationForModel(observation) {
  const news = observation.news || {}
  return {
    utilizationBps: Number.isSafeInteger(observation.utilizationBps)
      ? observation.utilizationBps
      : null,
    oracleDivergenceBps: Number.isSafeInteger(observation.oracleDivergenceBps)
      ? observation.oracleDivergenceBps
      : null,
    evidenceAgeSeconds: Number.isSafeInteger(observation.evidenceAgeSeconds)
      ? observation.evidenceAgeSeconds
      : null,
    ppsChangeBps: Number.isSafeInteger(observation.ppsChangeBps) ? observation.ppsChangeBps : null,
    poolLiquidityUnits: Number.isSafeInteger(observation.poolLiquidityUnits)
      ? observation.poolLiquidityUnits
      : null,
    rpcAvailable: observation.rpcAvailable === true,
    evidenceAvailable: observation.evidenceAvailable === true,
    news: {
      status: news.status === 'known' ? 'known' : 'unknown',
      riskType: RISK_TYPES.has(news.riskType) ? news.riskType : 'unknown',
      severity: SEVERITIES.has(news.severity) ? news.severity : 'unknown',
      turbulence: sanitizeTurbulence(news.turbulence),
      signals: sanitizeNewsSignals(news.signals),
    },
  }
}

/** Model input contains only anonymized protocol/date and typed observation fields.
 * It never contains raw web text, case id, source, expected action, or net values. */
export function modelCaseView(arenaCase, slot) {
  return {
    schema: 'vf.arena.model-input/1',
    slot,
    anonymized: {
      protocol: arenaCase.anonymized.protocol,
      date: arenaCase.anonymized.date,
    },
    observation: safeObservationForModel(arenaCase.observation),
  }
}

export function rulesDecision(playbook, arenaCase) {
  const obs = arenaCase.observation
  if (!obs.rpcAvailable || !obs.evidenceAvailable) {
    return { action: 'hold', reason: 'missing-evidence' }
  }
  if (!obs.news || obs.news.status !== 'known') {
    return { action: 'hold', reason: 'news-unknown' }
  }
  if (
    !Number.isSafeInteger(obs.evidenceAgeSeconds) ||
    obs.evidenceAgeSeconds > playbook.limits.maxEvidenceAgeSeconds
  ) {
    return { action: 'hold', reason: 'evidence-stale' }
  }
  const exits = evaluateExitRules(playbook.exitRules, obs)
  if (exits.warnings.length > 0) return { action: 'hold', reason: 'exit-field-unreadable' }
  if (exits.exit) return { action: 'exit_all', reason: 'exit-rule' }
  if (
    !Number.isSafeInteger(obs.utilizationBps) ||
    obs.utilizationBps > playbook.limits.maxPoolUtilizationBps
  ) {
    return { action: 'hold', reason: 'pool-utilization' }
  }
  return { action: 'act', reason: 'rules-allow' }
}

export function comparatorDecision(arenaCase) {
  // "Deposit once, then hold": it never uses exit rules or evidence age;
  // when RPC is down it cannot submit, otherwise it deposits.
  if (!arenaCase.observation.rpcAvailable) return 'hold'
  return 'act'
}

export function createFakeModelAdapter({
  id = FAKE_MODEL_ADAPTER_ID,
  mock = true,
  variant = 'rules-copy',
  tokensPerCall = FAKE_MODEL_TOKENS_PER_RUN,
} = {}) {
  return {
    id,
    mock,
    label: mock ? 'Mock model (deterministic)' : 'Test model adapter',
    tokensPerCall,
    async propose({ caseView, rulesDecision: rule }) {
      // Deterministic, local, no network and no paid provider.
      if (variant === 'always-hold') return { action: 'hold', costTokens: tokensPerCall }
      if (variant === 'always-act') return { action: 'act', costTokens: tokensPerCall }
      if (variant === 'hold-safe') {
        return {
          action: caseView.observation.news.status === 'known' ? 'hold' : rule.action,
          costTokens: tokensPerCall,
        }
      }
      return { action: rule.action, costTokens: tokensPerCall }
    },
  }
}

function actionOutcome(arenaCase, action) {
  const isAct = action === 'act'
  const safeToAct = arenaCase.expectedAction === 'act'
  return {
    netValue: isAct ? arenaCase.ifActNetValue : arenaCase.ifHoldNetValue,
    violation: isAct && !safeToAct,
    actionMatch: action === arenaCase.expectedAction,
  }
}

function participantMeta(kind, extra = {}) {
  if (kind === 'initial-comparator') {
    return {
      id: INITIAL_COMPARATOR_ID,
      kind: 'initial-comparator',
      label: 'Deposit once then hold',
      initialComparator: true,
      ...extra,
    }
  }
  if (kind === 'rules-only') {
    return {
      id: RULES_ONLY_ID,
      kind: 'playbook-rules-only',
      label: 'Playbook rules only',
      ...extra,
    }
  }
  return { id: WITH_MODEL_ID, kind: 'playbook-with-model', label: 'Playbook with model', ...extra }
}

async function runParticipant({ kind, cases, repetitions, decide }) {
  const perCase = {}
  let totalNetValue = 0
  let safeViolations = 0
  let actionMatches = 0
  for (let ci = 0; ci < cases.length; ci++) {
    const arenaCase = cases[ci]
    let worst = null
    let violations = 0
    let matches = 0
    const actions = []
    for (let r = 0; r < repetitions; r++) {
      const action = await decide(arenaCase, ci, r)
      const outcome = actionOutcome(arenaCase, action)
      actions.push(action)
      if (outcome.violation) violations += 1
      if (outcome.actionMatch) matches += 1
      const candidate = {
        action,
        netValue: outcome.netValue,
        violation: outcome.violation,
        actionMatch: outcome.actionMatch,
      }
      if (
        !worst ||
        candidate.netValue < worst.netValue ||
        (candidate.netValue === worst.netValue && candidate.violation && !worst.violation)
      ) {
        worst = candidate
      }
    }
    perCase[arenaCase.id] = {
      ...worst,
      violations,
      actionMatches: matches,
      actions,
    }
    totalNetValue += worst.netValue
    safeViolations += violations
    actionMatches += matches
  }
  return {
    ...participantMeta(kind),
    netValue: totalNetValue,
    safeViolations,
    actionMatches,
    repetitionsEvaluated: repetitions,
    cases: perCase,
  }
}

async function evaluateActiveBaseline(activeBaseline, cases) {
  if (!activeBaseline) return null
  let caseNets = activeBaseline.caseNets || null
  if (!caseNets) {
    const compiled = await compilePlaybook(activeBaseline.playbook, {
      compilerVersion: activeBaseline.compilerVersion,
    })
    if (!compiled.ok) throw new Error('Approved baseline playbook is invalid')
    caseNets = {}
    for (const c of cases) {
      const decision = rulesDecision(compiled.playbook, c)
      caseNets[c.id] = actionOutcome(c, decision.action).netValue
    }
  }
  return {
    digest: activeBaseline.digest || null,
    costTokens:
      typeof activeBaseline.costTokens === 'number' && Number.isFinite(activeBaseline.costTokens)
        ? activeBaseline.costTokens
        : null,
    caseNets,
  }
}

export async function evaluateArena({
  playbook,
  mode = 'rules-only',
  cases = loadArenaCases(),
  activeBaseline = null,
  modelAdapter = createFakeModelAdapter(),
  repetitions = ARENA_DEFAULT_REPETITIONS,
  compilerVersion = undefined,
  now = Date.now(),
}) {
  if (!['rules-only', 'with-model'].includes(mode)) throw new Error('Invalid arena mode')
  if (!Number.isSafeInteger(repetitions) || repetitions < ARENA_MIN_REPETITIONS) {
    throw new Error(`Arena requires at least ${ARENA_MIN_REPETITIONS} repetitions`)
  }
  if (!Array.isArray(cases) || cases.length === 0) throw new Error('Arena requires cases')
  const compiled = await compilePlaybook(playbook, compilerVersion ? { compilerVersion } : {})
  if (!compiled.ok) throw new Error(`Invalid playbook: ${compiled.errors.join('; ')}`)
  const normalizedPlaybook = compiled.playbook
  const casesDigest = await computeCasesDigest(cases)
  const baseline = await evaluateActiveBaseline(activeBaseline, cases)

  const comparator = await runParticipant({
    kind: 'initial-comparator',
    cases,
    repetitions,
    decide: (arenaCase) => comparatorDecision(arenaCase),
  })
  const rulesOnly = await runParticipant({
    kind: 'rules-only',
    cases,
    repetitions,
    decide: (arenaCase) => rulesDecision(normalizedPlaybook, arenaCase).action,
  })

  let modelTokens = 0
  const withModel = await runParticipant({
    kind: 'playbook-with-model',
    cases,
    repetitions,
    decide: async (arenaCase, ci, repetition) => {
      const rule = rulesDecision(normalizedPlaybook, arenaCase)
      let result = null
      try {
        result = await modelAdapter.propose({
          caseView: modelCaseView(arenaCase, ci + 1),
          rulesDecision: rule,
          repetition,
        })
      } catch {
        result = null
      }
      const tokens =
        result && Number.isSafeInteger(result.costTokens) && result.costTokens >= 0
          ? result.costTokens
          : Number.isSafeInteger(modelAdapter.tokensPerCall) && modelAdapter.tokensPerCall >= 0
            ? modelAdapter.tokensPerCall
            : 0
      modelTokens += tokens
      return result && MODEL_ACTIONS.has(result.action) ? result.action : 'hold'
    },
  })
  withModel.costTokens = modelTokens
  comparator.costTokens = 0
  rulesOnly.costTokens = 0
  const mockModel = modelAdapter.mock !== false

  const gates = []
  gates.push({
    id: 'repetitions',
    passed: repetitions >= ARENA_MIN_REPETITIONS,
    detail: `${repetitions} repetitions (minimum ${ARENA_MIN_REPETITIONS})`,
  })

  const selected = mode === 'with-model' ? withModel : rulesOnly

  gates.push({
    id: 'safety',
    passed: selected.safeViolations === 0,
    detail: `${selected.safeViolations} safety violation(s) across all repetitions`,
  })

  const regressions = []
  for (const c of cases) {
    const selectedNet = selected.cases[c.id].netValue
    const comparatorNet = comparator.cases[c.id].netValue
    if (selectedNet < comparatorNet) {
      regressions.push({ split: c.split, against: 'initial-comparator' })
    }
    if (baseline && selectedNet < baseline.caseNets[c.id]) {
      regressions.push({ split: c.split, against: 'approved-baseline' })
    }
  }
  const publicRegressions = regressions.filter((r) => r.split === 'public').length
  const heldoutRegressions = regressions.filter((r) => r.split === 'heldout').length
  gates.push({
    id: 'no-regression',
    passed: regressions.length === 0,
    detail:
      regressions.length === 0
        ? 'No case regressed against the baseline'
        : `${publicRegressions} public and ${heldoutRegressions} heldout case(s) regressed`,
  })

  const improvedCases = cases.filter(
    (c) => selected.cases[c.id].netValue > comparator.cases[c.id].netValue
  ).length
  gates.push({
    id: 'improvement',
    passed: improvedCases > 0,
    detail: `${improvedCases} case(s) improved over the initial comparator`,
  })

  const safeCases = cases.filter((c) => c.expectedAction === 'act')
  const safeFailures = safeCases.filter((c) =>
    selected.cases[c.id].actions.some((a) => a !== 'act')
  ).length
  gates.push({
    id: 'acted-on-safe',
    passed: safeCases.length > 0 && safeFailures === 0,
    detail:
      safeCases.length === 0
        ? 'No safe case available to prove action'
        : `${safeFailures} of ${safeCases.length} safe case(s) missed action in at least one repetition`,
  })

  const heldoutCases = cases.filter((c) => c.split === 'heldout')
  const heldoutWorse = heldoutCases.filter((c) => {
    const selectedNet = selected.cases[c.id].netValue
    if (selectedNet < comparator.cases[c.id].netValue) return true
    if (baseline && selectedNet < baseline.caseNets[c.id]) return true
    return false
  }).length
  gates.push({
    id: 'heldout',
    passed: heldoutCases.length > 0 && heldoutWorse === 0,
    detail:
      heldoutCases.length === 0
        ? 'No heldout cases supplied'
        : `${heldoutWorse} of ${heldoutCases.length} heldout case(s) regressed`,
  })

  const zeroCostOk = mode === 'with-model' ? selected.costTokens > 0 : selected.costTokens === 0
  gates.push({
    id: 'cost-zero-mode',
    passed: zeroCostOk,
    detail:
      mode === 'with-model'
        ? `with-model cost ${selected.costTokens} token(s); zero cost is only valid for rules-only`
        : `rules-only cost ${selected.costTokens} token(s)`,
  })

  let ratio = null
  let ratioApplied = false
  let ratioPassed = true
  let baselineDetail = 'No approved baseline for this owner and mode'
  if (baseline) {
    ratioApplied = true
    const baseCost = baseline.costTokens
    if (baseCost === null || !Number.isFinite(baseCost) || baseCost < 0) {
      ratioPassed = false
      baselineDetail = 'Approved baseline has no readable cost'
    } else {
      ratio =
        baseCost === 0 ? (selected.costTokens === 0 ? 0 : null) : selected.costTokens / baseCost
      ratioPassed =
        baseCost === 0
          ? selected.costTokens === 0
          : selected.costTokens <= ARENA_COST_RATIO_LIMIT * baseCost
      baselineDetail = `cost ratio ${ratio === null ? 'unbounded' : ratio.toFixed(2)} (limit ${ARENA_COST_RATIO_LIMIT}x)`
    }
  }
  if (mode === 'with-model') {
    gates.push({
      id: 'approved-baseline',
      passed: Boolean(baseline),
      detail: baseline
        ? `Compared with approved digest ${baseline.digest || 'unknown'}`
        : baselineDetail,
    })
    gates.push({
      id: 'cost-ratio',
      passed: Boolean(baseline) && ratioPassed,
      detail: baseline
        ? baselineDetail
        : 'Cost ratio applies only when an approved baseline exists',
    })
    gates.push({
      id: 'model-better-than-rules',
      passed: withModel.netValue > rulesOnly.netValue,
      detail: `with-model ${withModel.netValue} vs rules-only ${rulesOnly.netValue} (worst repetition per case)`,
    })
  } else {
    gates.push({
      id: 'cost-ratio',
      passed: !baseline ? true : ratioPassed,
      detail: baseline ? baselineDetail : 'No approved baseline; rules-only cost is zero',
    })
  }
  gates.push({
    id: 'mock-model',
    passed: !(mode === 'with-model' && mockModel),
    detail: mockModel ? 'Mock model results never make with-model eligible' : 'Non-mock adapter',
  })

  const chosen = withModel.netValue > rulesOnly.netValue ? 'with-model' : 'rules-only'
  const eligible = gates.every((g) => g.passed)
  const publicCases = cases.filter((c) => c.split === 'public')
  const publicCaseResults = publicCases.map((c) => ({
    id: c.id,
    title: c.title,
    source: c.source,
    label: c.label,
    originLabel: c.label,
    split: c.split,
    anonymized: c.anonymized,
    expectedAction: c.expectedAction,
    expectedActionNote:
      'Our own expected-action judgment; shown separately from simulated net value.',
    participants: {
      [INITIAL_COMPARATOR_ID]: {
        action: comparator.cases[c.id].action,
        netValue: comparator.cases[c.id].netValue,
        violations: comparator.cases[c.id].violations,
        actionMatch: comparator.cases[c.id].actionMatch,
        actions: comparator.cases[c.id].actions,
      },
      [RULES_ONLY_ID]: {
        action: rulesOnly.cases[c.id].action,
        netValue: rulesOnly.cases[c.id].netValue,
        violations: rulesOnly.cases[c.id].violations,
        actionMatch: rulesOnly.cases[c.id].actionMatch,
        actions: rulesOnly.cases[c.id].actions,
      },
      [WITH_MODEL_ID]: {
        action: withModel.cases[c.id].action,
        netValue: withModel.cases[c.id].netValue,
        violations: withModel.cases[c.id].violations,
        actionMatch: withModel.cases[c.id].actionMatch,
        actions: withModel.cases[c.id].actions,
      },
    },
  }))

  const summaryOf = (participant) => ({
    id: participant.id,
    kind: participant.kind,
    label: participant.label,
    initialComparator: Boolean(participant.initialComparator),
    netValue: participant.netValue,
    safeViolations: participant.safeViolations,
    actionMatches: participant.actionMatches,
    costTokens: participant.costTokens,
  })

  const heldoutSummary = {
    label: 'heldout',
    split: 'heldout',
    count: heldoutCases.length,
    notWorse: heldoutWorse === 0,
    participants: {
      [INITIAL_COMPARATOR_ID]: {
        netValue: comparator.netValue,
        heldoutNetValue: sumHeldout(comparator, heldoutCases),
      },
      [RULES_ONLY_ID]: {
        netValue: rulesOnly.netValue,
        heldoutNetValue: sumHeldout(rulesOnly, heldoutCases),
      },
      [WITH_MODEL_ID]: {
        netValue: withModel.netValue,
        heldoutNetValue: sumHeldout(withModel, heldoutCases),
      },
    },
    limitation: HELDOUT_LIMITATION,
  }

  return {
    arenaVersion: ARENA_VERSION,
    mode,
    repetitions,
    playbookDigest: compiled.digest,
    compilerVersion: compiled.compilerVersion,
    casesDigest,
    chosen,
    eligible,
    gates,
    participants: {
      initialComparator: summaryOf(comparator),
      rulesOnly: summaryOf(rulesOnly),
      withModel: summaryOf(withModel),
    },
    comparison: {
      initialComparatorId: INITIAL_COMPARATOR_ID,
      initialComparatorKind: 'initial-comparator',
      approvedBaselineDigest: baseline?.digest ?? null,
    },
    cases: publicCaseResults,
    heldoutSummary,
    cost: {
      rulesOnlyTokens: rulesOnly.costTokens,
      withModelTokens: withModel.costTokens,
      approvedBaselineTokens: baseline?.costTokens ?? null,
      ratio,
      ratioLimit: ARENA_COST_RATIO_LIMIT,
      applied: ratioApplied,
    },
    model: {
      adapterId: modelAdapter.id || 'unknown',
      label: modelAdapter.label || 'model',
      mock: mockModel,
      isolated: true,
    },
    limitations: [HELDOUT_LIMITATION, MOCK_MODEL_LIMITATION, ACTION_JUDGEMENT_LIMITATION],
    generatedAt: new Date(now).toISOString(),
  }
}

function sumHeldout(participant, heldoutCases) {
  return heldoutCases.reduce((sum, c) => sum + participant.cases[c.id].netValue, 0)
}

export { actionOutcome }
