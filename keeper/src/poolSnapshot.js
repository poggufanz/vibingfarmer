// keeper/src/poolSnapshot.js — scheduled read-only pool recorder.
// POSTs one snapshot per (pool, vault, scheduled tick) to the protected
// /api/agent-index?action=pool-snapshot endpoint with the existing ingest secret.
// Never throws; slow/error endpoints and missing config only produce logs, and
// the caller wires this through ctx.waitUntil independently of money actions.
import { readPoolObservation } from './chain.js';

export const POOL_SNAPSHOT_ACTION = 'pool-snapshot';
export const POOL_SNAPSHOT_TIMEOUT_MS = 5000;

function log(obj) {
  console.log(JSON.stringify(obj));
}

function poolList(env) {
  return [...new Set([env?.POOL_1, env?.POOL_2].filter((p) => typeof p === 'string' && p))];
}

function utcIso(value) {
  try {
    return new Date(value).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

/** Pure body builder from env + raw observation. */
export function buildPoolSnapshotBody(env, observation, { scheduledAt, observedAt }) {
  const freeDecimals = Number.isSafeInteger(observation.freeBalanceDecimals)
    ? observation.freeBalanceDecimals
    : Math.max(0, Number.isSafeInteger(Number(env.USDC_DECIMALS)) ? Number(env.USDC_DECIMALS) : 7);
  const ppsDecimals = Number.isSafeInteger(observation.ppsDecimals)
    ? observation.ppsDecimals
    : Math.max(0, Number.isSafeInteger(Number(env.VAULT_DECIMALS)) ? Number(env.VAULT_DECIMALS) : 7);
  return {
    networkId: observation.networkId || env.NETWORK_ID || 'stellar-testnet',
    poolAddress: observation.poolAddress || env.POOL_1,
    vaultAddress: observation.vaultAddress || env.VAULT_ADDRESS,
    scheduledAt: utcIso(scheduledAt),
    observedAt: utcIso(observedAt),
    source: observation.source || 'keeper-cron',
    utilizationBps: observation.utilizationBps ?? null,
    utilizationReason: observation.utilizationBps == null ? observation.utilizationReason || 'utilization-unavailable' : null,
    freeBalanceUnits: observation.freeBalanceUnits ?? null,
    freeBalanceDecimals: freeDecimals,
    freeBalanceReason: observation.freeBalanceUnits == null ? observation.freeBalanceReason || 'free-balance-unavailable' : null,
    ppsUnits: observation.ppsUnits ?? null,
    ppsDecimals,
    ppsReason: observation.ppsUnits == null ? observation.ppsReason || 'pps-unavailable' : null,
    ledgerSeq: observation.ledgerSeq ?? null,
    ledgerReason: observation.ledgerSeq == null ? observation.ledgerReason || 'ledger-unavailable' : null,
  };
}

export async function recordPoolSnapshot(
  env,
  {
    fetchImpl = fetch,
    readObservation = readPoolObservation,
    now = Date.now,
    scheduledAt,
    timeoutMs = POOL_SNAPSHOT_TIMEOUT_MS,
    pools,
  } = {}
) {
  const url = env?.AGENT_INDEX_URL;
  const secret = env?.AGENT_INDEX_INGEST_SECRET;
  if (!url || !secret) {
    log({ tick: 'pool-snapshot-skip', reason: 'not-configured' });
    return;
  }
  const configuredPools = pools ?? poolList(env);
  if (!configuredPools.length || !env.VAULT_ADDRESS) {
    log({ tick: 'pool-snapshot-skip', reason: 'no-pool' });
    return;
  }
  const tickTime = scheduledAt ?? now();
  for (const pool of configuredPools) {
    let observation;
    try {
      observation = await readObservation(env, pool);
    } catch (err) {
      log({
        tick: 'pool-snapshot-read-failed',
        pool,
        error: String(err?.message || err),
      });
      continue;
    }
    const body = buildPoolSnapshotBody(env, observation || {}, {
      scheduledAt: tickTime,
      observedAt: now(),
    });
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('pool snapshot request timed out'));
        }, timeoutMs);
      });
      const response = await Promise.race([
        Promise.resolve(
          fetchImpl(`${url}?action=${POOL_SNAPSHOT_ACTION}`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${secret}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          })
        ),
        timeout,
      ]);
      let responseBody = null;
      try {
        responseBody = await response.json();
      } catch {
        /* non-JSON response body */
      }
      if (!response?.ok) {
        log({
          tick: 'pool-snapshot-failed',
          pool,
          status: response?.status ?? null,
          error: responseBody?.error || null,
        });
        continue;
      }
      log({
        tick: 'pool-snapshot-recorded',
        pool,
        scheduledAt: body.scheduledAt,
        inserted: responseBody?.inserted === true,
        duplicate: responseBody?.duplicate === true,
      });
    } catch (err) {
      log({
        tick: 'pool-snapshot-error',
        pool,
        error: String(err?.message || err),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
