// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { LoopStatusPanel, loopRowDetail } from '../../agents.jsx'

afterEach(cleanup)

const baseProps = {
  running: false,
  cycle: 1,
  summary: { keep: 1, discard: 0, gated: 0, crash: 1, idle: 0 },
  phase: null,
  nextTickAt: null,
  heartbeatMs: 60_000,
  decisionsRows: [],
  decisionsSummary: { byAgent: {} },
}

const row = (execution, extra = {}) => ({
  cycle: 1,
  ts: 1_700_000_000_000,
  verdict: 'keep',
  score: 6,
  citedRules: ['yield-uplift'],
  execution,
  ...extra,
})

describe('Monitor loop UI execution facts', () => {
  it('does not show tx or green Execute/Reflect for a keep cycle whose execute returned null', () => {
    const notExecuted = row({ status: 'not_executed', txHash: null })
    const { container } = render(
      <LoopStatusPanel
        {...baseProps}
        rows={[notExecuted]}
        summary={{ keep: 1, discard: 0, gated: 0, crash: 0, idle: 0 }}
      />
    )
    expect(loopRowDetail(notExecuted)).toContain('not executed')
    expect(loopRowDetail(notExecuted)).not.toMatch(/tx /i)
    fireEvent.click(screen.getByRole('button', { name: /Decision log/i }))
    expect(screen.getByText(/not executed/i)).toBeTruthy()
    const execute = container.querySelector('.vf-flowchart-node.execute')
    const reflect = container.querySelector('.vf-flowchart-node.reflect')
    expect(execute.classList.contains('highlighted-ok')).toBe(false)
    expect(reflect.classList.contains('highlighted-ok')).toBe(false)
    expect(execute.classList.contains('highlighted-warn')).toBe(true)
    expect(reflect.classList.contains('highlighted-warn')).toBe(true)
  })

  it('does not green or show tx as success for a failed execution', () => {
    const failed = row({ status: 'failed', txHash: null, error: 'reverted' })
    const { container } = render(
      <LoopStatusPanel
        {...baseProps}
        rows={[failed]}
        summary={{ keep: 1, discard: 0, gated: 0, crash: 0, idle: 0 }}
      />
    )
    expect(loopRowDetail(failed)).toContain('execution failed: reverted')
    expect(loopRowDetail(failed)).not.toMatch(/tx /i)
    fireEvent.click(screen.getByRole('button', { name: /Decision log/i }))
    expect(screen.getByText(/execution failed: reverted/i)).toBeTruthy()
    const execute = container.querySelector('.vf-flowchart-node.execute')
    const reflect = container.querySelector('.vf-flowchart-node.reflect')
    expect(execute.classList.contains('highlighted-ok')).toBe(false)
    expect(reflect.classList.contains('highlighted-ok')).toBe(false)
    expect(execute.classList.contains('highlighted-danger')).toBe(true)
  })

  it('keeps tx detail and green state only for actually submitted/confirmed executions', () => {
    const submitted = row({ status: 'submitted', txHash: '0xabcdef123456' })
    expect(loopRowDetail(submitted)).toBe('Score 6, yield-uplift, submitted, tx 0xabcdef12…')
    const { container, rerender } = render(
      <LoopStatusPanel
        {...baseProps}
        rows={[submitted]}
        summary={{ keep: 1, discard: 0, gated: 0, crash: 0, idle: 0 }}
      />
    )
    expect(
      container.querySelector('.vf-flowchart-node.execute').classList.contains('highlighted-ok')
    ).toBe(true)
    expect(
      container.querySelector('.vf-flowchart-node.reflect').classList.contains('highlighted-ok')
    ).toBe(true)

    const confirmed = row({ status: 'confirmed', txHash: '0xabcdef123456' })
    rerender(
      <LoopStatusPanel
        {...baseProps}
        rows={[confirmed]}
        summary={{ keep: 1, discard: 0, gated: 0, crash: 0, idle: 0 }}
      />
    )
    expect(loopRowDetail(confirmed)).toBe('Score 6, yield-uplift, confirmed, tx 0xabcdef12…')
  })

  it('treats legacy keep rows without execution facts and no tx as not executed', () => {
    const legacy = { cycle: 2, ts: 1, verdict: 'keep', score: 5, citedRules: [] }
    expect(loopRowDetail(legacy)).toBe('Score 5, --, not executed')
  })
})
