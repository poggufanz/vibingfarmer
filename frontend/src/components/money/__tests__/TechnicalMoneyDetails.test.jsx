// frontend/src/components/money/TechnicalMoneyDetails.test.jsx
// My Money Task 13 Part B item 8. TechnicalMoneyDetails had no dedicated test file before this --
// MyMoneyRoute.test.jsx (unauthorized here) already proves the DOM-list-before-graph ORDERING
// contract at the route level; this file proves the graph disclosure itself renders REAL agent
// data (not a placeholder that merely occupies the right position in the DOM), and that an empty
// agent list never tries to render a one-node graph of nothing.
//
// pixi.js is mocked exactly like graph/PixiSwarmGraph.test.jsx: jsdom has no WebGL, so
// Application.init() rejects in a real browser-less run too (PixiSwarmGraph.jsx's own header
// comment) -- this mock just keeps the test hermetic/fast rather than changing the code path.
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const pixiState = vi.hoisted(() => ({ apps: [] }))

vi.mock('pixi.js', () => ({
  Application: class {
    constructor() {
      this.destroyed = false
      pixiState.apps.push(this)
    }
    async init() {
      throw new Error('no gl in jsdom')
    }
    destroy() {
      this.destroyed = true
    }
  },
}))

import { TechnicalMoneyDetails } from '../TechnicalMoneyDetails.jsx'

afterEach(() => {
  cleanup()
  pixiState.apps.length = 0
})

// The same address renders twice: once in the raw scope ledger, once as a graph node.
const GRAPH_NODE = '.agent-graph-fallback span'
const RAW_SCOPE_VALUE = '.pc-tech-agent .pc-technical'

function agent(address) {
  return {
    address,
    scope: { state: 'known', value: { revoked: false, expiry: 0 } },
    executionStatus: 'idle',
    problems: [],
  }
}

function openGraph() {
  const summary = screen.getByText('Agent network graph (advanced)')
  fireEvent.click(summary)
  return summary.closest('details')
}

describe('TechnicalMoneyDetails — agent network graph (My Money Task 13 Part B item 8)', () => {
  it('renders a real node for every known agent address once the graph is opened, not a fabricated/placeholder graph', async () => {
    render(<TechnicalMoneyDetails model={{}} agents={[agent('CAGENT1'), agent('CAGENT2')]} />)
    openGraph()
    // jsdom has no WebGL, so PixiSwarmGraph falls back to its static DOM render (StaticGraphFallback)
    // -- real node labels, not a canvas we can't inspect. Awaited because pixi's init rejects async.
    expect(await screen.findByText('CAGENT1', { selector: GRAPH_NODE })).toBeTruthy()
    expect(await screen.findByText('CAGENT2', { selector: GRAPH_NODE })).toBeTruthy()
    expect(screen.getByText('Your vault')).toBeTruthy()
    // The old placeholder copy must be gone -- this is a real graph now, not "planned for this space".
    expect(screen.queryByText(/planned for this space/)).toBeNull()
  })

  it('does not load pixi or mount the graph while the disclosure is closed', async () => {
    render(<TechnicalMoneyDetails model={{}} agents={[agent('CAGENT1')]} />)
    expect(document.querySelector('.agent-graph')).toBeNull()
    expect(pixiState.apps).toHaveLength(0)
    openGraph()
    expect(await screen.findByText('CAGENT1', { selector: GRAPH_NODE })).toBeTruthy()
    expect(pixiState.apps).toHaveLength(1)
  })

  it('never attempts a graph of nothing when there are no agents', () => {
    render(<TechnicalMoneyDetails model={{}} agents={[]} />)
    expect(screen.getByText('No agents yet to graph.')).toBeTruthy()
    expect(document.querySelector('.agent-graph')).toBeNull()
  })

  it('the graph disclosure never replaces the raw agent scope-fields list above it (DOM order)', async () => {
    render(<TechnicalMoneyDetails model={{}} agents={[agent('CAGENT1')]} />)
    // "Raw agent scope fields" (this component's own earlier disclosure) must still list the real
    // agent -- the graph augments, it does not substitute.
    const rawFieldsRow = screen.getByText('CAGENT1', { selector: RAW_SCOPE_VALUE })
    openGraph()
    const graphNode = await screen.findByText('CAGENT1', { selector: GRAPH_NODE })
    expect(rawFieldsRow).toBeTruthy()
    expect(graphNode).toBeTruthy()
    expect(
      rawFieldsRow.compareDocumentPosition(graphNode) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it('keeps raw evidence available while closed, opens the real graph, and unmounts it on close', async () => {
    render(<TechnicalMoneyDetails model={{ state: 'stale' }} agents={[agent('CAGENT1')]} />)
    const summary = screen.getByText('Agent network graph (advanced)')
    const details = summary.closest('details')
    expect(details.open).toBe(false)
    expect(document.querySelector('.agent-graph')).toBeNull()
    expect(screen.getByText('CAGENT1', { selector: RAW_SCOPE_VALUE })).toBeTruthy()
    fireEvent.click(summary)
    expect(details.open).toBe(true)
    expect(await screen.findByText('CAGENT1', { selector: GRAPH_NODE })).toBeTruthy()
    expect(pixiState.apps.at(-1).destroyed).toBe(true)
    fireEvent.click(summary)
    expect(details.open).toBe(false)
    await waitFor(() => expect(document.querySelector('.agent-graph')).toBeNull())
    expect(screen.getByText('CAGENT1', { selector: RAW_SCOPE_VALUE })).toBeTruthy()
  })

  it('uses the shared freshness view for stale provenance instead of a lower-case model label', () => {
    const factView = {
      fact: {
        state: 'stale',
        value: { token: 'USDC', units: '5000000000', decimals: 7 },
        source: 'soroban-rpc',
        checkedAt: '2026-07-12T00:00:00.000Z',
        confirmedLedger: '12345',
        confirmedBlock: '67890',
      },
      freshness: {
        state: 'stale',
        label: 'Stale',
        source: 'soroban-rpc',
        checkedAt: '2026-07-12T00:00:00.000Z',
        confirmedLedger: '12345',
        confirmedBlock: '67890',
      },
    }
    render(
      <TechnicalMoneyDetails
        model={{ state: 'stale', freshness: 'stale', checkedAt: 0, source: 'wrong-source' }}
        factView={factView}
        agents={[]}
      />
    )
    expect(screen.getAllByText('Stale').length).toBeGreaterThan(0)
    expect(screen.getByText('soroban-rpc')).toBeTruthy()
    expect(screen.queryByText('wrong-source')).toBeNull()
  })
})

describe('TechnicalMoneyDetails — blank-address raw agent keys', () => {
  it('renders every blank-address agent row without duplicate React key warnings', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      render(
        <TechnicalMoneyDetails
          model={{}}
          agents={[agent(''), agent(''), { ...agent(undefined), address: undefined }]}
        />
      )
      expect(document.querySelectorAll('.pc-tech-agent')).toHaveLength(3)
      const logged = errorSpy.mock.calls.flat().map(String).join(' ')
      expect(logged).not.toMatch(/same key|unique "key"/i)
    } finally {
      errorSpy.mockRestore()
    }
  })
})
