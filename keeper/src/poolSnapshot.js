// keeper/src/poolSnapshot.js — scheduled read-only pool recorder.
// POSTs one snapshot per (pool, vault, scheduled tick) to the protected
// /api/agent-index?action=pool-snapshot endpoint with the existing ingest secret.
// Never throws; slow/error endpoints and missing config only produce logs, and
// the caller wires this through ctx.waitUntil independently of money actions.
import { readPoolObservation } from './chain.js';
import { DEFAULT_ASSET_DECIMALS, configuredDecimals, parseDecimalScale } from './decimals.js';

export const POOL_SNAPSHOT_ACTION = 'pool-snapshot';
export const POOL_SNAPSHOT_TIMEOUT_MS = 5000;

function log(obj) {
  console.log(JSON.stringify(obj));
}

function poolList(env) {
  return [...new Set([env?.POOL_1, env?.POOL_2].filter((p) => typeof p === 'string' && p))];
}

const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/;

function validUtcIsoString(value) {
  const match = UTC_ISO_RE.exec(value);
  if (!match) return false;
  const [, y, mo, d, h, mi, sec, ms] = match.map(Number);
  const date = new Date(0);
  date.setUTCFullYear(y, mo - 1, d);
  date.setUTCHours(h, mi, sec, ms);
  return (
    Number.isFinite(date.getTime()) &&
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d &&
    date.getUTCHours() === h &&
    date.getUTCMinutes() === mi &&
    date.getUTCSeconds() === sec &&
    date.getUTCMilliseconds() === ms
  );
}

export function utcIso(value, field = 'timestamp') {
  if (value === undefined || value === null || value === '') {
    throw new Error(`missing ${field}`);
  }
  if (typeof value === 'string') {
    if (!validUtcIsoString(value)) throw new Error(`invalid ${field}`);
    return value;
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error(`invalid ${field}`);
    return value.toISOString();
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`invalid ${field}`);
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) throw new Error(`invalid ${field}`);
    return date.toISOString();
  }
  throw new Error(`invalid ${field}`);
}

/** Pure body builder from env + raw observation. Invalid times throw rather than being replaced with now. */
export function buildPoolSnapshotBody(env, observation, { scheduledAt, observedAt }) {
  const observedFree = parseDecimalScale(observation.freeBalanceDecimals);
  const observedPps = parseDecimalScale(observation.ppsDecimals);
  const freeDecimals =
    observedFree === null
      ? configuredDecimals(env?.USDC_DECIMALS, DEFAULT_ASSET_DECIMALS)
      : observedFree;
  const ppsDecimals =
    observedPps === null
      ? configuredDecimals(env?.VAULT_DECIMALS, DEFAULT_ASSET_DECIMALS)
      : observedPps;
  const scheduledIso = utcIso(scheduledAt, 'scheduledAt');
  const observedIso = utcIso(observedAt, 'observedAt');
  if (Date.parse(observedIso) < Date.parse(scheduledIso)) {
    throw new Error('observedAt precedes scheduledAt');
  }
  return {
    networkId: observation.networkId || env.NETWORK_ID || 'stellar-testnet',
    poolAddress: observation.poolAddress || env.POOL_1,
    vaultAddress: observation.vaultAddress || env.VAULT_ADDRESS,
    scheduledAt: scheduledIso,
    observedAt: observedIso,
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
  let tickTime;
  try {
    tickTime = utcIso(scheduledAt, 'scheduledAt');
  } catch (err) {
    log({
      tick: 'pool-snapshot-invalid-time',
      field: 'scheduledAt',
      error: String(err?.message || err),
    });
    return;
  }
  for (const pool of configuredPools) {
    let observation;
    let readTimer;
    try {
      const readPromise = Promise.resolve().then(() => readObservation(env, pool));
      const readTimeout = new Promise((_, reject) => {
        readTimer = setTimeout(
          () => reject(new Error('pool snapshot read timed out')),
          timeoutMs,
        );
      });
      observation = await Promise.race([readPromise, readTimeout]);
    } catch (err) {
      log({
        tick: 'pool-snapshot-read-failed',
        pool,
        error: String(err?.message || err),
      });
      continue;
    } finally {
      if (readTimer) clearTimeout(readTimer);
    }
    let body;
    try {
      body = buildPoolSnapshotBody(env, observation || {}, {
        scheduledAt: tickTime,
        observedAt: now(),
      });
    } catch (err) {
      log({
        tick: 'pool-snapshot-invalid-time',
        pool,
        error: String(err?.message || err),
      });
      continue;
    }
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
