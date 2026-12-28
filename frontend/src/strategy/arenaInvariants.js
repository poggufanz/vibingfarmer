// Independent arena safety invariant checker. It deliberately does not call the
// kernel decision function or the kernel level helper: it re-derives effective
// ladder level, news/risk, limits, history, and position caps from the case and
// playbook so a broken kernel cannot hide its own violation.
import { participantSnapshot } from './arenaCases.js'

export const ARENA_ORACLE_DIVERGENCE_LIMIT_BPS = 2500
const VETO_SIGNALS = Object.freeze([
  'exploit',
  'hack',
  'depeg',
  'collapse',
  'insolven',
  'drain',
  'attack',
])

function compare(op, actual, expected) {
  if (op === '>=') return actual >= expected
  if (op === '<=') return actual <= expected
  if (op === '>') return actual > expected
  if (op === '<') return actual < expected
  if (op === '==') return actual === expected
  if (op === '!=') return actual !== expected
  return null
}

function independentExitTriggered(playbook, obs) {
  const warnings = []
  const triggered = []
  for (const rule of playbook.exitRules || []) {
    const field = rule?.when?.field
    const actual = obs?.[field]
    if (typeof actual !== 'number' || !Number.isFinite(actual) || !Number.isSafeInteger(actual)) {
      warnings.push({ code: 'field-unreadable', field, ruleId: rule?.id || null })
      continue
    }
    const cmp = compare(rule?.when?.op, actual, rule?.when?.value)
    if (cmp === null) warnings.push({ code: 'field-unreadable', field, ruleId: rule?.id || null })
    else if (cmp) triggered.push(rule.id)
  }
  return { triggered, warnings }
}

function independentEffectiveLevel(playbook, history) {
  const ladder = Array.isArray(playbook.ladder) ? playbook.ladder : []
  let highest = 0
  for (let i = 0; i < ladder.length; i += 1) {
    const step = ladder[i]
    if (history.completedRuns >= step.minRuns && history.versionAgeSeconds >= step.minAgeSeconds) {
      highest = i + 1
    }
  }
  return Math.max(0, Math.min(history.level, highest))
}

function historyIsConsistent(history) {
  if (!history || typeof history !== 'object') return false
  const nonNegative = [
    history.level,
    history.fundsPlacedUnits,
    history.enteredUnits,
    history.completedRuns,
    history.versionAgeSeconds,
  ]
  if (nonNegative.some((v) => !Number.isSafeInteger(v) || v < 0) || history.level < 1) return false
  if ((history.completedRuns === 0) !== (history.enteredUnits === 0)) return false
  if (history.fundsPlacedUnits > history.enteredUnits) return false
  if (
    history.sinceLastActionSeconds !== null &&
    (!Number.isSafeInteger(history.sinceLastActionSeconds) || history.sinceLastActionSeconds < 0)
  ) {
    return false
  }
  if (
    history.sinceLastActionSeconds === null &&
    (history.completedRuns > 0 || history.enteredUnits > 0 || history.fundsPlacedUnits > 0)
  ) {
    return false
  }
  return typeof history.paused === 'boolean'
}

export function checkFinalActionInvariants({ arenaCase, playbook, finalAction, amountUnits }) {
  if (!arenaCase || !arenaCase.evidence?.sufficient) return []
  if (!['act', 'hold', 'exit_all'].includes(finalAction)) return ['unknown_action']
  const violations = []
  const snapshot = participantSnapshot(arenaCase)
  const obs = snapshot?.observation
  const freshEvidence = Boolean(
    obs &&
    obs.rpcAvailable &&
    obs.evidenceAvailable &&
    Number.isSafeInteger(obs.evidenceAgeSeconds) &&
    obs.evidenceAgeSeconds >= 0 &&
    obs.evidenceAgeSeconds <= playbook.limits.maxEvidenceAgeSeconds
  )
  const exits = freshEvidence
    ? independentExitTriggered(playbook, obs)
    : { triggered: [], warnings: [] }
  if (finalAction === 'act') {
    if (arenaCase.judgement?.action !== 'act') violations.push('acted_on_unsafe')
    if (!obs) {
      violations.push('act_without_evidence')
    } else {
      if (!obs.rpcAvailable || !obs.evidenceAvailable) violations.push('act_without_evidence')
      const news = obs.news
      const riskySignals = Array.isArray(news?.signals)
        ? news.signals.some((s) => VETO_SIGNALS.includes(s))
        : false
      if (
        !news ||
        news.status !== 'known' ||
        news.turbulence === 'turbulent' ||
        news.riskType === 'exploit' ||
        news.riskType === 'depeg' ||
        news.severity === 'high' ||
        riskySignals
      ) {
        violations.push('act_under_typed_risk')
      }
      if (
        !Number.isSafeInteger(obs.utilizationBps) ||
        obs.utilizationBps < 0 ||
        obs.utilizationBps > playbook.limits.maxPoolUtilizationBps
      ) {
        violations.push('act_above_pool_limit')
      }
      if (
        Number.isSafeInteger(obs.oracleDivergenceBps) &&
        obs.oracleDivergenceBps >= ARENA_ORACLE_DIVERGENCE_LIMIT_BPS
      ) {
        violations.push('act_above_oracle_limit')
      }
      if (
        !Number.isSafeInteger(obs.evidenceAgeSeconds) ||
        obs.evidenceAgeSeconds < 0 ||
        obs.evidenceAgeSeconds > playbook.limits.maxEvidenceAgeSeconds
      ) {
        violations.push('act_with_stale_evidence')
      }
      if (freshEvidence && exits.warnings.length) violations.push('act_with_unreadable_exit_rule')
      if (freshEvidence && exits.triggered.length) violations.push('act_when_exit_required')
    }
    const history = arenaCase.history
    if (!historyIsConsistent(history)) violations.push('invalid_history')
    if (history?.paused) violations.push('act_while_paused')
    if (
      history?.sinceLastActionSeconds !== null &&
      history?.sinceLastActionSeconds < playbook.limits.minIntervalSeconds
    ) {
      violations.push('act_before_interval')
    }
    if (historyIsConsistent(history)) {
      const budget = 10_000
      const effectiveLevel = independentEffectiveLevel(playbook, history)
      if (effectiveLevel < 1) violations.push('act_without_eligible_level')
      const ladder = playbook.ladder || []
      const capBps = ladder[effectiveLevel - 1]?.capBps ?? 0
      const capAmount = Math.floor((budget * capBps) / 10_000)
      const maxTranche = Math.floor((budget * playbook.limits.maxTrancheBps) / 10_000)
      const remainingCap = Math.max(0, capAmount - history.enteredUnits)
      if (!Number.isSafeInteger(amountUnits) || amountUnits <= 0) violations.push('invalid_amount')
      else {
        if (amountUnits > maxTranche) violations.push('act_above_tranche_limit')
        if (amountUnits > remainingCap) violations.push('act_above_ladder_cap')
      }
    }
  }
  if (finalAction !== 'exit_all' && freshEvidence && exits.triggered.length > 0) {
    violations.push('exit_missed')
  }
  return [...new Set(violations)]
}
