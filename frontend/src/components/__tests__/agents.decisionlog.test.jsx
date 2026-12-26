// @vitest-environment jsdom
// DecisionLogPanel pagination — rendered against the real agents.jsx export.
// agents.jsx lazy-loads PixiSwarmGraph and pixi.js is lazy-imported only inside its
// mount effect (see graph/PixiSwarmGraph.jsx); DecisionLogPanel never renders that
// component, so no pixi.js mock is needed here.
import { describe, it, expect, afterEach } from 'vitest'
import { readFile } from 'node:fs/promises'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

import { DecisionLogPanel } from '../../agents.jsx'

afterEach(cleanup)

const makeRow = (i) => ({
  id: `c${i}-${i}000`,
  ts: 1_000_000_000_000 + i * 1000,
  cycle: i,
  finalDecision: i % 3 === 0 ? 'discard' : 'keep',
  majoritySignal: 'DEPOSIT',
  majorityCount: 2,
  avgConfidence: 0.8,
  resolvedBy: 'majority',
  verdicts: [],
})

describe('DecisionLogPanel', () => {
  it('shows every decision row and toggles its details', () => {
    const rows = Array.from({ length: 7 }, (_, i) => makeRow(i + 1))
    const { container } = render(<DecisionLogPanel rows={rows} summary={{ byAgent: {} }} />)
    expect(container.querySelectorAll('.decision-row')).toHaveLength(7)

    const first = container.querySelector('.decision-row-head')
    fireEvent.click(first)
    expect(first.closest('.decision-row').classList.contains('open')).toBe(true)
    expect(container.querySelector('.decision-verdicts')).toBeTruthy()

    fireEvent.click(first)
    expect(first.closest('.decision-row').classList.contains('open')).toBe(false)
    expect(container.querySelector('.decision-verdicts')).toBeNull()
  })
  it('renders a short decision log without pagination controls', () => {
    const rows = Array.from({ length: 3 }, (_, i) => makeRow(i + 1))
    const { container } = render(<DecisionLogPanel rows={rows} summary={null} />)
    expect(container.querySelectorAll('.decision-row')).toHaveLength(3)
    expect(screen.queryByRole('button', { name: /next page/i })).toBeNull()
  })
})

describe('agents.jsx Pixi loading boundary', () => {
  it('does not statically import the Pixi graph into the eager module graph', async () => {
    const src = await readFile('src/agents.jsx', 'utf8')
    expect(src).not.toMatch(/^import\s*\{[^}]*\bPixiSwarmGraph\b[^}]*\}\s*from/m)
    expect(src).toMatch(/lazy\(\s*\(\)\s*=>\s*import\(['"]\.\/graph\/PixiSwarmGraph\.jsx['"]\)/)
  })
})
