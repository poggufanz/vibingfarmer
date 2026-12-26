import { describe, expect, it } from 'vitest';
import { runtimePreflight } from '../src/runtimePreflight.mjs';
import { runRelayer } from '../server-runner.mjs';
import { handleReporterReadiness } from '../../frontend/api/agent-index/handler.js';

const KEY = 'a'.repeat(64);

function goodConfig(overrides = {}) {
  return {
    mode: 'production',
    dbPath: '/tmp/vf-task16-runtime.db',
    runtime: { proxyKey: KEY, proxyKeyPrevious: '', debugErrors: false },
    secrets: { sessionKeyEncryption: true, proxyAuth: true, reporterAuth: true },
    sessionKeyCipher: { seal() {}, open() {} },
    reporter: { url: 'https://index.example/api', schema: 1, hasSecret: true },
    readiness: { ready: true },
    facts: {
      stellar: { networkId: 'stellar-testnet' },
      base: {
        baseCrossChainAvailable: false,
        hardenedDeployment: null,
        unavailableReason: 'Hardened Base deployment is not active.',
      },
    },
    base: { baseCrossChainAvailable: false, hardenedDeployment: null },
    publicRuntime: { baseCrossChainAvailable: false },
    ...overrides,
  };
}

const goodDependencies = {
  localProbe: async () => ({
    writable: true,
    legacyMandateTables: [],
    mandateMigrationCleanupPending: false,
    agentIndexSchema: true,
    evidenceStore: true,
    leaseStore: true,
  }),
  reporterProbe: async () => (await handleReporterReadiness({
    store: {
      probeReadiness: async () => ({
        writable: true,
        schemaVersion: 1,
        stores: {
          executionReceipts: true,
          baseChildIntents: true,
          baseRecoveryEvidence: true,
        },
      }),
    },
    secret: 'reporter-secret',
    providedSecret: 'reporter-secret',
  })).body,
};

describe('runtimePreflight', () => {
  it('fails closed in production when durable readiness probes are not composed', async () => {
    await expect(runtimePreflight({ config: goodConfig() })).rejects.toMatchObject({
      code: 'RUNTIME_PREFLIGHT_FAILED',
      reasonCode: 'LOCAL_READINESS_MISSING',
    });
  });

  it('passes the closed-Base runtime without inventing a hardened deployment', async () => {
    const result = await runtimePreflight({ config: goodConfig(), dependencies: goodDependencies });

    expect(result.ok).toBe(true);
    expect(result.baseCrossChainAvailable).toBe(false);
  });

  it.each([
    ['missing encryption keyring', { sessionKeyCipher: null, secrets: { sessionKeyEncryption: false } }, /encryption/i],
    ['legacy mandate schema', {}, /legacy mandate/i],
    ['pending migration cleanup', {}, /cleanup/i],
    ['missing reporter stores', {}, /reporter|store/i],
    ['weak proxy key', { runtime: { proxyKey: 'weak', proxyKeyPrevious: '', debugErrors: false } }, /proxy/i],
    ['production debug mode', { runtime: { proxyKey: KEY, proxyKeyPrevious: '', debugErrors: true } }, /debug/i],
  ])('fails closed before worker/listener for %s', async (_label, overrides, reason) => {
    const sentinel = 'T16-PREFLIGHT-SECRET';
    const config = goodConfig(overrides);
    let localProbe = goodDependencies.localProbe;
    let reporterProbe = goodDependencies.reporterProbe;
    if (_label === 'legacy mandate schema') {
      localProbe = async () => ({ ...await goodDependencies.localProbe(), legacyMandateTables: ['mandates_v2'] });
    }
    if (_label === 'pending migration cleanup') {
      localProbe = async () => ({ ...await goodDependencies.localProbe(), mandateMigrationCleanupPending: true });
    }
    if (_label === 'missing reporter stores') {
      reporterProbe = async () => ({ ready: false, schemaVersion: 0, stores: {} });
    }

    await expect(runtimePreflight({
      config,
      dependencies: { localProbe, reporterProbe },
      worker: () => { throw new Error(sentinel); },
      listen: () => { throw new Error(sentinel); },
    })).rejects.toMatchObject({ code: 'RUNTIME_PREFLIGHT_FAILED' });
    try {
      await runtimePreflight({ config, dependencies: { localProbe, reporterProbe } });
    } catch (error) {
      expect(error.message).toMatch(reason);
      expect(error.message).not.toContain(sentinel);
    }
  });

  it('rejects Base activation when the approved hardened deployment is absent', async () => {
    const config = goodConfig({
      base: { baseCrossChainAvailable: true, hardenedDeployment: null },
      publicRuntime: { baseCrossChainAvailable: true },
      facts: { base: { baseCrossChainAvailable: true, hardenedDeployment: null } },
    });

    await expect(runtimePreflight({ config, dependencies: goodDependencies }))
      .rejects.toMatchObject({ code: 'RUNTIME_PREFLIGHT_FAILED' });
  });

  it('accepts the real readiness response without inventing a remote lease store', async () => {
    const response = await handleReporterReadiness({
      store: {
        probeReadiness: async () => ({
          writable: true,
          schemaVersion: 1,
          stores: {
            executionReceipts: true,
            baseChildIntents: true,
            baseRecoveryEvidence: true,
          },
        }),
      },
      secret: 'reporter-secret',
      providedSecret: 'reporter-secret',
    });
    expect(response).toEqual({
      status: 200,
      body: {
        ready: true,
        schemaVersion: 1,
        stores: { executionReceipts: true, baseChildIntents: true, baseRecoveryEvidence: true },
      },
    });
    await expect(runtimePreflight({
      config: goodConfig(),
      dependencies: {
        localProbe: goodDependencies.localProbe,
        reporterProbe: async () => response.body,
      },
    })).resolves.toMatchObject({ ok: true });
  });

  it.each(['executionReceipts', 'baseChildIntents', 'baseRecoveryEvidence'])(
    'fails closed when the reporter readiness response does not prove %s',
    async (store) => {
      const real = await handleReporterReadiness({
        store: {
          probeReadiness: async () => ({
            writable: true,
            schemaVersion: 1,
            stores: {
              executionReceipts: true,
              baseChildIntents: true,
              baseRecoveryEvidence: true,
            },
          }),
        },
        secret: 'reporter-secret',
        providedSecret: 'reporter-secret',
      });
      for (const value of [false, undefined]) {
        const stores = { ...real.body.stores };
        if (value === undefined) delete stores[store];
        else stores[store] = value;
        await expect(runtimePreflight({
          config: goodConfig(),
          dependencies: {
            localProbe: goodDependencies.localProbe,
            reporterProbe: async () => ({ ...real.body, stores }),
          },
        })).rejects.toMatchObject({
          code: 'RUNTIME_PREFLIGHT_FAILED',
          reasonCode: 'AGENT_INDEX_STORE_MISSING',
        });
      }
    },
  );

  it('runs preflight before listener creation and maps a failed startup to nonzero status', async () => {
    const order = [];
    const processLike = { exitCode: 0 };
    const sink = [];
    const config = goodConfig({ mode: 'development', allowOpenProxy: false });
    const result = await runRelayer({
      env: { NODE_ENV: 'development', RELAYER_ALLOW_OPEN_PROXY: '0' },
      loadConfigFn: () => config,
      preflightFn: async () => { order.push('preflight'); throw new Error('T16 runner secret'); },
      createServerFn: () => {
        order.push('create-server');
        return { listen: async () => { order.push('listen'); } };
      },
      logger: { info() {}, error(code) { sink.push(code); } },
      processLike,
    });

    expect(result).toEqual({ ok: false, code: 'RELAYER_STARTUP_FAILED' });
    expect(order).toEqual(['preflight']);
    expect(processLike.exitCode).toBe(1);
    expect(sink).toEqual(['RELAYER_STARTUP_FAILED']);
  });

  it('closes the constructed server when listener startup rejects', async () => {
    const processLike = { exitCode: 0 };
    const calls = [];
    const logs = [];
    const server = {
      listen: async () => {
        calls.push('listen');
        throw new Error('T16 listen rejected provider secret');
      },
      close: () => calls.push('close'),
    };
    const result = await runRelayer({
      env: { NODE_ENV: 'development', RELAYER_ALLOW_OPEN_PROXY: '0' },
      loadConfigFn: () => goodConfig({ mode: 'development', allowOpenProxy: false }),
      preflightFn: async () => calls.push('preflight'),
      createServerFn: () => {
        calls.push('create-server');
        return server;
      },
      logger: { info() {}, error(code, details) { logs.push({ code, details }); } },
      processLike,
    });

    expect(result).toEqual({ ok: false, code: 'RELAYER_STARTUP_FAILED' });
    expect(calls).toEqual(['preflight', 'create-server', 'listen', 'close']);
    expect(JSON.stringify(logs)).not.toContain('provider secret');
    expect(logs).toEqual([{ code: 'RELAYER_STARTUP_FAILED', details: {} }]);
    expect(processLike.exitCode).toBe(1);
  });

  it('does not close a successfully listening server during handoff', async () => {
    let closeCalls = 0;
    const server = {
      listen: async () => ({ close() {} }),
      close: () => { closeCalls += 1; },
    };
    const result = await runRelayer({
      env: { NODE_ENV: 'development', RELAYER_ALLOW_OPEN_PROXY: '0' },
      loadConfigFn: () => goodConfig({ mode: 'development', allowOpenProxy: false }),
      preflightFn: async () => {},
      createServerFn: () => server,
      logger: { info() {}, error() {} },
      processLike: { exitCode: 0 },
    });

    expect(result.ok).toBe(true);
    expect(closeCalls).toBe(0);
  });
});
