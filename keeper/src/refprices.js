// keeper/src/refprices.js — reference prices for the oracle-divergence detector, extracted from
// radar-runner.mjs and hardened for real feeds: per-URL JSON dot-path (URL fragment), 60s cache
// (the radar evaluates every ~6s ledger — free price APIs would rate-limit at that cadence).
// Unconfigured (no LIFEBOAT_REF_PRICE / LIFEBOAT_REF_URLS) returns null (detector off). Configured
// but all sources failing throws RefPricesUnavailableError so radar.js can distinguish a blind
// detector from an off one instead of treating both as normal.
const CACHE_MS = 60_000;

export class RefPricesUnavailableError extends Error {
  constructor(message, { failures = [] } = {}) {
    super(message);
    this.name = 'RefPricesUnavailableError';
    this.failures = failures;
  }
}

export function pickPath(obj, path) {
  if (!path) return obj?.price;
  return path.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), obj);
}

export function createRefPrices(env, { fetchImpl = fetch, now = () => Date.now() } = {}) {
  let cache = null; // { at, prices }
  return async function refPrices() {
    if (env.LIFEBOAT_REF_PRICE) {
      const n = Number(env.LIFEBOAT_REF_PRICE);
      if (!Number.isFinite(n) || n <= 0) {
        throw new RefPricesUnavailableError('invalid static reference price');
      }
      return [n];
    }
    if (!env.LIFEBOAT_REF_URLS) return null;
    if (cache && Number.isFinite(cache.at)) {
      const age = now() - cache.at
      // Future-stamped cache (clock skew) is a miss, never current.
      if (age >= 0 && age < CACHE_MS) return cache.prices
    }

    const entries = env.LIFEBOAT_REF_URLS.split(',').filter(Boolean).map((raw) => {
      const hash = raw.indexOf('#');
      return hash >= 0 ? { url: raw.slice(0, hash), path: raw.slice(hash + 1) } : { url: raw, path: '' };
    });
    const settled = await Promise.allSettled(entries.map(async ({ url, path }) => {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(5000) });
      const n = Number(pickPath(await res.json(), path));
      if (!Number.isFinite(n) || n <= 0) throw new Error('non-numeric ref price');
      return n;
    }));
    const prices = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
    if (prices.length === 0) {
      const failures = settled.map((s) => String(s.reason?.message || s.reason || 'unknown'));
      // no cache poisoning with an empty result, and report unavailable (not unconfigured null)
      throw new RefPricesUnavailableError(
        `all reference price sources failed (${failures.join('; ')})`,
        { failures },
      );
    }
    cache = { at: now(), prices };
    return prices;
  };
}
