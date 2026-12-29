// Crash-safe shadow tick execution engine.
// Every state transition is persisted to SQLite BEFORE proceeding to the next step:
//   OBSERVING -> HELD
//   OBSERVING -> VALIDATED -> SHADOW_RECORDED   (deterministic exit_all)
//   OBSERVING -> PROPOSED -> VALIDATED -> SHADOW_RECORDED
//   OBSERVING -> PROPOSED -> HELD
// On restart, incomplete runs resume from their persisted state without creating
// duplicate runs, duplicate events, or double-calling the model.
import { createHash } from 'node:crypto'
import { compilePlaybook } from '../../frontend/src/strategy/playbookCompiler.js'
import {
  DEFAULT_DAILY_OWNER_TOKEN_QUOTA,
  DEFAULT_MODEL_TIMEOUT_MS,
  buildPlannerInput,
  callPlannerWithTimeout,
  checkShadowInvariants,
  computeDecisionDigest,
  evaluateExitOnlyDecision,
  evaluatePreModelDecision,
  normalizeObservation,
  summarizeEvidence,
  validateProposalWithKernel,
} from './decision.mjs'
import { isTerminalShadowStatus } from './store.mjs'

export function deterministicRunId(subscriptionId, tickKey) {
  const hash = createHash('sha256').update(`${subscriptionId}|${tickKey}`).digest('hex')
  return `srun-${hash.slice(0, 32)}`
}

function dayUtcFromIso(iso) {
  return String(iso).slice(0, 10)
}

function parseJsonOrNull(value) {
  if (!value) return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

export function createShadowEngine({
  store,
  modelAdapter = null,
  dailyOwnerTokenQuota = DEFAULT_DAILY_OWNER_TOKEN_QUOTA,
  modelTimeoutMs = DEFAULT_MODEL_TIMEOUT_MS,
  logger = null,
  afterTransition = null,
}) {
  async function notify(status, run) {
    if (typeof afterTransition === 'function') {
      await afterTransition(status, run)
    }
  }

  async function finalizeHold({
    run,
    playbookDigest,
    evidenceSummary,
    mode,
    modelId,
    reasonCode,
    proposalJson = undefined,
    warnings = [],
    nowIso,
  }) {
    const decisionDigest = await computeDecisionDigest({
      playbookDigest,
      evidenceSummary,
      mode,
      modelId,
      action: 'hold',
      amountUnits: 0,
      reasonCode,
    })
    const kernelDecisionJson = JSON.stringify({
      action: 'hold',
      amountUnits: 0,
      reasonCode,
      warnings,
      invariantViolations: [],
    })
    const out = store.transitionRun({
      runId: run.run_id,
      status: 'HELD',
      action: 'hold',
      amountUnits: 0,
      reasonCode,
      decisionDigest,
      evidenceSummaryJson: JSON.stringify(evidenceSummary),
      proposalJson,
      kernelDecisionJson,
      nowIso,
    })
    logger?.info?.('SHADOW_RUN_HELD', {
      component: 'runner',
      mode,
      status: 'HELD',
      action: 'hold',
      reasonCode,
    })
    await notify('HELD', out.run)
    return out.run
  }

  async function advanceFromValidated({ run, nowIso }) {
    const out = store.transitionRun({
      runId: run.run_id,
      status: 'SHADOW_RECORDED',
      reasonCode: run.reason_code || 'shadow_recorded',
      nowIso,
    })
    logger?.info?.('SHADOW_RUN_RECORDED', {
      component: 'runner',
      mode: run.mode,
      status: 'SHADOW_RECORDED',
      action: out.run.action || 'hold',
      reasonCode: out.run.reason_code || 'shadow_recorded',
    })
    await notify('SHADOW_RECORDED', out.run)
    return out.run
  }

  async function advanceFromProposed({ run, playbook, observation, history, decisionAtIso, nowIso }) {
    const proposal = parseJsonOrNull(run.proposal_json)
    const evidenceSummary = parseJsonOrNull(run.evidence_summary_json) || summarizeEvidence(observation)
    if (!proposal || !proposal.action) {
      return finalizeHold({
        run,
        playbookDigest: run.playbook_digest,
        evidenceSummary,
        mode: run.mode,
        modelId: run.model_id,
        reasonCode: 'invalid_proposal',
        nowIso,
      })
    }

    const obsForCheck = observation || evidenceSummary
    const checked = validateProposalWithKernel({
      playbook,
      observation: obsForCheck,
      history,
      decisionAtIso,
      proposal,
    })
    const violations = checkShadowInvariants({
      playbook,
      observation: obsForCheck,
      history,
      decisionAtIso,
      finalAction: checked.action,
      amountUnits: checked.amountUnits,
    })
    if (violations.length > 0) {
      const reasonCode = 'invariant_violation'
      const decisionDigest = await computeDecisionDigest({
        playbookDigest: run.playbook_digest,
        evidenceSummary,
        mode: run.mode,
        modelId: run.model_id,
        action: 'hold',
        amountUnits: 0,
        reasonCode,
      })
      const out = store.transitionRun({
        runId: run.run_id,
        status: 'HELD',
        action: 'hold',
        amountUnits: 0,
        reasonCode,
        decisionDigest,
        kernelDecisionJson: JSON.stringify({
          action: 'hold',
          amountUnits: 0,
          reasonCode,
          invariantViolations: violations,
        }),
        nowIso,
      })
      await notify('HELD', out.run)
      return out.run
    }

    const reasonCode = String(checked.reason || 'hold').replaceAll('-', '_')
    if (checked.action === 'hold') {
      return finalizeHold({
        run,
        playbookDigest: run.playbook_digest,
        evidenceSummary,
        mode: run.mode,
        modelId: run.model_id,
        reasonCode,
        nowIso,
      })
    }

    const decisionDigest = await computeDecisionDigest({
      playbookDigest: run.playbook_digest,
      evidenceSummary,
      mode: run.mode,
      modelId: run.model_id,
      action: checked.action,
      amountUnits: checked.amountUnits,
      reasonCode,
    })
    const validated = store.transitionRun({
      runId: run.run_id,
      status: 'VALIDATED',
      action: checked.action,
      amountUnits: checked.amountUnits,
      reasonCode,
      decisionDigest,
      kernelDecisionJson: JSON.stringify({
        action: checked.action,
        amountUnits: checked.amountUnits,
        reasonCode,
        accepted: checked.accepted,
        rejectionReason: checked.rejectionReason ?? null,
        invariantViolations: [],
      }),
      nowIso,
    })
    await notify('VALIDATED', validated.run)
    return advanceFromValidated({ run: validated.run, nowIso })
  }

  async function executeTick({
    subscription,
    tickKey,
    tickKind = 'entry',
    rawObservation = null,
    history = undefined,
    nowMs = Date.now(),
  }) {
    const nowIso = new Date(nowMs).toISOString()
    const runId = deterministicRunId(subscription.id, tickKey)
    const mode = subscription.mode === 'with-model' ? 'with-model' : 'rules-only'
    const modelId = mode === 'rules-only' ? 'none' : modelAdapter?.id || 'host-planner-unavailable'
    const observation = normalizeObservation(rawObservation, nowMs)
    const evidenceSummary = summarizeEvidence(observation)

    const started = store.startOrGetRun({
      runId,
      subscriptionId: subscription.id,
      owner: subscription.owner,
      playbookDigest: subscription.playbook_digest,
      mode,
      tickKey,
      tickKind,
      modelId,
      evidenceSummaryJson: JSON.stringify(evidenceSummary),
      arenaRefId: subscription.arena_ref_id ?? null,
      nowIso,
    })
    let run = started.run
    const effectiveTickKind = run.tick_kind || tickKind
    if (started.created) {
      await notify('OBSERVING', run)
    }
    if (isTerminalShadowStatus(run.status)) {
      return { run, resumed: false, duplicate: !started.created }
    }

    const compiled = await compilePlaybook(subscription.playbook)
    if (!compiled.ok || compiled.digest !== subscription.playbook_digest) {
      const held = await finalizeHold({
        run,
        playbookDigest: subscription.playbook_digest,
        evidenceSummary,
        mode,
        modelId,
        reasonCode: 'invalid_playbook',
        nowIso,
      })
      return { run: held, resumed: !started.created, duplicate: false }
    }
    const playbook = compiled.playbook
    const effectiveHistory =
      history !== undefined
        ? history
        : typeof store.deriveShadowHistory === 'function'
          ? store.deriveShadowHistory({
              subscriptionId: subscription.id,
              playbook,
              createdAtIso: subscription.created_at ?? null,
              nowMs,
              paused: subscription.status === 'paused',
            })
          : {}

    if (run.status === 'VALIDATED') {
      const finished = await advanceFromValidated({ run, nowIso })
      return { run: finished, resumed: true, duplicate: false }
    }

    if (run.status === 'PROPOSED') {
      if (effectiveTickKind === 'exit') {
        const exitOutcome = evaluateExitOnlyDecision({ playbook, observation })
        if (exitOutcome.stage === 'exit') {
          const decisionDigest = await computeDecisionDigest({
            playbookDigest: subscription.playbook_digest,
            evidenceSummary,
            mode,
            modelId,
            action: 'exit_all',
            amountUnits: 0,
            reasonCode: 'exit_rule',
          })
          const validated = store.transitionRun({
            runId: run.run_id,
            status: 'VALIDATED',
            action: 'exit_all',
            amountUnits: 0,
            reasonCode: 'exit_rule',
            decisionDigest,
            kernelDecisionJson: JSON.stringify({
              action: 'exit_all',
              amountUnits: 0,
              reasonCode: 'exit_rule',
              triggered: exitOutcome.triggered,
              warnings: exitOutcome.warnings,
              invariantViolations: [],
            }),
            nowIso,
          })
          await notify('VALIDATED', validated.run)
          const finished = await advanceFromValidated({ run: validated.run, nowIso })
          return { run: finished, resumed: true, duplicate: false }
        }
        const held = await finalizeHold({
          run,
          playbookDigest: subscription.playbook_digest,
          evidenceSummary,
          mode,
          modelId,
          reasonCode: exitOutcome.reasonCode,
          warnings: exitOutcome.warnings,
          nowIso,
        })
        return { run: held, resumed: true, duplicate: false }
      }
      const finished = await advanceFromProposed({
        run,
        playbook,
        observation,
        history: effectiveHistory,
        decisionAtIso: run.created_at,
        nowIso,
      })
      return { run: finished, resumed: true, duplicate: false }
    }

    // Status is OBSERVING: exit ticks strictly check evidence freshness + exitRules only,
    // never entry rules, never model proposals, and never owner AI quota.
    const pre =
      effectiveTickKind === 'exit'
        ? evaluateExitOnlyDecision({ playbook, observation })
        : evaluatePreModelDecision({
            playbook,
            observation,
            history: effectiveHistory,
            decisionAtIso: nowIso,
          })

    if (pre.stage === 'exit') {
      // Step (b): deterministic exitRules ALWAYS win without calling the model.
      const violations = checkShadowInvariants({
        playbook,
        observation,
        history: effectiveHistory,
        decisionAtIso: nowIso,
        finalAction: 'exit_all',
        amountUnits: 0,
      })
      if (violations.length > 0) {
        const held = await finalizeHold({
          run,
          playbookDigest: subscription.playbook_digest,
          evidenceSummary,
          mode,
          modelId,
          reasonCode: 'invariant_violation',
          nowIso,
        })
        return { run: held, resumed: !started.created, duplicate: false }
      }
      const decisionDigest = await computeDecisionDigest({
        playbookDigest: subscription.playbook_digest,
        evidenceSummary,
        mode,
        modelId,
        action: 'exit_all',
        amountUnits: 0,
        reasonCode: 'exit_rule',
      })
      const validated = store.transitionRun({
        runId: run.run_id,
        status: 'VALIDATED',
        action: 'exit_all',
        amountUnits: 0,
        reasonCode: 'exit_rule',
        decisionDigest,
        kernelDecisionJson: JSON.stringify({
          action: 'exit_all',
          amountUnits: 0,
          reasonCode: 'exit_rule',
          triggered: pre.triggered,
          warnings: pre.warnings,
          invariantViolations: [],
        }),
        nowIso,
      })
      await notify('VALIDATED', validated.run)
      const finished = await advanceFromValidated({ run: validated.run, nowIso })
      return { run: finished, resumed: !started.created, duplicate: false }
    }

    if (pre.stage === 'hold') {
      const held = await finalizeHold({
        run,
        playbookDigest: subscription.playbook_digest,
        evidenceSummary,
        mode,
        modelId,
        reasonCode: pre.reasonCode,
        warnings: pre.warnings,
        nowIso,
      })
      return { run: held, resumed: !started.created, duplicate: false }
    }

    // pre.stage === 'allow'
    if (mode === 'rules-only') {
      const violations = checkShadowInvariants({
        playbook,
        observation,
        history: effectiveHistory,
        decisionAtIso: nowIso,
        finalAction: 'act',
        amountUnits: pre.amountUnits,
      })
      if (violations.length > 0) {
        const held = await finalizeHold({
          run,
          playbookDigest: subscription.playbook_digest,
          evidenceSummary,
          mode,
          modelId,
          reasonCode: 'invariant_violation',
          nowIso,
        })
        return { run: held, resumed: !started.created, duplicate: false }
      }
      const decisionDigest = await computeDecisionDigest({
        playbookDigest: subscription.playbook_digest,
        evidenceSummary,
        mode,
        modelId,
        action: 'act',
        amountUnits: pre.amountUnits,
        reasonCode: pre.reasonCode,
      })
      const validated = store.transitionRun({
        runId: run.run_id,
        status: 'VALIDATED',
        action: 'act',
        amountUnits: pre.amountUnits,
        reasonCode: pre.reasonCode,
        decisionDigest,
        kernelDecisionJson: JSON.stringify({
          action: 'act',
          amountUnits: pre.amountUnits,
          reasonCode: pre.reasonCode,
          invariantViolations: [],
        }),
        nowIso,
      })
      await notify('VALIDATED', validated.run)
      const finished = await advanceFromValidated({ run: validated.run, nowIso })
      return { run: finished, resumed: !started.created, duplicate: false }
    }

    // Step (e): with-model mode — enforce per-owner daily host quota, never user keys.
    const dayUtc = dayUtcFromIso(nowIso)
    const quota = store.checkAndReserveQuota({
      owner: subscription.owner,
      dayUtc,
      maxTokens: dailyOwnerTokenQuota,
      reserveTokens: 0,
      nowIso,
    })
    if (!quota.allowed) {
      const held = await finalizeHold({
        run,
        playbookDigest: subscription.playbook_digest,
        evidenceSummary,
        mode,
        modelId,
        reasonCode: 'quota_exhausted',
        nowIso,
      })
      return { run: held, resumed: !started.created, duplicate: false }
    }

    const plannerView = buildPlannerInput(playbook, observation, effectiveHistory, nowIso)
    const modelOutcome = await callPlannerWithTimeout({
      modelAdapter,
      caseView: plannerView,
      timeoutMs: modelTimeoutMs,
    })
    if (!modelOutcome.ok) {
      const held = await finalizeHold({
        run,
        playbookDigest: subscription.playbook_digest,
        evidenceSummary,
        mode,
        modelId,
        reasonCode: modelOutcome.reasonCode,
        nowIso,
      })
      return { run: held, resumed: !started.created, duplicate: false }
    }

    const costTokens = modelOutcome.proposal.costTokens || 0
    if (costTokens > 0) {
      store.recordOwnerQuotaTokens({
        owner: subscription.owner,
        dayUtc,
        tokens: costTokens,
        nowIso,
      })
    }

    const proposed = store.transitionRun({
      runId: run.run_id,
      status: 'PROPOSED',
      reasonCode: 'model_proposed',
      costTokens,
      proposalJson: JSON.stringify(modelOutcome.proposal),
      nowIso,
    })
    run = proposed.run
    await notify('PROPOSED', run)

    const finished = await advanceFromProposed({
      run,
      playbook,
      observation,
      history: effectiveHistory,
      decisionAtIso: nowIso,
      nowIso,
    })
    return { run: finished, resumed: !started.created, duplicate: false }
  }

  async function recoverIncompleteRuns({
    subscriptionsById = new Map(),
    getObservation = async () => null,
    getHistory = undefined,
    nowMs = Date.now(),
  } = {}) {
    const incomplete = store.listIncompleteRuns()
    const recovered = []
    for (const run of incomplete) {
      const sub = subscriptionsById.get(run.subscription_id)
      const nowIso = new Date(nowMs).toISOString()
      if (!sub) {
        if (run.status === 'VALIDATED') {
          recovered.push(await advanceFromValidated({ run, nowIso }))
        } else {
          recovered.push(
            await finalizeHold({
              run,
              playbookDigest: run.playbook_digest,
              evidenceSummary: parseJsonOrNull(run.evidence_summary_json) || summarizeEvidence(null),
              mode: run.mode,
              modelId: run.model_id,
              reasonCode: 'missing_subscription',
              nowIso,
            })
          )
        }
        continue
      }
      const rawObs = run.status === 'VALIDATED' ? null : await getObservation(sub, run)
      const history =
        run.status === 'VALIDATED' || typeof getHistory !== 'function'
          ? undefined
          : await getHistory(sub, run)
      const out = await executeTick({
        subscription: sub,
        tickKey: run.tick_key,
        tickKind: run.tick_kind,
        rawObservation: rawObs,
        history,
        nowMs,
      })
      recovered.push(out.run)
    }
    return recovered
  }

  return { executeTick, recoverIncompleteRuns }
}
