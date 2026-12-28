// Names an icon-only button beside it, on hover and on keyboard focus. Only shows while the
// button's own label is hidden, so an expanded sidebar never repeats itself. The button keeps its
// aria-label; this is for people who can see the icon but not read it.
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'

const GAP = 10

const labelIsHidden = (target) => {
  const label = target.querySelector('.sb-label')
  return !label || label.offsetWidth === 0
}

export function RailTip({ containerRef }) {
  const [tip, setTip] = useState(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container) return undefined
    const hide = () => setTip(null)
    const show = (event) => {
      const target = event.target.closest?.('[data-tip]')
      if (!target || !container.contains(target) || !labelIsHidden(target)) return hide()
      const box = target.getBoundingClientRect()
      return setTip({
        text: target.dataset.tip,
        left: box.right + GAP,
        top: box.top + box.height / 2,
      })
    }
    const onKey = (event) => event.key === 'Escape' && hide()
    container.addEventListener('pointerover', show)
    container.addEventListener('pointerleave', hide)
    container.addEventListener('focusin', show)
    container.addEventListener('focusout', hide)
    container.addEventListener('click', hide)
    document.addEventListener('keydown', onKey)
    return () => {
      container.removeEventListener('pointerover', show)
      container.removeEventListener('pointerleave', hide)
      container.removeEventListener('focusin', show)
      container.removeEventListener('focusout', hide)
      container.removeEventListener('click', hide)
      document.removeEventListener('keydown', onKey)
    }
  }, [containerRef])

  if (!tip) return null
  return createPortal(
    <span
      key={tip.text}
      className="vf-tip"
      aria-hidden="true"
      style={{ left: tip.left, top: tip.top }}
    >
      {tip.text}
    </span>,
    document.body
  )
}
