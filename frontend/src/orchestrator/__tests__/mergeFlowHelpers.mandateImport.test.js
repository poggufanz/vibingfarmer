import { describe, expect, it, vi } from 'vitest'

vi.mock('../../base/deploymentFacts.js', async () => {
  const { HARDENED_BASE_DEPLOYMENT_FIXTURE } =
    await import('../../base/hardenedDeployment.fixture.js')
  return { RECORDED_BASE_DEPLOYMENT: HARDENED_BASE_DEPLOYMENT_FIXTURE }
})

vi.mock('../../wallet/mandate.js', () => ({
  get createMandate() {
    throw new Error('mandate module failed to load')
  },
}))

import { setupBaseMandate } from '../mergeFlowHelpers.js'

describe('setupBaseMandate module loading order', () => {
  it('loads mandate.js before ensureBaseOwner so an import failure never starts the passkey ceremony', async () => {
    const ensureBaseOwner = vi.fn(async () => ({ address: '0xkernel' }))
    const postMandate = vi.fn()
    const waitForMandateActivation = vi.fn()
    await expect(
      setupBaseMandate({
        connectedAddress: 'GUSER',
        deps: {
          ensureBaseOwner,
          postMandate,
          waitForMandateActivation,
          cryptoImpl: globalThis.crypto,
        },
      })
    ).rejects.toThrow(/mandate module failed to load/)
    expect(ensureBaseOwner).not.toHaveBeenCalled()
    expect(postMandate).not.toHaveBeenCalled()
    expect(waitForMandateActivation).not.toHaveBeenCalled()
  })
})
