// keeper/test/lifeboat.test.js — pure decision tests for the lifeboat radar (no I/O, no SDK,
// mirroring decide.test.js's treatment of decide.js).
import { describe, it, expect } from 'vitest';
import {
  REASON,
  MIN_RETRY_AMOUNT,
  defaultConfig,
  isNormal,
  decideLifeboat,
} from '../src/lifeboat.js';

const cfg = defaultConfig();
const armed = (over = {}) => ({
  derisked: false,
  mandateExpiry: 2_000_000_000,
  nowTs: 1_000_000_000,
  utilizationBps: 5000,
  liqDropBps: 0,
  oracleDivergenceBps: 0,
  normalStreak: 0,
  ...over,
});

describe('decideLifeboat — engage (OR across signals)', () => {
  it('returns null when everything is normal', () => {
    expect(decideLifeboat(armed(), cfg)).toBeNull();
  });
  it('fires UTIL_SPIKE at >= 9500 bps and not below', () => {
    expect(decideLifeboat(armed({ utilizationBps: 9500 }), cfg)).toEqual({
      type: 'derisk',
      reason: REASON.UTIL_SPIKE,
    });
    expect(decideLifeboat(armed({ utilizationBps: 9499 }), cfg)).toBeNull();
  });
  it('fires LIQ_DROP at >= 3000 bps single-ledger drop', () => {
    expect(decideLifeboat(armed({ liqDropBps: 3000 }), cfg)).toEqual({
      type: 'derisk',
      reason: REASON.LIQ_DROP,
    });
  });
  it('fires ORACLE_DIVERGENCE at >= 2500 bps', () => {
    expect(decideLifeboat(armed({ oracleDivergenceBps: 2500 }), cfg)).toEqual({
      type: 'derisk',
      reason: REASON.ORACLE_DIVERGENCE,
    });
  });
  it('multi-signal ledger reports highest severity (oracle > liq > util)', () => {
    expect(
      decideLifeboat(armed({ utilizationBps: 9900, liqDropBps: 5000, oracleDivergenceBps: 9000 }), cfg)
    ).toEqual({ type: 'derisk', reason: REASON.ORACLE_DIVERGENCE });
    expect(decideLifeboat(armed({ utilizationBps: 9900, liqDropBps: 5000 }), cfg)).toEqual({
      type: 'derisk',
      reason: REASON.LIQ_DROP,
    });
  });
  it('null signals never fire (read failure is not danger)', () => {
    expect(
      decideLifeboat(armed({ utilizationBps: null, liqDropBps: null, oracleDivergenceBps: null }), cfg)
    ).toBeNull();
  });
});

describe('decideLifeboat — mandate fail-closed', () => {
  it('danger + expired mandate = alarm, never a derisk submit', () => {
    expect(decideLifeboat(armed({ utilizationBps: 9900, mandateExpiry: 999 }), cfg)).toEqual({
      type: 'alarm',
      reason: REASON.UTIL_SPIKE,
    });
  });
  it('mandateExpiry 0 (never granted) = alarm', () => {
    expect(decideLifeboat(armed({ oracleDivergenceBps: 9000, mandateExpiry: 0 }), cfg)).toEqual({
      type: 'alarm',
      reason: REASON.ORACLE_DIVERGENCE,
    });
  });
});

describe('decideLifeboat — resume (streak + mandate)', () => {
  const engaged = (over = {}) => armed({ derisked: true, utilizationBps: 4000, ...over });
  it('resumes only at allClearLedgers consecutive normal ledgers', () => {
    expect(decideLifeboat(engaged({ normalStreak: cfg.allClearLedgers }), cfg)).toEqual({
      type: 'resume',
    });
    expect(decideLifeboat(engaged({ normalStreak: cfg.allClearLedgers - 1 }), cfg)).toBeNull();
  });
  it('never resumes with an expired mandate (funds stay idle)', () => {
    expect(decideLifeboat(engaged({ normalStreak: 999, mandateExpiry: 1 }), cfg)).toBeNull();
  });
});

describe('decideLifeboat — first rescue/alarm unaffected by strategy reads (origin/main)', () => {
  it('danger with live mandate still derisks when strategy readings are null', () => {
    expect(
      decideLifeboat(
        armed({
          utilizationBps: 9900,
          remaining: null,
          freeLiquidity: null,
          withdrawable: null,
        }),
        cfg,
      ),
    ).toEqual({ type: 'derisk', reason: REASON.UTIL_SPIKE });
  });

  it('danger with expired mandate still alarms when strategy readings are null', () => {
    expect(
      decideLifeboat(
        armed({
          utilizationBps: 9900,
          mandateExpiry: 999,
          remaining: null,
          freeLiquidity: null,
          withdrawable: null,
        }),
        cfg,
      ),
    ).toEqual({ type: 'alarm', reason: REASON.UTIL_SPIKE });
    expect(
      decideLifeboat(
        armed({
          oracleDivergenceBps: 9000,
          mandateExpiry: 0,
          remaining: null,
          freeLiquidity: null,
          withdrawable: null,
        }),
        cfg,
      ),
    ).toEqual({ type: 'alarm', reason: REASON.ORACLE_DIVERGENCE });
  });
});

describe('decideLifeboat — derisk retry while leftovers + free liquidity remain', () => {
  const engagedWith = (over = {}) =>
    armed({ derisked: true, utilizationBps: 9900, ...over });
  const U7 = 10_000_000n;

  it('retries derisk when derisked, mandate live, remaining > 0 and withdrawable >= 1 USDC', () => {
    expect(
      decideLifeboat(
        engagedWith({
          remaining: 10n * U7,
          freeLiquidity: 5n * U7,
          withdrawable: 5n * U7,
          retryReason: REASON.LIQ_DROP,
        }),
        cfg,
      ),
    ).toEqual({ type: 'derisk', reason: REASON.LIQ_DROP });
  });

  it('retry reason prefers a valid stored memo reason over active danger signals', () => {
    expect(
      decideLifeboat(
        engagedWith({
          utilizationBps: 9900,
          liqDropBps: 5000,
          oracleDivergenceBps: 9000,
          remaining: 10n * U7,
          freeLiquidity: 5n * U7,
          withdrawable: 5n * U7,
          retryReason: REASON.LIQ_DROP,
        }),
        cfg,
      ),
    ).toEqual({ type: 'derisk', reason: REASON.LIQ_DROP });
  });

  it('retry reason uses active danger signal priority when memo reason is absent/invalid', () => {
    expect(
      decideLifeboat(
        engagedWith({
          utilizationBps: 9900,
          liqDropBps: 5000,
          oracleDivergenceBps: 9000,
          remaining: 10n * U7,
          freeLiquidity: 5n * U7,
          withdrawable: 5n * U7,
        }),
        cfg,
      ),
    ).toEqual({ type: 'derisk', reason: REASON.ORACLE_DIVERGENCE });
    expect(
      decideLifeboat(
        engagedWith({
          utilizationBps: 9900,
          liqDropBps: 5000,
          remaining: 10n * U7,
          freeLiquidity: 5n * U7,
          withdrawable: 5n * U7,
          retryReason: 99,
        }),
        cfg,
      ),
    ).toEqual({ type: 'derisk', reason: REASON.LIQ_DROP });
    expect(
      decideLifeboat(
        engagedWith({
          utilizationBps: 9900,
          remaining: 10n * U7,
          freeLiquidity: 5n * U7,
          withdrawable: 5n * U7,
          retryReason: null,
        }),
        cfg,
      ),
    ).toEqual({ type: 'derisk', reason: REASON.UTIL_SPIKE });
  });

  it('retry reason falls back to UTIL_SPIKE when memo is empty and no danger signal is active', () => {
    expect(
      decideLifeboat(
        engagedWith({
          utilizationBps: 4000,
          remaining: 10n * U7,
          freeLiquidity: 5n * U7,
          withdrawable: 5n * U7,
        }),
        cfg,
      ),
    ).toEqual({ type: 'derisk', reason: REASON.UTIL_SPIKE });
  });

  it('does not retry with zero remaining (all funds pulled)', () => {
    expect(
      decideLifeboat(
        engagedWith({ remaining: 0n, freeLiquidity: 5n * U7, withdrawable: 0n }),
        cfg,
      ),
    ).toBeNull();
  });

  it('does not retry when free pool liquidity is zero', () => {
    expect(
      decideLifeboat(
        engagedWith({ remaining: 10n * U7, freeLiquidity: 0n, withdrawable: 0n }),
        cfg,
      ),
    ).toBeNull();
  });

  it('does not retry below the 1 USDC minimum (dust)', () => {
    expect(MIN_RETRY_AMOUNT).toBe(10_000_000n);
    expect(
      decideLifeboat(
        engagedWith({
          remaining: 2n * U7,
          freeLiquidity: MIN_RETRY_AMOUNT - 1n,
          withdrawable: MIN_RETRY_AMOUNT - 1n,
        }),
        cfg,
      ),
    ).toBeNull();
    expect(
      decideLifeboat(
        engagedWith({
          remaining: MIN_RETRY_AMOUNT,
          freeLiquidity: 5n * U7,
          withdrawable: MIN_RETRY_AMOUNT,
          retryReason: REASON.UTIL_SPIKE,
        }),
        cfg,
      ),
    ).toEqual({ type: 'derisk', reason: REASON.UTIL_SPIKE });
  });

  it('does not retry without a live mandate (identical complete readings retry when live)', () => {
    const complete = {
      remaining: 10n * U7,
      freeLiquidity: 5n * U7,
      withdrawable: 5n * U7,
    };
    expect(
      decideLifeboat(
        engagedWith({
          ...complete,
          mandateExpiry: 999,
        }),
        cfg,
      ),
    ).toBeNull();
    expect(decideLifeboat(engagedWith(complete), cfg)).toEqual({
      type: 'derisk',
      reason: REASON.UTIL_SPIKE,
    });
  });

  it('does not retry when the radar backoff is active (identical complete readings retry when ready)', () => {
    const complete = {
      remaining: 10n * U7,
      freeLiquidity: 5n * U7,
      withdrawable: 5n * U7,
    };
    expect(
      decideLifeboat(
        engagedWith({
          ...complete,
          retryReady: false,
        }),
        cfg,
      ),
    ).toBeNull();
    expect(decideLifeboat(engagedWith(complete), cfg)).toEqual({
      type: 'derisk',
      reason: REASON.UTIL_SPIKE,
    });
  });

  it('derisked with null strategy readings never retries but still resumes on streak', () => {
    expect(
      decideLifeboat(
        engagedWith({
          utilizationBps: 4000,
          normalStreak: cfg.allClearLedgers,
          remaining: null,
          freeLiquidity: null,
          withdrawable: null,
        }),
        cfg,
      ),
    ).toEqual({ type: 'resume' });
    expect(
      decideLifeboat(
        engagedWith({ remaining: null, freeLiquidity: 5n * U7, withdrawable: null }),
        cfg,
      ),
    ).toBeNull();
  });

  it('resumes on a sufficient normal streak with a 1-unit leftover (below retry threshold)', () => {
    expect(
      decideLifeboat(
        engagedWith({
          utilizationBps: 4000,
          normalStreak: cfg.allClearLedgers,
          remaining: 1n,
          freeLiquidity: 1n,
          withdrawable: 1n,
        }),
        cfg,
      ),
    ).toEqual({ type: 'resume' });
  });

  it('resumes on a sufficient normal streak with withdrawable below 1 USDC (position- or pool-bound)', () => {
    for (const leftovers of [
      {
        remaining: 100n * U7,
        freeLiquidity: MIN_RETRY_AMOUNT - 1n,
        withdrawable: MIN_RETRY_AMOUNT - 1n,
      },
      {
        remaining: 9_999_999n,
        freeLiquidity: 5n * U7,
        withdrawable: 9_999_999n,
      },
    ]) {
      expect(
        decideLifeboat(
          engagedWith({
            utilizationBps: 4000,
            normalStreak: cfg.allClearLedgers,
            ...leftovers,
          }),
          cfg,
        ),
      ).toEqual({ type: 'resume' });
    }
  });

  it('resumes on a sufficient normal streak while old-vault cooldown disables retry', () => {
    expect(
      decideLifeboat(
        engagedWith({
          utilizationBps: 4000,
          normalStreak: cfg.allClearLedgers,
          remaining: 100n * U7,
          freeLiquidity: 30n * U7,
          withdrawable: 30n * U7,
          retryReady: false,
          retryReason: REASON.UTIL_SPIKE,
        }),
        cfg,
      ),
    ).toEqual({ type: 'resume' });
  });

  it('resumes on a sufficient normal streak regardless of leftover funds / free liquidity', () => {
    expect(
      decideLifeboat(
        engagedWith({
          utilizationBps: 4000,
          normalStreak: cfg.allClearLedgers,
          remaining: 10n * U7,
          freeLiquidity: 0n,
          withdrawable: 0n,
        }),
        cfg,
      ),
    ).toEqual({ type: 'resume' });
    expect(
      decideLifeboat(
        engagedWith({
          utilizationBps: 4000,
          normalStreak: cfg.allClearLedgers,
          remaining: 10n * U7,
          freeLiquidity: 1n * U7,
          // incomplete strategy reading: withdrawable missing -> retry ineligible, resume still evaluated
        }),
        cfg,
      ),
    ).toEqual({ type: 'resume' });
  });

  it('retry wins over resume when both are eligible', () => {
    expect(
      decideLifeboat(
        engagedWith({
          utilizationBps: 4000,
          normalStreak: cfg.allClearLedgers,
          remaining: 10n * U7,
          freeLiquidity: 5n * U7,
          withdrawable: 5n * U7,
          retryReason: REASON.LIQ_DROP,
        }),
        cfg,
      ),
    ).toEqual({ type: 'derisk', reason: REASON.LIQ_DROP });
  });
});

describe('isNormal — hysteresis (resume thresholds, stricter than engage)', () => {
  it('utilization must be under the RESUME threshold (8500), not just under engage (9500)', () => {
    expect(isNormal({ utilizationBps: 8600, liqDropBps: 0, oracleDivergenceBps: 0 }, cfg)).toBe(false);
    expect(isNormal({ utilizationBps: 8400, liqDropBps: 0, oracleDivergenceBps: 0 }, cfg)).toBe(true);
  });
  it('oracle divergence must be under 500 bps to count normal', () => {
    expect(isNormal({ utilizationBps: 4000, liqDropBps: 0, oracleDivergenceBps: 600 }, cfg)).toBe(false);
  });
  it('a failed utilization read is NOT normal (conservative — blocks the resume streak)', () => {
    expect(isNormal({ utilizationBps: null, liqDropBps: 0, oracleDivergenceBps: 0 }, cfg)).toBe(false);
  });
  it('null oracle divergence (detector off) and null liqDrop (no prev ledger) count normal', () => {
    expect(isNormal({ utilizationBps: 4000, liqDropBps: null, oracleDivergenceBps: null }, cfg)).toBe(true);
  });
  it('a blind configured oracle feed is NOT normal (blocks the resume streak)', () => {
    expect(
      isNormal({ utilizationBps: 4000, liqDropBps: null, oracleDivergenceBps: null, oracleBlind: true }, cfg),
    ).toBe(false);
  });
});

describe('defaultConfig', () => {
  it('provides documented defaults', () => {
    expect(cfg).toEqual({
      utilEngageBps: 9500,
      utilResumeBps: 8500,
      liqDropEngageBps: 3000,
      oracleDivEngageBps: 2500,
      oracleDivResumeBps: 500,
      allClearLedgers: 100,
    });
  });
  it('reads env overrides and ignores garbage', () => {
    expect(defaultConfig({ LIFEBOAT_ALL_CLEAR_LEDGERS: '10' }).allClearLedgers).toBe(10);
    expect(defaultConfig({ LIFEBOAT_ALL_CLEAR_LEDGERS: 'nope' }).allClearLedgers).toBe(100);
  });
  it('ignores empty or whitespace env values instead of zeroing thresholds', () => {
    expect(defaultConfig({
      LIFEBOAT_UTIL_ENGAGE_BPS: '',
      LIFEBOAT_UTIL_RESUME_BPS: '   ',
      LIFEBOAT_LIQ_DROP_ENGAGE_BPS: '',
      LIFEBOAT_ORACLE_DIV_ENGAGE_BPS: '',
      LIFEBOAT_ORACLE_DIV_RESUME_BPS: ' ',
      LIFEBOAT_ALL_CLEAR_LEDGERS: '',
    })).toEqual(cfg);
  });
});
