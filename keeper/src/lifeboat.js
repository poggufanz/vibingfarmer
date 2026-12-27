// keeper/src/lifeboat.js — pure lifeboat decision. No I/O, no SDK imports, deterministic
// function of (state, config) — the decide.js pattern. Reason codes are shared VERBATIM with
// the vault contract (types.rs LifeboatEngaged.reason_code) and the frontend (REASON_LABELS).
import { POOL_UTILIZATION_LIMIT_BPS } from './poolLimits.js';

export const REASON = { UTIL_SPIKE: 1, LIQ_DROP: 2, ORACLE_DIVERGENCE: 3 };

// Minimum amount (1 USDC at 7 decimals) worth a retry transaction once the vault is already
// derisked; smaller leftover dust must not burn fees every ledger.
export const MIN_RETRY_AMOUNT = 10_000_000n;

export function defaultConfig(env = {}) {
  const num = (key, fallback) => {
    const raw = env[key];
    if (raw === undefined || raw === null) return fallback;
    if (typeof raw === 'string' && raw.trim() === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    utilEngageBps: num('LIFEBOAT_UTIL_ENGAGE_BPS', 9500),
    utilResumeBps: num('LIFEBOAT_UTIL_RESUME_BPS', POOL_UTILIZATION_LIMIT_BPS),
    liqDropEngageBps: num('LIFEBOAT_LIQ_DROP_ENGAGE_BPS', 3000),
    oracleDivEngageBps: num('LIFEBOAT_ORACLE_DIV_ENGAGE_BPS', 2500),
    oracleDivResumeBps: num('LIFEBOAT_ORACLE_DIV_RESUME_BPS', 500),
    allClearLedgers: num('LIFEBOAT_ALL_CLEAR_LEDGERS', 100),
  };
}

// A ledger counts "normal" (feeds the all-clear streak) only when every LIVE signal is under
// its RESUME threshold (hysteresis: stricter than engage, prevents flapping). A failed
// utilization read is conservatively NOT normal — it blocks the resume streak. A configured oracle
// feed that is unreadable (oracleBlind) is also NOT normal. A null oracle divergence with the
// detector OFF (POOL_ORACLE/refs unconfigured) and a null liqDrop (no previous ledger) do not
// block resume.
export function isNormal(signals, config) {
  if (signals.utilizationBps === null || signals.utilizationBps >= config.utilResumeBps) return false;
  if (signals.liqDropBps !== null && signals.liqDropBps >= config.liqDropEngageBps) return false;
  if (signals.oracleBlind === true) return false;
  if (signals.oracleDivergenceBps !== null && signals.oracleDivergenceBps >= config.oracleDivResumeBps) {
    return false;
  }
  return true;
}

// Highest severity wins: ORACLE_DIVERGENCE > LIQ_DROP > UTIL_SPIKE. null never fires.
function engageReason(state, config) {
  if (state.oracleDivergenceBps !== null && state.oracleDivergenceBps >= config.oracleDivEngageBps) {
    return REASON.ORACLE_DIVERGENCE;
  }
  if (state.liqDropBps !== null && state.liqDropBps >= config.liqDropEngageBps) {
    return REASON.LIQ_DROP;
  }
  if (state.utilizationBps !== null && state.utilizationBps >= config.utilEngageBps) {
    return REASON.UTIL_SPIKE;
  }
  return null;
}

function completeLiquidity(state) {
  return (
    state.remaining !== null &&
    state.remaining !== undefined &&
    state.freeLiquidity !== null &&
    state.freeLiquidity !== undefined &&
    state.withdrawable !== null &&
    state.withdrawable !== undefined
  );
}

function toBigIntOrNull(value) {
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

export function decideLifeboat(state, config) {
  const mandateOk = state.mandateExpiry > 0 && state.nowTs < state.mandateExpiry;
  if (!state.derisked) {
    const reason = engageReason(state, config);
    if (reason === null) return null;
    // Fail-closed: danger without a live mandate cannot act — surface it loudly instead.
    // Exactly origin/main: failed strategy/liquidity reads must not block this first rescue
    // or its alarm.
    return mandateOk ? { type: 'derisk', reason } : { type: 'alarm', reason };
  }

  if (mandateOk && state.retryReady !== false && completeLiquidity(state)) {
    const remaining = toBigIntOrNull(state.remaining);
    const free = toBigIntOrNull(state.freeLiquidity);
    const withdrawable = toBigIntOrNull(state.withdrawable);
    // Retry only while funds remain, free pool liquidity exists, the pull is worth >= 1 USDC,
    // the mandate is live, and the radar's no-progress cooldown allows it.
    if (
      remaining !== null &&
      free !== null &&
      withdrawable !== null &&
      remaining > 0n &&
      free > 0n &&
      withdrawable >= MIN_RETRY_AMOUNT
    ) {
      const validStored = Object.values(REASON).includes(state.retryReason)
        ? state.retryReason
        : null;
      // Owner decision on retry reason: reason_code is only an event label, not state the
      // vault uses. Leftover funds are normal while the pool is near 100% utilized, and
      // stopping the rescue just because a radar restart lost the memoized reason would be
      // worse. Priority: valid stored memo reason -> active danger signal (existing
      // engageReason priority) -> REASON.UTIL_SPIKE fallback. No new reason code or contract.
      const reason = validStored ?? engageReason(state, config) ?? REASON.UTIL_SPIKE;
      return { type: 'derisk', reason };
    }
  }

  // Retry not eligible: always evaluate resume using the origin/main conditions, regardless
  // of leftover strategy funds or failed/incomplete strategy readings.
  if (mandateOk && state.normalStreak >= config.allClearLedgers) return { type: 'resume' };
  return null;
}
