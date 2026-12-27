// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import UnlockScreen from '../UnlockScreen.jsx'

afterEach(cleanup)

describe('UnlockScreen', () => {
  it('does not submit on Enter when the password is empty', () => {
    const onUnlock = vi.fn()
    render(<UnlockScreen publicKey="GABC" onUnlock={onUnlock} />)
    fireEvent.keyDown(screen.getByLabelText(/password/i), { key: 'Enter' })
    expect(onUnlock).not.toHaveBeenCalled()
  })

  it('does not submit on Enter while busy', () => {
    const onUnlock = vi.fn()
    render(<UnlockScreen publicKey="GABC" onUnlock={onUnlock} busy />)
    const input = screen.getByLabelText(/password/i)
    fireEvent.change(input, { target: { value: 'secret' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onUnlock).not.toHaveBeenCalled()
  })

  it('submits on Enter with a password when not busy', () => {
    const onUnlock = vi.fn()
    render(<UnlockScreen publicKey="GABC" onUnlock={onUnlock} />)
    const input = screen.getByLabelText(/password/i)
    fireEvent.change(input, { target: { value: 'secret' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onUnlock).toHaveBeenCalledOnce()
    expect(onUnlock).toHaveBeenCalledWith('secret')
  })
})
