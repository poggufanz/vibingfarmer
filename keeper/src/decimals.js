// Decimal-scale parsing shared by the keeper reader and snapshot body builder.
// Only explicit digit strings or safe integers in 0..18 are valid; never rely
// on Number(null/''/false) coercion.
export const DEFAULT_ASSET_DECIMALS = 7

export function parseDecimalScale(raw) {
  let value
  if (typeof raw === 'string') {
    if (!/^\d+$/.test(raw)) return null
    value = Number(raw)
  } else if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return null
    value = raw
  } else {
    return null
  }
  return Number.isSafeInteger(value) && value >= 0 && value <= 18 ? value : null
}

export function configuredDecimals(raw, fallback = DEFAULT_ASSET_DECIMALS) {
  const parsed = parseDecimalScale(raw)
  return parsed === null ? fallback : parsed
}
