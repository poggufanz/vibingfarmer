import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get as httpGetRequest } from 'node:http';
import { runRelayer } from '../server-runner.mjs';
import { createRelayerServer } from '../src/server.mjs';
import { createSqliteStores } from '../src/sqliteStores.mjs';

const cipher = Object.freeze({
  seal() { return 'unused-cipher'; },
  open() { return { plaintext: 'unused', needsRotation: false }; },
});

function localGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = httpGetRequest({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

describe('HTTP background work during graceful shutdown', () => {
  it('tracks detached router work through SIGTERM and keeps SQLite open until it finishes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vf-http-bg-shutdown-'));
    const dbPath = join(dir, 'relayer.db');
    let sqlite = null;
    let dbCloses = 0;
    const events = [];
    const openSqlite = (path, options) => {
      const real = createSqliteStores(path, options);
      real.associationOutbox = null;
      real.baseEvidenceOutbox = null;
      real.db.exec('CREATE TABLE IF NOT EXISTS bg_marker (value TEXT NOT NULL)');
      const originalClose = real.db.close.bind(real.db);
      real.db.close = () => {
        dbCloses += 1;
        events.push('db.close');
        originalClose();
      };
      sqlite = real;
      return real;
    };
    const config = {
      dbPath,
      mode: 'test',
      publicOrigin: 'https://relay.example',
      reporter: { url: null, schema: 1, hasSecret: false },
      runtime: { proxyKey: '', reporterSecret: '', debugErrors: false },
      publicRuntime: {
        readiness: { ready: true },
        digests: {},
        baseCrossChainAvailable: false,
        unavailableReason: 'Hardened Base deployment is not active.',
      },
      cctp: {},
      base: {
        chain: {},
        rpcUrl: 'http://127.0.0.1:8545',
        bundlerRpcUrl: 'http://127.0.0.1:4337',
        yieldRouterAddress: `0x${'11'.repeat(20)}`,
        usdcAddress: `0x${'22'.repeat(20)}`,
        allowedPools: [],
        baseCrossChainAvailable: false,
      },
      domains: { base: 6 },
    };
    Object.defineProperty(config, 'sessionKeyCipher', { value: cipher, enumerable: false });

    let capturedDeps = null;
    let releaseBackground;
    const backgroundGate = new Promise((resolve) => { releaseBackground = resolve; });
    let markStarted;
    const backgroundStarted = new Promise((resolve) => { markStarted = resolve; });
    let watcherBeginShutdown = 0;

    const router = async (req, res) => {
      if (req.method === 'GET' && req.url === '/bg') {
        if (typeof capturedDeps?.trackBackgroundWork !== 'function') {
          res.statusCode = 500;
          res.end('{"error":"tracker-missing"}');
          return;
        }
        res.statusCode = 202;
        res.setHeader('Content-Type', 'application/json');
        res.end('{"accepted":true}');
        const work = new Promise((resolve, reject) => {
          queueMicrotask(async () => {
            try {
              markStarted();
              await backgroundGate;
              sqlite.db.prepare('INSERT INTO bg_marker (value) VALUES (?)').run('hash-saved');
              events.push('background.write');
              resolve();
            } catch (error) {
              reject(error);
            }
          });
        });
        capturedDeps.trackBackgroundWork(work);
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    };
    router.resumeMandateActivations = async () => ({ resumed: [], held: [] });
    router.resumeUnwindJobs = async () => ({ resumed: [], held: [], blocked: [], uncertain: [], expired: [] });
    router.resumeFarmJobs = async () => ({ resumed: [], held: [], blocked: [], uncertain: [] });
    router.resumeBaseRecoveryJobs = async () => ({ resumed: [], held: [], blocked: [], uncertain: [] });
    router.stopMandateActivationQueue = async () => { events.push('queue.stop'); };

    const watcher = {
      relayMint() {},
      async resumeExisting() { return { status: 'in-progress' }; },
      async sweepStuck() { return { redriven: [], held: [], blocked: [], uncertain: [] }; },
      beginShutdown() { watcherBeginShutdown += 1; },
      releaseConfirmingLeases() { return []; },
    };
    const relayer = createRelayerServer(config, {
      openSqlite,
      createReporter: () => ({
        probe: async () => ({
          ready: true,
          schemaVersion: 1,
          stores: { executionReceipts: true, baseChildIntents: true, baseRecoveryEvidence: true },
        }),
      }),
      createRouter: (deps) => {
        capturedDeps = deps;
        return router;
      },
      createWatcherFn: () => watcher,
      createUnwindBundlerClient: () => ({ getUserOperation() {}, getUserOperationReceipt() {} }),
      startUnwindRecoveryWorkerFn: () => ({ stop() { events.push('worker.stop'); } }),
    });
    const processLike = Object.assign(new EventEmitter(), {
      exitCode: 0,
      emittedExit: undefined,
      exit(code) {
        this.exitCode = code;
        this.emittedExit = code;
      },
    });

    try {
      const started = await runRelayer({
        env: { NODE_ENV: 'test' },
        port: 0,
        loadConfigFn: () => config,
        preflightFn: async () => {},
        createServerFn: () => relayer,
        logger: { info() {}, warn() {}, error() {} },
        processLike,
        shutdownTimeoutMs: 250,
      });
      expect(started.ok).toBe(true);
      expect(typeof capturedDeps.trackBackgroundWork).toBe('function');
      expect(typeof capturedDeps.isShuttingDown).toBe('function');
      expect(capturedDeps.isShuttingDown()).toBe(false);

      const response = await localGet(started.listener.address().port, '/bg');
      expect(response.status).toBe(202);
      await backgroundStarted;

      processLike.emit('SIGTERM');
      processLike.emit('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(processLike.emittedExit).toBeUndefined();
      expect(dbCloses).toBe(0);
      expect(capturedDeps.isShuttingDown()).toBe(true);

      releaseBackground();
      await vi.waitFor(() => expect(processLike.emittedExit).toBe(0));
      expect(dbCloses).toBe(1);
      expect(watcherBeginShutdown).toBe(1);
      expect(events).toContain('background.write');
      expect(events.indexOf('background.write')).toBeLessThan(events.indexOf('db.close'));

      const reopened = createSqliteStores(dbPath, { sessionKeyCipher: cipher });
      try {
        expect(reopened.db.prepare('SELECT value FROM bg_marker').get()).toEqual({ value: 'hash-saved' });
      } finally {
        reopened.db.close();
      }
    } finally {
      try { sqlite?.db?.close?.(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
