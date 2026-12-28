// Page building blocks. Two surfaces only: the page and the card. Nothing inside a card draws its
// own box; rows are separated by a line, and only controls (inputs, options, buttons) have a fill.
import { useId } from 'react'

const cx = (...names) => names.filter(Boolean).join(' ')

export function Page({ title, lede, meta, children }) {
  return (
    <div className="pc-route">
      <header className="pc-route-header">
        <div>
          <h1 className="pc-route-title">{title}</h1>
          {lede && <p className="pc-route-sub">{lede}</p>}
        </div>
        {meta && <div className="vf-network">{meta}</div>}
      </header>
      <div className="ui-stack">{children}</div>
    </div>
  )
}

// `aside` sits at the right of the title: a status, a count, or one action.
export function Card({ title, lede, aside, children, className }) {
  const headingId = useId()
  return (
    <section className={cx('ui-card', className)} aria-labelledby={title ? headingId : undefined}>
      {title && (
        <header className="ui-card-head">
          <div>
            <h2 id={headingId}>{title}</h2>
            {lede && <p>{lede}</p>}
          </div>
          {aside}
        </header>
      )}
      {children}
    </section>
  )
}

export function RowList({ label, children }) {
  return (
    <ul className="ui-rows" aria-label={label}>
      {children}
    </ul>
  )
}

function RowContent({ icon, title, detail, value }) {
  return (
    <>
      {icon && <span className="ui-row-icon">{icon}</span>}
      <span className="ui-row-text">
        <span className="ui-row-title">{title}</span>
        {detail && <span className="ui-row-detail">{detail}</span>}
      </span>
      {value != null && <span className="ui-row-value">{value}</span>}
    </>
  )
}

// With `onClick` or `href` the whole row is the target, not just its text. `action` is for a row
// that has its own button instead; a row never has both.
export function Row({ onClick, href, action, ...content }) {
  if (href) {
    return (
      <li>
        <a className="ui-row ui-row--link" href={href}>
          <RowContent {...content} />
        </a>
      </li>
    )
  }
  if (onClick) {
    return (
      <li>
        <button type="button" className="ui-row ui-row--link" onClick={onClick}>
          <RowContent {...content} />
        </button>
      </li>
    )
  }
  return (
    <li className="ui-row">
      <RowContent {...content} />
      {action}
    </li>
  )
}

// A missing value reads "Unavailable". It is never shown as 0.
export function StatGroup({ items }) {
  return (
    <dl className="ui-stats">
      {items.map(({ label, value, note }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value ?? 'Unavailable'}</dd>
          {note && <dd className="ui-note">{note}</dd>}
        </div>
      ))}
    </dl>
  )
}

// `pct` null means the total is not known, so there is no honest bar to draw.
export function Meter({ label, pct }) {
  if (pct == null || !Number.isFinite(pct)) return null
  const value = Math.min(100, Math.max(0, pct))
  return (
    <div
      className="vo-meter"
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value)}
    >
      <span style={{ width: `${value}%` }} />
    </div>
  )
}

// Normal states are quiet text with a dot. A filled badge means something needs attention.
export function Status({ tone = 'ok', children }) {
  return (
    <span className="ui-status" data-tone={tone}>
      {children}
    </span>
  )
}

export function Button({ variant = 'secondary', className, type = 'button', ...props }) {
  return (
    <button
      type={type}
      className={cx('pc-button', `pc-button--${variant}`, className)}
      {...props}
    />
  )
}

export function Field({ label, hint, error, suffix, id, ...input }) {
  const fallbackId = useId()
  const inputId = id ?? fallbackId
  const noteId = `${inputId}-note`
  const note = error || hint
  return (
    <div className="ui-field" data-invalid={error ? 'true' : undefined}>
      <label htmlFor={inputId}>{label}</label>
      <span className="ui-field-control">
        <input
          id={inputId}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={note ? noteId : undefined}
          {...input}
        />
        {suffix && <span aria-hidden="true">{suffix}</span>}
      </span>
      {note && (
        <p id={noteId} role={error ? 'alert' : undefined}>
          {note}
        </p>
      )}
    </div>
  )
}

export function EmptyState({ title, children, action }) {
  return (
    <div className="ui-empty">
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  )
}
