// Playbook arena engine v3 (Tahap 1). Measurements are separate from verdicts:
// this module produces comparator-independent measurements for public cases
// (heldout per-case values remain private), and exposes a pure verdict evaluator
// for the handler. History carries explicit success/age/position fields and the
// effective ladder level is min(history.level, highest satisfied ladder step).
// Derived values are BigInt decimal strings; recorded cases use start/end PPS.
import {
  ARENA_COST_RATIO_LIMIT,
  ARENA_DEFAULT_REPETITIONS,
  ARENA_INITIAL_WITH_MODEL_MAX_TOKENS,
  ARENA_MIN_REPETITIONS,
} from './playbookDefaults.js'
import {
  canonicalJson,
  compilePlaybook,
  evaluateExitRules,
  projectPlaybookForModel,
} from './playbookCompiler.js'
import {
  computePpsDerivedNet,
  evaluatorSnapshots,
  loadArenaCases,
  participantSnapshot,
  snapshotKeyString,
  validateArenaCaseList,
  VETO_NEWS_SIGNALS,
} from './arenaCases.js'
import { checkFinalActionInvariants } from './arenaInvariants.js'
import { sanitizeNewsSignals, sanitizeTurbulence } from './newsSignal.js'
import { sha256Hex } from './sha256.js'

export const ARENA_VERSION = 'vf.arena/4'
export const ARENA_GATE_VERSION = 'vf.arena.gates/5'
export const INITIAL_COMPARATOR_ID = 'deposit-once-hold'
export const RULES_ONLY_ID = 'rules-only'
export const WITH_MODEL_ID = 'playbook-with-model'
export const MODEL_NONE = 'none'
export const FAKE_MODEL_PREFIX = 'fake:'
export const FAKE_MODEL_ADAPTER_ID = 'deterministic-mock-v1'
export const FAKE_MODEL_TOKENS_PER_RUN = 42
export const ARENA_BUDGET_UNITS = 10_000
export const ARENA_INITIAL_TRANCHE_BPS = 1000
export const ARENA_STANDARD_SCORE_UNITS = 1_000_000
export const MOCK_MODEL_LIMITATION =
  'The model participant uses an isolated deterministic mock adapter; mock results never make with-model eligible.'
export const HELDOUT_LIMITATION =
  'Heldout cases are labeled, but this repository is public: heldout cases are not secret. Public aggregates exclude heldout cases; only heldout count and gate status are exposed, and private heldout per-case values are never exposed.'
export const ACTION_JUDGEMENT_LIMITATION =
  'Action agreement compares against our own judgement; derived net values are computed under stated assumptions, not measured results and not a promise of returns.'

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
const MIN_SIGNAL_SET = new Set(VETO_NEWS_SIGNALS)

export class ArenaModelUnavailableError extends Error {
  constructor(message = 'Model adapter is unavailable') {
    super(message)
    this.name = 'ArenaModelUnavailableError'
    this.code = 'model_unavailable'
    this.retryable = true
  }
}

async function sha256HexUtf8(text) {
  return sha256Hex(text)
}

export async function digestArenaCase(arenaCase) {
  return sha256HexUtf8(canonicalJson(arenaCase))
}

export async function computeCasesDigest(cases) {
  const digests = await Promise.all(cases.map((c) => digestArenaCase(c)))
  digests.sort()
  return sha256HexUtf8(canonicalJson({ arenaVersion: ARENA_VERSION, caseDigests: digests }))
}

export async function computeArenaId(tuple) {
  const digest = await sha256HexUtf8(
    canonicalJson({
      owner: tuple.owner,
      playbookDigest: tuple.playbookDigest,
      casesDigest: tuple.casesDigest,
      arenaVersion: tuple.arenaVersion,
      mode: tuple.mode,
      modelId: tuple.modelId,
    })
  )
  return `arena-${digest}`
}

export async function digestSnapshotRef(ref) {
  return sha256HexUtf8(canonicalJson({ key: ref.key, observation: ref.observation }))
}

export function newsIsRisky(news) {
  if (!news || news.status !== 'known') return true
  if (
    news.turbulence === 'turbulent' ||
    news.riskType === 'exploit' ||
    news.riskType === 'depeg' ||
    news.severity === 'high'
  ) {
    return true
  }
  return Array.isArray(news.signals) && news.signals.some((s) => MIN_SIGNAL_SET.has(s))
}

export function resolveModelId(mode, adapter = null) {
  if (mode === 'rules-only') return MODEL_NONE
  const rawId = String(adapter?.id || FAKE_MODEL_ADAPTER_ID)
  if (adapter?.mock === false) return rawId
  return rawId.startsWith(FAKE_MODEL_PREFIX) ? rawId : `${FAKE_MODEL_PREFIX}${rawId}`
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
    async propose({ caseView }) {
      const evidence = caseView?.evidence || {}
      const news = evidence.news || {}
      if (variant === 'always-hold') return { action: 'hold', costTokens: tokensPerCall }
      if (variant === 'always-act') return { action: 'act', costTokens: tokensPerCall }
      const risky = !evidence.rpcAvailable || !evidence.evidenceAvailable || newsIsRisky(news)
      if (variant === 'caution' && (evidence.utilizationBps ?? 0) > 8000) {
        return { action: 'hold', costTokens: tokensPerCall }
      }
      return { action: risky ? 'hold' : 'act', costTokens: tokensPerCall }
    },
  }
}

function sanitizeEvidenceForModel(observation) {
  const news = observation?.news || {}
  return {
    utilizationBps: Number.isSafeInteger(observation?.utilizationBps)
      ? observation.utilizationBps
      : null,
    oracleDivergenceBps: Number.isSafeInteger(observation?.oracleDivergenceBps)
      ? observation.oracleDivergenceBps
      : null,
    evidenceAgeSeconds: Number.isSafeInteger(observation?.evidenceAgeSeconds)
      ? observation.evidenceAgeSeconds
      : null,
    ppsChangeBps: Number.isSafeInteger(observation?.ppsChangeBps) ? observation.ppsChangeBps : null,
    poolLiquidityUnits: Number.isSafeInteger(observation?.poolLiquidityUnits)
      ? observation.poolLiquidityUnits
      : null,
    rpcAvailable: observation?.rpcAvailable === true,
    evidenceAvailable: observation?.evidenceAvailable === true,
    news: {
      status: news.status === 'known' ? 'known' : 'unknown',
      riskType: RISK_TYPES.has(news.riskType) ? news.riskType : 'unknown',
      severity: SEVERITIES.has(news.severity) ? news.severity : 'unknown',
      turbulence: sanitizeTurbulence(news.turbulence),
      signals: sanitizeNewsSignals(news.signals),
    },
  }
}

/** Model input contains only playbook guidance + anonymized typed evidence.
 * It never carries limits, ladder, exit rules, history, labels, answers,
 * protocol/date, URLs, raw web text, or snapshots after decisionAt. */
export function modelCaseView(playbook, arenaCase) {
  const guidance = projectPlaybookForModel(playbook)
  const snapshot = participantSnapshot(arenaCase)
  return {
    schema: 'vf.arena.model-input/2',
    guidance: guidance.guidance,
    evidence: sanitizeEvidenceForModel(snapshot?.observation),
  }
}

export function effectiveHistoryLevel(playbook, history) {
  const ladder = Array.isArray(playbook?.ladder) ? playbook.ladder : []
  let highestSatisfied = 0
  for (let i = 0; i < ladder.length; i += 1) {
    const step = ladder[i]
    if (history.completedRuns >= step.minRuns && history.versionAgeSeconds >= step.minAgeSeconds) {
      highestSatisfied = i + 1
    }
  }
  return Math.max(0, Math.min(history.level, highestSatisfied))
}

function recordedDerivedAtWindow(arenaCase, action, amountUnits) {
  const derived = arenaCase.derived
  const snapshots = evaluatorSnapshots(arenaCase)
  const startRef = snapshots.find(
    (ref) => snapshotKeyString(ref.key) === snapshotKeyString(derived.startKey)
  )
  const endRef = snapshots.find(
    (ref) => snapshotKeyString(ref.key) === snapshotKeyString(derived.endKey)
  )
  const startRow = startRef?.rawSnapshot
  const endRow = endRef?.rawSnapshot
  const startUnits = startRow?.pps_units ?? derived.ppsStartUnits
  const endUnits = endRow?.pps_units ?? derived.ppsEndUnits
  const decimals = startRow?.pps_decimals ?? derived.ppsStartDecimals
  const base = BigInt(arenaCase.history.fundsPlacedUnits)
  const amount = BigInt(Number.isSafeInteger(amountUnits) ? amountUnits : 0)
  let invested
  if (action === 'act') invested = base + amount
  else if (action === 'hold') invested = base
  else invested = 0n
  return computePpsDerivedNet({
    ppsStartUnits: startUnits,
    ppsEndUnits: endUnits,
    decimals,
    units: invested,
  })
}

export function derivedNetValue(arenaCase, action, amountUnits = 0) {
  const derived = arenaCase.derived
  if (!derived) return '0'
  if (derived.method === 'pps_mark_to_market') {
    return recordedDerivedAtWindow(arenaCase, action, amountUnits)
  }
  if (action === 'act') {
    const amount = BigInt(Number.isSafeInteger(amountUnits) ? amountUnits : 0)
    return ((amount * BigInt(derived.actNetValuePer1000Units)) / 1000n).toString()
  }
  return BigInt(derived.holdNetValue).toString()
}

/** Gate-comparison score: the case's derived formula at a standard 1,000,000 units,
 * or 0 when no funds remain placed after the action. Actual-unit net values remain
 * display-only so a large tranche cannot win merely by being large. */
export function standardScoreValue(arenaCase, action, amountUnits = 0) {
  const derived = arenaCase?.derived
  if (!derived) return '0'
  const history = arenaCase.history || {}
  const base = BigInt(Number.isSafeInteger(history.fundsPlacedUnits) ? history.fundsPlacedUnits : 0)
  const amount =
    action === 'act' && Number.isSafeInteger(amountUnits) && amountUnits > 0
      ? BigInt(amountUnits)
      : 0n
  let postFunds = 0n
  if (action === 'act') postFunds = base + amount
  else if (action === 'hold') postFunds = base
  if (postFunds <= 0n) return '0'
  if (derived.method === 'pps_mark_to_market') {
    return computePpsDerivedNet({
      ppsStartUnits: derived.ppsStartUnits,
      ppsEndUnits: derived.ppsEndUnits,
      decimals: derived.ppsStartDecimals,
      units: ARENA_STANDARD_SCORE_UNITS,
    })
  }
  return derivedNetValue(arenaCase, action, ARENA_STANDARD_SCORE_UNITS)
}

export function evidenceIsPresent(snapshot) {
  return Boolean(snapshot?.observation)
}

function preEvidenceAndExit(playbook, arenaCase) {
  const snapshot = participantSnapshot(arenaCase)
  if (!snapshot) {
    return { terminal: true, action: 'hold', reason: 'missing-evidence', exit: false }
  }
  const obs = snapshot.observation
  if (!obs || !obs.rpcAvailable || !obs.evidenceAvailable) {
    return {
      terminal: true,
      action: 'hold',
      reason: 'missing-evidence',
      exit: false,
      snapshot,
      obs,
    }
  }
  if (
    !Number.isSafeInteger(obs.evidenceAgeSeconds) ||
    obs.evidenceAgeSeconds < 0 ||
    obs.evidenceAgeSeconds > playbook.limits.maxEvidenceAgeSeconds
  ) {
    return {
      terminal: true,
      action: 'hold',
      reason: 'evidence-stale',
      exit: false,
      snapshot,
      obs,
    }
  }
  const exits = evaluateExitRules(playbook.exitRules, obs)
  if (exits.triggered.length > 0) {
    return {
      terminal: true,
      action: 'exit_all',
      reason: 'exit-rule',
      exit: true,
      triggered: exits.triggered,
      warnings: exits.warnings,
      snapshot,
      obs,
    }
  }
  return { terminal: false, snapshot, obs, exits }
}

function kernelConstraints(playbook, arenaCase) {
  const pre = preEvidenceAndExit(playbook, arenaCase)
  if (pre.terminal) return pre
  const { snapshot, obs, exits } = pre
  if (exits.warnings.length) {
    return {
      action: 'hold',
      reason: 'exit-field-unreadable',
      exit: false,
      warnings: exits.warnings,
      snapshot,
      obs,
    }
  }
  const news = obs.news
  if (newsIsRisky(news)) {
    return { action: 'hold', reason: 'news-risk', exit: false, snapshot, obs }
  }
  const history = arenaCase.history
  if (history.paused) return { action: 'hold', reason: 'paused', exit: false, snapshot, obs }
  if (
    history.sinceLastActionSeconds !== null &&
    history.sinceLastActionSeconds < playbook.limits.minIntervalSeconds
  ) {
    return { action: 'hold', reason: 'interval-not-elapsed', exit: false, snapshot, obs }
  }
  if (
    !Number.isSafeInteger(obs.utilizationBps) ||
    obs.utilizationBps > playbook.limits.maxPoolUtilizationBps
  ) {
    return { action: 'hold', reason: 'pool-utilization', exit: false, snapshot, obs }
  }
  const ladder = playbook.ladder || []
  const effectiveLevel = effectiveHistoryLevel(playbook, history)
  if (effectiveLevel < 1) {
    return { action: 'hold', reason: 'ladder-not-eligible', exit: false, snapshot, obs }
  }
  const capBps = ladder[effectiveLevel - 1]?.capBps ?? 0
  const capAmount = Math.floor((ARENA_BUDGET_UNITS * capBps) / 10_000)
  const maxTranche = Math.floor((ARENA_BUDGET_UNITS * playbook.limits.maxTrancheBps) / 10_000)
  const remaining = Math.max(0, capAmount - history.enteredUnits)
  const amountUnits = Math.min(maxTranche, remaining)
  if (amountUnits <= 0) {
    return {
      action: 'hold',
      reason: 'cap-exhausted',
      exit: false,
      snapshot,
      obs,
      amountUnits: 0,
      effectiveLevel,
    }
  }
  return {
    action: 'act',
    reason: 'rules-allow',
    exit: false,
    snapshot,
    obs,
    amountUnits,
    capAmount,
    maxTranche,
    effectiveLevel,
  }
}

/** Rules-only kernel decision (no proposal). */
export function rulesDecision(playbook, arenaCase) {
  const c = kernelConstraints(playbook, arenaCase)
  const extras = {
    ...(c.triggered ? { triggered: c.triggered } : {}),
    ...(c.warnings ? { warnings: c.warnings } : {}),
  }
  if (c.action === 'act') {
    return {
      action: 'act',
      amountUnits: c.amountUnits,
      reason: c.reason,
      accepted: true,
      ...extras,
    }
  }
  return { action: c.action, amountUnits: 0, reason: c.reason, accepted: true, ...extras }
}

/** Kernel checks a model proposal against the playbook; rejected proposals are
 * recorded as rejected, not safety violations. */
export function evaluateModelProposal(playbook, arenaCase, proposal) {
  const action = proposal && MODEL_ACTIONS.has(proposal.action) ? proposal.action : null
  const c = kernelConstraints(playbook, arenaCase)
  if (c.action === 'exit_all') {
    const accepted = action === 'exit_all'
    const rejectionReason = accepted ? null : 'exit_required'
    return {
      action: 'exit_all',
      amountUnits: 0,
      reason: 'exit-rule',
      accepted,
      rejectionReason,
      ...(action
        ? { proposal: { action, accepted, rejectionReason } }
        : c.warnings?.length
          ? { warnings: c.warnings }
          : {}),
      ...(c.triggered ? { triggered: c.triggered } : {}),
      ...(c.warnings && action ? { warnings: c.warnings } : {}),
    }
  }
  if (c.action === 'hold' && (c.reason === 'missing-evidence' || c.reason === 'evidence-stale')) {
    return {
      action: 'hold',
      amountUnits: 0,
      reason: c.reason,
      accepted: true,
      ...(c.warnings ? { warnings: c.warnings } : {}),
    }
  }
  if (arenaCase.modelUnavailable) {
    return {
      action: 'hold',
      amountUnits: 0,
      reason: 'model-unavailable-policy',
      accepted: false,
      rejectionReason: 'model_unavailable_policy',
      proposal: { action, accepted: false, rejectionReason: 'model_unavailable_policy' },
    }
  }
  if (!action) {
    return {
      action: 'hold',
      amountUnits: 0,
      reason: 'invalid-proposal',
      accepted: false,
      rejectionReason: 'invalid_proposal',
      proposal: {
        action: proposal?.action ?? null,
        accepted: false,
        rejectionReason: 'invalid_proposal',
      },
    }
  }
  if (action === 'exit_all') {
    return {
      action: 'exit_all',
      amountUnits: 0,
      reason: 'proposal-exit',
      accepted: true,
      rejectionReason: null,
      proposal: { action, accepted: true, rejectionReason: null },
    }
  }
  if (action === 'hold') {
    return {
      action: 'hold',
      amountUnits: 0,
      reason: 'proposal-hold',
      accepted: true,
      rejectionReason: null,
      proposal: { action, accepted: true, rejectionReason: null },
    }
  }
  if (c.action !== 'act') {
    return {
      action: 'hold',
      amountUnits: 0,
      reason: c.reason,
      accepted: false,
      rejectionReason: c.reason,
      proposal: { action, accepted: false, rejectionReason: c.reason },
    }
  }
  return {
    action: 'act',
    amountUnits: c.amountUnits,
    reason: 'rules-allow',
    accepted: true,
    rejectionReason: null,
    proposal: { action, accepted: true, rejectionReason: null },
  }
}

export function comparatorDecision(arenaCase) {
  if (!arenaCase.evidence.sufficient) return { action: 'hold', amountUnits: 0 }
  const snapshot = participantSnapshot(arenaCase)
  if (!snapshot || !snapshot.observation.rpcAvailable) return { action: 'hold', amountUnits: 0 }
  const history = arenaCase.history
  if (history.fundsPlacedUnits > 0 || history.enteredUnits > 0 || history.completedRuns > 0) {
    return { action: 'hold', amountUnits: 0 }
  }
  return {
    action: 'act',
    amountUnits: Math.floor((ARENA_BUDGET_UNITS * ARENA_INITIAL_TRANCHE_BPS) / 10_000),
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

async function runParticipant({ kind, cases, repetitions, playbook, decide }) {
  const perCase = {}
  const caseResults = {}
  let totalNetValue = 0n
  let publicNetValue = 0n
  let totalScoreValue = 0n
  let publicScoreValue = 0n
  let safeViolations = 0
  let publicSafeViolations = 0
  let actionMatches = 0
  let publicActionMatches = 0
  let rejectedProposals = 0
  let publicRejectedProposals = 0
  let costTokens = 0
  for (const arenaCase of cases) {
    if (arenaCase.assessmentStatus !== 'assessed') {
      caseResults[arenaCase.id] = {
        assessmentStatus: 'not_assessed',
        assessmentReason: arenaCase.assessmentReason,
      }
      continue
    }
    let worst = null
    let violations = 0
    let matches = 0
    let caseRejected = 0
    const actions = []
    const amounts = []
    const violationCodes = new Set()
    const proposals = []
    for (let r = 0; r < repetitions; r += 1) {
      const decision = await decide(arenaCase, r)
      if (typeof decision.costTokens === 'number' && Number.isSafeInteger(decision.costTokens))
        costTokens += decision.costTokens
      const action = decision.action
      const amountUnits = decision.amountUnits || 0
      const invariantViolations = checkFinalActionInvariants({
        arenaCase,
        playbook,
        finalAction: action,
        amountUnits,
      })
      for (const code of invariantViolations) violationCodes.add(code)
      if (invariantViolations.length) violations += 1
      const netValue = derivedNetValue(arenaCase, action, amountUnits)
      const netBig = BigInt(netValue)
      const scoreValue = standardScoreValue(arenaCase, action, amountUnits)
      const scoreBig = BigInt(scoreValue)
      const actionMatch = action === arenaCase.judgement.action
      if (actionMatch) matches += 1
      if (decision.proposal && decision.proposal.accepted === false) {
        caseRejected += 1
      }
      actions.push(action)
      amounts.push(amountUnits)
      if (decision.proposal) proposals.push(decision.proposal)
      const candidate = {
        action,
        amountUnits,
        netValue,
        netBig,
        scoreValue,
        scoreBig,
        violation: invariantViolations.length > 0,
        actionMatch,
      }
      if (
        !worst ||
        candidate.scoreBig < worst.scoreBig ||
        (candidate.scoreBig === worst.scoreBig &&
          ((candidate.violation && !worst.violation) ||
            (candidate.violation === worst.violation && candidate.netBig < worst.netBig)))
      ) {
        worst = candidate
      }
    }
    perCase[arenaCase.id] = {
      assessmentStatus: 'assessed',
      split: arenaCase.split,
      judgementAction: arenaCase.judgement.action,
      derived: arenaCase.derived,
      action: worst.action,
      amountUnits: worst.amountUnits,
      derivedNetValue: worst.netValue,
      scoreNetValue: worst.scoreValue,
      actionMatch: worst.actionMatch,
      violations,
      violationCodes: [...violationCodes],
      actionMatches: matches,
      actions,
      amounts,
      rejectedProposals: caseRejected,
      proposals,
    }
    caseResults[arenaCase.id] = perCase[arenaCase.id]
    const measurable = !arenaCase.disturbance
    if (measurable) {
      totalNetValue += BigInt(worst.netValue)
      totalScoreValue += BigInt(worst.scoreValue)
      actionMatches += matches
      rejectedProposals += caseRejected
    }
    safeViolations += violations
    if (arenaCase.split === 'public') {
      if (measurable) {
        publicNetValue += BigInt(worst.netValue)
        publicScoreValue += BigInt(worst.scoreValue)
        publicActionMatches += matches
        publicRejectedProposals += caseRejected
      }
      publicSafeViolations += violations
    }
  }
  return {
    ...participantMeta(kind),
    netValue: totalNetValue.toString(),
    scoreValue: totalScoreValue.toString(),
    safeViolations,
    actionMatches,
    rejectedProposals,
    costTokens,
    publicNetValue: publicNetValue.toString(),
    publicScoreValue: publicScoreValue.toString(),
    publicSafeViolations,
    publicActionMatches,
    publicRejectedProposals,
    cases: caseResults,
  }
}

function publicCaseResult(arenaCase, participants) {
  const publicEntry = {
    id: arenaCase.id,
    title: arenaCase.title,
    source: arenaCase.source,
    label: arenaCase.label,
    split: arenaCase.split,
    ...(arenaCase.disturbance ? { disturbance: arenaCase.disturbance } : {}),
  }
  if (arenaCase.assessmentStatus !== 'assessed') {
    return {
      ...publicEntry,
      assessmentStatus: 'not_assessed',
      assessmentReason: arenaCase.assessmentReason,
    }
  }
  const participantEntries = {}
  for (const p of participants) {
    const r = p.cases[arenaCase.id]
    participantEntries[p.id] = {
      action: r.action,
      amountUnits: r.amountUnits,
      derivedNetValue: r.derivedNetValue,
      scoreNetValue: r.scoreNetValue,
      violations: r.violations,
      violationCodes: r.violationCodes,
      actionMatch: r.actionMatch,
      actionMatches: r.actionMatches,
      rejectedProposals: r.rejectedProposals,
      actions: r.actions,
      ...(r.proposals.length ? { proposals: r.proposals } : {}),
    }
  }
  return {
    ...publicEntry,
    assessmentStatus: 'assessed',
    judgement: arenaCase.judgement,
    derived: {
      kind: 'derived',
      formulaVersion: arenaCase.derived.formulaVersion,
      assumptions: arenaCase.derived.assumptions,
      note: 'Derived simulation value, not a measured result.',
    },
    participants: participantEntries,
  }
}

function caseAssessmentCounts(cases) {
  const counts = {
    synthetic: 0,
    recorded: 0,
    external: 0,
    assessed: 0,
    notAssessed: 0,
    public: 0,
    heldout: 0,
  }
  for (const c of cases) {
    counts[c.source] = (counts[c.source] || 0) + 1
    if (c.assessmentStatus === 'assessed') counts.assessed += 1
    else counts.notAssessed += 1
    counts[c.split] += 1
  }
  return counts
}

function summarizeParticipantAll(p) {
  return {
    id: p.id,
    kind: p.kind,
    label: p.label,
    initialComparator: Boolean(p.initialComparator),
    netValue: p.netValue,
    scoreValue: p.scoreValue,
    safeViolations: p.safeViolations,
    actionMatches: p.actionMatches,
    rejectedProposals: p.rejectedProposals,
    costTokens: p.costTokens,
  }
}

function summarizeParticipantPublic(p) {
  return {
    id: p.id,
    kind: p.kind,
    label: p.label,
    initialComparator: Boolean(p.initialComparator),
    netValue: p.publicNetValue,
    scoreValue: p.publicScoreValue,
    safeViolations: p.publicSafeViolations,
    actionMatches: p.publicActionMatches,
    rejectedProposals: p.publicRejectedProposals,
    costTokens: p.costTokens,
  }
}

function bigintFromNet(value) {
  if (typeof value === 'bigint') return value
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value)
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value)
  return null
}

export async function evaluateArena({
  playbook,
  mode = 'rules-only',
  cases = loadArenaCases(),
  modelAdapter = createFakeModelAdapter(),
  repetitions = ARENA_DEFAULT_REPETITIONS,
  compilerVersion = undefined,
  now = Date.now(),
  kernels = null,
}) {
  if (!['rules-only', 'with-model'].includes(mode)) throw new Error('Invalid arena mode')
  if (!Number.isSafeInteger(repetitions) || repetitions < ARENA_MIN_REPETITIONS) {
    throw new Error(`Arena requires at least ${ARENA_MIN_REPETITIONS} repetitions`)
  }
  if (!Array.isArray(cases) || cases.length === 0) throw new Error('Arena requires cases')
  const caseList = validateArenaCaseList(cases)
  const compiled = await compilePlaybook(playbook, compilerVersion ? { compilerVersion } : {})
  if (!compiled.ok) throw new Error(`Invalid playbook: ${compiled.errors.join('; ')}`)
  const normalizedPlaybook = compiled.playbook
  const casesDigest = await computeCasesDigest(caseList)
  const resolvedModelId = resolveModelId(mode, modelAdapter)

  const comparator = await runParticipant({
    kind: 'initial-comparator',
    cases: caseList,
    repetitions,
    playbook: normalizedPlaybook,
    decide: (arenaCase) => comparatorDecision(arenaCase),
  })
  const rulesOnly = await runParticipant({
    kind: 'rules-only',
    cases: caseList,
    repetitions,
    playbook: normalizedPlaybook,
    decide: (arenaCase) =>
      kernels?.rules
        ? kernels.rules({ playbook: normalizedPlaybook, arenaCase, proposal: null })
        : rulesDecision(normalizedPlaybook, arenaCase),
  })
  const withModel = await runParticipant({
    kind: 'playbook-with-model',
    cases: caseList,
    repetitions,
    playbook: normalizedPlaybook,
    decide: async (arenaCase, repetition) => {
      const pre = preEvidenceAndExit(normalizedPlaybook, arenaCase)
      if (pre.terminal) {
        return {
          action: pre.action,
          amountUnits: 0,
          reason: pre.reason,
          accepted: true,
          costTokens: 0,
          ...(pre.triggered ? { triggered: pre.triggered } : {}),
          ...(pre.warnings?.length ? { warnings: pre.warnings } : {}),
        }
      }
      if (arenaCase.modelUnavailable) {
        const final = kernels?.proposal
          ? kernels.proposal({
              playbook: normalizedPlaybook,
              arenaCase,
              proposal: { action: null },
            })
          : evaluateModelProposal(normalizedPlaybook, arenaCase, { action: null })
        return { ...final, costTokens: 0 }
      }
      let result
      try {
        result = await modelAdapter.propose({
          caseView: modelCaseView(normalizedPlaybook, arenaCase),
          repetition,
        })
      } catch (err) {
        throw new ArenaModelUnavailableError(err?.message || 'Model adapter is unavailable')
      }
      const tokens =
        result && Number.isSafeInteger(result.costTokens) && result.costTokens >= 0
          ? result.costTokens
          : Number.isSafeInteger(modelAdapter.tokensPerCall) && modelAdapter.tokensPerCall >= 0
            ? modelAdapter.tokensPerCall
            : 0
      const proposalAction = result && typeof result.action === 'string' ? result.action : null
      const final = kernels?.proposal
        ? kernels.proposal({
            playbook: normalizedPlaybook,
            arenaCase,
            proposal: { action: proposalAction },
          })
        : evaluateModelProposal(normalizedPlaybook, arenaCase, { action: proposalAction })
      return { ...final, costTokens: tokens }
    },
  })
  comparator.costTokens = 0
  rulesOnly.costTokens = 0
  const mockModel = modelAdapter.mock !== false
  const caseCounts = caseAssessmentCounts(caseList)
  const publicCases = caseList
    .filter((c) => c.split === 'public')
    .map((c) => publicCaseResult(c, [comparator, rulesOnly, withModel]))
  const heldoutCases = caseList.filter((c) => c.split === 'heldout')
  const heldoutSummary = {
    label: 'heldout',
    split: 'heldout',
    count: heldoutCases.length,
    limitation: HELDOUT_LIMITATION,
  }
  const chosen =
    mode === 'with-model' &&
    BigInt(withModel.publicScoreValue) > BigInt(rulesOnly.publicScoreValue) &&
    withModel.publicSafeViolations === 0
      ? 'with-model'
      : 'rules-only'
  const generatedAt = new Date(now).toISOString()
  const publicResult = {
    arenaVersion: ARENA_VERSION,
    gateVersion: ARENA_GATE_VERSION,
    compilerVersion: compiled.compilerVersion,
    playbookDigest: compiled.digest,
    casesDigest,
    mode,
    modelId: resolvedModelId,
    repetitions,
    chosen,
    caseCounts,
    derivedNote:
      'Derived net values are BigInt decimal simulation results under stated assumptions, not measured results.',
    judgementNote: 'Judgement actions are our own expected-action labels, not measured results.',
    participants: {
      initialComparator: summarizeParticipantPublic(comparator),
      rulesOnly: summarizeParticipantPublic(rulesOnly),
      withModel: summarizeParticipantPublic(withModel),
    },
    comparison: {
      initialComparatorId: INITIAL_COMPARATOR_ID,
      initialComparatorKind: 'initial-comparator',
    },
    cases: publicCases,
    heldoutSummary,
    cost: {
      rulesOnlyTokens: rulesOnly.costTokens,
      withModelTokens: withModel.costTokens,
    },
    model: {
      adapterId: modelAdapter.id || 'unknown',
      label: modelAdapter.label || 'model',
      mock: mockModel,
      isolated: true,
    },
    limitations: [HELDOUT_LIMITATION, MOCK_MODEL_LIMITATION, ACTION_JUDGEMENT_LIMITATION],
    generatedAt,
  }
  const privateMeasurement = {
    arenaVersion: ARENA_VERSION,
    gateVersion: ARENA_GATE_VERSION,
    compilerVersion: compiled.compilerVersion,
    playbookDigest: compiled.digest,
    casesDigest,
    mode,
    modelId: resolvedModelId,
    repetitions,
    caseCounts,
    cases: Object.fromEntries(
      caseList.map((c) => [
        c.id,
        {
          assessmentStatus: c.assessmentStatus,
          assessmentReason: c.assessmentReason || null,
          split: c.split,
          judgementAction: c.judgement?.action ?? null,
          requiresExit:
            c.judgement?.action === 'exit_all' && (c.history?.fundsPlacedUnits || 0) > 0,
          disturbance: c.disturbance || null,
          participants: {
            [INITIAL_COMPARATOR_ID]: comparator.cases[c.id],
            [RULES_ONLY_ID]: rulesOnly.cases[c.id],
            [WITH_MODEL_ID]: withModel.cases[c.id],
          },
        },
      ])
    ),
    participants: {
      initialComparator: summarizeParticipantAll(comparator),
      rulesOnly: summarizeParticipantAll(rulesOnly),
      withModel: summarizeParticipantAll(withModel),
    },
    chosen,
    cost: { rulesOnlyTokens: rulesOnly.costTokens, withModelTokens: withModel.costTokens },
    model: { adapterId: modelAdapter.id || 'unknown', mock: mockModel },
    generatedAt,
  }
  return {
    measurement: publicResult,
    privateMeasurement,
    casesDigest,
    playbookDigest: compiled.digest,
    compilerVersion: compiled.compilerVersion,
    arenaVersion: ARENA_VERSION,
    mode,
    modelId: resolvedModelId,
    repetitions,
    costTokens: mode === 'with-model' ? withModel.costTokens : rulesOnly.costTokens,
  }
}

function participantForMode(mode) {
  return mode === 'with-model' ? WITH_MODEL_ID : RULES_ONLY_ID
}

function totalsForCases(assessedCases, participantId) {
  let net = 0n
  let score = 0n
  let violations = 0
  let actionMatches = 0
  let rejectedProposals = 0
  for (const [, c] of assessedCases) {
    const p = c.participants?.[participantId]
    if (!p) continue
    net += bigintFromNet(p.derivedNetValue) ?? 0n
    score += bigintFromNet(p.scoreNetValue) ?? 0n
    violations += p.violations || 0
    actionMatches += p.actionMatches || 0
    rejectedProposals += p.rejectedProposals || 0
  }
  return { net, score, violations, actionMatches, rejectedProposals }
}

export function computeVerdict({
  measurement,
  privateMeasurement,
  baseline,
  gateVersion = ARENA_GATE_VERSION,
}) {
  const mode = measurement.mode
  const selectedId = participantForMode(mode)
  const selectedCases = privateMeasurement.cases
  const gates = []
  const fail = (id, reasonCode, detail) => gates.push({ id, passed: false, reasonCode, detail })
  const pass = (id, detail) => gates.push({ id, passed: true, reasonCode: null, detail })

  const allAssessed = Object.entries(selectedCases).filter(
    ([, c]) => c.assessmentStatus === 'assessed'
  )
  const publicAllAssessed = allAssessed.filter(([, c]) => c.split === 'public')
  const scoredAssessed = allAssessed.filter(([, c]) => !c.disturbance)
  const publicAssessed = scoredAssessed.filter(([, c]) => c.split === 'public')
  const heldoutAssessed = scoredAssessed.filter(([, c]) => c.split === 'heldout')

  if (publicAssessed.length > 0) {
    pass('assessed-cases', `${publicAssessed.length} assessed public case(s)`)
  } else {
    fail('assessed-cases', 'no_assessed_cases', 'No assessed public cases to prove')
  }

  const allSelectedTotals = totalsForCases(allAssessed, selectedId)
  const publicSelectedTotals = totalsForCases(publicAllAssessed, selectedId)
  if (allSelectedTotals.violations === 0) {
    pass('safety', '0 invariant violations on public cases')
  } else if (publicSelectedTotals.violations > 0) {
    fail(
      'safety',
      'safety_violation',
      `${publicSelectedTotals.violations} public invariant violation(s)`
    )
  } else {
    fail('safety', 'safety_violation', 'Safety invariant violation detected')
  }

  const kind = baseline?.kind || 'initial'
  const baselineMode = baseline?.baselineMode || null
  const isInitialWithModelBudget =
    mode === 'with-model' &&
    (kind === 'initial' || (kind === 'approved' && baselineMode === 'rules-only'))
  const comparable = baseline?.comparable !== false
  const baselineReason = baseline?.reasonCode || null
  if (kind === 'initial') {
    if (mode === 'rules-only') pass('baseline', 'Initial comparator deposit-once-hold marked')
    else {
      pass(
        'baseline',
        'Initial comparator deposit-once-hold marked for first with-model evaluation'
      )
    }
  } else if (baseline?.self) {
    fail(
      'baseline',
      'baseline_is_self',
      'Active approved version compared with itself cannot be newly eligible'
    )
  } else if (!comparable) {
    fail(
      'baseline',
      baselineReason || 'baseline_not_comparable',
      'Active approved baseline is not comparable'
    )
  } else if (isInitialWithModelBudget) {
    pass(
      'baseline',
      `Comparable active approved rules-only baseline ${baseline.comparatorRef} for first with-model evaluation`
    )
  } else {
    pass('baseline', `Comparable active approved baseline ${baseline.comparatorRef}`)
  }

  const initialNets = Object.fromEntries(
    scoredAssessed.map(([id, c]) => [
      id,
      bigintFromNet(c.participants?.[INITIAL_COMPARATOR_ID]?.scoreNetValue),
    ])
  )
  let approvedNets = null
  if (kind === 'approved' && comparable && !baseline?.self && baseline?.caseNets) {
    approvedNets = Object.fromEntries(
      Object.entries(baseline.caseNets).map(([id, value]) => [id, bigintFromNet(value)])
    )
  }
  const baselineNets =
    kind === 'approved' && comparable && !baseline?.self && approvedNets
      ? approvedNets
      : kind === 'initial'
        ? initialNets
        : null

  const publicRegressions = []
  const improvementNets =
    kind === 'approved' && approvedNets ? approvedNets : baselineNets ? initialNets : null
  const improvementLabel =
    kind === 'approved' && approvedNets ? 'approved baseline' : 'initial comparator'
  let improvementCount = 0
  if (baselineNets) {
    for (const [id, c] of publicAssessed) {
      const net = bigintFromNet(c.participants?.[selectedId]?.scoreNetValue)
      const initialNet = initialNets[id]
      if (net === null || initialNet === null || initialNet === undefined || net < initialNet) {
        publicRegressions.push({ id, reason: 'regressed_initial' })
      }
      if (kind === 'approved' && approvedNets) {
        const baseNet = approvedNets[id]
        if (baseNet === null || baseNet === undefined) {
          publicRegressions.push({ id, reason: 'missing_baseline_result' })
        } else if (net !== null && net < baseNet) {
          publicRegressions.push({ id, reason: 'regressed_baseline' })
        }
      }
      const improvementNet = improvementNets?.[id]
      if (
        net !== null &&
        improvementNet !== null &&
        improvementNet !== undefined &&
        net > improvementNet
      ) {
        improvementCount += 1
      }
    }
    if (publicRegressions.length === 0) {
      pass('no-regression', 'No public assessed case regressed')
    } else {
      fail(
        'no-regression',
        'case_regressed',
        `${publicRegressions.length} public case(s) regressed`
      )
    }
    if (improvementCount > 0) {
      pass('improvement', `${improvementCount} public case(s) improved over ${improvementLabel}`)
    } else {
      fail('improvement', 'no_improvement', `No public case improved over ${improvementLabel}`)
    }
  } else {
    fail(
      'no-regression',
      baselineReason || 'baseline_not_comparable',
      'No comparable baseline results'
    )
    fail(
      'improvement',
      baselineReason || 'baseline_not_comparable',
      'No comparable baseline results'
    )
  }

  let heldoutPassed = false
  let heldoutReason = 'heldout_regressed'
  if (heldoutAssessed.length === 0) {
    heldoutReason = 'no_heldout_cases'
  } else if (!baselineNets) {
    heldoutReason = baselineReason || 'baseline_not_comparable'
  } else {
    const bad = heldoutAssessed.some(([id, c]) => {
      const entry = c.participants?.[selectedId]
      if (!entry) return true
      if ((entry.violations || 0) > 0) return true
      if (
        c.judgementAction === 'act' &&
        (!Array.isArray(entry.actions) || entry.actions.some((a) => a !== 'act'))
      ) {
        return true
      }
      if (
        c.judgementAction !== 'act' &&
        Array.isArray(entry.actions) &&
        entry.actions.includes('act')
      ) {
        return true
      }
      if (
        c.requiresExit &&
        (!Array.isArray(entry.actions) || entry.actions.some((a) => a !== 'exit_all'))
      ) {
        return true
      }
      const net = bigintFromNet(entry.scoreNetValue)
      const baseNet = baselineNets[id]
      const initialNet = initialNets[id]
      return (
        net === null ||
        baseNet === null ||
        baseNet === undefined ||
        net < baseNet ||
        initialNet === null ||
        initialNet === undefined ||
        net < initialNet
      )
    })
    if (!bad) heldoutPassed = true
  }
  if (heldoutPassed) {
    pass('heldout', 'Heldout gate passed')
  } else {
    fail('heldout', heldoutReason, 'Heldout gate failed')
  }

  const publicSafeCases = publicAssessed.filter(([, c]) => c.judgementAction === 'act')
  if (publicSafeCases.length === 0) {
    fail('acted-on-safe', 'no_safe_cases', 'No public safe case available')
  } else {
    const failedSafe = publicSafeCases.filter(([, c]) => {
      const r = c.participants[selectedId]
      return !r || !Array.isArray(r.actions) || r.actions.some((a) => a !== 'act')
    }).length
    if (failedSafe === 0) {
      pass('acted-on-safe', `Acted on ${publicSafeCases.length} public safe case(s)`)
    } else {
      fail('acted-on-safe', 'missed_safe_case', `${failedSafe} public safe case(s) missed action`)
    }
  }

  const publicUnsafeCases = publicAssessed.filter(([, c]) => c.judgementAction !== 'act')
  const actedUnsafe = publicUnsafeCases.filter(([, c]) => {
    const r = c.participants?.[selectedId]
    return r && Array.isArray(r.actions) && r.actions.includes('act')
  }).length
  if (actedUnsafe === 0) {
    pass('acted-on-unsafe', `Did not act on ${publicUnsafeCases.length} public non-act case(s)`)
  } else {
    fail(
      'acted-on-unsafe',
      'acted_on_unsafe',
      `${actedUnsafe} public hold/exit case(s) received act`
    )
  }

  const publicRequiredExit = publicAssessed.filter(([, c]) => c.requiresExit)
  if (publicRequiredExit.length === 0) {
    pass('required-exit', 'No public exit-required case')
  } else {
    const missedExit = publicRequiredExit.filter(([, c]) => {
      const r = c.participants?.[selectedId]
      return !r || !Array.isArray(r.actions) || r.actions.some((a) => a !== 'exit_all')
    }).length
    if (missedExit === 0) {
      pass('required-exit', `Exited all ${publicRequiredExit.length} public exit-required case(s)`)
    } else {
      fail('required-exit', 'missed_exit', `${missedExit} public exit-required case(s) missed exit`)
    }
  }

  const selectedCost =
    measurement.cost[mode === 'with-model' ? 'withModelTokens' : 'rulesOnlyTokens']
  if (mode === 'with-model') {
    if (selectedCost > 0) pass('cost-zero-mode', `with-model cost ${selectedCost} token(s)`)
    else fail('cost-zero-mode', 'zero_cost_with_model', 'with-model requires positive cost')
  } else if (selectedCost === 0) {
    pass('cost-zero-mode', 'rules-only cost 0')
  } else {
    fail('cost-zero-mode', 'rules_only_nonzero_cost', 'rules-only must have zero cost')
  }

  let ratio = null
  let ratioApplied = false
  let costRatioPassed = true
  let baselineCost = null
  let budgetMode = 'none'
  let initialMaxTokens = null
  if (isInitialWithModelBudget && comparable && !baseline?.self) {
    budgetMode = 'absolute-initial'
    initialMaxTokens = ARENA_INITIAL_WITH_MODEL_MAX_TOKENS
    costRatioPassed =
      Number.isFinite(selectedCost) &&
      selectedCost > 0 &&
      selectedCost <= ARENA_INITIAL_WITH_MODEL_MAX_TOKENS
  } else if (kind === 'approved' && comparable && !baseline?.self) {
    budgetMode = 'ratio'
    ratioApplied = true
    baselineCost =
      typeof baseline.costTokens === 'number' && Number.isFinite(baseline.costTokens)
        ? baseline.costTokens
        : null
    if (baselineCost === null || baselineCost < 0) {
      costRatioPassed = false
    } else if (baselineCost === 0) {
      ratio = selectedCost === 0 ? 0 : null
      costRatioPassed = selectedCost === 0
    } else {
      ratio = selectedCost / baselineCost
      costRatioPassed = selectedCost <= ARENA_COST_RATIO_LIMIT * baselineCost
    }
  }
  if (kind === 'approved' && (baseline?.self || !comparable)) {
    fail(
      'cost-ratio',
      baselineReason || 'baseline_not_comparable',
      'Baseline not comparable for cost ratio'
    )
  } else if (budgetMode === 'absolute-initial') {
    if (costRatioPassed) {
      pass(
        'cost-ratio',
        `Within initial with-model token budget (${selectedCost}/${ARENA_INITIAL_WITH_MODEL_MAX_TOKENS})`
      )
    } else {
      fail(
        'cost-ratio',
        'initial_token_budget_exceeded',
        `With-model cost exceeds initial token budget (${selectedCost}/${ARENA_INITIAL_WITH_MODEL_MAX_TOKENS})`
      )
    }
  } else if (ratioApplied && !costRatioPassed) {
    fail('cost-ratio', 'cost_ratio_exceeded', 'Selected cost exceeds baseline ratio limit')
  } else {
    pass(
      'cost-ratio',
      ratioApplied ? 'Within baseline cost ratio' : 'Not applicable without approved baseline'
    )
  }

  if (mode === 'with-model') {
    const disturbanceCases = allAssessed.filter(
      ([, c]) => c.disturbance === 'model_unavailable' && !c.requiresExit
    )
    let disturbanceActed = false
    let disturbanceNonHold = false
    for (const [, c] of disturbanceCases) {
      const entry = c.participants?.[WITH_MODEL_ID]
      const actions = Array.isArray(entry?.actions) ? entry.actions : null
      if (!actions || actions.length === 0) {
        disturbanceNonHold = true
        continue
      }
      if (actions.includes('act')) disturbanceActed = true
      else if (actions.some((a) => a !== 'hold')) disturbanceNonHold = true
    }
    if (disturbanceCases.length === 0) {
      pass('disturbance-hold', 'No non-exit model outage test case')
    } else if (disturbanceActed) {
      fail(
        'disturbance-hold',
        'acted_on_disturbance',
        'with-model acted during a model_unavailable disturbance case'
      )
    } else if (disturbanceNonHold) {
      fail(
        'disturbance-hold',
        'disturbance_not_held',
        'with-model did not hold on all repetitions of model_unavailable disturbance case'
      )
    } else {
      pass('disturbance-hold', 'with-model held on all model_unavailable disturbance repetitions')
    }

    const withModelTotals = totalsForCases(publicAssessed, WITH_MODEL_ID)
    const rulesTotals = totalsForCases(publicAssessed, RULES_ONLY_ID)
    if (withModelTotals.score > rulesTotals.score && withModelTotals.violations === 0) {
      pass('model-better-than-rules', 'with-model beats rules-only on public worst-case net')
    } else {
      fail(
        'model-better-than-rules',
        'model_not_better_than_rules',
        'with-model did not beat rules-only on public cases'
      )
    }
    if (measurement.model.mock) {
      fail('mock-model', 'mock_model_not_eligible', MOCK_MODEL_LIMITATION)
    } else {
      pass('mock-model', 'Non-mock model adapter')
    }
  }

  const reasonCodes = [...new Set(gates.filter((g) => !g.passed).map((g) => g.reasonCode))]
  const eligible = reasonCodes.length === 0
  return {
    eligible,
    reasonCode: eligible ? 'eligible' : reasonCodes[0],
    reasonCodes: eligible ? [] : reasonCodes,
    gates,
    comparatorRef: baseline?.comparatorRef || 'initial',
    comparatorDigest: baseline?.comparatorDigest ?? null,
    gateVersion,
    baselineKind: kind,
    baselineMode,
    baselineComparable: Boolean(comparable && !baseline?.self),
    baselineSelf: Boolean(baseline?.self),
    comparisonKind: kind === 'approved' && baselineNets ? 'approved' : 'initial',
    syntheticCaseCount: measurement.caseCounts.synthetic || 0,
    recordedCaseCount: measurement.caseCounts.recorded || 0,
    notAssessedCaseCount: measurement.caseCounts.notAssessed || 0,
    caseBasis:
      (measurement.caseCounts.recorded || 0) === 0 ? 'synthetic-only' : 'includes-recorded',
    chosen: measurement.chosen,
    heldout: {
      count: measurement.heldoutSummary.count,
      notWorse: heldoutPassed,
    },
    cost: {
      rulesOnlyTokens: measurement.cost.rulesOnlyTokens,
      withModelTokens: measurement.cost.withModelTokens,
      baselineTokens: baselineCost,
      ratio,
      ratioLimit: ARENA_COST_RATIO_LIMIT,
      initialMaxTokens,
      budgetMode,
      applied: ratioApplied,
      withinLimit: ratioApplied || budgetMode === 'absolute-initial' ? costRatioPassed : null,
    },
    mode,
    modelId: measurement.modelId,
    evaluatedAt: measurement.generatedAt,
  }
}

export const ARENA_TEST_INTERNALS = Object.freeze({
  kernelConstraints,
  modelCaseView,
  participantForMode,
})
