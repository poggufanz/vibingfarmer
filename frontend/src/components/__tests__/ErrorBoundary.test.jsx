// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ErrorBoundary, RouteLoading } from '../ErrorBoundary.jsx'

afterEach(cleanup)

function Exploding({ message = 'secret render detail' }) {
  throw new Error(message)
}

describe('ErrorBoundary', () => {
  it('shows only a short message and a reload button, never error details', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onReload = vi.fn()
    render(
      <ErrorBoundary onReload={onReload}>
        <Exploding message="wallet GABCDEF secret stack" />
      </ErrorBoundary>
    )

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toMatch(/something went wrong/i)
    expect(alert.textContent).not.toMatch(/wallet GABCDEF|secret|stack/i)

    const reload = screen.getByRole('button', { name: /reload/i })
    expect(onReload).not.toHaveBeenCalled()
    fireEvent.click(reload)
    expect(onReload).toHaveBeenCalledOnce()
    errorSpy.mockRestore()
  })

  it('recovers when the reset key changes (route change)', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let shouldThrow = true
    function Child() {
      if (shouldThrow) throw new Error('route chunk failed')
      return <div>Route recovered</div>
    }
    const { rerender } = render(
      <ErrorBoundary resetKey="/explorer">
        <Child />
      </ErrorBoundary>
    )
    expect(screen.getByRole('alert')).toBeTruthy()

    shouldThrow = false
    rerender(
      <ErrorBoundary resetKey="/ecosystem">
        <Child />
      </ErrorBoundary>
    )
    expect(screen.getByText('Route recovered')).toBeTruthy()
    errorSpy.mockRestore()
  })
})

describe('RouteLoading', () => {
  it('exposes a screen-reader-readable loading status and busy state', () => {
    const { container } = render(<RouteLoading />)
    const loading = container.querySelector('.route-loading')
    expect(loading.getAttribute('aria-busy')).toBe('true')
    expect(screen.getByRole('status').textContent).toMatch(/loading/i)
  })
})
