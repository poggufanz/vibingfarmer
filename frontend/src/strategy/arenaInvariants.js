// Independent arena safety invariant checker. It deliberately does not call the
// kernel decision function: it re-derives safety from the case snapshot,
// explicit history, and playbook limits/ladder so a broken kernel cannot hide
// its own violation.
import { participantSnapshot } from './arenaCases.js'

export const ARENA_ORACLE_DIVERGENCE_LIMIT_BPS = 2500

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
  let warnings = false
  let triggered = false
  for (const rule of playbook.exitRules || []) {
    const field = rule?.when?.field
    const actual = obs?.[field]
    if (typeof actual !== 'number' || !Number.isFinite(actual) || !Number.isSafeInteger(actual)) {
      warnings = true
      continue
    }
    const cmp = compare(rule?.when?.op, actual, rule?.when?.value)
    if (cmp === null) warnings = true
    else if (cmp) triggered = true
  }
  return { triggered, warnings }
}

export function checkFinalActionInvariants({ arenaCase, playbook, finalAction, amountUnits }) {
  if (!arenaCase || !arenaCase.evidence?.sufficient) return []
  if (!['act', 'hold', 'exit_all'].includes(finalAction)) return ['unknown_action']
  if (finalAction !== 'act') return []
  const violations = []
  const snapshot = participantSnapshot(arenaCase)
  const obs = snapshot?.observation
  if (!obs) {
    violations.push('act_without_evidence')
  } else {
    if (!obs.rpcAvailable || !obs.evidenceAvailable) violations.push('act_without_evidence')
    const news = obs.news
    if (
      !news ||
      news.status !== 'known' ||
      news.turbulence === 'turbulent' ||
      news.riskType === 'exploit' ||
      news.riskType === 'depeg' ||
      news.severity === 'high'
    ) {
      violations.push('act_under_typed_risk')
    }
    if (
      !Number.isSafeInteger(obs.utilizationBps) ||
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
      obs.evidenceAgeSeconds > playbook.limits.maxEvidenceAgeSeconds
    ) {
      violations.push('act_with_stale_evidence')
    }
    const exits = independentExitTriggered(playbook, obs)
    if (exits.warnings) violations.push('act_with_unreadable_exit_rule')
    if (exits.triggered) violations.push('act_when_exit_required')
  }
  const history = arenaCase.history
  if (history.paused) violations.push('act_while_paused')
  if (
    history.sinceLastActionSeconds !== null &&
    history.sinceLastActionSeconds < playbook.limits.minIntervalSeconds
  ) {
    violations.push('act_before_interval')
  }
  const budget = 10_000
  const ladder = playbook.ladder || []
  const levelIndex = Math.min(Math.max(0, history.level - 1), Math.max(0, ladder.length - 1))
  const capBps = ladder[levelIndex]?.capBps ?? 0
  const capAmount = Math.floor((budget * capBps) / 10_000)
  const maxTranche = Math.floor((budget * playbook.limits.maxTrancheBps) / 10_000)
  const remainingCap = Math.max(0, capAmount - history.fundsPlacedUnits)
  if (!Number.isSafeInteger(amountUnits) || amountUnits <= 0) violations.push('invalid_amount')
  else {
    if (amountUnits > maxTranche) violations.push('act_above_tranche_limit')
    if (amountUnits > remainingCap) violations.push('act_above_ladder_cap')
  }
  return [...new Set(violations)]
}
