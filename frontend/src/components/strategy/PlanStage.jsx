// frontend/src/components/strategy/PlanStage.jsx
// Strategy Task 10 (Pocket Crew redesign, Wave 5). The first-visit "Plan" surface: one dominant
// Harvest decision (amount + comfort level) asks the next question, generation is driven by the
// caller's real promise (never an artificial `speed * ...` delay -- compare app.jsx's legacy
// ThinkingCard, which this surface replaces), and the reviewed plan is composed as truthful rows
// and disclosures, never a grid of equal cards.
//
// Base availability is CONSUMED, never re-derived: the `base` prop is the caller's already
// resolved view (Task 9's `toBaseMandateView` + `mergeFlowHelpers.resolveBaseAvailability`'s
// `mandateView`/`action`, `mergeFlowHelpers.needsBaseMandateSetup`'s gate). This component only
// reads `connected`/`healthy`/`mandateView.ready`/`action` off of that -- it never reimplements
// relayer-health, mandate, or funding rules itself.
import { useEffect, useRef, useState } from 'react'
import gsap from 'gsap'
import { useGSAP } from '@gsap/react'
import { Dialog, StatusNotice, TechnicalDetails, VenueTruth } from '../pocket/Primitives.jsx'
import { AgentMark } from '../pocket/AgentMark.jsx'
import { NetworkBadge, NetworkRoute, RouteArrowMark } from '../pocket/NetworkIdentity.jsx'
import {
  RISK_PROFILES,
  buildAmountDisplayMap,
  expandAgentSlots,
  normalizeStrategyPlan,
} from '../../strategy/planModel.js'
import { eligibilityRejectionMessage } from '../../strategy/eligibilityReview.js'
import {
  validateAmountInput,
  validateExecutionAllocations,
} from '../../strategy/amountValidation.js'
import { needsBaseMandateSetup } from '../../orchestrator/mergeFlowHelpers.js'
import { hashStrategy } from '../../strategy/attestation.js'
import { SOROBAN_DECIMALS, SOROBAN_TOKEN_ADDRESS, STELLAR_USDC_SAC } from '../../stellar/config.js'
import { personaForOrdinal } from '../../crew/personas.js'
import { parseAssetUnits } from '../../money/assetUnits.js'
import { CrewSplit, formatShare, shareBasisPoints, toneFor } from './CrewSplit.jsx'
import {
  formatCoreAmount,
  normalizeCoreAmount,
  toAgentIdentityView,
  toLiveVenueView,
} from '../../core/coreRouteAdapters.js'

gsap.registerPlugin(useGSAP)

const RISK_IDS = Object.keys(RISK_PROFILES) // ['low', 'med', 'high'] -> Steady/Balanced/Adventurous

const GENERATION_PHASES = Object.freeze([
  'Checking destinations',
  'Building bounded allocations',
  'Safety review',
])

const BUILDING_MESSAGES = Object.freeze([
  'Building your plan',
  'Making the strategy work for you',
  'Balancing risk and opportunity',
  'Preparing everything for your review',
])

function formatElapsed(seconds) {
  const minutes = Math.floor(seconds / 60)
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

// Task 3 (Pocket Crew design alignment) -- quick amount shortcuts under the amount field. Written
// into the existing amountValue state, nothing else; no new persistence/state.
const AMOUNT_PRESETS = Object.freeze(['50', '250', '1000'])

// 2026-09-28 redesign: each comfort tile says what actually changes -- the number of separate agent
// accounts the money is split across (RISK_PROFILES.targetSlots). Kept out of the radio's name
// (aria-hidden, wired back in through aria-describedby) so the name stays exactly the label.
const COMFORT_NOTES = Object.freeze({
  low: 'One agent account holds all of it.',
  med: 'Split across two agent accounts.',
  high: 'Spread over three agent accounts.',
})

// The same exact expandAgentSlots split a generation call makes, projected into CrewSplit
// segments for the live preview. Presentation only: nothing here feeds a plan or a grant.
function previewSegments(amount, risk) {
  if (!amount || !risk) return []
  try {
    if (BigInt(amount.units) <= 0n) return []
    const agents = expandAgentSlots({
      risk,
      stellarUnits: BigInt(amount.units),
      stellarDecimals: amount.decimals,
    })
    return agents.map((agent, index) => {
      const persona = personaForOrdinal(index)
      return {
        id: agent.allocationId,
        units: agent.allocation.units,
        decimals: agent.allocation.decimals,
        tone: toneFor(persona, agent.kind),
        name: persona?.name,
        avatar: persona?.avatar,
      }
    })
  } catch {
    return []
  }
}

function defaultInstruction(agent) {
  return agent.kind === 'bridge'
    ? 'Bridge USDC to the allowlisted Base custody proxies via Circle CCTP v2, then stop.'
    : 'Deposit into the Autofarm vault and hold. Do not withdraw automatically.'
}

// Fix loop N -- item 4 (owner report): a raw ISO instant ("Expires 2026-07-28T02:54:50.000Z") is
// not something a non-technical user reads at a glance. Intl.RelativeTimeFormat covers the two
// single-unit cases directly (under an hour; a day or more); it has no built-in way to combine two
// units into one phrase, so the common "a few hours left" case (the owner's own example, "Expires
// in 2h 4m") is composed by hand from the same diff -- no new dependency, no invented
// duration-formatting library. Intl.DateTimeFormat renders the absolute LOCAL time (the runtime's
// own locale/timezone, never hardcoded) as the secondary/tooltip text.
function formatExpiry(expirySeconds, nowMs = Date.now()) {
  if (!Number.isFinite(expirySeconds)) return { relative: 'Unknown', absolute: null }
  const absolute = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(expirySeconds * 1000))
  const diffSeconds = expirySeconds - Math.floor(nowMs / 1000)
  if (diffSeconds <= 0) return { relative: 'Expired', absolute }
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
  const days = Math.floor(diffSeconds / 86400)
  if (days >= 1) return { relative: rtf.format(days, 'day'), absolute }
  const totalMinutes = Math.max(1, Math.round(diffSeconds / 60))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours < 1) return { relative: rtf.format(minutes, 'minute'), absolute }
  const relative = minutes > 0 ? `in ${hours}h ${minutes}m` : rtf.format(hours, 'hour')
  return { relative, absolute }
}

function parseTypedAmount(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const parsed = parseAssetUnits(value.trim(), SOROBAN_DECIMALS)
  if (!parsed.ok) return null
  try {
    return normalizeDisplayAmount({
      token: 'USDC',
      units: parsed.units.toString(),
      decimals: SOROBAN_DECIMALS,
    })
  } catch {
    return null
  }
}

// Task 3 (Pocket Crew design alignment): run the real expandAgentSlots split (the same one a
// generation call makes) against the canonical typed amount. No display number is widened before
// the exact split or formatting boundary.
function formatCrewShare(amount, risk) {
  if (!amount) return ''
  try {
    if (BigInt(amount.units) <= 0n) return ''
    const agents = expandAgentSlots({
      risk,
      stellarUnits: BigInt(amount.units),
      stellarDecimals: amount.decimals,
    })
    if (!agents.length) return ''
    const display = safeAmountDisplayMap(agents, 'allocation')[agents[0].allocationId]
    return display ? `${display} ${tokenSymbol(agents[0].allocation.token)}` : ''
  } catch {
    return ''
  }
}

function safeAmountDisplayMap(rows, amountKey) {
  if (!Array.isArray(rows) || rows.length === 0) return {}
  try {
    // Keep the rounding remainder inside one asset. A mixed-token plan must never let a cents
    // remainder from one contract change the displayed amount for another contract.
    const groups = new Map()
    for (const row of rows) {
      const amount = row?.[amountKey]
      const groupKey = `${row?.kind ?? ''}:${amount?.token ?? ''}:${amount?.decimals ?? ''}`
      const group = groups.get(groupKey) || []
      group.push(row)
      groups.set(groupKey, group)
    }
    return [...groups.values()].reduce(
      (all, group) => Object.assign(all, buildAmountDisplayMap(group, amountKey)),
      {}
    )
  } catch {
    return {}
  }
}

function decimalRational(value) {
  const text = String(value)
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text)
  if (!match) return null
  const [, sign, whole, fraction = ''] = match
  const numerator = BigInt(`${whole}${fraction}` || '0') * (sign ? -1n : 1n)
  return { numerator, denominator: 10n ** BigInt(fraction.length) }
}

function formatYieldEstimate(amount, apy) {
  if (!amount || !Number.isFinite(apy)) return null
  try {
    const rate = decimalRational(apy)
    if (!rate) return null
    const amountUnits = BigInt(amount.units)
    const denominator = rate.denominator * 365n * 10n ** BigInt(amount.decimals)
    const numerator = amountUnits * rate.numerator * 30n
    const negative = numerator < 0n
    const absolute = negative ? -numerator : numerator
    const cents = (absolute + denominator / 2n) / denominator
    const estimateAmount = normalizeCoreAmount({
      token: tokenSymbol(amount.token),
      units: cents.toString(),
      decimals: 2,
    })
    return `${negative ? '-' : ''}${formatCoreAmount(estimateAmount)}`
  } catch {
    return null
  }
}

function tokenSymbol(token) {
  return token === 'USDC' || token === SOROBAN_TOKEN_ADDRESS || token === STELLAR_USDC_SAC
    ? 'USDC'
    : token
}

function normalizeDisplayAmount(amount) {
  return normalizeCoreAmount({ ...amount, token: tokenSymbol(amount.token) })
}

function formatCanonicalAmount(amount) {
  try {
    return formatCoreAmount(normalizeDisplayAmount(amount))
  } catch {
    return 'Amount unavailable'
  }
}

function PlannedAmount({ amount, freshness, className = '', display }) {
  let formatted = null
  try {
    if (amount) {
      formatted = formatCoreAmount(normalizeDisplayAmount(amount))
    }
  } catch {
    formatted = null
  }
  return (
    <span
      className={`pc-planned-amount${className ? ` ${className}` : ''}`}
      data-amount-state="planned"
    >
      <span className="pc-proof-label">Planned</span>
      {display || formatted ? (
        <span className="pc-money pc-money--planned" data-freshness={freshness || undefined}>
          {display ? `${display} ${tokenSymbol(amount?.token)}` : formatted}
          {freshness && <span className="pc-money-freshness">{freshness}</span>}
        </span>
      ) : (
        <span className="pc-money pc-money--unavailable">Amount unavailable</span>
      )}
    </span>
  )
}

function sumCanonicalAmount(agents, fallback) {
  try {
    const first = normalizeDisplayAmount(agents.length ? agents[0].allocation : fallback)
    const units = agents.length
      ? agents.reduce((total, agent) => total + BigInt(agent.allocation.units), 0n)
      : 0n
    return normalizeCoreAmount({ ...first, units: units.toString() })
  } catch {
    return null
  }
}

// Fix loop 1 -- I2 (review finding): the domain has three source states
// ('live-ai'|'deterministic'|'cached', see planModel.js), not two. Collapsing 'cached' into the
// same "Safe default plan"/"Fallback" label as a genuine deterministic fallback is a false
// provenance claim -- a cached LIVE result is not a fallback.
function sourceBadgeCopy(sourceState) {
  if (sourceState === 'live-ai') return 'Live AI + live market checks'
  if (sourceState === 'cached') return 'Live AI (cached)'
  return 'Safe default plan'
}

function sourceFreshness(sourceState) {
  if (sourceState === 'live-ai') return 'Live'
  if (sourceState === 'cached') return 'Cached'
  return 'Fallback'
}

const BRIDGE_NETWORK_CONTEXT = Object.freeze({
  hostNetworkId: 'stellar-testnet',
  sourceNetworkId: 'stellar-testnet',
  destinationNetworkId: 'base-sepolia',
  custodyNetworkId: 'stellar-testnet',
  transitState: 'source',
})

export function PlanStage({
  vaultTotalShares = null,
  stellarVenue,
  base = { connected: false, healthy: null, mandateView: null, action: null },
  // Fix loop 1 -- I4 (review finding): Task 2's ruling is that `runId` "means one REVIEWED
  // execution" and is "created by the caller at review time," never minted in this component.
  // Falls through to planModel.js's own 'unrun' fallback when omitted (allocationId(runId, ...)),
  // same stable behavior the tests already relied on -- just no wall clock involved.
  runId,
  onGenerate,
  onRetryLive,
  onAcceptPlan,
  onConnectForBase,
  onSetupBase,
  onRebuildPlan,
  skillSource = 'default',
  marketLive = null,
  vaultLive = null,
  onCustomizeSkill,
  // Optional contract slots for the funding and deposit preview waves. They remain hidden until
  // the caller has a verified view, so an older build never invents a wallet balance or APY.
  walletBalanceView = null,
  depositPreview = null,
  onOpenWallet,
  onUseFaucet,
  onMaxDeposit,
  // Injectable so a test can substitute a plain deterministic stub -- the real hashStrategy
  // shells out to @stellar/stellar-sdk's sha256, which needs a real Node/browser Uint8Array
  // realm; a jsdom test-environment render is otherwise a fine place to exercise everything
  // else in this component. Production always gets the real, canonical hashStrategy by default.
  hashPlan = hashStrategy,
}) {
  const [amountValue, setAmountValue] = useState('')
  const [risk, setRisk] = useState(null)
  const [phase, setPhase] = useState('input') // 'input' | 'generating' | 'ready' | 'error'
  const [fieldError, setFieldError] = useState(null)
  const [generationError, setGenerationError] = useState(null)
  // Fix loop 1 -- I10: index into GENERATION_PHASES once the caller has actually reported one via
  // the `reportPhase` callback runGeneration hands it; null while nothing real has been observed
  // yet, so we never claim to show progress we can't prove.
  const [generationPhase, setGenerationPhase] = useState(null)
  const [generationElapsed, setGenerationElapsed] = useState(0)
  const [plan, setPlan] = useState(null)
  const [instructions, setInstructions] = useState({})
  const [revisionAction, setRevisionAction] = useState(null)
  const submissionRef = useRef(null) // last validated { amountUnits, risk }, reused by retry
  const radioRefs = useRef([]) // roving-tabindex focus targets, one per RISK_IDS entry
  const buildingRef = useRef(null)
  const buildingMessageRef = useRef(null)
  const revisionCancelRef = useRef(null)
  const revisionMenuRef = useRef(null)
  const customSkill = skillSource === 'user-local' || skillSource === 'user-file'

  const baseConnected = base?.connected === true
  const baseHealthy = base?.healthy === true
  const mandateReady = base?.mandateView?.ready === true
  // The single derived gate every generation call reads -- computed once, here, from the
  // caller's already-canonical Base view. Never re-derived per render from raw health/mandate
  // fields anywhere else in this component.
  const baseEligible = baseConnected && baseHealthy && mandateReady
  const showBaseSetup =
    baseConnected && needsBaseMandateSetup({ healthy: base?.healthy, mandateOk: mandateReady })
  const planInvalidated = phase === 'ready' && Boolean(base?.action?.invalidatesPlan)
  const buildingMessage =
    BUILDING_MESSAGES[Math.floor(generationElapsed / 3) % BUILDING_MESSAGES.length]

  useEffect(() => {
    if (phase !== 'generating') return undefined
    const timer = window.setInterval(() => setGenerationElapsed((elapsed) => elapsed + 1), 1000)
    return () => window.clearInterval(timer)
  }, [phase])

  useGSAP(
    () => {
      if (
        phase !== 'generating' ||
        !buildingMessageRef.current ||
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      ) {
        return
      }
      gsap.fromTo(
        buildingMessageRef.current,
        { autoAlpha: 0, y: 6 },
        {
          autoAlpha: 1,
          y: 0,
          duration: 0.36,
          ease: 'power2.out',
          clearProps: 'transform,opacity,visibility',
          overwrite: 'auto',
        }
      )
    },
    { dependencies: [phase, buildingMessage], scope: buildingRef, revertOnUpdate: true }
  )

  const canSubmit = amountValue.trim() !== '' && Boolean(risk) && phase !== 'generating'
  const typedAmount = parseTypedAmount(amountValue)
  const crewShare = typedAmount ? formatCrewShare(typedAmount, risk) : ''
  const splitPreview = previewSegments(typedAmount, risk)
  const executionCheck = plan ? validateExecutionAllocations({ plan, vaultTotalShares }) : null
  const canAccept = phase === 'ready' && !planInvalidated && executionCheck?.ok === true
  const stellarYield = toLiveVenueView(stellarVenue)
  const stellarVenueApy =
    stellarYield.state === 'live'
      ? {
          state: 'live',
          value: stellarYield.apy,
          source: stellarYield.source,
          freshness: stellarYield.checkedAt,
        }
      : undefined
  // Items 3/6/8 (owner report): computed once per render, looked up per row/once for the hoisted
  // summary -- never recomputed per call site. `depositAgents`/`planExpiry` back the hoisted
  // network+expiry+yield summary (every agent from one generation shares the same expiry --
  // expandAgentSlots applies a single `expiry` value to every agent it creates in one call).
  const depositAgents = plan ? plan.agents.filter((a) => a.kind === 'deposit') : []
  // Build the exact 2dp display maps once from canonical units.  These maps are presentation-only:
  // the bigint units above remain the grant scope and are never replaced by rounded cents.
  const allocationDisplay = plan ? safeAmountDisplayMap(plan.agents, 'allocation') : null
  const capDisplay = plan ? safeAmountDisplayMap(plan.agents, 'cap') : null
  const planExpiry = plan?.agents[0] ? formatExpiry(plan.agents[0].expiry) : null
  const reviewSegments = plan
    ? plan.agents.map((agent, index) => ({
        id: agent.allocationId,
        units: agent.allocation.units,
        decimals: agent.allocation.decimals,
        tone: toneFor(personaForOrdinal(index), agent.kind),
      }))
    : []
  const reviewShares = shareBasisPoints(reviewSegments)

  // Task 4 -- the aside's live "plan so far" summary. Before a plan exists this reflects the
  // typed amount only; once one does, it reflects the REAL reviewed totals (never a different
  // number than what Accept plan would sign) -- same fail-closed discipline as C2's amount
  // reconciliation above.
  const bridgeAgent = plan ? plan.agents.find((a) => a.kind === 'bridge') : null
  const plannedAmount = plan ? sumCanonicalAmount(depositAgents, plan.amount) : typedAmount
  // Fix loop 1 -- Important 3 (review finding): the Blend/Stellar APY may only be applied to
  // money actually going to Blend. Before a plan exists the split isn't known yet, so the typed
  // amount is the best available estimate; once a plan DOES exist, `plannedAmount` contains the
  // real canonical totals -- summing only the 'deposit' (Stellar) agents excludes any Base-bound
  // bridge leg, which this component has no APY claim for at all. Using the full plan total here
  // would overstate the estimate by exactly the bridged share every time.
  // Never invented: only compute when the source-owned venue adapter returned a live APY and the
  // canonical Stellar deposit amount is known. The estimate uses exact rational arithmetic for the
  // source APY and amount units, then rounds only the final display cents.
  const estimate30d =
    stellarYield.state === 'live' && plannedAmount && BigInt(plannedAmount.units) > 0n
      ? formatYieldEstimate(plannedAmount, stellarYield.apy)
      : null

  async function runGeneration(generate) {
    const { amountUnits, risk: submittedRisk } = submissionRef.current
    setPhase('generating')
    setGenerationError(null)
    setGenerationPhase(null)
    setGenerationElapsed(0)
    try {
      // Fix loop 1 -- I10: a real, caller-driven progress event, never a `speed * ...` timer. A
      // caller that never calls this (every fixture in this file today, until Task 13 wires a
      // real strategist that reports phases) leaves generationPhase null the whole time, and the
      // UI shows one honest "working on it" message instead of a fake simultaneous phase list.
      const reportPhase = (label) => {
        const index = GENERATION_PHASES.indexOf(label)
        if (index !== -1) setGenerationPhase(index)
      }
      const result = await generate({ amountUnits, risk: submittedRisk, baseEligible }, reportPhase)
      // All destinations rejected is not an amount mismatch: the normalized plan would have
      // zero agents, so surface the eligibility gate's actual reasons instead of the mismatch
      // message reserved for a non-zero plan whose total differs from what the user typed.
      const candidates = Array.isArray(result?.review?.candidates) ? result.review.candidates : []
      if (candidates.length > 0 && candidates.every((candidate) => candidate?.eligible === false)) {
        setGenerationError(eligibilityRejectionMessage(candidates))
        setPhase('error')
        return
      }
      const nextPlan = normalizeStrategyPlan({
        runId,
        risk: submittedRisk,
        source: result.source,
        sourceState: result.sourceState,
        token: SOROBAN_TOKEN_ADDRESS,
        bridgeToken: STELLAR_USDC_SAC,
        stellarUnits: result.stellarUnits,
        // A disconnected/ineligible Base leg is dropped here regardless of what the strategist
        // returned -- Base is never silently added after the fact.
        baseAllocations: baseEligible ? result.baseAllocations || [] : [],
        // Task 5: this is the explicit object the brief warned about -- without this line,
        // result.review (the eligibility gate's verdicts) is silently stripped here and never
        // reaches normalizeStrategyPlan, even though generateStrategyPlan computed it.
        review: result.review,
      })
      // Fix loop 1 -- C2 (review finding): the plan the user reviews and can accept must be the
      // plan derived from the amount they typed and validated -- never a different number the
      // strategist happened to return (reviewer reproduced this with a strategist response whose
      // Stellar + Base legs summed to 150 USDC against a typed 100 USDC). Fail closed rather than
      // render/offer a plan for an amount nobody validated.
      if (BigInt(nextPlan.amount.units) !== amountUnits) {
        setGenerationError('The generated plan did not match the amount you entered. Try again.')
        setPhase('error')
        return
      }
      setPlan(nextPlan)
      setInstructions(
        Object.fromEntries(
          nextPlan.agents.map((agent) => [agent.allocationId, defaultInstruction(agent)])
        )
      )
      setPhase('ready')
    } catch (err) {
      setGenerationError(err?.message || 'Could not build a plan. Try again.')
      setPhase('error')
    }
  }

  function handleSubmit(e) {
    e?.preventDefault?.()
    if (!canSubmit) return
    const check = validateAmountInput({ value: amountValue, risk, vaultTotalShares })
    if (!check.ok) {
      setFieldError(check.message)
      return
    }
    setFieldError(null)
    submissionRef.current = { amountUnits: check.units, risk }
    runGeneration(onGenerate)
  }

  // Fix loop 1 -- I5 (review finding): real ARIA APG radiogroup keyboard behavior -- arrow keys
  // both move focus AND change the selection (single-select radiogroup pattern), Home/End jump to
  // the ends. Paired with the roving tabIndex below (exactly one stop in the group's normal tab
  // order at a time).
  function handleRadioKeyDown(e, index) {
    let nextIndex = null
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIndex = (index + 1) % RISK_IDS.length
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIndex = (index - 1 + RISK_IDS.length) % RISK_IDS.length
    } else if (e.key === 'Home') nextIndex = 0
    else if (e.key === 'End') nextIndex = RISK_IDS.length - 1
    if (nextIndex === null) return
    e.preventDefault()
    setRisk(RISK_IDS[nextIndex])
    radioRefs.current[nextIndex]?.focus()
  }

  function handleRetryLive() {
    runGeneration(onRetryLive || onGenerate)
  }

  function handleRebuildPlan() {
    setPlan(null)
    setInstructions({})
    setPhase('input')
    onRebuildPlan?.()
  }

  function confirmRevision() {
    const reset = revisionAction === 'reset'
    setPlan(null)
    setInstructions({})
    setGenerationError(null)
    setFieldError(null)
    if (reset) {
      setAmountValue('')
      setRisk(null)
      submissionRef.current = null
    }
    setRevisionAction(null)
    setPhase('input')
    onRebuildPlan?.()
  }

  function requestRevision(action) {
    revisionMenuRef.current?.removeAttribute('open')
    setRevisionAction(action)
  }

  function handleAccept() {
    if (!plan) return
    const reviewed = {
      ...plan,
      agents: plan.agents.map((agent) => ({
        ...agent,
        instructions: instructions[agent.allocationId] ?? defaultInstruction(agent),
      })),
    }
    onAcceptPlan?.({ plan: reviewed, fingerprint: hashPlan(reviewed) })
  }

  return (
    <div className="pc-strategy-layout">
      <div className="pc-strategy-decision pc-dominant pc-dominant--decision">
        <h2 className="pc-strategy-question">
          {phase === 'ready' && plan ? 'Review your plan' : 'How much do you want to put to work?'}
        </h2>

        {phase === 'input' && (
          <form onSubmit={handleSubmit} className="pc-plan-form">
            <div className="pc-field pc-amount-field">
              <label htmlFor="plan-amount">Amount in USDC</label>
              {/* 2026-09-28 redesign: the input sits in a recessed well with its unit beside it,
                  and the quick amounts are a rack attached to the well's foot. */}
              <div className="pc-amount-well">
                <input
                  id="plan-amount"
                  className="pc-strategy-amount"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  // The field had no placeholder, and its own styling gave it no boundary either, so
                  // an empty Plan stage showed a blank area with a hairline under it and nothing to
                  // say it accepted input. Not a label substitute -- the <label> above stays.
                  placeholder="0"
                  value={amountValue}
                  onChange={(e) => setAmountValue(e.target.value)}
                  // Wave 6 Task 14 (scoped exception, owner-authorized): role="alert" only announces
                  // the error once, at the moment it appears -- a screen-reader user tabbing back to
                  // this field afterwards heard the label and nothing else. aria-describedby makes
                  // the error part of the field's accessible description so it is read every time
                  // the field is focused, not just on the first announcement. Only present while an
                  // error exists (never a dangling reference to an absent element).
                  aria-describedby={fieldError ? 'plan-amount-error' : undefined}
                />
                <span className="pc-amount-unit" aria-hidden="true">
                  USDC
                </span>
                <div className="pc-amount-presets" role="group" aria-label="Quick amounts">
                  {AMOUNT_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      aria-pressed={amountValue === preset}
                      className={`pc-amount-preset${amountValue === preset ? ' pc-amount-preset--active' : ''}`}
                      onClick={() => {
                        setAmountValue(preset)
                        setFieldError(null)
                      }}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>
              {(walletBalanceView ||
                typeof onOpenWallet === 'function' ||
                typeof onUseFaucet === 'function') && (
                <div className="pc-funding-status" aria-live="polite">
                  {walletBalanceView && (
                    <div className="pc-funding-status-row">
                      <span>Available in VF Wallet</span>
                      <strong>
                        {walletBalanceView.state === 'known' || walletBalanceView.status === 'known'
                          ? walletBalanceView.display ||
                            walletBalanceView.amountDisplay ||
                            'Unavailable'
                          : 'Unavailable'}
                      </strong>
                      <button
                        type="button"
                        className="pc-button pc-button--secondary"
                        disabled={
                          !(
                            walletBalanceView.max?.state === 'known' ||
                            walletBalanceView.maxState === 'known'
                          ) || typeof onMaxDeposit !== 'function'
                        }
                        onClick={() => onMaxDeposit?.()}
                      >
                        Max
                      </button>
                    </div>
                  )}
                  {walletBalanceView?.code === 'INSUFFICIENT_WALLET_BALANCE' ? (
                    <div className="pc-funding-shortfall">
                      <p>
                        {walletBalanceView.shortfallDisplay
                          ? `Add ${walletBalanceView.shortfallDisplay} to continue.`
                          : 'Your wallet balance is below this amount.'}
                      </p>
                      <div className="pc-funding-actions">
                        {typeof onOpenWallet === 'function' && (
                          <button
                            type="button"
                            className="pc-button pc-button--secondary"
                            onClick={onOpenWallet}
                          >
                            Open VF Wallet
                          </button>
                        )}
                        {typeof onUseFaucet === 'function' && (
                          <button
                            type="button"
                            className="pc-button pc-button--secondary"
                            onClick={onUseFaucet}
                          >
                            Use faucet
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="pc-funding-actions">
                      {typeof onOpenWallet === 'function' && (
                        <button
                          type="button"
                          className="pc-button pc-button--secondary"
                          onClick={onOpenWallet}
                        >
                          Open VF Wallet
                        </button>
                      )}
                      {typeof onUseFaucet === 'function' && (
                        <button
                          type="button"
                          className="pc-button pc-button--secondary"
                          onClick={onUseFaucet}
                        >
                          Use faucet
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
              {fieldError && (
                <p id="plan-amount-error" className="pc-field-error" role="alert">
                  {fieldError}
                </p>
              )}
            </div>

            <div className="pc-field pc-comfort-field">
              <p className="pc-comfort-label" aria-hidden="true">
                Comfort level
              </p>
              <div
                className="pc-comfort-group"
                role="radiogroup"
                aria-label="Comfort level"
                data-selected={risk || undefined}
              >
                {RISK_IDS.map((id, index) => (
                  <button
                    key={id}
                    ref={(el) => (radioRefs.current[index] = el)}
                    type="button"
                    role="radio"
                    aria-checked={risk === id}
                    aria-describedby={`plan-comfort-note-${id}`}
                    tabIndex={(risk ? risk === id : index === 0) ? 0 : -1}
                    className="pc-comfort-tile"
                    onClick={() => setRisk(id)}
                    onKeyDown={(e) => handleRadioKeyDown(e, index)}
                  >
                    <span className="pc-comfort-name">{RISK_PROFILES[id].label}</span>
                    <span className="pc-comfort-pips" aria-hidden="true">
                      {[1, 2, 3].map((pip) => (
                        <span
                          key={pip}
                          data-lit={pip <= RISK_PROFILES[id].targetSlots ? 'true' : undefined}
                        />
                      ))}
                    </span>
                    <span
                      id={`plan-comfort-note-${id}`}
                      className="pc-comfort-note"
                      aria-hidden="true"
                    >
                      {COMFORT_NOTES[id]}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className="pc-split-panel">
              {/* Task 3 -- read-only, DERIVED crew count (D-28.6: never user-set -- no control lets
                  the user pick this number, see the "never renders an advanced crew-count input"
                  test). */}
              {risk ? (
                <p className="pc-crew-line">
                  {RISK_PROFILES[risk].targetSlots} crew member
                  {RISK_PROFILES[risk].targetSlots > 1 ? 's' : ''}
                  {crewShare && (
                    <>
                      {' · '}
                      <span className="pc-proof-label">Planned</span> each handles about {crewShare}
                    </>
                  )}
                </p>
              ) : (
                <p className="pc-split-title">How your crew splits it</p>
              )}
              <CrewSplit
                segments={splitPreview}
                legend
                emptyText="Pick an amount and a comfort level to see the split."
              />
            </div>

            <p className="pc-field-help">Nothing moves until you review and confirm.</p>

            <div className="pc-plan-actions">
              {!baseConnected && (
                <button
                  type="button"
                  className="pc-button pc-button--secondary"
                  onClick={() => onConnectForBase?.()}
                >
                  {base?.action?.label || 'Connect to check Base testnet'}
                </button>
              )}

              <button type="submit" className="pc-button pc-button--primary" disabled={!canSubmit}>
                Build my plan
              </button>
            </div>
          </form>
        )}

        {phase === 'generating' && (
          <div ref={buildingRef} className="pc-plan-building" aria-busy="true">
            <StatusNotice state="info" title="Your plan is taking shape">
              <div className="pc-plan-building-copy">
                <p
                  ref={buildingMessageRef}
                  className="pc-plan-building-message"
                  key={buildingMessage}
                >
                  {buildingMessage}
                </p>
                <time
                  className="pc-plan-building-elapsed"
                  dateTime={`PT${generationElapsed}S`}
                  aria-label={`Elapsed time ${formatElapsed(generationElapsed)}`}
                >
                  {formatElapsed(generationElapsed)}
                </time>
              </div>
              {/* Fix loop 1 -- I10: a single label that TRANSITIONS in response to the caller's own
                reportPhase events (never a static simultaneous list, never a timer). Nothing
                claims progress this component cannot actually observe. */}
              <p className="pc-plan-building-progress">
                <span className="think-spin" aria-hidden="true" />
                {generationPhase === null ? 'Working on it…' : GENERATION_PHASES[generationPhase]}
              </p>
            </StatusNotice>
          </div>
        )}

        {phase === 'error' && (
          <>
            <StatusNotice state="danger" title="Could not build a plan">
              <p>{generationError}</p>
            </StatusNotice>
            <div className="pc-plan-error-actions">
              <button type="button" className="pc-button pc-button--primary" onClick={handleSubmit}>
                Build my plan
              </button>
            </div>
          </>
        )}

        {phase === 'ready' && plan && (
          <div className="pc-plan-review">
            {/* Fix loop N -- item 1 (owner report): the source badge, the optional Retry-live-check
                button, and the plan total amount were three bare inline siblings with no
                separating container -- concatenating as "Live AI + live market checks100 USDC"
                with zero CSS gap between them. A scoped flex row (not a locked contract selector),
                consistent spacing regardless of which of the three children are present. */}
            <div className="pc-plan-summary-header">
              <span className="pc-source-badge">{sourceBadgeCopy(plan.sourceState)}</span>
              {plan.sourceState !== 'live-ai' && (
                <button
                  type="button"
                  className="pc-button pc-button--secondary"
                  onClick={handleRetryLive}
                >
                  Retry live check
                </button>
              )}

              <PlannedAmount amount={plan.amount} freshness={sourceFreshness(plan.sourceState)} />
            </div>

            {planInvalidated && (
              <StatusNotice state="warning" title="Base testnet was just set up">
                <p>
                  This reviewed plan was built before Base testnet was ready and no longer reflects
                  it.
                </p>
                <button
                  type="button"
                  className="pc-button pc-button--primary"
                  onClick={handleRebuildPlan}
                >
                  Rebuild plan
                </button>
              </StatusNotice>
            )}

            {!planInvalidated && !canAccept && executionCheck && (
              <StatusNotice state="danger" title="This plan can't proceed yet">
                <p>{executionCheck.message}</p>
              </StatusNotice>
            )}

            {/* Fix loop N -- items 6/8 (owner report): network, expiry, and yield are PLAN-level
                facts -- every agent from one generation call shares the same expiry
                (expandAgentSlots applies a single `expiry` to every agent it creates), and every
                Stellar deposit worker shares the same network/venue. Shown once here instead of
                once per worker row, which is what "Stellar testnet / Cap / Expires / Yield
                unavailable" repeating verbatim 3x actually was. Item 8's degraded-yield state gets
                its own subtle inline (icon + muted colour) treatment, also shown once. */}
            {planExpiry && (
              <div className="pc-plan-facts">
                {depositAgents.length > 0 && <NetworkBadge networkId="stellar-testnet" />}
                <p>
                  Expires {planExpiry.relative}
                  {planExpiry.absolute && (
                    <span className="pc-field-help"> ({planExpiry.absolute})</span>
                  )}
                </p>
              </div>
            )}

            {depositAgents.length > 0 && stellarYield.state !== 'live' && (
              <p className="pc-plan-yield-note">APY Unavailable</p>
            )}

            {depositPreview && (
              <section className="pc-deposit-preview" aria-labelledby="deposit-preview-heading">
                <h3 id="deposit-preview-heading">Deposit preview</h3>
                <dl className="pc-fact-rows">
                  <div className="pc-fact-row">
                    <dt>Net APY</dt>
                    <dd>
                      {depositPreview.netApy?.state === 'known'
                        ? `${depositPreview.netApy.display || depositPreview.netApy.value || 'Unavailable'}${depositPreview.netApy.isEstimated ? ' · Indicative' : ''}`
                        : 'Unavailable'}
                    </dd>
                  </div>
                  <div className="pc-fact-row">
                    <dt>Vault fee</dt>
                    <dd>
                      {depositPreview.vaultFeeDisplay ||
                        (Number.isFinite(depositPreview.vaultFeeBps)
                          ? `${depositPreview.vaultFeeBps} bps`
                          : 'Unavailable')}
                    </dd>
                  </div>
                  <div className="pc-fact-row">
                    <dt>Estimated shares</dt>
                    <dd>
                      {depositPreview.estimatedShares?.state === 'known'
                        ? depositPreview.estimatedSharesDisplay || 'Available'
                        : depositPreview.estimatedSharesDisplay || 'Unavailable'}
                    </dd>
                  </div>
                  <div className="pc-fact-row">
                    <dt>Network fee</dt>
                    <dd>
                      {depositPreview.networkFee === 'sponsored-by-relay'
                        ? 'Sponsored by relay'
                        : 'Unavailable'}
                    </dd>
                  </div>
                  <div className="pc-fact-row">
                    <dt>External slippage</dt>
                    <dd>
                      {depositPreview.externalSlippageNote === 'not-included'
                        ? 'Not included'
                        : 'Unavailable'}
                    </dd>
                  </div>
                </dl>
              </section>
            )}

            {/* 2026-09-28 redesign: the reviewed split drawn once above the rows. Each row below
                carries the same `data-seg` as its segment, so hovering a row lights its segment
                (CSS :has), and the row's share tag is the segment's legend. */}
            <CrewSplit segments={reviewSegments} />

            <ul className="pc-allocation-list">
              {plan.agents.map((planAgent, i) => {
                const isBridge = planAgent.kind === 'bridge'
                const persona = personaForOrdinal(i)
                const segment = reviewSegments[i]
                const plannedIdentity = toAgentIdentityView({
                  phase: 'planned',
                  allocationId: planAgent.allocationId,
                  runId: plan.runId,
                  source: 'reviewed-plan',
                })
                return (
                  <li
                    key={planAgent.allocationId}
                    className="pc-allocation-row"
                    data-agent-kind={planAgent.kind}
                    data-allocation-id={planAgent.allocationId}
                    data-seg={i}
                    data-tone={segment?.tone}
                  >
                    {/* Status chip riding the avatar's lower-right corner (see strategy.css): the
                        avatar is the one visible face, the chip carries identity color + state. */}
                    <AgentMark identity={plannedIdentity} state="planned" size={20} label="agent" />
                    <img
                      className="pc-plan-agent-avatar pc-crew-avatar"
                      src={persona.avatar}
                      alt=""
                      aria-hidden="true"
                      width="44"
                      height="44"
                    />
                    <div className="pc-allocation-body">
                      <div className="pc-allocation-head">
                        <p className="pc-worker-name">{persona.name}</p>
                        <span className="pc-allocation-share">
                          {formatShare(reviewShares[i] ?? 0)}
                          <span className="pc-visually-hidden"> of this plan</span>
                        </span>
                      </div>
                      {isBridge && <NetworkRoute context={BRIDGE_NETWORK_CONTEXT} />}
                      <PlannedAmount
                        className="pc-allocation-amount"
                        amount={planAgent.allocation}
                        display={allocationDisplay?.[planAgent.allocationId]}
                      />
                      <p className="pc-plan-cap" data-amount-state="planned">
                        <span className="pc-proof-label">Planned</span>
                        <span>
                          Cap{' '}
                          {capDisplay?.[planAgent.allocationId]
                            ? `${capDisplay[planAgent.allocationId]} ${tokenSymbol(planAgent.cap.token)}`
                            : formatCanonicalAmount(planAgent.cap)}
                        </span>
                      </p>
                      {isBridge && (
                        <ul>
                          {planAgent.children.map((child) => (
                            <li key={child.allocationId} data-amount-state="planned">
                              <span className="pc-proof-label">Planned</span>{' '}
                              <span>
                                {child.proxyTarget || child.destination}:{' '}
                                {formatCanonicalAmount(child.allocation)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                      {/* Item 5 (owner report): the disclosure's own accessible name now matches
                          the crew name shown right above it, not the internal "Worker N, ..."
                          label -- a screen-reader user hears the same identity a sighted user
                          sees. Scoped to this component's own local JSX only; the shared
                          upstream `agent.name` field is untouched, so StartStage/StrategyReceipt's own
                          displays are unaffected. */}
                      <TechnicalDetails summary={`${persona.name} instructions`}>
                        <textarea
                          className="pc-plan-textarea"
                          rows={4}
                          aria-label={`${persona.name} instructions`}
                          value={instructions[planAgent.allocationId] ?? ''}
                          onChange={(e) =>
                            setInstructions((prev) => ({
                              ...prev,
                              [planAgent.allocationId]: e.target.value,
                            }))
                          }
                        />
                      </TechnicalDetails>
                    </div>
                  </li>
                )
              })}
            </ul>

            <div
              className={`pc-plan-final-actions${canAccept ? '' : ' pc-plan-final-actions--single'}`}
            >
              {canAccept && (
                <button
                  type="button"
                  className="pc-button pc-button--primary pc-accept-plan-button"
                  onClick={handleAccept}
                >
                  Accept plan
                </button>
              )}
              <details ref={revisionMenuRef} className="pc-plan-change-menu">
                <summary className="pc-button pc-button--primary">Change mind?</summary>
                <div className="pc-plan-change-options">
                  <button
                    type="button"
                    className="pc-button pc-button--secondary"
                    onClick={() => requestRevision('change')}
                  >
                    Change amount
                  </button>
                  <button
                    type="button"
                    className="pc-button pc-button--secondary pc-plan-reset-button"
                    onClick={() => requestRevision('reset')}
                  >
                    Reset plan
                  </button>
                </div>
              </details>
            </div>
          </div>
        )}
      </div>

      <aside className="pc-strategy-aside" aria-label="The plan so far">
        {/* Task 4 (Pocket Crew design alignment) -- the aside's FIRST block: a live summary of
            the plan being built, so the aside always shows something truthful even before a
            plan has been generated. The Stellar truth card and Base bridge disclosure below are
            unchanged content, just no longer the first thing rendered. */}
        <div className="pc-plan-so-far">
          <h2 className="pc-aside-title">The plan so far</h2>
          <ul className="pc-fact-rows">
            {(!plan || depositAgents.length > 0) && (
              <li className="pc-fact-row">
                <span className="pc-fact-dot pc-fact-dot--harvest" aria-hidden="true" />
                <span>Planned for Autofarm Vault → Blend Capital v2</span>
                <span className="pc-fact-value">
                  <PlannedAmount amount={plannedAmount} />
                </span>
              </li>
            )}
            {bridgeAgent && (
              <li className="pc-fact-row">
                <span className="pc-fact-dot" aria-hidden="true" />
                <span>Planned for Base Sepolia</span>
                <span className="pc-fact-value">
                  <PlannedAmount amount={bridgeAgent.allocation} />
                </span>
              </li>
            )}
            {risk && (
              <li className="pc-fact-row">
                <span className="pc-fact-dot" aria-hidden="true" />
                <span>Crew members</span>
                <span className="pc-fact-value">{RISK_PROFILES[risk].targetSlots}</span>
              </li>
            )}
            {/* Fix loop 1 -- minor (review finding): `estimate30d` above is already `null` exactly
                when this row shouldn't render (same source-backed adapter guard, computed once) --
                repeating the APY/amount condition here would be a second copy that could silently
                drift out of sync with the one that actually gates the value. */}
            {estimate30d && (
              <li className="pc-fact-row">
                <span className="pc-fact-dot" aria-hidden="true" />
                <span>Estimated in 30 days</span>
                <span className="pc-fact-value" data-amount-state="planned">
                  <span className="pc-proof-label">Planned</span> +{estimate30d}
                </span>
              </li>
            )}
            <li className="pc-fact-row">
              <span className="pc-fact-dot" aria-hidden="true" />
              <span>Network fee</span>
              <span className="pc-fact-value">Sponsored by fee-bump relay</span>
            </li>
          </ul>
          {plan && (
            <p className="pc-plan-isolation">
              {plan.agents.length === 3
                ? 'Three separate agent accounts, each with its own limit.'
                : `${plan.agents.length} separate agent account${plan.agents.length === 1 ? '' : 's'}, each with its own limit.`}
            </p>
          )}
          <p className="pc-provenance">
            <span>Stellar testnet</span>
            <RouteArrowMark px={14} />
            <span>Blend Capital v2</span>
          </p>
          <p className="pc-plan-route">Agent account → Autofarm Vault → Blend Capital v2</p>
        </div>

        <section className="pc-vault-advisor" aria-labelledby="vault-advisor-heading">
          <div className="pc-vault-advisor-head">
            <div>
              <h2 id="vault-advisor-heading" className="pc-aside-title">
                Vault Advisor Skill
              </h2>
              <p className="pc-vault-advisor-status">
                <span aria-hidden="true" />
                {customSkill ? 'Custom strategy' : 'Default strategy'}
              </p>
            </div>
            {onCustomizeSkill && (
              <button
                type="button"
                className="pc-button pc-button--secondary pc-vault-advisor-action"
                onClick={onCustomizeSkill}
              >
                Customize
              </button>
            )}
          </div>
          <p className="pc-vault-advisor-detail">
            {customSkill ? 'Active, user-defined' : 'Default eligibility and allocation rules'}
            {marketLive != null && ` · ${marketLive ? 'Live market' : 'Static context'}`}
            {vaultLive != null && ` · ${vaultLive ? 'Live vaults' : 'Cached vaults'}`}
          </p>
        </section>

        {/* Fix loop 1 -- M6 (review finding): a bridge-only plan (stellarUnits: 0) has no
            Stellar deposit leg at all -- rendering "Stellar truth" / "0 live venue" beside the
            live-venue disclosure would be a false claim. */}
        {plan && plan.truth.stellarVenueCount > 0 && (
          <div className="pc-support pc-stellar-truth">
            <div className="pc-support-content">
              <div className="pc-stellar-truth-header">
                <h2>Stellar truth</h2>
                <span className="pc-stellar-truth-status">Live on testnet</span>
              </div>
              <div className="pc-stellar-truth-facts">
                <p>{plan.truth.agentIsolationCount} isolated accounts</p>
                <p>{plan.truth.stellarVenueCount} live venue</p>
              </div>
              <div className="pc-stellar-truth-route">
                <p className="pc-stellar-truth-label">Verified yield route</p>
                <VenueTruth kind="stellar-live" venue={stellarVenue?.name} apy={stellarVenueApy} />
              </div>
            </div>
          </div>
        )}

        {plan?.truth.baseUsesProxyVaults && (
          <div className="pc-support">
            <div className="pc-support-content">
              <h2>Base Sepolia bridge</h2>
              <p>Circle CCTP v2</p>
              <p>Bridged as Circle USDC.</p>
              <VenueTruth kind="base-proxy" />
              {plan.agents
                .find((a) => a.kind === 'bridge')
                ?.children.map((child) => (
                  <p key={child.allocationId}>
                    Planned mainnet target: {child.proxyTarget} (not live)
                  </p>
                ))}
            </div>
          </div>
        )}

        {/* Fix loop 1 -- I3 (review finding): dropped `&& !plan` -- this notice already lives in
            the aside, outside the reviewed plan surface; gating it on "no plan yet" made the
            brief's setup -> invalidate -> Rebuild plan journey structurally unreachable from the
            UI (only reachable in tests, by hand-rerendering with a fabricated prop). */}
        {showBaseSetup && (
          <StatusNotice
            state="warning"
            title="Set up Base testnet"
            action={
              <button
                type="button"
                className="pc-button pc-button--primary"
                onClick={() => onSetupBase?.()}
              >
                Set up Base testnet
              </button>
            }
          >
            <p>
              {base?.mandateView?.primaryCopy ||
                'Base testnet needs a one-time setup before it can be used.'}
            </p>
          </StatusNotice>
        )}
      </aside>

      <Dialog
        open={revisionAction !== null}
        title={revisionAction === 'reset' ? 'Reset this plan?' : 'Change this amount?'}
        description={
          revisionAction === 'reset'
            ? 'This clears the reviewed plan and your amount. Building again may use another AI request.'
            : 'This returns you to the amount form. Building again may use another AI request.'
        }
        onClose={() => setRevisionAction(null)}
        initialFocusRef={revisionCancelRef}
        actions={
          <>
            <button
              ref={revisionCancelRef}
              type="button"
              className="pc-button pc-button--secondary"
              onClick={() => setRevisionAction(null)}
            >
              Keep current plan
            </button>
            <button
              type="button"
              className="pc-button pc-button--primary"
              onClick={confirmRevision}
            >
              {revisionAction === 'reset' ? 'Reset plan' : 'Change amount'}
            </button>
          </>
        }
      >
        <p>No on-chain action has happened yet.</p>
      </Dialog>
    </div>
  )
}
