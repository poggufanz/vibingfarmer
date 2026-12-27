// keeper/src/radar.js — the lifeboat radar loop. All I/O arrives via ctx.deps (read/submit/
// latestLedger/log) so every branch is unit-testable and Task 10's smoke can drive the loop
// in-process against testnet. Cadence design: one evaluation per LEDGER (not per poll) — the
// first publicly observable signal on Stellar is the ledger close itself, so anything faster
// than one tick per ledger is wasted RPC.
import { decideLifeboat, isNormal } from './lifeboat.js';

// Ledgers to wait after a retry submission that made no progress (e.g. an old vault whose
// second `emergency_derisk` call returns Ok(0) without touching strategies). One radar tick is
// one ledger, so this prevents a no-op transaction from being submitted every ~6s.
export const RETRY_NO_PROGRESS_COOLDOWN_LEDGERS = 100;

// While a configured oracle feed is unreadable, log once when blindness starts, then once every
// N ledgers (one tick == one ledger), and once on recovery — never every ledger.
export const ORACLE_BLIND_LOG_INTERVAL_LEDGERS = 100;

/** Pool price vs the median of reference prices, in bps. null when either side is missing —
 * no divergence signal (radar.js separately distinguishes a configured-but-blind feed from an
 * intentionally off detector, never a trigger). */
export function divergenceBps(poolPrice, refPrices) {
  if (poolPrice === null || poolPrice === undefined) return null;
  const refs = (refPrices ?? []).filter((p) => Number.isFinite(p) && p > 0);
  if (refs.length === 0) return null;
  const sorted = [...refs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  return Math.round((Math.abs(poolPrice - median) / median) * 10_000);
}

function oracleFeedStatus(ctx, chain) {
  const env = ctx.env ?? {};
  const refsConfigured = Boolean(env.LIFEBOAT_REF_PRICE || env.LIFEBOAT_REF_URLS);
  const oracleConfigured = Boolean(env.POOL_ORACLE);
  // Either side unconfigured keeps the oracle detector OFF (not blind), as before.
  if (!refsConfigured || !oracleConfigured) return { blind: false, reason: null };
  const refs = Array.isArray(ctx.refPrices)
    ? ctx.refPrices.filter((p) => Number.isFinite(p) && p > 0)
    : [];
  if (ctx.refPricesError || refs.length === 0) {
    const detail = ctx.refPricesError?.message || ctx.refPricesError || 'no usable reference prices';
    return { blind: true, reason: `reference prices unavailable (${detail})` };
  }
  const poolPrice = chain.poolPrice;
  if (typeof poolPrice !== 'number' || !Number.isFinite(poolPrice) || poolPrice <= 0) {
    return { blind: true, reason: 'pool oracle price unavailable' };
  }
  return { blind: false, reason: null };
}

function logOracleBlind(deps, memo, status) {
  if (status.blind) {
    if (!memo.oracleBlind) {
      memo.oracleBlind = true;
      memo.oracleBlindLedgers = 0;
      memo.oracleBlindReason = status.reason;
      deps.log.error(
        `[radar] ORACLE FEED BLIND — ${status.reason}; oracle divergence disabled and resume streak blocked (first derisk/retries from other signals still run)`,
      );
    } else {
      memo.oracleBlindLedgers = (memo.oracleBlindLedgers ?? 0) + 1;
      if (memo.oracleBlindLedgers >= ORACLE_BLIND_LOG_INTERVAL_LEDGERS) {
        memo.oracleBlindLedgers = 0;
        memo.oracleBlindReason = status.reason;
        deps.log.error(
          `[radar] ORACLE FEED STILL BLIND after ${ORACLE_BLIND_LOG_INTERVAL_LEDGERS} ledgers — ${status.reason}; resume streak remains blocked`,
        );
      }
    }
  } else if (memo.oracleBlind) {
    memo.oracleBlind = false;
    memo.oracleBlindLedgers = 0;
    memo.oracleBlindReason = null;
    deps.log.info(
      '[radar] oracle feed recovered — oracle divergence signal and resume streak restored',
    );
  }
}

function liqDropBpsFrom(prevLiq, currentLiq) {
  if (prevLiq === null || prevLiq <= 0n || currentLiq === null) return null;
  const drop = ((prevLiq - currentLiq) * 10_000n) / prevLiq;
  return drop > 0n ? Number(drop) : 0;
}

// Surface-only visibility for the vault's timelocked upgrade (schedule_upgrade/execute_upgrade/
// cancel_upgrade — see soroban/contracts/autofarm_vault/src/vault.rs). Module-level, not
// ctx.memo: one keeper process watches one vault, so a single last-seen key is fine here — would
// need to move into ctx.memo if the keeper ever watched multiple vaults from one process.
// Dedupe key so a WARN is logged once on schedule/change and once on clear, never every ~5s tick.
let lastSeenUpgradeKey = null; // `${wasmHashHex}:${eta}` | null

function logPendingUpgrade(deps, pendingUpgrade) {
  const key = pendingUpgrade ? `${pendingUpgrade.wasmHashHex}:${pendingUpgrade.eta}` : null;
  if (key === lastSeenUpgradeKey) return;
  lastSeenUpgradeKey = key;
  if (pendingUpgrade) {
    const etaDate = new Date(pendingUpgrade.eta * 1000).toISOString();
    deps.log.warn(
      `[radar] PENDING VAULT UPGRADE scheduled: wasm_hash=${pendingUpgrade.wasmHashHex} eta=${pendingUpgrade.eta} (${etaDate}) — vault bytecode will change at/after this time unless cancelled. No automatic action taken; withdraw before then if you want to exit first.`,
    );
  } else {
    deps.log.info('[radar] pending vault upgrade cleared (executed or cancelled)');
  }
}

export async function radarTick(ctx) {
  const { deps, config, memo, env } = ctx;
  let chain;
  try {
    chain = await deps.read(env);
  } catch (err) {
    deps.log.warn(`[radar] read failed, skipping tick: ${String(err?.message || err)}`);
    return { action: null, signals: null };
  }

  logPendingUpgrade(deps, chain.pendingUpgrade ?? null);

  // Compare the fresh strategy position with the pre-retry snapshot: progress resets the
  // backoff so the next partial chunk is pulled immediately; an unchanged position means the
  // retry moved nothing (old vault / temporary no-op), so back off instead of spamming txs.
  if (
    chain.remaining !== null &&
    chain.remaining !== undefined &&
    memo.pendingRetry
  ) {
    if (chain.remaining < memo.pendingRetry.remainingBefore) {
      memo.pendingRetry = null;
      memo.retryBackoff = 0;
    } else {
      memo.pendingRetry = null;
      memo.retryBackoff = RETRY_NO_PROGRESS_COOLDOWN_LEDGERS;
      deps.log.warn(
        '[radar] derisk retry moved nothing (old vault or pool unchanged) — backing off before next retry',
      );
    }
  }
  const retryReady = (memo.retryBackoff ?? 0) === 0;
  if ((memo.retryBackoff ?? 0) > 0) memo.retryBackoff -= 1;

  const oracleStatus = oracleFeedStatus(ctx, chain);
  logOracleBlind(deps, memo, oracleStatus);

  const signals = {
    utilizationBps: chain.utilizationBps,
    liqDropBps: liqDropBpsFrom(memo.prevLiq, chain.availableLiquidity),
    oracleDivergenceBps: oracleStatus.blind
      ? null
      : divergenceBps(chain.poolPrice, ctx.refPrices ?? null),
    oracleBlind: oracleStatus.blind,
  };
  memo.prevLiq = chain.availableLiquidity;
  // Exactly origin/main: the all-clear streak depends only on live pool signals, never on
  // strategy/free-liquidity reads.
  memo.normalStreak = chain.derisked && isNormal(signals, config) ? memo.normalStreak + 1 : 0;

  const action = decideLifeboat(
    {
      derisked: chain.derisked,
      mandateExpiry: chain.mandateExpiry,
      nowTs: chain.nowTs,
      ...signals,
      normalStreak: memo.normalStreak,
      remaining: chain.remaining,
      freeLiquidity: chain.freeLiquidity,
      withdrawable: chain.withdrawable,
      retryReady,
      retryReason: memo.retryReason ?? null,
    },
    config,
  );

  if (action?.type === 'alarm') {
    deps.log.error(
      `[radar] DANGER (reason ${action.reason}) but MANDATE EXPIRED — lifeboat disarmed, cannot act. Re-grant required.`,
    );
    return { action, signals };
  }

  if ((action?.type === 'derisk' || action?.type === 'resume') && !memo.inFlight) {
    memo.inFlight = true;
    const wasDerisked = chain.derisked;
    try {
      const hash = await deps.submit(env, action);
      deps.log.info(`[radar] ${action.type} submitted: ${hash}`);
      if (action.type === 'derisk') {
        // Remember the valid existing reason (also after a restart picked it from active
        // danger/fallback) so later retries prefer the memoized label.
        memo.retryReason = action.reason;
        if (!wasDerisked) {
          memo.pendingRetry = null;
        } else {
          memo.pendingRetry =
            chain.remaining !== null && chain.remaining !== undefined
              ? { remainingBefore: chain.remaining }
              : null;
        }
      } else if (action.type === 'resume') {
        memo.retryReason = null;
        memo.pendingRetry = null;
        memo.retryBackoff = 0;
      }
    } catch (err) {
      // Cross-ledger retry: the next tick re-decides from fresh state. A landed retry on the
      // old vault may be a harmless Ok(0); on the new vault it may have already moved funds.
      // Do not assume every retry returns Ok(0) — fresh reads and progress/backoff handle both.
      deps.log.error(`[radar] ${action.type} submit failed (retry next ledger): ${String(err?.message || err)}`);
    } finally {
      memo.inFlight = false;
    }
  }
  return { action, signals };
}

export async function runRadar({ env, deps, config, pollMs = 2000, signal }) {
  let lastSeq = 0;
  const ctx = { env, deps, config, memo: { prevLiq: null, normalStreak: 0, inFlight: false } };
  while (!signal?.aborted) {
    try {
      const seq = await deps.latestLedger(env);
      if (seq > lastSeq) {
        lastSeq = seq;
        let refPrices = null;
        let refPricesError = null;
        if (deps.refPrices) {
          try {
            refPrices = await deps.refPrices(env);
          } catch (err) {
            refPricesError = err;
          }
        }
        ctx.refPrices = refPrices;
        ctx.refPricesError = refPricesError;
        await radarTick(ctx);
      }
    } catch (err) {
      deps.log.warn(`[radar] loop error: ${String(err?.message || err)}`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
