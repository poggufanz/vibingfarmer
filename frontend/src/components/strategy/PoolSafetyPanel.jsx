// frontend/src/components/strategy/PoolSafetyPanel.jsx
// Pool-safety panel on the Protect review screen: shows ACTUAL testnet pool readings from the
// read-only testnet gate, and keeps Blend mainnet reputation in a separate reference-only block
// that is never presented as this testnet pool's own audit/TVL.
//
// First paint is synchronous and zero-I/O; "Refresh live figures" performs the explicit
// read-only refresh. Every fetch failure degrades row-by-row to "Unavailable".
import { useState } from 'react'
import {
  POOL_SAFETY_LABEL,
  initialPoolSafetyView,
  loadPoolSafety,
} from '../../strategy/poolSafety.js'

/** YYYY-MM-DD UTC; null when the timestamp is not a finite number (the row omits it). */
function formatAsOf(asOf) {
  if (typeof asOf !== 'number' || !Number.isFinite(asOf)) return null
  const date = new Date(asOf)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString().slice(0, 10)
}

function SafetyRows({ rows }) {
  return (
    <dl className="pc-pool-safety-list">
      {rows.map((row) => {
        const asOf = formatAsOf(row.asOf)
        return (
          <div key={row.id} className="pc-pool-safety-row">
            <dt>{row.label}</dt>
            <dd>
              {row.value ?? 'Unavailable'}
              <span className="pc-pool-safety-source">
                {' '}
                · {row.source}
                {asOf ? ` · as of ${asOf}` : ''}
              </span>
              {row.note ? <span className="pc-pool-safety-note"> — {row.note}</span> : null}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

/**
 * Pure presentational panel. `safety` is buildPoolSafetyView's output
 * ({ poolLabel, rows, reputation: { label, rows } }).
 */
export function PoolSafetyPanel({ safety }) {
  if (!safety || !Array.isArray(safety.rows)) return null
  return (
    <section className="pc-pool-safety" aria-labelledby="pool-safety-heading">
      <h2 id="pool-safety-heading" className="pc-aside-title">
        Pool safety · {safety.poolLabel}
      </h2>
      <p className="pc-section-sub">
        Live read-only readings from the Stellar testnet pool. Anything that cannot be verified
        shows as unavailable — never a guess.
      </p>
      <SafetyRows rows={safety.rows} />
      {safety.reputation && Array.isArray(safety.reputation.rows) && (
        <section className="pc-pool-safety-reputation" aria-label={safety.reputation.label}>
          <h3 className="pc-aside-title">{safety.reputation.label}</h3>
          <p className="pc-section-sub">
            Reference only. These curated facts describe Blend mainnet, not this testnet pool.
          </p>
          <SafetyRows rows={safety.reputation.rows} />
        </section>
      )}
    </section>
  )
}

/**
 * Stateful mount: snapshot first paint, explicit read-only refresh. `loadSafety` is injectable
 * (tests never touch the network); every failure keeps the current rows.
 */
export function PoolSafetySection({
  protocol,
  poolLabel = POOL_SAFETY_LABEL,
  loadSafety = loadPoolSafety,
}) {
  const [safety, setSafety] = useState(() =>
    initialPoolSafetyView({ ...(protocol ? { protocol } : {}), poolLabel })
  )
  const [pending, setPending] = useState(false)

  const refresh = async () => {
    if (pending) return
    setPending(true)
    try {
      const next = await loadSafety({ ...(protocol ? { protocol } : {}), poolLabel })
      if (next && Array.isArray(next.rows)) setSafety(next)
    } catch {
      // Fail-soft: keep the snapshot rows already on screen.
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="pc-pool-safety-wrap">
      <PoolSafetyPanel safety={safety} />
      <button
        type="button"
        className="pc-button pc-button--secondary"
        disabled={pending}
        onClick={refresh}
      >
        {pending ? 'Refreshing…' : 'Refresh live figures'}
      </button>
    </div>
  )
}
