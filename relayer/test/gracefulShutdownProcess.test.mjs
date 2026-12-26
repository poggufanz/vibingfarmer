import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const relayerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runnerUrl = pathToFileURL(path.join(relayerDir, 'server-runner.mjs')).href;

function childSource({ startupStall = false } = {}) {
  return `
    import { runRelayer } from ${JSON.stringify(runnerUrl)};
    let shutdownCalls = 0;
    const keepAlive = setInterval(() => {}, 1000);
    const listener = {
      close(callback) {
        console.log('LISTENER_CLOSE');
        if (typeof callback === 'function') callback();
      },
    };
    const server = {
      async listen() {
        ${startupStall ? "console.log('STARTUP_WORK_STARTED'); await new Promise(() => {});" : 'return listener;'}
      },
      async shutdown({ timeoutMs }) {
        shutdownCalls += 1;
        console.log('SHUTDOWN_START:' + timeoutMs + ':' + shutdownCalls);
        await new Promise((resolve) => setTimeout(resolve, 30));
        console.log('SHUTDOWN_DONE:' + shutdownCalls);
        clearInterval(keepAlive);
        return { timedOut: false };
      },
      close() {
        console.log('FALLBACK_SERVER_CLOSE');
      },
    };
    await runRelayer({
      env: { NODE_ENV: 'development' },
      loadConfigFn: () => ({ mode: 'development' }),
      preflightFn: async () => {},
      createServerFn: () => server,
      logger: { info() {}, warn() {}, error(code) { console.log('LOG:' + code); } },
      processLike: process,
      shutdownTimeoutMs: 4321,
    });
    console.log('READY');
  `;
}

function spawnAndSignal(signal, { repeat = false, startupStall = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '--eval', childSource({ startupStall })], {
      cwd: relayerDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, NODE_ENV: 'development' },
    });
    let stdout = '';
    let stderr = '';
    let signaled = false;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`signal child timed out stdout=${stdout} stderr=${stderr}`));
    }, 5_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const readyMarker = startupStall ? 'STARTUP_WORK_STARTED' : 'READY';
      if (!signaled && stdout.includes(readyMarker)) {
        signaled = true;
        child.kill(signal);
        if (repeat) child.kill(signal);
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code, exitSignal) => {
      clearTimeout(timer);
      resolve({ code, exitSignal, stdout, stderr });
    });
  });
}

describe('production runner process signals', () => {
  it.each(['SIGTERM', 'SIGINT'])(
    'handles %s, awaits graceful server shutdown, closes database resources, and exits cleanly',
    async (signal) => {
      const result = await spawnAndSignal(signal);

      expect(result.exitSignal).toBeNull();
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('READY');
      expect(result.stdout).toContain('SHUTDOWN_START:4321:1');
      expect(result.stdout).toContain('SHUTDOWN_DONE:1');
      expect(result.stdout).not.toContain('FALLBACK_SERVER_CLOSE');
      expect(result.stdout).not.toContain('LOG:RELAYER_SHUTDOWN_FAILED');
    },
    10_000,
  );

  it.each(['SIGTERM', 'SIGINT'])(
    'handles %s during startup by invoking production shutdown and exiting cleanly',
    async (signal) => {
      const result = await spawnAndSignal(signal, { startupStall: true });

      expect(result.exitSignal).toBeNull();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('STARTUP_WORK_STARTED');
      expect(result.stdout).toContain('SHUTDOWN_START:4321:1');
      expect(result.stdout).toContain('SHUTDOWN_DONE:1');
      expect(result.stdout).not.toContain('FALLBACK_SERVER_CLOSE');
      expect(result.stdout).not.toContain('LOG:RELAYER_SHUTDOWN_FAILED');
    },
    10_000,
  );

  it('treats a repeated SIGTERM during shutdown as one idempotent shutdown', async () => {
    const result = await spawnAndSignal('SIGTERM', { repeat: true });

    expect(result.exitSignal).toBeNull();
    expect(result.code).toBe(0);
    expect(result.stdout.match(/SHUTDOWN_START:4321:1/g)).toHaveLength(1);
    expect(result.stdout.match(/SHUTDOWN_DONE:1/g)).toHaveLength(1);
  }, 10_000);
});
