// Base units stay exact across the UI, RPC verifier and execution engine.
const min = (...values) => values.reduce((a, b) => (a < b ? a : b))
function units(raw) {
  if (
    !['bigint', 'string'].includes(typeof raw) ||
    !/^\d{1,39}$/.test(String(raw)) ||
    BigInt(raw) >= 1n << 127n
  )
    throw new Error('Invalid base units')
  return BigInt(raw)
}
export function projectUnits(ceiling, bps) {
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10000) throw new Error('Invalid basis points')
  return (units(ceiling) * BigInt(bps)) / 10000n
}
export function liveLimits(playbook, ceiling, initial = ceiling, periodCap = ceiling) {
  const { limits, ladder } = playbook
  if (!Array.isArray(ladder) || ladder.length < 1 || ladder.length > 4)
    throw new Error('Invalid ladder')
  for (const [i, s] of ladder.entries()) {
    const prev = ladder[i - 1]
    if (
      !Number.isSafeInteger(s.minRuns) ||
      s.minRuns > 0xffffffff ||
      !Number.isSafeInteger(s.minAgeSeconds) ||
      !projectUnits('10000', s.capBps) ||
      (i === 0
        ? s.minRuns !== 0 || s.minAgeSeconds !== 0
        : s.capBps <= prev.capBps ||
          s.minRuns <= prev.minRuns ||
          s.minAgeSeconds <= prev.minAgeSeconds)
    )
      throw new Error('Ladder is incompatible with testnet')
  }
  const max = projectUnits(ceiling, limits.maxTrancheBps),
    levelZero = projectUnits(ceiling, ladder[0].capBps)
  const effective = min(max, units(initial)),
    minimumLimit = min(effective, levelZero, units(periodCap))
  if (!minimumLimit) throw new Error('Budget too small')
  return { max, levelZero, effective, minimumLimit }
}
export function checkMinimum(value, bounds) {
  const amount = units(value)
  if (!amount || amount > bounds.minimumLimit)
    throw new Error('Minimum tranche outside allowed range')
  return amount
}
export function liveAmount(grant, bps, authority, harness) {
  const amount = min(
    projectUnits(grant.mandate_ceiling_units, bps),
    units(authority.remaining_in_level),
    units(authority.remaining_in_mandate),
    units(grant.initial_per_execution_max_units),
    units(harness.max_tranche)
  )
  return amount < units(harness.min_tranche) ? 0n : amount
}
