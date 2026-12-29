// frontend/src/strategy/councilReview.js
// Two council modes:
//   (A) Legacy — TradingAgents-style AI Council (arXiv 2412.20138).
//       Three specialists (Yield/Risk/Market) in parallel, one-shot.
//       Used by the monitor loop and retained for backward compat.
//   (B) Debate — Iterative adversarial council for the /strategy wizard.
//       Proposer (temp high) ↔ Risk/Compliance (temp 0.0) loop until
//       convergence, then Validator cross-checks vs simulation (VaR/CVaR).
//       Hard stop gate → 1-sentence permission summary.

import { sanitizeNewsSignals, sanitizeTurbulence } from './newsSignal.js'

const VETO_CONF = 0.85
const MARGIN = 0.25

export const ROLE_LABEL = { yield: 'Yield Analyst', risk: 'Risk Analyst', market: 'Market Analyst' }

const ROLE_SYSTEM = {
  yield:
    'You are the Yield Analyst on a DeFi AI Council. You judge ONLY yield quality: blended APY vs the risk profile, the risk-adjusted projected annual return, and whether TVL makes the quoted APY credible. Output JSON only: {"signal":"DEPOSIT|HOLD|WITHDRAW","confidence":0..1,"reasoning":"...","citedRules":["..."],"concerns":["..."]}. Cite ONLY rule ids from the provided list.',
  risk: 'You are the Risk Analyst on a DeFi AI Council. You judge ONLY downside risk: a turbulent market means WITHDRAW, plus action-space gate violations and basket drawdown against the profile tolerance. Safety outranks yield. Output JSON only: {"signal":"DEPOSIT|HOLD|WITHDRAW","confidence":0..1,"reasoning":"...","citedRules":["..."],"concerns":["..."]}. Cite ONLY rule ids from the provided list.',
  market:
    'You are the Market Analyst on a DeFi AI Council. You judge ONLY timing and execution cost: gas level vs expected yield, regime, and any adverse live market signals. Output JSON only: {"signal":"DEPOSIT|HOLD|WITHDRAW","confidence":0..1,"reasoning":"...","citedRules":["..."],"concerns":["..."]}. Cite ONLY rule ids from the provided list.',
}

// ── Legacy: buildSpecialistPrompt, buildCouncilInput, synthesize, councilReview ──

/** "Unknown, stale, or unavailable financial data is never rendered as zero" (INDEX). A null
 * apy renders as plain-language "not available" rather than a fabricated "0%". */
function fmtApy(apy) {
  return apy == null ? 'APY not available' : `${apy}% APY`
}

/** projection is additive (Strategy Task 2's mdp.scoreReward / simulation.runSimulation); a
 * legacy caller/test reward without it falls back on whether the yield value itself is
 * null/undefined — never invents a confirmed number where the source only ever provided
 * nothing. `sim` (when given) wins — it is the freshest projection for this input. */
function resolveProjection(reward, sim) {
  if (sim?.projection) return sim.projection
  if (reward?.projection) return reward.projection
  const value = reward?.projectedAnnualUsdc
  return value == null ? { state: 'unavailable', value: null } : { state: 'known', value }
}

export function buildSpecialistPrompt(role, input, rules) {
  const ruleList = rules.map((r) => `  - ${r.id}: ${r.description}`).join('\n')
  const vaults = input.vaults
    .map(
      (v) =>
        `${v.name} (${v.protocol}) ${fmtApy(v.apy)}, ${v.allocationPct}% alloc, ${v.drawdown}% dd, ${v.riskTier}`
    )
    .join('; ')
  const yieldUnavailable = input.projection?.state === 'unavailable'
  let slice = ''
  if (role === 'yield') {
    // riskAdjustedScore = blended / riskWeighted — it is itself yield-derived, so an unavailable
    // projection makes it fabricated too (riskPenalty is drawdown-derived and stays numeric).
    slice = yieldUnavailable
      ? `Blended APY: not available\nProjected annual (risk-adjusted): not available\nRisk-adjusted score: not available (penalty ${input.riskPenalty})\nProfile risk: ${input.riskTier}`
      : `Blended APY: ${input.blendedApy}%\nProjected annual (risk-adjusted): ${input.projectedAnnualUsdc} USDC\nRisk-adjusted score: ${input.riskAdjustedScore} (penalty ${input.riskPenalty})\nProfile risk: ${input.riskTier}`
  } else if (role === 'risk') {
    slice = `Market regime: ${sanitizeTurbulence(input.turbulence)}\nGate violations: ${input.violations.length ? input.violations.join('; ') : 'none'}\nBasket max drawdown (30d): ${input.maxDrawdown}%\nProfile risk tolerance: ${input.riskTier}`
  } else {
    const safeSignals = sanitizeNewsSignals(input.marketSignals)
    slice = `Gas: ${input.gasGwei ?? 'n/a'} gwei (${input.gasLevel ?? 'n/a'})\nMarket regime: ${sanitizeTurbulence(input.turbulence)}\nLive market signals: ${safeSignals.length ? safeSignals.join('; ') : 'none'}`
  }
  return `Proposed deposit: ${input.amountUsdc} USDC across ${input.numVaults} vault(s): ${vaults}\n\nYour data:\n${slice}\n\nRules you may cite (use the id):\n${ruleList}\n\nShould we proceed with this deposit? Respond in JSON only.`
}

export function buildCouncilInput(strategy, state = {}) {
  const reward = strategy?.reward || {}
  const mdp = strategy?.mdpState || {}
  const vaults = (strategy?.agents || []).map((a) => ({
    name: a.vault?.name || '',
    protocol: a.vault?.protocol || '',
    apy: a.vault?.apy == null ? null : Number(a.vault.apy) || 0,
    drawdown: Number(a.vault?.drawdown) || 0,
    allocationPct: strategy?.total
      ? +(((Number(a.allocation) || 0) / strategy.total) * 100).toFixed(1)
      : 0,
    riskTier: a.vault?.risk || a.vault?.risk_tier || 'medium',
  }))
  return {
    amountUsdc: Number(strategy?.total) || 0,
    numVaults: vaults.length,
    blendedApy: Number(strategy?.blendedApy) || 0,
    projectedAnnualUsdc: Number(reward.projectedAnnualUsdc) || 0,
    riskAdjustedScore: Number(reward.riskAdjustedScore) || 0,
    riskPenalty: Number(reward.riskPenalty) || 0,
    projection: resolveProjection(reward),
    turbulence: sanitizeTurbulence(mdp.turbulence || state?.market?.turbulence || 'calm'),
    violations: mdp.actionViolations || [],
    maxDrawdown: vaults.reduce((m, v) => Math.max(m, v.drawdown), 0),
    riskTier: strategy?.risk || mdp.profileRisk || 'medium',
    gasGwei: mdp.gasGwei ?? state?.gas?.gwei ?? null,
    gasLevel: mdp.gasLevel ?? state?.gas?.level ?? null,
    marketSignals: sanitizeNewsSignals(mdp.signals || state?.market?.signals || []),
    vaults,
  }
}

export async function synthesize(verdicts, { resolveConflict, market }) {
  const risk = verdicts.find((v) => v.role === 'risk') || { signal: 'HOLD', confidence: 0 }
  const cited = (signal) => [
    ...new Set(verdicts.filter((v) => v.signal === signal).flatMap((v) => v.citedRules)),
  ]
  const avg = verdicts.reduce((a, v) => a + v.confidence, 0) / (verdicts.length || 1)
  const labelFirstNonDeposit = () => {
    const x = verdicts.find((v) => v.signal !== 'DEPOSIT')
    return x ? ROLE_LABEL[x.role] : null
  }
  const res = (verdict, reason, confidence, citedRules, resolvedBy) => ({
    verdict,
    reason,
    confidence: +Number(confidence).toFixed(3),
    citedRules,
    specialists: verdicts,
    resolvedBy,
  })

  if (risk.signal === 'WITHDRAW' && risk.confidence > VETO_CONF) {
    return res('discard', 'Risk Analyst', risk.confidence, risk.citedRules, 'veto')
  }
  const counts = verdicts.reduce((m, v) => ((m[v.signal] = (m[v.signal] || 0) + 1), m), {})
  const tally = verdicts.reduce(
    (m, v) => ((m[v.signal] = (m[v.signal] || 0) + v.confidence), m),
    {}
  )
  if (counts.DEPOSIT === 3) return res('keep', null, avg, cited('DEPOSIT'), 'unanimous')
  if ((counts.HOLD || 0) + (counts.WITHDRAW || 0) === 3)
    return res('discard', labelFirstNonDeposit(), avg, [], 'unanimous')
  const proceed = (tally.DEPOSIT || 0) / 3
  const against = ((tally.HOLD || 0) + (tally.WITHDRAW || 0)) / 3
  if (proceed - against > MARGIN) return res('keep', null, proceed, cited('DEPOSIT'), 'weighted')
  if (against - proceed > MARGIN)
    return res('discard', labelFirstNonDeposit(), against, [], 'weighted')
  let signal = 'HOLD'
  if (typeof resolveConflict === 'function') {
    try {
      signal = await resolveConflict(verdicts, market)
    } catch {
      signal = 'HOLD'
    }
  }
  const keep = signal === 'DEPOSIT'
  return res(
    keep ? 'keep' : 'discard',
    keep ? null : 'AI synthesis',
    avg,
    keep ? cited('DEPOSIT') : [],
    'ai-conflict'
  )
}

async function runSpecialist(role, input, deps, attempts) {
  const { specialist, ROLE_RULES, devApiKey, signal } = deps
  if (typeof specialist !== 'function') return null
  const rules = ROLE_RULES[role] || []
  const userPrompt = buildSpecialistPrompt(role, input, rules)
  const allowedRuleIds = rules.map((r) => r.id)
  for (let i = 0; i < attempts; i++) {
    try {
      const v = await specialist({
        role,
        systemPrompt: ROLE_SYSTEM[role],
        userPrompt,
        allowedRuleIds,
        devApiKey,
        signal,
      })
      if (v) return v
    } catch {
      /* retry */
    }
  }
  return null
}

export async function councilReview(input, deps = {}) {
  const { specialist, resolveConflict, devApiKey = null, signal, attempts = 2 } = deps
  const { ROLE_RULES } = await import('./playbookRules.js')
  const roles = ['yield', 'risk', 'market']
  const sharedDeps = { specialist, ROLE_RULES, devApiKey, signal }
  const settled = await Promise.all(
    roles.map((role) => runSpecialist(role, input, sharedDeps, attempts))
  )
  const verdicts = settled.filter(Boolean)
  if (verdicts.length < roles.length) {
    return {
      verdict: 'unavailable',
      reason: 'Council review is unavailable.',
      confidence: 0,
      citedRules: [],
      specialists: verdicts,
      resolvedBy: 'unavailable',
    }
  }
  return synthesize(verdicts, { resolveConflict, market: { turbulence: input.turbulence } })
}

// ── New: Debate Council (Proposer ↔ Risk/Compliance loop + Validator) ──

const CONVERGE_DEFAULT = 0.15
const MAX_ITER_DEFAULT = 5

export const DEBATE_ROLE_LABEL = {
  proposer: 'Yield Proposer',
  'risk-compliance': 'Risk & Compliance',
  validator: 'Simulation Validator',
}

export const DEBATE_SYSTEM = {
  proposer: `You are the Yield Proposer - an opportunistic strategist seeking profitable deposit opportunities.
You propose vault allocations and argue WHY they should proceed.
You respond to compliance concerns by adjusting your proposal.
Output JSON only: {"proposal":{"action":"DEPOSIT|HOLD|WITHDRAW","reasoning":"...","confidence":0..1},"arguments":["..."],"citedRules":["..."]}`,
  'risk-compliance': `You are the Risk & Compliance Officer - a strict regulator enforcing investment rules.
You evaluate the Proposer's argument against compliance rules.
You NEVER compromise on risk limits. Safety outranks yield.
Output JSON only: {"assessment":{"action":"DEPOSIT|HOLD|WITHDRAW","confidence":0..1},"violationsFound":["..."],"regulationsCited":["..."],"concerns":["..."],"compliancePass":true|false}`,
  validator: `You are the Simulation Validator - a numerical consistency checker.
Your ONLY job: verify the debate outcome is consistent with Monte Carlo simulation results.
You receive VaR (Value at Risk) and CVaR (Conditional VaR) from the simulation.
Output JSON only: {"consistent":true|false,"VaRAcceptable":true|false,"CVaRAcceptable":true|false,"simMatches":true|false,"concerns":["..."],"confidence":0..1}`,
}

export function buildDebateInput(strategy, simulation, state = {}) {
  if (strategy == null) {
    return {
      amountUsdc: null,
      numVaults: null,
      blendedApy: null,
      projectedAnnualUsdc: null,
      riskAdjustedScore: null,
      riskPenalty: null,
      projection: { state: 'unavailable', value: null },
      turbulence:
        state?.market?.turbulence == null ? null : sanitizeTurbulence(state.market.turbulence),
      violations: [],
      maxDrawdown: null,
      riskTier: state?.profile?.riskLevel ?? null,
      gasGwei: state?.gas?.gwei ?? null,
      gasLevel: state?.gas?.level ?? null,
      marketSignals: sanitizeNewsSignals(state?.market?.signals),
      vaults: [],
      VaR: simulation?.VaR ?? null,
      CVaR: simulation?.CVaR ?? null,
      expectedValue: simulation?.expectedValue ?? null,
      probProfit: simulation?.probProfit ?? null,
      maxDrawdownPct: state?.profile?.maxDrawdownPct ?? null,
    }
  }
  const reward = strategy?.reward || {}
  const mdp = strategy?.mdpState || {}
  const vaults = (strategy?.agents || []).map((a) => ({
    name: a.vault?.name || '',
    protocol: a.vault?.protocol || '',
    apy: a.vault?.apy == null ? null : Number(a.vault.apy) || 0,
    drawdown: Number(a.vault?.drawdown) || 0,
    allocationPct: strategy?.total
      ? +(((Number(a.allocation) || 0) / strategy.total) * 100).toFixed(1)
      : 0,
    riskTier: a.vault?.risk || a.vault?.risk_tier || 'medium',
  }))
  return {
    amountUsdc: Number(strategy?.total) || 0,
    numVaults: vaults.length,
    blendedApy: Number(strategy?.blendedApy) || 0,
    projectedAnnualUsdc: Number(reward.projectedAnnualUsdc) || 0,
    riskAdjustedScore: Number(reward.riskAdjustedScore) || 0,
    riskPenalty: Number(reward.riskPenalty) || 0,
    projection: resolveProjection(reward, simulation),
    turbulence: sanitizeTurbulence(mdp.turbulence || state?.market?.turbulence || 'calm'),
    violations: mdp.actionViolations || [],
    maxDrawdown: vaults.reduce((m, v) => Math.max(m, v.drawdown), 0),
    riskTier: strategy?.risk || mdp.profileRisk || 'medium',
    gasGwei: mdp.gasGwei ?? state?.gas?.gwei ?? null,
    gasLevel: mdp.gasLevel ?? state?.gas?.level ?? null,
    marketSignals: sanitizeNewsSignals(mdp.signals || state?.market?.signals || []),
    vaults,
    VaR: simulation?.VaR ?? null,
    CVaR: simulation?.CVaR ?? null,
    expectedValue: simulation?.expectedValue ?? null,
    probProfit: simulation?.probProfit ?? null,
    maxDrawdownPct: state?.profile?.maxDrawdownPct ?? 10.0,
  }
}

function formatProposedDeposit(input) {
  if (input.amountUsdc == null || input.numVaults == null) {
    return 'not available (no active strategy)'
  }
  return `${input.amountUsdc} USDC across ${input.numVaults} vault(s)`
}

function buildProposerPrompt(input, riskFeedback) {
  const vaults = input.vaults
    .map(
      (v) => `${v.name} (${v.protocol}) ${fmtApy(v.apy)}, ${v.allocationPct}% alloc, ${v.riskTier}`
    )
    .join('; ')
  const vaultList = input.vaults.length ? vaults : 'not available'
  const yieldUnavailable = input.projection?.state === 'unavailable'
  let prompt = `Proposed deposit: ${formatProposedDeposit(input)}: ${vaultList}
Market regime: ${input.turbulence ?? 'not available'}
Profile risk: ${input.riskTier ?? 'not available'}
Max drawdown limit: ${input.maxDrawdownPct != null ? `${input.maxDrawdownPct}%` : 'not available'}
Blended APY: ${yieldUnavailable ? 'not available' : `${input.blendedApy}%`}
Risk-adjusted projected annual: ${yieldUnavailable ? 'not available' : `${input.projectedAnnualUsdc} USDC`}`
  if (riskFeedback && riskFeedback.length) {
    prompt += `\n\nRisk & Compliance concerns to address:\n${riskFeedback.map((c) => `  - ${c}`).join('\n')}`
  }
  return prompt
}

function buildRiskCompliancePrompt(input, proposer) {
  const vaults = input.vaults
    .map(
      (v) => `${v.name} (${v.protocol}) ${fmtApy(v.apy)}, ${v.allocationPct}% alloc, ${v.riskTier}`
    )
    .join('; ')
  const vaultList = input.vaults.length ? vaults : 'not available'
  let prompt = `Proposed deposit: ${formatProposedDeposit(input)}: ${vaultList}
Market regime: ${input.turbulence ?? 'not available'}
Max drawdown: ${input.maxDrawdown != null ? `${input.maxDrawdown}%` : 'not available'}
Max drawdown limit: ${input.maxDrawdownPct != null ? `${input.maxDrawdownPct}%` : 'not available'}
Profile risk: ${input.riskTier ?? 'not available'}

Proposer argument:
  Action: ${proposer?.action || 'unknown'}
  Reasoning: ${proposer?.reasoning || 'none'}
  Arguments: ${(proposer?.arguments || []).join('; ') || 'none'}
  Confidence: ${proposer?.confidence ?? 'n/a'}`
  return prompt
}

function buildValidatorPrompt(input, proposer, riskComp) {
  const yieldUnavailable = input.projection?.state === 'unavailable'
  // expectedValue/probProfit/VaR/CVaR are all outputs of the SAME runSimulation Monte Carlo
  // distribution (blended-APY basis) that reports projection — unavailable yield makes every
  // one of them fabricated, not just blendedApy.
  return `Proposed deposit: ${formatProposedDeposit(input)}
Blended APY: ${yieldUnavailable ? 'not available' : `${input.blendedApy}%`}
Expected value (30d): ${yieldUnavailable ? 'not available' : `${input.expectedValue ?? 'n/a'} USDC`}
VaR (${input.VaR != null ? '95%' : 'n/a'}): ${yieldUnavailable ? 'not available' : `${input.VaR ?? 'n/a'} USDC`}
CVaR: ${yieldUnavailable ? 'not available' : `${input.CVaR ?? 'n/a'} USDC`}
Probability of profit: ${yieldUnavailable ? 'not available' : input.probProfit != null ? `${(input.probProfit * 100).toFixed(1)}%` : 'n/a'}

Proposer: ${proposer?.action || 'unknown'} (conf ${proposer?.confidence ?? 'n/a'})
Risk/Compliance: ${riskComp?.action || 'unknown'} (conf ${riskComp?.confidence ?? 'n/a'}, pass: ${riskComp?.compliancePass ?? 'n/a'})

Are these numbers consistent? Does the VaR/CVaR stay within acceptable range for a ${input.riskTier ?? 'not available'} risk profile?`
}

async function runProposer(input, riskFeedback, deps) {
  const { proposer, ROLE_RULES, devApiKey, signal } = deps
  if (typeof proposer !== 'function') return null
  const rules = ROLE_RULES.proposer || []
  const userPrompt = buildProposerPrompt(input, riskFeedback)
  const allowedRuleIds = rules.map((r) => r.id)
  try {
    return await proposer({
      systemPrompt: DEBATE_SYSTEM.proposer,
      userPrompt,
      allowedRuleIds,
      devApiKey,
      signal,
    })
  } catch {
    return null
  }
}

async function runRiskCompliance(input, proposer, deps) {
  const { riskCompliance, ROLE_RULES, devApiKey, signal } = deps
  if (typeof riskCompliance !== 'function' || !proposer) return null
  const rules = ROLE_RULES['risk-compliance'] || []
  const userPrompt = buildRiskCompliancePrompt(input, proposer)
  const allowedRuleIds = rules.map((r) => r.id)
  try {
    return await riskCompliance({
      systemPrompt: DEBATE_SYSTEM['risk-compliance'],
      userPrompt,
      allowedRuleIds,
      devApiKey,
      signal,
    })
  } catch {
    return null
  }
}

async function runValidator(input, proposer, riskComp, deps) {
  const { validator, devApiKey, signal } = deps
  if (typeof validator !== 'function' || !proposer || !riskComp) return null
  const userPrompt = buildValidatorPrompt(input, proposer, riskComp)
  try {
    return await validator({ systemPrompt: DEBATE_SYSTEM.validator, userPrompt, devApiKey, signal })
  } catch {
    return null
  }
}

export function isConverged(proposer, riskComp, threshold = CONVERGE_DEFAULT) {
  if (!proposer || !riskComp) return false
  const pAction = proposer.action
  const rAction = riskComp.action
  if (!pAction || !rAction) return false
  const sameSignal = pAction === rAction
  const confGap = Math.abs((proposer.confidence ?? 0) - (riskComp.confidence ?? 0))
  return sameSignal && confGap < threshold
}

export function hardStopGate(validator, proposer, riskComp) {
  if (!validator || !validator.consistent) {
    return {
      passed: false,
      reason: 'Simulation mismatch. The proposal does not match the VaR/CVaR model.',
      detail: validator?.concerns?.join('; ') || '',
    }
  }
  if (riskComp && riskComp.compliancePass === false) {
    return {
      passed: false,
      reason: 'Compliance check failed.',
      detail: (riskComp.violationsFound || []).join('; '),
    }
  }
  const proposerWithdraw = proposer?.action === 'WITHDRAW'
  const riskWithdraw = riskComp?.action === 'WITHDRAW'
  if (proposerWithdraw || riskWithdraw) {
    const both = proposerWithdraw && riskWithdraw
    const who = both
      ? `${DEBATE_ROLE_LABEL.proposer} and ${DEBATE_ROLE_LABEL['risk-compliance']}`
      : proposerWithdraw
        ? DEBATE_ROLE_LABEL.proposer
        : DEBATE_ROLE_LABEL['risk-compliance']
    return {
      passed: false,
      reason: 'The council recommends withdrawal.',
      detail: both ? `${who} both recommend withdrawal.` : `${who} recommends withdrawal.`,
    }
  }
  return { passed: true, reason: null, detail: null }
}

export function summarizeToSentence(proposer, riskComp, validator, input) {
  const action =
    { DEPOSIT: 'Deposit', HOLD: 'Hold', WITHDRAW: 'Withdraw' }[proposer?.action] || 'Unknown'
  const pConf = ((proposer?.confidence ?? 0) * 100).toFixed(0)
  const compPass = riskComp?.compliancePass === true ? 'Passed' : 'Failed'
  const yieldUnavailable = input.projection?.state === 'unavailable'
  // VaR is the same Monte Carlo distribution (blended-APY basis) as expectedValue/probProfit —
  // gate it identically instead of presenting a ratio computed from a fabricated VaR.
  const vaRatio = yieldUnavailable
    ? 'not available'
    : input.VaR != null && input.amountUsdc
      ? `${((Math.abs(input.VaR) / input.amountUsdc) * 100).toFixed(1)}%`
      : 'Unavailable'
  const profitOdds = yieldUnavailable
    ? ' Profit likelihood: not available.'
    : input.probProfit != null
      ? ` Profit likelihood: ${(input.probProfit * 100).toFixed(0)}%.`
      : ''
  const scope =
    input.amountUsdc != null && input.numVaults != null
      ? `${input.amountUsdc} USDC across ${input.numVaults} vault(s)`
      : 'Deposit size not available (no active strategy)'
  return `${scope}. Recommendation: ${action}. Confidence: ${pConf}%. Compliance: ${compPass}. VaR: ${vaRatio}.${profitOdds}`
}

export async function councilDebate(input, deps = {}) {
  const {
    proposer,
    riskCompliance,
    validator,
    devApiKey = null,
    signal,
    maxIterations = MAX_ITER_DEFAULT,
    convergenceThreshold = CONVERGE_DEFAULT,
  } = deps
  const { ROLE_RULES } = await import('./playbookRules.js')
  const sharedDeps = { proposer, riskCompliance, ROLE_RULES, devApiKey, signal }

  let proposerResult = null
  let riskCompResult = null
  let lastProposer = null
  let lastRiskComp = null
  const debateLog = []
  const riskMetrics = { VaR: input?.VaR ?? null, CVaR: input?.CVaR ?? null }

  for (let i = 0; i < maxIterations; i++) {
    const riskFeedback = riskCompResult?.concerns || null
    proposerResult = await runProposer(input, riskFeedback, sharedDeps)
    if (!proposerResult) {
      return {
        verdict: 'unavailable',
        reason: 'The yield proposal is unavailable because the AI request failed.',
        debateLog,
        iterations: i + 1,
        converged: false,
        proposer: lastProposer,
        riskCompliance: lastRiskComp,
        validator: null,
        gate: null,
        permissionSentence: null,
        confidence: lastProposer?.confidence ?? 0,
        ...riskMetrics,
      }
    }
    lastProposer = proposerResult
    riskCompResult = await runRiskCompliance(input, proposerResult, sharedDeps)
    if (!riskCompResult) {
      return {
        verdict: 'unavailable',
        reason: 'The risk and compliance review is unavailable because the AI request failed.',
        debateLog,
        iterations: i + 1,
        converged: false,
        proposer: lastProposer,
        riskCompliance: lastRiskComp,
        validator: null,
        gate: null,
        permissionSentence: null,
        confidence: lastProposer?.confidence ?? 0,
        ...riskMetrics,
      }
    }
    lastRiskComp = riskCompResult
    debateLog.push({
      iteration: i + 1,
      proposer: {
        action: proposerResult.action,
        confidence: proposerResult.confidence,
        reasoning: proposerResult.reasoning,
        arguments: proposerResult.arguments,
        citedRules: proposerResult.citedRules,
      },
      riskCompliance: {
        action: riskCompResult.action,
        confidence: riskCompResult.confidence,
        violations: riskCompResult.violationsFound,
        concerns: riskCompResult.concerns,
        compliancePass: riskCompResult.compliancePass,
      },
    })
    if (isConverged(proposerResult, riskCompResult, convergenceThreshold)) {
      break
    }
  }

  const validatorResult = await runValidator(input, proposerResult, riskCompResult, {
    validator,
    devApiKey,
    signal,
  })

  const gate = hardStopGate(validatorResult, proposerResult, riskCompResult)
  const converged = isConverged(proposerResult, riskCompResult, convergenceThreshold)

  if (!gate.passed || validatorResult?.consistent === false) {
    return {
      verdict: 'discard',
      reason: gate.reason || 'The validator rejected the proposal.',
      detail: gate.detail || (validatorResult?.concerns || []).join('; '),
      debateLog,
      iterations: debateLog.length,
      converged,
      proposer: proposerResult,
      riskCompliance: riskCompResult,
      validator: validatorResult,
      gate,
      permissionSentence: null,
      confidence: Math.min(proposerResult?.confidence ?? 0, riskCompResult?.confidence ?? 0),
      ...riskMetrics,
    }
  }

  // A risk reviewer HOLD is never permission to deposit: only an explicit matching/approving
  // reviewer verdict may let a DEPOSIT proposal proceed once the debate stops.
  if (proposerResult?.action === 'DEPOSIT' && riskCompResult?.action === 'HOLD') {
    return {
      verdict: 'discard',
      reason: 'Risk & Compliance recommends holding, so the deposit is not approved.',
      detail: 'The Yield Proposer requested a deposit, but Risk & Compliance did not approve it.',
      debateLog,
      iterations: debateLog.length,
      converged,
      proposer: proposerResult,
      riskCompliance: riskCompResult,
      validator: validatorResult,
      gate,
      permissionSentence: null,
      confidence: Math.min(proposerResult?.confidence ?? 0, riskCompResult?.confidence ?? 0),
      ...riskMetrics,
    }
  }

  const sentence = summarizeToSentence(proposerResult, riskCompResult, validatorResult, input)

  return {
    verdict: 'keep',
    reason: null,
    detail: null,
    debateLog,
    iterations: debateLog.length,
    converged,
    proposer: proposerResult,
    riskCompliance: riskCompResult,
    validator: validatorResult,
    gate,
    permissionSentence: sentence,
    confidence:
      ((proposerResult?.confidence ?? 0) +
        (riskCompResult?.confidence ?? 0) +
        (validatorResult?.confidence ?? 0)) /
      3,
    ...riskMetrics,
  }
}
