// Display rows for the sidebar's balance list. Everything here is derived from figures the app
// already read; a figure that is not known yields `value: null`, never a zero.
import { SOROBAN_DECIMALS } from '../stellar/config.js'

const VISIBLE_FRACTION = 2

/** "1234567890" at 7 decimals becomes "123.45". Truncates, so it never rounds a balance up. */
export function formatShellAmount(amount) {
  if (!amount || !Number.isInteger(amount.decimals) || amount.decimals < 0) return null
  let units
  try {
    units = BigInt(amount.units)
  } catch {
    return null
  }
  if (units < 0n) return null
  const digits = units.toString().padStart(amount.decimals + 1, '0')
  const split = digits.length - amount.decimals
  const whole = digits.slice(0, split).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const fraction = digits.slice(split).padEnd(VISIBLE_FRACTION, '0').slice(0, VISIBLE_FRACTION)
  return `${whole}.${fraction}`
}

function sumSameToken(amounts) {
  if (!amounts.length) return null
  const [first] = amounts
  if (amounts.some((a) => a.token !== first.token || a.decimals !== first.decimals)) return null
  try {
    const units = amounts.reduce((sum, a) => sum + BigInt(a.units), 0n)
    return { ...first, units: units.toString() }
  } catch {
    return null
  }
}

/**
 * @param {{crew?: object|null, walletBalance?: {state: string, units: bigint|string|null}|null}} input
 * @returns {Array<{key: string, icon: string, label: string, value: string|null}>}
 */
export function buildShellBalances({ crew = null, walletBalance = null } = {}) {
  const children = (crew?.personas ?? []).flatMap((persona) => persona.children ?? [])
  const working = crew?.totals?.length === 1 ? crew.totals[0] : null
  const idleAmounts = children.map((child) => child.idleAmount).filter(Boolean)
  const idle = sumSameToken(idleAmounts)
  const wallet =
    walletBalance?.state === 'known'
      ? { units: walletBalance.units, decimals: SOROBAN_DECIMALS }
      : null
  const rows = [
    { key: 'working', icon: 'vault', label: 'Working', value: formatShellAmount(working) },
    { key: 'idle', icon: 'coins', label: 'Held by crew', value: formatShellAmount(idle) },
    { key: 'wallet', icon: 'wallet', label: 'In wallet', value: formatShellAmount(wallet) },
  ]
  // No agent is holding idle funds, so the row would only say "Unavailable" about nothing.
  return idleAmounts.length ? rows : rows.filter((row) => row.key !== 'idle')
}
