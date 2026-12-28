// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./coreFixtures.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    withCoreFixtureEnvironment: vi.fn(async () => {
      throw new Error('fixture guard rejected')
    }),
  }
})

const { CoreFixtureLoader } = await import('./CoreFixtureLoader.jsx')

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('CoreFixtureLoader', () => {
  it('surfaces a fixture-environment rejection as data-fixture-error without rendering children', async () => {
    const children = vi.fn(() => <div data-testid="unsafe-child">unsafe</div>)
    const { container } = render(
      <CoreFixtureLoader fixtureId="core-money" build={() => ({})}>
        {children}
      </CoreFixtureLoader>
    )

    await waitFor(() => {
      expect(container.querySelector('[data-fixture-error]')).toBeTruthy()
    })
    const root = container.querySelector('[data-fixture="core-money"]')
    expect(root.getAttribute('data-fixture-pending')).toBeNull()
    expect(root.querySelector('[data-fixture-error]').getAttribute('data-fixture-error')).toMatch(
      /fixture guard rejected/
    )
    expect(container.querySelector('[data-testid="unsafe-child"]')).toBeNull()
    expect(children).not.toHaveBeenCalled()
  })
})
