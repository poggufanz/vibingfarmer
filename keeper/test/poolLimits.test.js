import { describe, it, expect } from 'vitest';
import { POOL_UTILIZATION_LIMIT_BPS } from '../src/poolLimits.js';
import { defaultConfig } from '../src/lifeboat.js';

describe('shared pool utilization limit', () => {
  it('exports the single 85% (8500 bps) limit used by frontend and keeper', () => {
    expect(POOL_UTILIZATION_LIMIT_BPS).toBe(8500);
  });

  it('keeper defaultConfig keeps utilResumeBps equal to the shared limit', () => {
    expect(defaultConfig().utilResumeBps).toBe(POOL_UTILIZATION_LIMIT_BPS);
  });

  it('radar environment override for LIFEBOAT_UTIL_RESUME_BPS still wins', () => {
    expect(defaultConfig({ LIFEBOAT_UTIL_RESUME_BPS: '8700' }).utilResumeBps).toBe(8700);
    expect(defaultConfig({ LIFEBOAT_UTIL_RESUME_BPS: 'not-a-number' }).utilResumeBps).toBe(8500);
  });
});
