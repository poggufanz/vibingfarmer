import { it, expect } from 'vitest'
import { DEFAULT_PLAYBOOK as p } from './playbookDefaults.js'
import { liveAmount, liveLimits, checkMinimum } from './liveLimits.js'
it('projects exact floors and retains original execution cap', () => {
  const bounds = liveLimits(p, '99999999999999999999', '42', '36')
  expect(bounds.max).toBe(9999999999999999999n)
  expect(bounds.effective).toBe(42n)
  expect(checkMinimum('36', bounds)).toBe(36n)
  for (const value of ['', '-1', '0', '37']) expect(() => checkMinimum(value, bounds)).toThrow()
  const amount = (min_tranche) =>
    liveAmount(
      { mandate_ceiling_units: '999', initial_per_execution_max_units: '50' },
      1000,
      { remaining_in_level: '60', remaining_in_mandate: '70' },
      { max_tranche: '99', min_tranche }
    )
  expect(amount('51')).toBe(0n)
  expect(amount('50')).toBe(50n)
})
it('rejects incompatible live ladders and zero projections', () => {
  expect(() => liveLimits(p, '9')).toThrow()
  for (const patch of [{ capBps: 1000 }, { minRuns: 0 }, { minAgeSeconds: 0 }])
    expect(() =>
      liveLimits({ ...p, ladder: [p.ladder[0], { ...p.ladder[1], ...patch }] }, '100')
    ).toThrow()
})
