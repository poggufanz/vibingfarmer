// keeper/test/chain.test.js — pure-helper unit tests for chain.js's RPC-free math (T2 Fix 2:
// real pending-interest so the MIN_COMPOUND gate in decide.js's decideCompound stops being dead).
// No RPC, no @stellar/stellar-sdk network calls — computePendingInterest is a plain function of
// (positions, reserveIndex, bRate, principal).
import { describe, it, expect } from 'vitest';
import { computePendingInterest, computeStrategyLiquidity } from '../src/chain.js';

const SCALAR_12 = 1_000_000_000_000n;
const U7 = 10_000_000n;

describe('computePendingInterest', () => {
  it('computes live bToken valuation (bTokenAmount * bRate / SCALAR_12) minus book principal', () => {
    const positions = { supply: { 3: 100_0000000n } }; // reserve index 3 -> 100 bToken units
    const bRate = 1_050_000_000_000n; // 1.05x (SCALAR_12 scale) — 5% appreciation since supply
    const principal = 100_0000000n; // 100 units originally supplied (blend_strategy.rs balance())
    expect(computePendingInterest(positions, 3, bRate, principal)).toBe(5_0000000n);
  });

  it('clamps to 0n on a pool shortfall (live value below book principal)', () => {
    const positions = { supply: { 3: 100_0000000n } };
    const bRate = 950_000_000_000n; // 0.95x — live value dropped below principal
    const principal = 100_0000000n;
    expect(computePendingInterest(positions, 3, bRate, principal)).toBe(0n);
  });

  it('treats a missing reserve-index entry as zero bToken balance rather than throwing', () => {
    const positions = { supply: {} };
    expect(computePendingInterest(positions, 3, SCALAR_12, 0n)).toBe(0n);
  });

  it('tolerates a null positions object without throwing (best-effort caller already degrades to 0n on RPC failure — this proves the pure fn itself is equally safe)', () => {
    expect(computePendingInterest(null, 3, SCALAR_12, 0n)).toBe(0n);
  });

  it('indexes positions.supply by a plain-number reserveIndex against string-keyed entries, matching scValToNative\'s Object.fromEntries decoding of a Blend Map<u32, i128>', () => {
    const positions = { supply: { '7': 250_0000000n } };
    expect(computePendingInterest(positions, 7, SCALAR_12, 200_0000000n)).toBe(50_0000000n);
  });
});

describe('computeStrategyLiquidity — mirrors blend_strategy partial-withdraw cap', () => {
  const reserve = ({ bSupply, bRate, dSupply, dRate }) => ({
    data: { b_supply: bSupply, b_rate: bRate, d_supply: dSupply, d_rate: dRate },
  });

  it('caps at utilization boundary at par b_rate=1e12', () => {
    const liq = computeStrategyLiquidity(
      reserve({
        bSupply: 100n * U7,
        bRate: SCALAR_12,
        dSupply: 95n * U7,
        dRate: SCALAR_12,
      }),
      100n * U7,
      5n * U7,
    );
    // required = ceil(95e7 * 1e7 / 9999999) = 95000096;
    // min_b_supply = ceil(95000096 * 1e12 / 1e12) = 95000096;
    // cap = floor((100e7 - 95000096) * 1e12 / 1e12) = 49999904
    expect(liq).toEqual({
      position: 100n * U7,
      free: 49_999_904n,
      withdrawable: 49_999_904n,
    });
  });

  it('handles b_rate below 1 (0.9e12)', () => {
    const liq = computeStrategyLiquidity(
      reserve({
        bSupply: 100n * U7,
        bRate: 900_000_000_000n,
        dSupply: 85n * U7,
        dRate: SCALAR_12,
      }),
      100n * U7,
      15n * U7,
    );
    // required=85000086; min_b_supply=calc ceil(85000086*1e12/0.9e12)=944444540;
    // cap=floor((100e7-944444540)*0.9)=49999914; cash 15e7
    expect(liq).toEqual({
      position: 90n * U7,
      free: 49_999_914n,
      withdrawable: 49_999_914n,
    });
  });

  it('handles b_rate above 1 (1.1e12) using exact Blend bToken conversions', () => {
    const liq = computeStrategyLiquidity(
      reserve({
        bSupply: 100n * U7,
        bRate: 1_100_000_000_000n,
        dSupply: 100n * U7,
        dRate: SCALAR_12,
      }),
      100n * U7,
      10n * U7,
    );
    // required=1000000101; min_b_supply=ceil(1000000101*1e12/1.1e12)=909091001;
    // cap=floor((100e7-909091001)*1.1)=99999898; cash 10e7
    expect(liq).toEqual({
      position: 110n * U7,
      free: 99_999_898n,
      withdrawable: 99_999_898n,
    });
  });

  it('ignores utilization when there are zero borrows: cash and position only', () => {
    const liq = computeStrategyLiquidity(
      reserve({
        bSupply: 100n * U7,
        bRate: SCALAR_12,
        dSupply: 0n,
        dRate: SCALAR_12,
      }),
      100n * U7,
      2n * U7,
    );
    expect(liq).toEqual({
      position: 100n * U7,
      free: 2n * U7,
      withdrawable: 2n * U7,
    });
  });

  it('caps withdrawable at the strategy position', () => {
    const liq = computeStrategyLiquidity(
      reserve({
        bSupply: 100n * U7,
        bRate: SCALAR_12,
        dSupply: 0n,
        dRate: SCALAR_12,
      }),
      5n * U7,
      20n * U7,
    );
    expect(liq).toEqual({ position: 5n * U7, free: 20n * U7, withdrawable: 5n * U7 });
  });

  it('clamps to zero when the utilization cap is negative', () => {
    const liq = computeStrategyLiquidity(
      reserve({
        bSupply: 100n * U7,
        bRate: SCALAR_12,
        dSupply: 100n * U7,
        dRate: SCALAR_12,
      }),
      100n * U7,
      100n * U7,
    );
    expect(liq).toEqual({ position: 100n * U7, free: 0n, withdrawable: 0n });
  });

  it('returns null on malformed/negative pool data (read failure)', () => {
    expect(
      computeStrategyLiquidity(
        reserve({
          bSupply: 100n * U7,
          bRate: SCALAR_12,
          dSupply: -1n,
          dRate: SCALAR_12,
        }),
        100n * U7,
        1n,
      ),
    ).toBeNull();
    expect(computeStrategyLiquidity(null, 0n, 0n)).toBeNull();
    expect(
      computeStrategyLiquidity({ data: { b_rate: 'garbage' } }, 0n, 0n),
    ).toBeNull();
  });
});
