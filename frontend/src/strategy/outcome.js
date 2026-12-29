// Maps post-execution agent state to EXECUTION FACTS only. A confirmed deposit
// is an execution fact, never a positive (or negative) decision-value judgment.
// Rule values may only change once a real outcome measurement exists (see
// reflector.js). Pure.

/**
 * Extract per-agent execution facts.
 * @param {Object} execMap  { agentId: { status: 'idle'|'running'|'confirmed'|'failed' } }
 * @param {Array<{id:string}>} agents
 * @returns {{status:'confirmed'|'partial'|'failed'|'not_executed', confirmed:string[], failed:string[], notExecuted:string[]}}
 */
export function executionFacts(execMap, agents) {
  const list = (agents || []).map((a) => a?.id).filter(Boolean)
  const confirmed = []
  const failed = []
  const notExecuted = []
  for (const id of list) {
    const status = execMap?.[id]?.status
    if (status === 'confirmed') confirmed.push(id)
    else if (status === 'failed') failed.push(id)
    else notExecuted.push(id)
  }
  let status = 'not_executed'
  if (list.length && confirmed.length === list.length) status = 'confirmed'
  else if (confirmed.length > 0) status = 'partial'
  else if (failed.length > 0) status = 'failed'
  return { status, confirmed, failed, notExecuted }
}

/**
 * Back-compat name used by app.jsx's post-run reconciliation. Returns execution
 * facts only; never a 'success'/'failure' decision value.
 */
export function councilOutcome(execMap, agents) {
  return executionFacts(execMap, agents)
}
