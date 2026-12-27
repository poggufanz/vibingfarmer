import { describe, expect, it } from 'vitest'
import { calcApyStats, generateSparkline } from '../sparkline.js'

describe('sparkline finite-value handling', () => {
  it('calcApyStats ignores null and non-finite apy rows instead of throwing', () => {
    const stats = calcApyStats([
      { apy: 1 },
      { apy: null },
      { apy: 2 },
      { apy: 'n/a' },
      { apy: Number.NaN },
      { apy: Number.POSITIVE_INFINITY },
    ])
    expect(stats).toMatchObject({
      current: '2.00',
      change1d: '1.00',
      change7d: '1.00',
      avg7d: '1.50',
      values: [1, 2],
    })
  })

  it('generateSparkline filters non-finite points and never emits NaN coordinates', () => {
    const svg = generateSparkline([1, null, 2, Number.NaN, 3, undefined])
    expect(svg).not.toMatch(/NaN/)
    expect(svg).toMatch(/polyline/)
    expect(svg).toMatch(/class="spark-line"/)
  })

  it('generateSparkline returns the empty SVG when fewer than two finite points remain', () => {
    const svg = generateSparkline([null, 1, Number.NaN])
    expect(svg).not.toMatch(/NaN/)
    expect(svg).not.toMatch(/polyline/)
  })
})
