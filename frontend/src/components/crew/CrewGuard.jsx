// Display the vault mandate and its expiry. Radar telemetry is not a browser read.
import { useEffect, useState } from 'react'

function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds))
  const hh = String(Math.floor(s / 3600)).padStart(2, '0')
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0')
  const ss = String(s % 60).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

const GUARD_COPY = {
  unknown: {
    state: 'Unavailable',
    line: 'We couldn’t verify whether automatic protection is enabled.',
  },
  armed: {
    state: 'Armed',
    line: 'If a risk threshold is crossed, Lifeboat can move the vault’s funds to idle USDC while this permission is active.',
  },
  lapsed: {
    state: 'Disarmed',
    line: 'Automatic transfers to idle USDC are off until the permission is renewed.',
  },
  engaged: {
    state: 'Engaged',
    line: 'Lifeboat has moved the vault into protection mode. Check the vault before starting another plan.',
  },
}

export function CrewGuard({ protection = null, onRenew, pending = false, nowMs, vaultAccounts }) {
  // Number arithmetic throughout (never fed into BigInt) -- mandateExpiry is a real unix-seconds
  // integer off-chain evidence, not user input, so `* 1000` here never enters the
  // BigInt(Math.round(x*N)) overflow zone the rest of this plan has hit three times.
  const expiryMs =
    typeof protection?.mandateExpiry === 'number' &&
    Number.isInteger(protection.mandateExpiry) &&
    Number.isFinite(protection.mandateExpiry) &&
    protection.mandateExpiry > 0
      ? protection.mandateExpiry * 1000
      : null
  const [clockNowMs, setClockNowMs] = useState(() => (Number.isFinite(nowMs) ? nowMs : Date.now()))
  useEffect(() => {
    if (Number.isFinite(nowMs)) {
      setClockNowMs(nowMs)
      return undefined
    }
    const id = setInterval(() => setClockNowMs(Date.now()), 1000)
    return () => clearInterval(id)
  }, [nowMs])
  const now = Number.isFinite(nowMs) ? nowMs : clockNowMs
  const remaining = expiryMs == null ? 0 : (expiryMs - now) / 1000

  // `state` governs first: no evidence at all is a THIRD, honest phase (never ARMED, never the
  // confident "expired" safety claim); a confirmed-disarmed mandate is forced off regardless of
  // what its own (possibly stale) mandateExpiry number says. Only a real 'armed'/'engaged' state
  // falls through to the live countdown, which is what lets the ARMED phase decay to ALARM ONLY
  // client-side the instant the ticking clock crosses zero (both existing tests key off exactly
  // this: state:'armed' with a lapsed mandateExpiry must still show ALARM ONLY).
  const phase =
    protection?.state === 'armed'
      ? expiryMs == null
        ? 'unknown'
        : remaining > 0
          ? 'armed'
          : 'lapsed'
      : protection?.state === 'disarmed' || protection?.state === 'expired'
        ? 'lapsed'
        : protection?.state === 'engaged'
          ? 'engaged'
          : 'unknown'
  const copy = GUARD_COPY[phase]
  const canRenew =
    (phase === 'armed' || phase === 'lapsed') &&
    protection?.ownerIsAuthority === true &&
    typeof onRenew === 'function'
  const authority = typeof protection?.authority === 'string' ? protection.authority : null

  return (
    <section
      className="pc-crew-guard"
      data-guard-phase={phase}
      aria-labelledby="crew-guard-heading"
    >
      <div className="pc-crew-guard-head">
        <h2 id="crew-guard-heading" className="pc-crew-panel-title">
          Lifeboat
        </h2>
        <span className="pc-crew-guard-state">{copy.state}</span>
      </div>
      <div className="pc-crew-guard-instrument">
        <dl className="pc-crew-guard-readouts">
          <div>
            <dt>Time left</dt>
            <dd className="pc-crew-guard-clock">
              {phase === 'armed'
                ? formatClock(remaining)
                : phase === 'lapsed'
                  ? '00:00:00'
                  : 'Unavailable'}
            </dd>
          </div>
          {Number.isSafeInteger(vaultAccounts) ? (
            <div>
              <dt>Vault accounts</dt>
              <dd>{vaultAccounts}</dd>
            </div>
          ) : null}
          <div>
            <dt>Scope</dt>
            <dd className="pc-crew-guard-scope">Vault-wide</dd>
          </div>
        </dl>
      </div>
      <p className="pc-crew-guard-line">{copy.line}</p>
      {canRenew ? (
        <button
          type="button"
          className="pc-button pc-button--primary pc-crew-guard-renew"
          onClick={onRenew}
          disabled={pending}
        >
          Renew for 24 hours
        </button>
      ) : (
        <div className="pc-crew-guard-renew-note">
          <p>Only the vault authority can renew this permission.</p>
          {authority && (
            <details>
              <summary>Vault authority</summary>
              <span className="pc-crew-guard-authority">{authority}</span>
            </details>
          )}
        </div>
      )}
    </section>
  )
}
