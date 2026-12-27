// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import GrantFallbackFee from '../GrantFallbackFee.jsx'

afterEach(cleanup)

const props = {
  owner: 'GOWNER',
  agentCount: 2,
  budgets: [{ token: 'CTOKEN', units: '1000000000' }],
  durationSeconds: 86400,
}

describe('GrantFallbackFee', () => {
  it('renders the simulated fallback fee, never touching submission logic', async () => {
    const estimate = vi.fn(async () => ({ feeStroops: 12345n, feeXlm: '~0.0012345 XLM' }))
    render(<GrantFallbackFee {...props} estimate={estimate} />)
    expect(screen.getByText(/estimating fallback network fee/i)).toBeTruthy()
    await waitFor(() => expect(screen.getByText(/you pay the network fee yourself/i)).toBeTruthy())
    expect(screen.getByText(/~0\.0012345 XLM/i)).toBeTruthy()
    expect(screen.getByText(/simulated estimate, not a quote/i)).toBeTruthy()
    expect(estimate).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'GOWNER', agentCount: 2, durationSeconds: 86400 })
    )
  })

  it('serializes BigInt budgets safely instead of crashing the protect stage', async () => {
    const estimate = vi.fn(async () => ({ feeStroops: 12345n, feeXlm: '~0.0012345 XLM' }))
    render(
      <GrantFallbackFee
        {...props}
        budgets={[{ token: 'CTOKEN', units: 1000000000n }]}
        estimate={estimate}
      />
    )
    await waitFor(() =>
      expect(screen.getByText(/you pay the network fee yourself/i)).toBeTruthy()
    )
    expect(estimate).toHaveBeenCalledWith(
      expect.objectContaining({ budgets: [{ token: 'CTOKEN', units: '1000000000' }] })
    )
  })

  it('renders unavailable instead of throwing for circular budgets', async () => {
    const circular = { token: 'CTOKEN', units: '1000000000' }
    circular.self = circular
    const estimate = vi.fn(async () => ({ feeStroops: 1n, feeXlm: '~0.0000001 XLM' }))
    expect(() =>
      render(<GrantFallbackFee {...props} budgets={[circular]} estimate={estimate} />)
    ).not.toThrow()
    await waitFor(() =>
      expect(screen.getByText(/fallback network fee estimate unavailable/i)).toBeTruthy()
    )
    expect(estimate).not.toHaveBeenCalled()
  })

  it('routes an injected estimator rejection to unavailable instead of staying loading', async () => {
    render(
      <GrantFallbackFee
        {...props}
        estimate={async () => {
          throw new Error('simulation rpc down')
        }}
      />
    )
    await waitFor(() =>
      expect(screen.getByText(/fallback network fee estimate unavailable/i)).toBeTruthy()
    )
    expect(screen.queryByText(/estimating fallback network fee/i)).toBeNull()
  })

  it('a failed simulation renders unavailable, never a fabricated number', async () => {
    render(<GrantFallbackFee {...props} estimate={async () => null} />)
    await waitFor(() =>
      expect(screen.getByText(/fallback network fee estimate unavailable/i)).toBeTruthy()
    )
    expect(screen.queryByText(/XLM.*quote|pay the network fee yourself/i)).toBeNull()
  })
})
