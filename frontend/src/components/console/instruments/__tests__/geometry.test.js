// frontend/src/components/console/instruments/geometry.test.js
import { describe, it, expect } from 'vitest'
import { ppsSparklineGeometry } from '../geometry.js'

describe('ppsSparklineGeometry', () => {
  it('flat mid-line baseline when empty', () => {
    const g = ppsSparklineGeometry([], { width: 260, height: 56 })
    expect(g).toEqual({ path: 'M0,28 L260,28', empty: true })
  })

  it('maps a rising series onto an ascending left-to-right path', () => {
    const g = ppsSparklineGeometry([1.0, 1.01, 1.02], { width: 200, height: 50 })
    expect(g.empty).toBe(false)
    const ys = [...g.path.matchAll(/L?([\d.]+),([\d.]+)/g)].map((m) => Number(m[2]))
    expect(ys).toHaveLength(3)
    expect(ys[0]).toBeGreaterThan(ys[1])
    expect(ys[1]).toBeGreaterThan(ys[2]) // SVG y grows downward
    expect(g.path).toMatch(/L200,\d/)
    expect(g.path.startsWith('M0,')).toBe(true)
  })

  it('flat mid-line (not empty) for a constant series', () => {
    const g = ppsSparklineGeometry([1.5, 1.5, 1.5], { width: 200, height: 50 })
    expect(g.empty).toBe(false)
    const ys = new Set([...g.path.matchAll(/,([\d.]+)/g)].map((m) => m[1]))
    expect(ys).toEqual(new Set(['25']))
  })

  it('downsamples long series to at most maxPoints vertices', () => {
    const values = Array.from({ length: 500 }, (_, i) => 1 + i / 1000)
    const g = ppsSparklineGeometry(values, { width: 260, height: 56, maxPoints: 60 })
    const vertices = (g.path.match(/L/g) || []).length + 1
    expect(vertices).toBeLessThanOrEqual(60)
  })

  it('ignores non-finite entries rather than breaking the path', () => {
    const g = ppsSparklineGeometry([1.0, NaN, 1.02], { width: 200, height: 50 })
    expect(g.empty).toBe(false)
    expect(g.path).not.toMatch(/NaN/)
  })
})
