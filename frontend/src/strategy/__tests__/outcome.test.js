import { describe, it, expect } from 'vitest'
import { councilOutcome, executionFacts } from '../outcome.js'

const agents = [{ id: 'w1' }, { id: 'w2' }]

describe('councilOutcome / executionFacts', () => {
  it('reports partial execution facts when one agent confirmed and one failed', () => {
    expect(executionFacts({ w1: { status: 'confirmed' }, w2: { status: 'failed' } }, agents)).toEqual(
      {
        status: 'partial',
        confirmed: ['w1'],
        failed: ['w2'],
        notExecuted: [],
      }
    )
  })
  it('reports failed execution facts when all agents failed', () => {
    expect(councilOutcome({ w1: { status: 'failed' }, w2: { status: 'failed' } }, agents)).toEqual({
      status: 'failed',
      confirmed: [],
      failed: ['w1', 'w2'],
      notExecuted: [],
    })
  })
  it('reports not_executed when nothing confirmed or failed (idle/missing)', () => {
    expect(councilOutcome({}, agents)).toEqual({
      status: 'not_executed',
      confirmed: [],
      failed: [],
      notExecuted: ['w1', 'w2'],
    })
  })
  it('never labels a confirmed deposit as success/failure decision value', () => {
    const facts = councilOutcome({ w1: { status: 'confirmed' } }, [{ id: 'w1' }])
    expect(facts.status).toBe('confirmed')
    expect(facts.status).not.toBe('success')
    expect(facts).not.toHaveProperty('value')
  })
})
