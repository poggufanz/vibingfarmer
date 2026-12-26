// Formal Markov Decision Process model for the /strategy wizard.
// Inspired by FinRL (AI4Finance Foundation): every strategy decision is framed as
// State (what the strategist observes) -> Action (what it may do, bounded) ->
// Reward (how the strategy is scored). This module is the single source of truth
// for that vocabulary. Pure functions only — no React, no network, no storage.

import { VAULT_CATALOG } from '../config.js'
import { toDisplay } from '../stellar/format.js'

/** Risk ordering used by the action-space ceiling. Lower = safer. */
export const RISK_RANK = { low: 0, medium: 1, high: 2 }

/** Normalize the app's internal 'med' and any casing to canonical low|medium|high. */
export function normalizeRisk(risk) {
  const r = String(risk || '').toLowerCase()
  if (r === 'med') return 'medium'
  if (r === 'low' || r === 'medium' || r === 'high') return r
  return 'medium'
}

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

/**
 * FinRL turbulence-index analog: classify the market regime from the live
 * market-context string. Deterministic keyword scan — no AI call.
 * @param {string|null} marketContext
 * @returns {{ turbulence:'calm'|'elevated'|'turbulent', signals:string[] }}
 */
export function deriveTurbulence(marketContext) {
  const text = String(marketContext || '').toLowerCase()
  if (!text) return { turbulence: 'calm', signals: [] }
  const hit = (kws) => kws.filter((k) => text.includes(k))
  const turbulent = hit(TURBULENT_KEYWORDS)
  if (turbulent.length) return { turbulence: 'turbulent', signals: turbulent }
  const elevated = hit(ELEVATED_KEYWORDS)
  if (elevated.length) return { turbulence: 'elevated', signals: elevated }
  return { turbulence: 'calm', signals: [] }
}

/**
 * Combined on-chain signal: market-context turbulence augmented by live gas.
 * A high gas snapshot adds a 'gas-spike' signal and lifts an otherwise-calm
 * regime to 'elevated' (network congestion ~ execution risk). Market-context
 * turbulence always dominates. Pure — no network, no storage.
 * @param {string|null} marketContext
 * @param {{ level:'normal'|'elevated'|'high', gwei:number }|null} gas
 * @returns {{ turbulence:'calm'|'elevated'|'turbulent', signals:string[] }}
 */
export function deriveSignals(marketContext, gas) {
  const base = deriveTurbulence(marketContext)
  const signals = [...base.signals]
  let turbulence = base.turbulence
  if (gas && gas.level === 'high') {
    if (!signals.includes('gas-spike')) signals.push('gas-spike')
    if (turbulence === 'calm') turbulence = 'elevated'
  }
  return { turbulence, signals }
}

/** Map a raw catalog/DeFiLlama vault into a normalized observation vector. */
function toObservation(v) {
  return {
    address: v.address,
    protocol: v.protocol,
    apy: Number(v.apy) || 0,
    riskTier: normalizeRisk(v.risk || v.risk_tier),
    yieldSource: v.yield_source || v.yield_source_type || 'unknown',
    drawdown: Number(v.drawdown) || 0,
    minCapital: Number(v.min_capital) || 0,
    tvl: v.tvl != null ? Number(v.tvl) : null,
  }
}

/**
 * Build the formal observation the strategist reasons over (the State).
 * @param {Object} p
 * @param {number} p.amountUsdc
 * @param {string} p.riskLevel       // 'low' | 'med' | 'medium' | 'high'
 * @param {number} p.numVaults
 * @param {Array}  p.vaultData        // live DeFiLlama vaults or VAULT_CATALOG
 * @param {string|null} p.marketContext
 * @param {Object} [p.positions]      // { addr: { balance } } 6-decimal USDC strings
 * @param {{ level:'normal'|'elevated'|'high', gwei:number }|null} [p.gas]  // optional live gas snapshot
 * @returns {Object} StrategyState
 */
export function buildStrategyState({
  amountUsdc,
  riskLevel,
  numVaults,
  vaultData,
  marketContext,
  positions = {},
  gas = null,
  maxDrawdownPct,
}) {
  const universe = (vaultData && vaultData.length ? vaultData : VAULT_CATALOG).map(toObservation)
  const holdings = positions || {}
  const heldUnits = Object.values(holdings).reduce((s, p) => s + Number((p && p.balance) || 0), 0)
  return {
    capital: { amountUsdc: Number(amountUsdc) || 0, heldUsdc: toDisplay(heldUnits) },
    profile: {
      riskLevel: normalizeRisk(riskLevel),
      numVaults: Number(numVaults) || 1,
      maxDrawdownPct: maxDrawdownPct != null ? Number(maxDrawdownPct) : 10.0,
    },
    portfolio: { holdings, heldVaultCount: Object.keys(holdings).length },
    market: deriveSignals(marketContext, gas),
    universe,
    observedAt: Date.now(),
  }
}

/** Static description of what a strategy action may contain. Surfaced in the UI. */
export const ACTION_SPACE = {
  allocate: { type: 'continuous', perVault: [0, 1], constraint: 'weights sum to 1.0' },
  execute: {
    swap: { maxSlippagePct: [0.1, 1.0] },
    deposit: { boundedBy: 'agent skill maxAmount + expiresAt' },
  },
}

/** Turbulence regime -> the highest risk tier any allocated vault may hold. */
const TURBULENCE_CEILING = { calm: 'high', elevated: 'medium', turbulent: 'low' }

const RANK_TO_TIER = ['low', 'medium', 'high']

/**
 * The effective risk ceiling for a state: the stricter of the user's profile
 * risk and the market-turbulence gate.
 * @param {Object} state StrategyState
 * @returns {'low'|'medium'|'high'}
 */
export function riskCeiling(state) {
  const profileRank = RISK_RANK[state.profile.riskLevel]
  const turbRank = RISK_RANK[TURBULENCE_CEILING[state.market.turbulence]]
  return RANK_TO_TIER[Math.min(profileRank, turbRank)]
}

/**
 * Enforce the action space on a proposed allocation. Returns a NEW
 * { allocations, violations }: every kept vault respects the risk ceiling and
 * the weights are re-normalized to sum exactly 1.0. Pure — mutates nothing.
 * @param {Array<{address:string, allocation:number, risk_tier?:string}>} proposed
 * @param {Object} state StrategyState
 * @returns {{ allocations: Array, violations: string[] }}
 */
export function enforceActionSpace(proposed, state) {
  const violations = []
  const byAddr = new Map(state.universe.map((v) => [v.address.toLowerCase(), v]))
  const ceiling = RISK_RANK[riskCeiling(state)]

  const kept = (proposed || []).filter((p) => {
    const obs = byAddr.get(String(p.address).toLowerCase())
    if (!obs) {
      violations.push(`Unknown vault: ${p.address}.`)
      return false
    }
    const tier = RISK_RANK[obs.riskTier]
    if (tier > ceiling) {
      violations.push(
        `${obs.protocol} (${obs.riskTier}) exceeds the ${RANK_TO_TIER[ceiling]} risk limit in a ${state.market.turbulence} market.`
      )
      return false
    }
    return true
  })

  let pool = kept
  if (!pool.length) {
    const safest = [...state.universe]
      .filter((v) => RISK_RANK[normalizeRisk(v.riskTier)] <= ceiling)
      .sort(
        (a, b) => RISK_RANK[normalizeRisk(a.riskTier)] - RISK_RANK[normalizeRisk(b.riskTier)]
      )[0]
    if (safest) {
      pool = [{ address: safest.address, allocation: 1, risk_tier: safest.riskTier }]
      violations.push('All proposed vaults were blocked. The safest eligible vault was selected.')
    } else {
      pool = []
      violations.push(
        `No vault meets the ${RANK_TO_TIER[ceiling]} risk limit in a ${state.market.turbulence} market; no allocation was made.`
      )
    }
  }

  const sum = pool.reduce((s, p) => s + (Number(p.allocation) || 0), 0) || 1
  const allocations = pool.map((p) => {
    const obs = byAddr.get(String(p.address).toLowerCase())
    return {
      ...p,
      risk_tier: obs?.riskTier || p.risk_tier,
      allocation: +((Number(p.allocation) || 0) / sum).toFixed(4),
    }
  })
  return { allocations, violations }
}

const TURBULENCE_MULTIPLIER = { calm: 1, elevated: 1.3, turbulent: 1.8 }

/**
 * Project the reward of a strategy BEFORE execution. FinRL reward = delta portfolio
 * value; here we project it as risk-adjusted expected yield on deployed capital.
 *
 * Yield is nullable: an allocation may explicitly carry `expected_apy: null` / `apy: null` for a
 * venue truthfully reporting no live yield (venueTruth.js's Base custody proxies, or any Stellar
 * venue before a live feed exists). Such an allocation contributes 0 to `blendedApy` /
 * `projectedAnnualUsdc` / `riskAdjustedScore` exactly as it always has — those numeric fields stay
 * unchanged so every existing out-of-scope consumer (council.js, councilReview.js, monitorLoop.js)
 * keeps working. `projection` is the ADDITIVE, truthful signal: whenever any required yield is
 * unknown, it reports `{state:'unavailable', value:null}` instead of letting a UI read the
 * numeric 0 as "confirmed zero return."
 * @param {Array<{address:string, allocation:number, expected_apy?:number|null, apy?:number|null, risk_tier?:string, drawdown?:number}>} allocations weights sum to 1.0
 * @param {Object} state StrategyState
 * @returns {{ blendedApy:number, riskPenalty:number, riskAdjustedScore:number, projectedAnnualUsdc:number, turbulence:string, projection:{state:'known'|'unavailable', value:number|null} }}
 */
export function scoreReward(allocations, state) {
  const byAddr = new Map(state.universe.map((v) => [v.address.toLowerCase(), v]))
  let blended = 0
  let drawWeighted = 0
  let riskWeighted = 0
  let hasUnknownYield = false
  ;(allocations || []).forEach((a) => {
    const obs = byAddr.get(String(a.address).toLowerCase()) || {}
    const w = Number(a.allocation) || 0
    const rawApy =
      a.expected_apy !== undefined ? a.expected_apy : a.apy !== undefined ? a.apy : obs.apy
    if (rawApy == null) hasUnknownYield = true
    const apy = Number(rawApy) || 0
    const draw = Math.abs(Number(a.drawdown != null ? a.drawdown : obs.drawdown) || 0)
    blended += w * apy
    drawWeighted += w * draw
    const riskTier = obs.riskTier ?? normalizeRisk(a.risk_tier)
    riskWeighted += w * (RISK_RANK[normalizeRisk(riskTier)] + 1)
  })
  const turbMult = TURBULENCE_MULTIPLIER[state.market.turbulence] || 1
  const riskPenalty = +(drawWeighted * turbMult).toFixed(2)
  const riskAdjustedScore = +(blended / (riskWeighted || 1)).toFixed(2)
  const projectedAnnualUsdc = +((blended / 100) * (state.capital.amountUsdc || 0)).toFixed(2)
  const projection = hasUnknownYield
    ? { state: 'unavailable', value: null }
    : { state: 'known', value: projectedAnnualUsdc }
  return {
    blendedApy: +blended.toFixed(2),
    riskPenalty,
    riskAdjustedScore,
    projection,
    projectedAnnualUsdc,
    turbulence: state.market.turbulence,
  }
}

/**
 * Realized reward AFTER execution — closes the RL loop from agent memory entries.
 * @param {Array<{gasUsed?:number, slippageActual?:number, status?:string}>} memoryEntries
 * @returns {{ successRate:number, avgSlippage:number, totalGas:number }}
 */
export function realizedReward(memoryEntries) {
  const e = memoryEntries || []
  if (!e.length) return { successRate: 0, avgSlippage: 0, totalGas: 0 }
  const ok = e.filter((m) => m.status === 'success').length
  const slip = e.reduce((s, m) => s + (Number(m.slippageActual) || 0), 0)
  const gas = e.reduce((s, m) => s + (Number(m.gasUsed) || 0), 0)
  return {
    successRate: +(ok / e.length).toFixed(2),
    avgSlippage: +(slip / e.length).toFixed(3),
    totalGas: gas,
  }
}
