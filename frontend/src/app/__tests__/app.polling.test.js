import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (relative) => fs.readFileSync(path.resolve(here, relative), 'utf8')

describe('app.jsx visibility polling wiring (Stitch 14)', () => {
  const app = read('../../app.jsx')

  it('uses the shared visibility-aware polling helper for the four app read loops', () => {
    expect(app).toMatch(/from '\.\/async\/visibilityPolling\.js'/)
    expect(app).toMatch(/startVisibilityPolling\(\{[\s\S]*?intervalMs: 30_000/)
    expect(app).toMatch(/startVisibilityPolling\(\{[\s\S]*?intervalMs: 60_000/)
    expect(app).toMatch(/startVisibilityPolling\(\{[\s\S]*?intervalMs: 15 \* 60 \* 1000/)
    expect(app).toMatch(/startVisibilityPolling\(\{[\s\S]*?intervalMs: 15_000/)
    expect(app).not.toMatch(/setInterval\(\(\) => \{[\s\S]{0,120}refreshMoney\(realAddress\)/)
    expect(app).not.toMatch(/setInterval\(sync, 15000\)/)
    expect(app.match(/immediate: true/g)).toHaveLength(4)
    expect(app).toMatch(
      /intervalMs: 15_000,[\s\S]{0,80}immediate: true,[\s\S]{0,60}pauseWhenHidden: false/
    )
    expect(app).not.toMatch(/^\s*refreshMoney\(realAddress\)\s*$/m)
    expect(app).not.toMatch(/^\s*refreshMoneyGrant\(realAddress\)\s*$/m)
    expect(app).not.toMatch(/^\s*refreshMoneyLiveYield\(\)\s*$/m)
    expect(app).not.toMatch(/^\s*sync\(\) \/\/ once on connect/m)
  })

  it('leaves transaction, Withdraw, risk monitor, and strategy monitorLoop timers untouched', () => {
    for (const file of [
      '../../screens/Withdraw.jsx',
      '../../agents/backgroundAgent.worker.js',
      '../../strategy/monitorLoop.js',
    ]) {
      const source = read(file)
      expect(source).not.toMatch(/visibilityPolling|startVisibilityPolling/)
    }
  })
})
