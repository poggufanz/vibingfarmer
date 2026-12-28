// @vitest-environment jsdom
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Field, Meter, PageSkeleton, Row, RowList, Segmented, StatGroup } from '../index.js'
import { RailTip } from '../RailTip.jsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Row', () => {
  it('makes the whole row one button when it opens something', () => {
    const onClick = vi.fn()
    render(
      <RowList label="Agents">
        <Row title="Sprout" detail="Autofarm vault" value="620.40 USDC" onClick={onClick} />
      </RowList>
    )
    fireEvent.click(screen.getByText('620.40 USDC'))
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(screen.getAllByRole('button')).toHaveLength(1)
  })

  it('stays plain text when it opens nothing', () => {
    render(
      <RowList label="Agents">
        <Row title="Sprout" />
      </RowList>
    )
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('unknown values', () => {
  it('reads a missing figure as Unavailable and keeps a real zero', () => {
    render(
      <StatGroup
        items={[
          { label: 'Net APY', value: null },
          { label: 'Vault fee', value: 0 },
        ]}
      />
    )
    expect(screen.getByText('Net APY').nextElementSibling.textContent).toBe('Unavailable')
    expect(screen.getByText('Vault fee').nextElementSibling.textContent).toBe('0')
  })

  it('draws no meter without a known total, and clamps one that overshoots', () => {
    const { rerender } = render(<Meter label="Budget left" pct={null} />)
    expect(screen.queryByRole('meter')).toBeNull()
    rerender(<Meter label="Budget left" pct={140} />)
    expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('100')
  })
})

describe('Field', () => {
  it('replaces the hint with the error and ties it to the input', () => {
    const { rerender } = render(<Field label="Amount" hint="You have 10 USDC." />)
    expect(screen.getByText('You have 10 USDC.')).toBeTruthy()
    rerender(<Field label="Amount" hint="You have 10 USDC." error="Use numbers only." />)
    expect(screen.queryByText('You have 10 USDC.')).toBeNull()
    const input = screen.getByLabelText('Amount')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id)
  })
})

describe('Segmented', () => {
  const options = [
    { value: 'a', label: 'A' },
    { value: 'b', label: 'B' },
  ]

  it('reports the choice and measures the active one from the track itself', () => {
    // The track only becomes the offset parent once data-pill is set, so a measurement taken
    // before that lands somewhere else on the page.
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(80)
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function () {
      return this.parentElement.dataset.pill ? 4 : 400
    })
    const onChange = vi.fn()
    render(<Segmented label="View" options={options} value="a" onChange={onChange} />)
    const track = screen.getByRole('group', { name: 'View' })
    expect(track.dataset.pill).toBe('still')
    expect(track.style.getPropertyValue('--pill-x')).toBe('4px')
    fireEvent.click(screen.getByRole('button', { name: 'B' }))
    expect(onChange).toHaveBeenCalledWith('b')
  })

  it('slides only after the first placement', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(80)
    const { rerender } = render(
      <Segmented label="View" options={options} value="a" onChange={() => {}} />
    )
    rerender(<Segmented label="View" options={options} value="b" onChange={() => {}} />)
    expect(screen.getByRole('group', { name: 'View' }).dataset.pill).toBe('on')
  })

  it('re-measures on the very first ResizeObserver callback when width changes after mount', () => {
    let width = 220
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => width)
    let resizeCallback
    const OriginalRO = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      constructor(cb) {
        resizeCallback = cb
      }
      observe() {}
      disconnect() {}
    }
    try {
      render(<Segmented label="View" options={options} value="a" onChange={() => {}} />)
      const track = screen.getByRole('group', { name: 'View' })
      expect(track.style.getPropertyValue('--pill-w')).toBe('220px')
      width = 264
      resizeCallback()
      expect(track.style.getPropertyValue('--pill-w')).toBe('264px')
      expect(track.dataset.pill).toBe('still')
    } finally {
      globalThis.ResizeObserver = OriginalRO
    }
  })
})

describe('RailTip', () => {
  function Rail({ labelWidth }) {
    const ref = useRef(null)
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(labelWidth)
    return (
      <nav ref={ref}>
        <button type="button" data-tip="Crew" aria-label="Crew">
          <span className="sb-label">Crew</span>
        </button>
        <RailTip containerRef={ref} />
      </nav>
    )
  }

  it('names an icon-only button on focus and hides on Escape', () => {
    render(<Rail labelWidth={0} />)
    fireEvent.focusIn(screen.getByRole('button'))
    expect(document.querySelector('.vf-tip').textContent).toBe('Crew')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(document.querySelector('.vf-tip')).toBeNull()
  })

  it('stays away while the label is visible', () => {
    render(<Rail labelWidth={60} />)
    fireEvent.focusIn(screen.getByRole('button'))
    expect(document.querySelector('.vf-tip')).toBeNull()
  })
})

it('announces the one loading state', () => {
  render(<PageSkeleton label="Loading page…" />)
  expect(screen.getByRole('status').textContent).toBe('Loading page…')
})
