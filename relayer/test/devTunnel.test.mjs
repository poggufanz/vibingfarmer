import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = new URL('../dev-tunnel.sh', import.meta.url);

describe('dev-tunnel.sh', () => {
  it('is executable and cleans up the background relayer when cloudflared exits', () => {
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0);
    const root = mkdtempSync(join(tmpdir(), 'vf-dev-tunnel-'));
    let relayerPid = null;
    try {
      const script = join(root, 'dev-tunnel.sh');
      cpSync(SCRIPT, script);
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src', 'main.mjs'), '// fake relayer\n');
      mkdirSync(join(root, 'bin'), { recursive: true });
      mkdirSync(join(root, 'home', '.local', 'bin'), { recursive: true });
      const pidFile = join(root, 'relayer.pid');
      const fakeNode = join(root, 'bin', 'node');
      writeFileSync(
        fakeNode,
        `#!/usr/bin/env bash\n` +
          `echo $$ > "${pidFile}"\n` +
          `trap 'exit 0' TERM INT\n` +
          `while true; do sleep 0.05; done\n`,
      );
      chmodSync(fakeNode, 0o755);
      const fakeCloudflared = join(root, 'home', '.local', 'bin', 'cloudflared');
      writeFileSync(fakeCloudflared, '#!/usr/bin/env bash\nsleep 0.2\nexit 0\n');
      chmodSync(fakeCloudflared, 0o755);

      const result = spawnSync('bash', [script], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: join(root, 'home'),
          PATH: `${join(root, 'bin')}:${process.env.PATH}`,
        },
        timeout: 5000,
      });
      expect(result.status).toBe(0);
      relayerPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(Number.isInteger(relayerPid) && relayerPid > 0).toBe(true);
      expect(() => process.kill(relayerPid, 0)).toThrow();
    } finally {
      if (relayerPid) {
        try { process.kill(relayerPid, 'SIGKILL'); } catch {}
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});
