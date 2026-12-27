// Shared exact parser for deposit amounts entered in popup/ceremony flows. Rejects
// non-decimal garbage and converts to 7-decimal chain units without float multiplication.
import { BASE_UNIT, toBaseUnits } from '../stellar/format.js'

export function normalizeDepositAmount(amount) {
  const raw = typeof amount === 'string' ? amount.trim() : amount
  if (raw === undefined || raw === null || raw === '') {
    throw new Error('Deposit amount is required.')
  }

  const numeric = Number(raw)
  if (!Number.isFinite(numeric) || numeric <= 0) {
    throw new Error('Deposit amount must be a finite positive number.')
  }
  if (numeric < 1 / BASE_UNIT) {
    throw new Error('Deposit amount must be at least one 7-decimal base unit.')
  }

  const scaled = Math.round(numeric * BASE_UNIT)
  if (!Number.isSafeInteger(scaled)) {
    throw new Error('Deposit amount exceeds the safe 7-decimal range.')
  }
  const units = toBaseUnits(raw)
  if (units <= 0n) {
    throw new Error('Deposit amount must be at least one 7-decimal base unit.')
  }
  return units
}
