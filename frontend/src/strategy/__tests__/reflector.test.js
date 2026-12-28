import { describe, it, expect, vi } from 'vitest'
import { reflect } from '../reflector.js'

function untouchablePlaybook() {
  let touched = false
  const playbook = new Proxy(
    {},
    {
      get() {
        touched = true
        throw new Error('playbook must not be touched')
      },
      ownKeys() {
        touched = true
        throw new Error('playbook must not be touched')
      },
    }
  )
  return { playbook, touched: () => touched }
}

describe('reflect (ACE counter update)', () => {
  it('never marks cited rules helpful or harmful from execution outcomes', () => {
    const inc = vi.fn()
    for (const outcome of ['success', 'failure', 'submitted', 'confirmed', 'not_executed']) {
      reflect(
        {
          verdict: 'keep',
          citedRules: ['yield-uplift', 'market-gas-positive'],
          outcome,
          txHash: '0xok',
          execution: { status: outcome },
        },
        { increment: inc }
      )
    }
    expect(inc).not.toHaveBeenCalled()
  })

  it('does not even read the injected playbook for keep/discard/empty cycles', () => {
    const { playbook, touched } = untouchablePlaybook()
    expect(() =>
      reflect({ verdict: 'keep', citedRules: ['yield-uplift'], outcome: 'success' }, playbook)
    ).not.toThrow()
    expect(() =>
      reflect({ verdict: 'discard', citedRules: ['x'], outcome: 'success' }, playbook)
    ).not.toThrow()
    expect(() =>
      reflect({ verdict: 'keep', citedRules: [], outcome: 'success' }, playbook)
    ).not.toThrow()
    expect(touched()).toBe(false)
  })

  it('handles malformed cycles without touching the playbook', () => {
    const { playbook, touched } = untouchablePlaybook()
    expect(() => reflect(null, playbook)).not.toThrow()
    expect(() => reflect(undefined, playbook)).not.toThrow()
    expect(touched()).toBe(false)
  })
})
