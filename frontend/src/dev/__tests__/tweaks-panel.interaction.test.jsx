// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TweakRadio } from '../tweaks-panel.jsx'

afterEach(cleanup)

function Harness({ onChange }) {
  const [value, setValue] = useState('a')
  return (
    <TweakRadio
      label="Palette"
      value={value}
      options={[
        { value: 'a', label: 'One' },
        { value: 'b', label: 'Two' },
        { value: 'c', label: 'Three' },
      ]}
      onChange={(next) => {
        onChange(next)
        setValue(next)
      }}
    />
  )
}

function renderRadio() {
  const onChange = vi.fn()
  render(<Harness onChange={onChange} />)
  return onChange
}

describe('TweakRadio keyboard and click operation', () => {
  it('changes value when a segment button is clicked', () => {
    const onChange = renderRadio()
    fireEvent.click(screen.getByRole('radio', { name: 'Two' }))
    expect(onChange).toHaveBeenCalledWith('b')
  })

  it('uses roving tabindex and moves selection/focus with arrow keys', () => {
    const onChange = renderRadio()
    const one = screen.getByRole('radio', { name: 'One' })
    const two = screen.getByRole('radio', { name: 'Two' })
    const three = screen.getByRole('radio', { name: 'Three' })
    expect(one.tabIndex).toBe(0)
    expect(two.tabIndex).toBe(-1)
    expect(three.tabIndex).toBe(-1)

    one.focus()
    fireEvent.keyDown(one, { key: 'ArrowRight' })
    expect(onChange).toHaveBeenCalledWith('b')
    expect(document.activeElement).toBe(two)

    fireEvent.keyDown(two, { key: 'ArrowLeft' })
    expect(onChange).toHaveBeenLastCalledWith('a')
    expect(document.activeElement).toBe(one)

    fireEvent.keyDown(one, { key: 'End' })
    expect(onChange).toHaveBeenLastCalledWith('c')
    expect(document.activeElement).toBe(three)
  })
})
