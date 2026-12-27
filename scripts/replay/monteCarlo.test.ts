import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { interpolateExit, summarize, run } from './monteCarlo.js';

const ground = { delay_2: 600, delay_15: 580, delay_50: 540, delay_150: 480, delay_600: 300 };

describe('monteCarlo', () => {
  it('interpolates between two ground-truth delay points', () => {
    // halfway between delay 2 (600) and delay 15 (580) ≈ ~590
    const v = interpolateExit(ground, 8.5);
    expect(v).toBeGreaterThan(580);
    expect(v).toBeLessThan(600);
  });

  it('clamps below min / above max delay to the endpoints', () => {
    expect(interpolateExit(ground, 0)).toBe(600);
    expect(interpolateExit(ground, 10_000)).toBe(300);
  });

  it('summarize returns ordered P5 <= P50 <= P95', () => {
    const samples = [300, 350, 400, 450, 500, 550, 600];
    const s = summarize(samples);
    expect(s.p5).toBeLessThanOrEqual(s.p50);
    expect(s.p50).toBeLessThanOrEqual(s.p95);
  });

  it('manual leg is a real distribution (P5 < P95)', () => {
    const r = run(ground, 1000, 123);
    expect(r.manual.p5).toBeLessThan(r.manual.p95); // genuine spread, not a constant
  });

  it('agentic leg is a single deterministic value (no MC theater)', () => {
    const r = run(ground, 1000, 123);
    expect(r.agentic.deterministic).toBe(600); // first block after signal → clamps to delay_2
  });

  it('is reproducible for a fixed seed', () => {
    const a = run(ground, 200, 7);
    const b = run(ground, 200, 7);
    expect(a.manual).toEqual(b.manual);
  });

  it('carries ground-truth provenance into the regenerated output', () => {
    const withMeta = { ...ground, signalBlock: 16_800_000, chainId: 1, depegDate: '2023-03-11' };
    const r = run(withMeta, 10, 7);
    expect(r.provenance).toEqual({
      signalBlock: 16_800_000,
      chainId: 1,
      depegDate: '2023-03-11',
    });
  });

  it('preserves uint256 string ground values exactly as decimal strings', () => {
    const groundStrings = {
      delay_15: '700059766102760211479',
      delay_150: '703583939852660558946',
      delay_2: '700875391021734441116',
      delay_50: '701826432701406659347',
      delay_600: '700017511103007510563',
    };
    const r = run(groundStrings, 20, 123);
    expect(r.agentic.deterministic).toBe('700875391021734441116');
    expect(typeof r.manual.p5).toBe('string');
    expect(typeof r.manual.p50).toBe('string');
    expect(typeof r.manual.p95).toBe('string');
    expect(BigInt(r.manual.p5) <= BigInt(r.manual.p50)).toBe(true);
    expect(BigInt(r.manual.p50) <= BigInt(r.manual.p95)).toBe(true);
  });

  it('committed replay-mc derives agentic exactly from ground and keeps decimal strings', () => {
    const ground = JSON.parse(
      readFileSync(new URL('../../frontend/public/data/replay-usdc-depeg.json', import.meta.url), 'utf8')
    );
    const mc = JSON.parse(
      readFileSync(new URL('../../frontend/public/data/replay-mc.json', import.meta.url), 'utf8')
    );
    expect(mc.agentic.deterministic).toBe(ground.delay_2);
    for (const key of ['p5', 'p50', 'p95']) {
      expect(typeof mc.manual[key]).toBe('string');
      expect(mc.manual[key]).toMatch(/^\d+$/);
    }
  });
});
