// frontend/src/strategy/monitorLoop.js
// The NEVER-STOP cycle spine (autoresearch / Karpathy). Unbounded loop:
// fetch state → gate → simulate → council → execute on keep → reflect → journal
// → sleep → repeat. Cardinal rule: a single error NEVER stops the loop — every
// cycle is wrapped so a throw becomes a journaled `crash` and the next cycle runs.
// All collaborators injected → pure orchestration, no React/network here.

/**
 * Normalize what execute() returned into an execution FACT. null/undefined,
 * empty strings, explicit failures and non-executed results are never reported
 * as success. A tx hash is only 'submitted', not proof of decision value.
 */
export function executionFromResult(result) {
  if (result == null) return { status: 'not_executed', txHash: null }
  if (typeof result === 'string') {
    return result.trim()
      ? { status: 'submitted', txHash: result }
      : { status: 'not_executed', txHash: null }
  }
  if (typeof result !== 'object' || Array.isArray(result)) {
    return { status: 'not_executed', txHash: null }
  }
  const txHash = typeof result.txHash === 'string' && result.txHash ? result.txHash : null
  if (result.status === 'not_executed') return { status: 'not_executed', txHash: null }
  const rawError = result.error
  const errorText =
    typeof rawError === 'string'
      ? rawError.trim()
      : typeof rawError?.message === 'string'
        ? rawError.message.trim()
        : ''
  const hasError = rawError != null && rawError !== false && rawError !== ''
  if (
    result.status === 'failed' ||
    result.success === false ||
    result.ok === false ||
    result.executed === false ||
    hasError
  ) {
    const error = errorText || (typeof rawError === 'string' ? rawError : null)
    return { status: 'failed', txHash, ...(error ? { error } : {}) }
  }
  if (result.status === 'confirmed' && txHash) return { status: 'confirmed', txHash }
  if (result.status === 'submitted' || txHash || result.executed === true) {
    return { status: 'submitted', txHash }
  }
  return { status: 'not_executed', txHash: null }
}

/**
 * @param {Object} deps
 * @param {() => Promise<Object>} deps.getState                                        // mdp StrategyState
 * @param {(proposed:Array, state:Object) => {allocations:Array, violations:string[]}} deps.runGates
 * @param {(state:Object, idea:Object) => {passed:boolean, blockedBy:string|null, reason:string|null}} [deps.gates]  // pure fast-fail gates — FIRST defense, no AI/network
 * @param {(allocations:Array, state:Object) => Object} deps.simulate                   // mdp.scoreReward
 * @param {(input:Object) => Promise<Object>} deps.council                              // councilVerdict (async)
 * @param {(idea:Object, allocations:Array) => Promise<string>} deps.execute            // → txHash
 * @param {(cycle:Object) => void} deps.reflect                                         // ACE reflector
 * @param {{saveCycle:(row:Object)=>void}} deps.journal
 * @param {(ctx:Object)=>void} [deps.recordDecision]                                    // ACC decision log — keep/discard only
 * @param {(ctx:Object)=>void} [deps.curate]   // ACE Curator — grow on failure / ai-conflict only
 * @param {number} [deps.heartbeatMs]
 * @param {(phase:string)=>void} [deps.onPhase]  // live pipeline progress for UI — never blocks the loop
 */
export function createMonitorLoop({
  getState,
  runGates,
  gates = () => ({ passed: true }),
  simulate,
  council,
  execute,
  reflect,
  journal,
  recordDecision = () => {},
  curate = () => {},
  heartbeatMs = 60_000,
  onPhase,
}) {
  let timer = null
  let cycle = 0
  let running = false
  let nextTickAt = null

  // Phase reporting is observability only — a throwing listener must not kill a cycle.
  const phase = (p) => {
    try {
      onPhase?.(p)
    } catch {
      /* ignore */
    }
  }

  // Decision capture is observability — a throwing recorder must not kill a cycle.
  const record = (ctx) => {
    try {
      recordDecision(ctx)
    } catch {
      /* ignore */
    }
  }

  // Curation is fire-and-forget learning — a throwing/slow curator must never kill a cycle.
  const grow = (ctx) => {
    try {
      curate(ctx)
    } catch {
      /* ignore */
    }
  }

  async function runCycle(idea) {
    cycle += 1
    try {
      phase('observe')
      const state = await getState()

      if (!idea) {
        journal.saveCycle({
          cycle,
          phase: 'observe',
          verdict: 'idle',
          turbulence: state.market.turbulence,
        })
        return
      }

      // FIRST line of defense — pure math, no AI, no network. A blocked gate
      // sleeps the loop here, before simulate/council, so no Venice credit burns.
      phase('gate')
      const gate = gates(state, idea)
      if (!gate.passed) {
        journal.saveCycle({
          cycle,
          phase: 'gate',
          verdict: 'gated',
          gate: gate.blockedBy,
          reason: gate.reason,
          turbulence: state.market.turbulence,
        })
        return
      }

      const { allocations, violations } = runGates(idea.proposed, state)
      if (!allocations || allocations.length === 0) {
        journal.saveCycle({
          cycle,
          phase: 'gate',
          verdict: 'gated',
          gate: 'action-space',
          reason: (violations || []).join('; ') || 'No vault meets the risk limit for this action.',
          turbulence: state.market.turbulence,
        })
        return
      }
      phase('simulate')
      const projectedReward = simulate(allocations, state)
      const currentReward = simulate(idea.currentAllocations || [], state)
      phase('council')
      const v = await council({
        action: { kind: idea.kind, violations, apyGain: idea.apyGain },
        currentReward,
        projectedReward,
        state,
        estGasUsdc: idea.estGasUsdc,
      })

      if (v.verdict !== 'keep') {
        record({ cycle, idea, state, verdict: v })
        journal.saveCycle({
          cycle,
          phase: 'evaluate',
          verdict: 'discard',
          score:
            projectedReward.projection?.state === 'unavailable'
              ? null
              : projectedReward.riskAdjustedScore,
          confidence: v.confidence,
          reason: v.reason,
          citedRules: v.citedRules,
          turbulence: state.market.turbulence,
        })
        return
      }

      // keep → execute. Execution facts are stored separately from the decision
      // verdict; reflect only ever reacts to a future measured decision value.
      record({ cycle, idea, state, verdict: v })
      let execution
      try {
        phase('execute')
        const rawResult = await execute(idea, allocations)
        execution = executionFromResult(rawResult)
      } catch (execErr) {
        execution = {
          status: 'failed',
          txHash: null,
          error: execErr?.message || String(execErr),
        }
        try {
          reflect({ verdict: 'keep', citedRules: v.citedRules, execution })
        } catch {
          /* reflector is best-effort; execution fact stands */
        }
        journal.saveCycle({
          cycle,
          phase: 'crash',
          verdict: 'crash',
          error: execution.error,
          execution,
          citedRules: v.citedRules,
        })
        grow({
          role: v.citedRules[0]?.split('-')[0] || 'yield',
          outcome: 'failure',
          executionStatus: 'failed',
          resolvedBy: v.resolvedBy,
          citedRules: v.citedRules,
          reason: execution.error,
          turbulence: state.market.turbulence,
        })
        return
      }
      // A failure while recording/reflecting must not rewrite what execute did.
      phase('reflect')
      try {
        reflect({ verdict: 'keep', citedRules: v.citedRules, execution })
      } catch {
        /* reflector is best-effort; execution fact stands */
      }
      journal.saveCycle({
        cycle,
        phase: 'execute',
        verdict: 'keep',
        score:
          projectedReward.projection?.state === 'unavailable'
            ? null
            : projectedReward.riskAdjustedScore,
        confidence: v.confidence,
        citedRules: v.citedRules,
        txHash: execution.txHash,
        execution,
        turbulence: state.market.turbulence,
      })
      if (v.resolvedBy === 'ai-conflict')
        grow({
          role: v.citedRules[0]?.split('-')[0] || 'yield',
          outcome:
            execution.status === 'failed'
              ? 'failure'
              : execution.status === 'not_executed'
                ? 'not_executed'
                : 'executed',
          executionStatus: execution.status,
          resolvedBy: v.resolvedBy,
          citedRules: v.citedRules,
          reason: v.reason,
          turbulence: state.market.turbulence,
        })
    } catch (err) {
      // Crash recovery — autoresearch logs the crash and moves on. The loop lives.
      journal.saveCycle({
        cycle,
        phase: 'crash',
        verdict: 'crash',
        error: err?.message || String(err),
      })
    } finally {
      phase('sleep')
    }
  }

  return {
    start() {
      if (running) return
      running = true
      nextTickAt = Date.now() + heartbeatMs
      runCycle(null)
      timer = setInterval(() => {
        nextTickAt = Date.now() + heartbeatMs
        runCycle(null)
      }, heartbeatMs)
    },
    stop() {
      running = false
      nextTickAt = null
      if (timer) {
        clearInterval(timer)
        timer = null
      }
    },
    submitIdea(idea) {
      return runCycle(idea)
    },
    getCycle() {
      return cycle
    },
    isRunning() {
      return running
    },
    getNextTickAt() {
      return nextTickAt
    },
    getHeartbeatMs() {
      return heartbeatMs
    },
  }
}
