// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import CodeBlock from '../CodeBlock.jsx'

afterEach(cleanup)

describe('CodeBlock', () => {
  it('copies its exact code and confirms with the check state', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    render(<CodeBlock code="curl -s /api/vf/prices" />)
    fireEvent.click(screen.getByRole('button', { name: /copy code/i }))

    expect(writeText).toHaveBeenCalledWith('curl -s /api/vf/prices')
    await waitFor(() => expect(screen.getByRole('button', { name: /copied/i })).toBeTruthy())
  })

  it('does not confirm when the clipboard write is rejected', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    render(<CodeBlock code="secret" />)
    fireEvent.click(screen.getByRole('button', { name: /copy code/i }))

    await Promise.resolve()
    expect(screen.queryByRole('button', { name: /copied/i })).toBeNull()
  })

  it('restarts the copied timer on repeat clicks and clears it on unmount', async () => {
    vi.useFakeTimers()
    try {
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

      const { unmount } = render(<CodeBlock code="restart" />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /copy code to clipboard/i }))
      })
      expect(screen.getByRole('button', { name: /copied to clipboard/i })).toBeTruthy()

      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /copied to clipboard/i }))
      })

      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.getByRole('button', { name: /copied to clipboard/i })).toBeTruthy()

      unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
