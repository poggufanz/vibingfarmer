import { useRef } from 'react'
import { useSlidingPill } from './useSlidingPill.js'

// Pick one of a few views. The parent owns the value.
export function Segmented({ label, options, value, onChange }) {
  const ref = useRef(null)
  useSlidingPill(ref, value, '[aria-pressed="true"]')
  return (
    <div ref={ref} className="ui-segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          disabled={option.disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
