// frontend/src/strategy/reflector.js
// ACE Reflector — closes the playbook loop. A kept cycle may only update rule
// evidence from a real decision-value measurement (e.g. later share price,
// exit liquidity, comparison to a hold baseline). A transaction being accepted,
// confirmed, failed, or not executed is an EXECUTION FACT, never a decision
// value: none of those outcomes may mark a rule helpful or harmful. Until a
// validated value measurement exists, reflect records no counter changes.

/**
 * @param {{verdict:string, citedRules:string[], execution?:object}} cycle
 * @param {{increment:(ruleId:string, kind:'helpful'|'harmful')=>void}} playbook
 */
export function reflect(cycle, _playbook) {
  try {
    if (!cycle || cycle.verdict !== 'keep') return
    // Execution outcomes (success/failure/txHash/submitted) are intentionally ignored.
    // No value measurement is wired in Tahap 0/1, so rule values stay unchanged.
    return
  } catch (err) {
    console.warn('[Reflector] reflect failed:', err.message)
  }
}
