// frontend/src/orchestrator/__tests__/orchestrator.test.js
// The legacy per-agent/legacy-router dispatch paths were removed; dispatch now only accepts the
// reviewed permissionDecision shape and fails closed on every legacy call shape.
import { describe, it, expect } from 'vitest'
import { OrchestratorAgent } from '../orchestrator.js'

const makeOrchestrator = () =>
  new OrchestratorAgent({
    user: 'GUSER',
    sessionId: 'session-legacy-removed',
    onEvent: () => {},
  })

describe('OrchestratorAgent dispatch guard', () => {
  it('rejects the removed numeric legacy dispatch overload', async () => {
    await expect(
      makeOrchestrator().dispatch({ vaults: [{ address: 'CV1', allocation: 1 }] }, 100)
    ).rejects.toThrow(/permissionDecision/)
  })

  it('rejects a legacy options object without permissionDecision', async () => {
    await expect(makeOrchestrator().dispatch({ vaults: [] }, { totalAmount: 100 })).rejects.toThrow(
      /permissionDecision/
    )
  })
})
