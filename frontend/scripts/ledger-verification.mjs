/** A pinned ledger fails verification when unresolved or different from the pinned number. */
export function ledgerResolutionFailed(target, resolution) {
  if (!target || target.pinned == null) return false
  if (resolution?.ledger == null) return true
  return resolution.ledger !== target.pinned
}
