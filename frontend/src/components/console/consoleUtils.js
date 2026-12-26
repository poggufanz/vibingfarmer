// Shared display helpers for console zones. Pure — time is always a parameter.

export function agoText(ts, nowMs) {
  if (!ts) return '-'
  const s = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min ago`
  return `${Math.floor(m / 60)} hr ago`
}
