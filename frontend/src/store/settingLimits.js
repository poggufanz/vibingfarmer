// Use the same bounds for saved preferences and the controls that edit them.
export const AGENT_LIMITS = {
  harvestMinUsdc: { min: 0 },
  positionInterval: { min: 1 },
  apyInterval: { min: 1 },
  riskInterval: { min: 1 },
  rewardInterval: { min: 1 },
  apyDropPct: { min: 0, max: 100 },
  rebalanceThresholdPct: { min: 0 },
  maxDrawdownPct: { min: 0, max: 100 },
}

export const MONITOR_LIMITS = {
  apyDriftThreshold: { min: 1, max: 20 },
  varBreachThreshold: { min: 5, max: 50 },
}

export function boundedNumber(value, { min, max = Infinity }, fallback) {
  if (typeof value === 'string' && value.trim() !== '') value = Number(value)
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}
