// keeper/test/radar.test.js — radar loop tests with injected deps (no network, no SDK).
import { describe, it, expect, vi } from 'vitest';
import {
  radarTick,
  divergenceBps,
  runRadar,
  RETRY_NO_PROGRESS_COOLDOWN_LEDGERS,
  ORACLE_BLIND_LOG_INTERVAL_LEDGERS,
} from '../src/radar.js';
import { defaultConfig, REASON } from '../src/lifeboat.js';
import { createRefPrices } from '../src/refprices.js';

const mkCtx = (read, submit = vi.fn(async () => 'txhash'), env = {}) => ({
  env,
  deps: { read, submit, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
  config: { ...defaultConfig(), allClearLedgers: 3 },
  memo: { prevLiq: null, normalStreak: 0, inFlight: false },
});

const calm = {
  utilizationBps: 4000,
  availableLiquidity: 1_000_0000000n,
  poolPrice: null,
  derisked: false,
  mandateExpiry: 9_999_999_999,
  nowTs: 1,
};

describe('radarTick', () => {
  it('computes liqDropBps vs the previous ledger and fires derisk', async () => {
    const reads = [{ ...calm }, { ...calm, availableLiquidity: 500_0000000n }];
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(async () => reads.shift(), submit);
    await radarTick(ctx); // ledger 1: baseline only
    const { action } = await radarTick(ctx); // ledger 2: 50% drop
    expect(action).toEqual({ type: 'derisk', reason: REASON.LIQ_DROP });
    expect(submit).toHaveBeenCalledWith({}, { type: 'derisk', reason: REASON.LIQ_DROP });
  });

  it('first ledger has no liqDrop signal (no prev) and never fires from it', async () => {
    const ctx = mkCtx(async () => ({ ...calm, availableLiquidity: 1n }));
    const { action, signals } = await radarTick(ctx);
    expect(signals.liqDropBps).toBe(null);
    expect(action).toBeNull();
  });

  it('liquidity GROWTH clamps to 0, not a negative drop', async () => {
    const reads = [{ ...calm }, { ...calm, availableLiquidity: 2_000_0000000n }];
    const ctx = mkCtx(async () => reads.shift());
    await radarTick(ctx);
    const { signals } = await radarTick(ctx);
    expect(signals.liqDropBps).toBe(0);
  });

  it('alarm (danger + expired mandate) logs error and does NOT submit', async () => {
    const submit = vi.fn();
    const ctx = mkCtx(async () => ({ ...calm, utilizationBps: 9900, mandateExpiry: 0 }), submit);
    const { action } = await radarTick(ctx);
    expect(action.type).toBe('alarm');
    expect(submit).not.toHaveBeenCalled();
    expect(ctx.deps.log.error).toHaveBeenCalled();
  });

  it('builds the all-clear streak while derisked and resumes at the threshold', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(async () => ({ ...calm, derisked: true }), submit);
    await radarTick(ctx); // streak 1
    await radarTick(ctx); // streak 2
    let r = await radarTick(ctx); // streak 3 == allClearLedgers -> resume
    expect(r.action).toEqual({ type: 'resume' });
    expect(submit).toHaveBeenCalledWith({}, { type: 'resume' });
  });

  it('an abnormal ledger resets the streak', async () => {
    const reads = [
      { ...calm, derisked: true }, // streak 1
      { ...calm, derisked: true, utilizationBps: 9000 }, // >= resume threshold 8500 -> reset
      { ...calm, derisked: true }, // streak 1 again
    ];
    const ctx = mkCtx(async () => reads.shift());
    await radarTick(ctx);
    await radarTick(ctx);
    expect(ctx.memo.normalStreak).toBe(0);
    await radarTick(ctx);
    expect(ctx.memo.normalStreak).toBe(1);
  });

  it('in-flight lock: no second submit while one is pending; lock releases after failure too', async () => {
    let release;
    const submit = vi.fn(() => new Promise((res) => { release = res; }));
    const ctx = mkCtx(async () => ({ ...calm, utilizationBps: 9900 }), submit);
    const first = radarTick(ctx); // starts submit, holds the lock
    await new Promise((r) => setTimeout(r, 0)); // let the first tick reach the submit await
    await radarTick(ctx); // lock held -> skip
    expect(submit).toHaveBeenCalledTimes(1);
    release('tx');
    await first;
    expect(ctx.memo.inFlight).toBe(false);
  });

  it('a submit failure logs error and releases the lock (retry next ledger)', async () => {
    const submit = vi.fn(async () => { throw new Error('boom'); });
    const ctx = mkCtx(async () => ({ ...calm, utilizationBps: 9900 }), submit);
    await radarTick(ctx);
    expect(ctx.deps.log.error).toHaveBeenCalled();
    expect(ctx.memo.inFlight).toBe(false);
  });

  it('a read failure logs warn and returns a null action (loop survives)', async () => {
    const ctx = mkCtx(async () => { throw new Error('rpc down'); });
    const { action } = await radarTick(ctx);
    expect(action).toBeNull();
    expect(ctx.deps.log.warn).toHaveBeenCalled();
  });

  it('oracle divergence flows through: pool 1.30 vs ref median 1.00 = 3000 bps -> derisk', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(async () => ({ ...calm, poolPrice: 1.3 }), submit);
    ctx.refPrices = [1.0, 1.0, 1.01];
    const { action } = await radarTick(ctx);
    expect(action).toEqual({ type: 'derisk', reason: REASON.ORACLE_DIVERGENCE });
  });
});

describe('radarTick - first rescue/alarm unaffected by failed strategy reads', () => {
  const failedReads = {
    remaining: null,
    freeLiquidity: null,
    withdrawable: null,
  };

  it('danger + live mandate still submits derisk when strategy reads are null', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(
      async () => ({ ...calm, utilizationBps: 9900, ...failedReads }),
      submit,
    );
    const { action } = await radarTick(ctx);
    expect(action).toEqual({ type: 'derisk', reason: REASON.UTIL_SPIKE });
    expect(submit).toHaveBeenCalledWith({}, { type: 'derisk', reason: REASON.UTIL_SPIKE });
  });

  it('danger + expired mandate still alarms when strategy reads are null', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(
      async () => ({
        ...calm,
        utilizationBps: 9900,
        mandateExpiry: 0,
        ...failedReads,
      }),
      submit,
    );
    const { action } = await radarTick(ctx);
    expect(action).toEqual({ type: 'alarm', reason: REASON.UTIL_SPIKE });
    expect(submit).not.toHaveBeenCalled();
    expect(ctx.deps.log.error).toHaveBeenCalled();
  });
});

describe('radarTick - normalStreak restored (origin/main) independent of strategy reads', () => {
  it('increments and resumes on normal ledgers even when strategy readings are null', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(
      async () => ({
        ...calm,
        derisked: true,
        utilizationBps: 4000,
        remaining: null,
        freeLiquidity: null,
        withdrawable: null,
      }),
      submit,
    );
    const r1 = await radarTick(ctx);
    expect(ctx.memo.normalStreak).toBe(1);
    expect(r1.action).toBeNull();
    const r2 = await radarTick(ctx);
    expect(ctx.memo.normalStreak).toBe(2);
    expect(r2.action).toBeNull();
    const r3 = await radarTick(ctx);
    expect(ctx.memo.normalStreak).toBe(3);
    expect(r3.action).toEqual({ type: 'resume' });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({}, { type: 'resume' });
  });
});

describe('radarTick - pending vault upgrade (surface-only, dedupe log)', () => {
  it('logs a WARN once when an upgrade is first seen, not again on an unchanged repeat tick', async () => {
    const pendingUpgrade = { wasmHashHex: 'ab'.repeat(32), eta: 2_000_000_000 };
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(async () => ({ ...calm, pendingUpgrade }), submit);
    await radarTick(ctx);
    await radarTick(ctx);
    expect(ctx.deps.log.warn).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled(); // surface only — radar never acts on this signal
  });

  it('logs again when the scheduled hash/eta changes', async () => {
    const reads = [
      { ...calm, pendingUpgrade: { wasmHashHex: 'cd'.repeat(32), eta: 2_000_000_001 } },
      { ...calm, pendingUpgrade: { wasmHashHex: 'cd'.repeat(32), eta: 2_000_000_002 } },
    ];
    const ctx = mkCtx(async () => reads.shift());
    await radarTick(ctx);
    await radarTick(ctx);
    expect(ctx.deps.log.warn).toHaveBeenCalledTimes(2);
  });

  it('logs once (info) when a pending upgrade clears, and stays quiet after that', async () => {
    const reads = [
      { ...calm, pendingUpgrade: { wasmHashHex: 'ef'.repeat(32), eta: 2_000_000_003 } },
      { ...calm, pendingUpgrade: null },
      { ...calm, pendingUpgrade: null },
    ];
    const ctx = mkCtx(async () => reads.shift());
    await radarTick(ctx); // scheduled -> warn
    await radarTick(ctx); // cleared -> info
    await radarTick(ctx); // still clear -> no new log
    expect(ctx.deps.log.warn).toHaveBeenCalledTimes(1);
    expect(ctx.deps.log.info).toHaveBeenCalledTimes(1);
  });
});

describe('radarTick - derisk retry + old-vault no-progress backoff', () => {
  const U7 = 10_000_000n;
  const engaged = (over = {}) => ({
    ...calm,
    derisked: true,
    utilizationBps: 9900,
    remaining: 100n * U7,
    freeLiquidity: 30n * U7,
    withdrawable: 30n * U7,
    ...over,
  });

  it('retries derisk while leftovers + free liquidity remain, and keeps retrying after progress', async () => {
    const reads = [
      engaged(), // retry #1 (remaining 100)
      engaged({ remaining: 70n * U7 }), // progress observed -> retry #2 immediately
      engaged({ remaining: 40n * U7 }), // progress -> retry #3
      engaged({ remaining: 0n, freeLiquidity: 0n, withdrawable: 0n }), // done: no tx
    ];
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(async () => reads.shift(), submit);
    ctx.memo.retryReason = REASON.UTIL_SPIKE;

    await radarTick(ctx);
    await radarTick(ctx);
    await radarTick(ctx);
    const final = await radarTick(ctx);

    expect(submit).toHaveBeenCalledTimes(3);
    expect(submit).toHaveBeenCalledWith({}, { type: 'derisk', reason: REASON.UTIL_SPIKE });
    expect(final.action).toBeNull();
  });

  it('retry reason path 1: valid memo reason reaches deps.submit even over active danger', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(async () => engaged(), submit);
    ctx.memo.retryReason = REASON.LIQ_DROP;
    await radarTick(ctx);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({}, { type: 'derisk', reason: REASON.LIQ_DROP });
  });

  it('retry reason path 2: empty memo after restart uses active danger signal priority', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(
      async () => ({
        ...engaged({ utilizationBps: 4000, availableLiquidity: 1_000_0000000n }),
      }),
      submit,
    );
    ctx.memo.prevLiq = 2_000_0000000n; // 50% liquidity drop -> active LIQ_DROP danger
    expect('retryReason' in ctx.memo).toBe(false);
    await radarTick(ctx);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({}, { type: 'derisk', reason: REASON.LIQ_DROP });
  });

  it('retry reason path 3: empty memo after restart with no active danger falls back to UTIL_SPIKE', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(
      async () => ({
        ...engaged({ utilizationBps: 4000, availableLiquidity: 1_000_0000000n }),
      }),
      submit,
    );
    expect('retryReason' in ctx.memo).toBe(false);
    await radarTick(ctx);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({}, { type: 'derisk', reason: REASON.UTIL_SPIKE });
  });

  it('old vault returning 0: at most one retry per 100 ledgers, then retry allowed after cooldown', async () => {
    // Position never decreases after a retry, mimicking an old vault whose second
    // emergency_derisk returns Ok(0) without touching the strategy.
    const submitTicks = [];
    let tick = 0;
    const submit = vi.fn(async () => {
      submitTicks.push(tick);
      return 'tx';
    });
    const ctx = mkCtx(async () => engaged({ utilizationBps: 4000 }), submit);
    ctx.config.allClearLedgers = 1000; // keep normal-streak resume out of this test
    ctx.memo.retryReason = REASON.UTIL_SPIKE;
    const totalTicks = RETRY_NO_PROGRESS_COOLDOWN_LEDGERS + 10;
    for (tick = 0; tick < totalTicks; tick++) await radarTick(ctx);
    expect(RETRY_NO_PROGRESS_COOLDOWN_LEDGERS).toBe(100);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submitTicks[0]).toBe(0);
    expect(submitTicks[1] - submitTicks[0]).toBeGreaterThanOrEqual(100);
    expect(ctx.deps.log.warn).toHaveBeenCalled();
  });

  it('resume is not blocked while old-vault cooldown suppresses retry', async () => {
    const actions = [];
    const submit = vi.fn(async (_env, action) => {
      actions.push(action);
      return 'tx';
    });
    const ctx = mkCtx(async () => engaged({ utilizationBps: 4000 }), submit);
    ctx.memo.retryReason = REASON.UTIL_SPIKE;
    const r1 = await radarTick(ctx); // tick0: retry submitted
    expect(r1.action).toEqual({ type: 'derisk', reason: REASON.UTIL_SPIKE });
    const r2 = await radarTick(ctx); // tick1: no progress -> backoff, no resume yet (streak 2)
    expect(r2.action).toBeNull();
    expect(ctx.memo.retryBackoff).toBeGreaterThan(0);
    const r3 = await radarTick(ctx); // tick2: normalStreak 3 -> resume despite cooldown
    expect(r3.action).toEqual({ type: 'resume' });
    expect(actions).toEqual([
      { type: 'derisk', reason: REASON.UTIL_SPIKE },
      { type: 'resume' },
    ]);
  });

  it('resumes on a sufficient normal streak with 1-unit / sub-1-USDC leftovers (no retry)', async () => {
    for (const leftovers of [
      { remaining: 1n, freeLiquidity: 1n, withdrawable: 1n },
      {
        remaining: 2n * U7,
        freeLiquidity: U7 - 1n,
        withdrawable: U7 - 1n,
      },
      {
        remaining: 9_999_999n,
        freeLiquidity: 5n * U7,
        withdrawable: 9_999_999n,
      },
    ]) {
      const submit = vi.fn(async () => 'tx');
      const ctx = mkCtx(
        async () => ({
          ...calm,
          derisked: true,
          utilizationBps: 4000,
          ...leftovers,
        }),
        submit,
      );
      await radarTick(ctx); // streak 1
      await radarTick(ctx); // streak 2
      const r3 = await radarTick(ctx); // streak 3 -> resume
      expect(r3.action).toEqual({ type: 'resume' });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledWith({}, { type: 'resume' });
    }
  });

  it('retry wins over resume when both are eligible on the same ledger', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(async () => engaged({ utilizationBps: 4000 }), submit);
    ctx.memo.normalStreak = 2; // next normal tick makes streak 3 == allClearLedgers
    ctx.memo.retryReason = REASON.LIQ_DROP;
    const { action } = await radarTick(ctx);
    expect(action).toEqual({ type: 'derisk', reason: REASON.LIQ_DROP });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({}, { type: 'derisk', reason: REASON.LIQ_DROP });
  });

  it('does not retry when remaining is 0, free liquidity is 0, or amount < 1 USDC', async () => {
    for (const state of [
      engaged({ remaining: 0n, freeLiquidity: 30n * U7, withdrawable: 0n }),
      engaged({ remaining: 100n * U7, freeLiquidity: 0n, withdrawable: 0n }),
      engaged({
        remaining: 2n * U7,
        freeLiquidity: U7 - 1n,
        withdrawable: U7 - 1n,
      }),
    ]) {
      const submit = vi.fn(async () => 'tx');
      const ctx = mkCtx(async () => state, submit);
      const { action } = await radarTick(ctx);
      expect(action).toBeNull();
      expect(submit).not.toHaveBeenCalled();
    }
  });

  it('in-flight lock still allows only one retry transaction at a time', async () => {
    let release;
    const submit = vi.fn(() => new Promise((res) => { release = res; }));
    const ctx = mkCtx(async () => engaged(), submit);
    ctx.memo.retryReason = REASON.UTIL_SPIKE;
    const first = radarTick(ctx);
    await new Promise((r) => setTimeout(r, 0));
    await radarTick(ctx);
    expect(submit).toHaveBeenCalledTimes(1);
    release('tx');
    await first;
    expect(ctx.memo.inFlight).toBe(false);
  });
});

describe('radarTick - oracle feed blind state', () => {
  const ORACLE_ENV = { POOL_ORACLE: 'CORACLE', LIFEBOAT_REF_URLS: 'https://ref.example/price' };

  it('configured ref feeds failing keeps the ledger NOT normal and blocks resume', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(async () => ({ ...calm, derisked: true }), submit, ORACLE_ENV);
    ctx.refPrices = null;
    ctx.refPricesError = new Error('all reference sources failed');
    for (let i = 0; i < 5; i++) {
      const { action } = await radarTick(ctx);
      expect(action).toBeNull();
    }
    expect(ctx.memo.normalStreak).toBe(0);
    expect(submit).not.toHaveBeenCalled();
    expect(ctx.deps.log.error).toHaveBeenCalledWith(expect.stringMatching(/oracle.*blind/i));
  });

  it('configured POOL_ORACLE with unreadable pool price is blind even when refs are healthy', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(async () => ({ ...calm, derisked: true, poolPrice: null }), submit, ORACLE_ENV);
    ctx.refPrices = [1.0];
    for (let i = 0; i < 5; i++) {
      const { action } = await radarTick(ctx);
      expect(action).toBeNull();
    }
    expect(ctx.memo.normalStreak).toBe(0);
    expect(submit).not.toHaveBeenCalled();
    expect(ctx.deps.log.error).toHaveBeenCalled();
  });

  it('empty POOL_ORACLE leaves the detector off: not blind, streak still resumes', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(
      async () => ({ ...calm, derisked: true, poolPrice: null }),
      submit,
      { LIFEBOAT_REF_URLS: 'https://ref.example/price' },
    );
    ctx.refPrices = null; // even if feeds are not read, an unconfigured oracle stays off
    await radarTick(ctx);
    await radarTick(ctx);
    const { action } = await radarTick(ctx);
    expect(action).toEqual({ type: 'resume' });
    expect(ctx.memo.normalStreak).toBe(3);
    expect(ctx.deps.log.error).not.toHaveBeenCalled();
  });

  it('blind condition never triggers derisk by itself', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(async () => ({ ...calm, poolPrice: null }), submit, ORACLE_ENV);
    ctx.refPrices = null;
    const { action } = await radarTick(ctx);
    expect(action).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it('blind condition does not block the first derisk from another signal', async () => {
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(
      async () => ({ ...calm, poolPrice: null, utilizationBps: 9900 }),
      submit,
      ORACLE_ENV,
    );
    ctx.refPrices = null;
    const { action } = await radarTick(ctx);
    expect(action).toEqual({ type: 'derisk', reason: REASON.UTIL_SPIKE });
    expect(submit).toHaveBeenCalledWith(ORACLE_ENV, {
      type: 'derisk',
      reason: REASON.UTIL_SPIKE,
    });
  });

  it('blind condition does not block an in-progress derisk retry', async () => {
    const U7 = 10_000_000n;
    const submit = vi.fn(async () => 'tx');
    const ctx = mkCtx(
      async () => ({
        ...calm,
        derisked: true,
        utilizationBps: 9900,
        remaining: 100n * U7,
        freeLiquidity: 30n * U7,
        withdrawable: 30n * U7,
        poolPrice: null,
      }),
      submit,
      ORACLE_ENV,
    );
    ctx.refPrices = null;
    ctx.memo.retryReason = REASON.UTIL_SPIKE;
    const { action } = await radarTick(ctx);
    expect(action).toEqual({ type: 'derisk', reason: REASON.UTIL_SPIKE });
    expect(submit).toHaveBeenCalledWith(ORACLE_ENV, {
      type: 'derisk',
      reason: REASON.UTIL_SPIKE,
    });
  });

  it('logs once when blind starts, periodically while blind, and once on recovery', async () => {
    const ctx = mkCtx(async () => ({ ...calm, poolPrice: null }), vi.fn(), ORACLE_ENV);
    ctx.refPrices = null;
    await radarTick(ctx);
    expect(ctx.deps.log.error).toHaveBeenCalledTimes(1);
    for (let i = 0; i < ORACLE_BLIND_LOG_INTERVAL_LEDGERS - 1; i++) await radarTick(ctx);
    expect(ctx.deps.log.error).toHaveBeenCalledTimes(1);
    await radarTick(ctx);
    expect(ctx.deps.log.error).toHaveBeenCalledTimes(2);

    // Recovery: healthy refs + healthy pool price clears the blind state and logs once.
    const healthy = mkCtx(async () => ({ ...calm, poolPrice: 1.0 }), vi.fn(), ORACLE_ENV);
    healthy.memo = ctx.memo;
    healthy.refPrices = [1.0];
    await radarTick(healthy);
    expect(healthy.deps.log.info).toHaveBeenCalledWith(expect.stringMatching(/oracle/i));
    await radarTick(healthy);
    expect(healthy.deps.log.info).toHaveBeenCalledTimes(1);
    expect(healthy.deps.log.error).not.toHaveBeenCalled();
  });
});

describe('runRadar - configured ref feeds failing are blind, not normal', () => {
  const ENV = { POOL_ORACLE: 'CORACLE', LIFEBOAT_REF_URLS: 'https://ref.example/price' };

  it('logs an oracle error and never resumes from an unreadable configured feed', async () => {
    let seq = 100;
    const read = vi.fn(async () => ({ ...calm, derisked: true }));
    const submit = vi.fn(async () => 'tx');
    const refPrices = createRefPrices(ENV, {
      fetchImpl: vi.fn(async () => {
        throw new Error('feed down');
      }),
      now: () => 0,
    });
    const ac = new AbortController();
    const deps = {
      read,
      submit,
      latestLedger: vi.fn(async () => seq),
      refPrices,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };
    const p = runRadar({
      env: ENV,
      deps,
      config: { ...defaultConfig(), allClearLedgers: 1 },
      pollMs: 5,
      signal: ac.signal,
    });
    await vi.waitFor(() => expect(deps.log.error).toHaveBeenCalled());
    seq = 101;
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    ac.abort();
    await p;
    expect(submit).not.toHaveBeenCalled();
    expect(deps.log.error).toHaveBeenCalledWith(expect.stringMatching(/oracle/i));
  });
});

describe('divergenceBps', () => {
  it('abs distance from the ref median in bps', () => {
    expect(divergenceBps(1.25, [1.0, 1.0, 1.02])).toBe(2500);
  });
  it('averages the two middle refs for an even-length median', () => {
    expect(divergenceBps(1.5, [1.0, 2.0])).toBe(0);
    expect(divergenceBps(3.0, [1.0, 2.0, 3.0, 4.0])).toBe(2000);
  });
  it('null when pool price or refs are missing', () => {
    expect(divergenceBps(null, [1.0])).toBe(null);
    expect(divergenceBps(1.0, [])).toBe(null);
    expect(divergenceBps(1.0, null)).toBe(null);
  });
});

describe('runRadar', () => {
  it('ticks once per NEW ledger sequence and stops on abort', async () => {
    let seq = 100;
    const read = vi.fn(async () => ({ ...calm }));
    const ac = new AbortController();
    const deps = {
      read,
      submit: vi.fn(),
      latestLedger: vi.fn(async () => seq),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };
    const p = runRadar({ env: {}, deps, config: defaultConfig(), pollMs: 5, signal: ac.signal });
    await new Promise((r) => setTimeout(r, 30)); // several polls, same sequence
    seq = 101;
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    await p;
    expect(read).toHaveBeenCalledTimes(2); // ledger 100 once, ledger 101 once
  });
});
