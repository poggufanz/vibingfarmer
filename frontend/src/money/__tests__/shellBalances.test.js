import { describe, expect, it } from 'vitest'
import { buildShellBalances, formatShellAmount } from '../shellBalances.js'

const usdc = (units) => ({ token: 'USDC', units, decimals: 7 })
const crewWith = (children, totals = []) => ({ totals, personas: [{ children }] })
const valueOf = (rows, key) => rows.find((row) => row.key === key)?.value

describe('formatShellAmount', () => {
  it('groups thousands and truncates instead of rounding a balance up', () => {
    expect(formatShellAmount(usdc('12405999999'))).toBe('1,240.59')
    expect(formatShellAmount(usdc('1'))).toBe('0.00')
  })

  it.each([null, usdc('-1'), usdc('not a number'), { units: '1' }])(
    'returns null for an unusable amount: %o',
    (amount) => expect(formatShellAmount(amount)).toBeNull()
  )
})

describe('buildShellBalances', () => {
  it('leaves unread figures null, never zero', () => {
    const rows = buildShellBalances()
    expect(rows.map((row) => row.value)).toEqual([null, null])
  })

  it('shows crew-held funds only when an agent holds some', () => {
    expect(valueOf(buildShellBalances({ crew: crewWith([{}]) }), 'idle')).toBeUndefined()
    const held = buildShellBalances({
      crew: crewWith([{ idleAmount: usdc('50000000') }, { idleAmount: usdc('25000000') }]),
    })
    expect(valueOf(held, 'idle')).toBe('7.50')
  })

  it('does not add up different tokens', () => {
    const rows = buildShellBalances({
      crew: crewWith([
        { idleAmount: usdc('50000000') },
        { idleAmount: { ...usdc('1'), token: 'EURC' } },
      ]),
    })
    expect(valueOf(rows, 'idle')).toBeNull()
  })

  it('reads the wallet only from a known balance', () => {
    const known = { state: 'known', units: 34827500000n }
    expect(valueOf(buildShellBalances({ walletBalance: known }), 'wallet')).toBe('3,482.75')
    const stale = { state: 'unavailable', units: 34827500000n }
    expect(valueOf(buildShellBalances({ walletBalance: stale }), 'wallet')).toBeNull()
  })
})
