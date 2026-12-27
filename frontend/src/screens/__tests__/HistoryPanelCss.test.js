import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('HistoryPanel day-field lamp contract', () => {
  it('applies the day-field outline and inset ring to the partial notice lamp too', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/screens/HistoryPanel.css'), 'utf8')
    expect(css).toMatch(
      /:root\[data-theme='day-field'\][^{]*\.history-partial::before[^{]*\{[^}]*outline-color[^}]*box-shadow/s
    )
  })
})
