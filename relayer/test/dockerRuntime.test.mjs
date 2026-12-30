import { describe, expect, it } from 'vitest';
import {
  copyFileSync,
  readdirSync,
  statSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Keypair } from '@stellar/stellar-sdk';
import { loadConfig } from '../src/config.mjs';
import { loadDeploymentFacts } from '../src/deploymentFacts.mjs';

const root = join(import.meta.dirname, '..', '..');
const dockerfile = readFileSync(join(root, 'relayer', 'Dockerfile'), 'utf8');
const runnerDockerfile = readFileSync(join(root, 'runner', 'Dockerfile'), 'utf8');
const keeperDockerfile = readFileSync(join(root, 'keeper', 'Dockerfile'), 'utf8');
const composeText = readFileSync(join(root, 'deploy', 'docker-compose.yml'), 'utf8');
const relayerEnvText = readFileSync(join(root, 'deploy', 'relayer.env.example'), 'utf8');
const CROSS_CHAIN_RELAYER = 'GAYFSHJXQHXK4CBTULSQWI5MU5XCVTNKGNPZAN5ZEERO4VKTJQHUAADL';
const radarEnvText = readFileSync(join(root, 'deploy', 'radar.env.example'), 'utf8');
const tunnelEnvText = readFileSync(join(root, 'deploy', '.env.example'), 'utf8');

function parseEnvFile(text) {
  const parsed = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index < 1) throw new Error(`invalid env line: ${line}`);
    const key = line.slice(0, index).trim();
    if (Object.hasOwn(parsed, key)) throw new Error(`duplicate env key: ${key}`);
    parsed[key] = line.slice(index + 1).trim();
  }
  return parsed;
}

function parseCompose(text) {
  const services = {};
  let inServices = false;
  let service = null;
  let currentKey = null;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (indent === 0) {
      inServices = line === 'services:';
      service = null;
      currentKey = null;
      continue;
    }
    if (!inServices) continue;
    if (indent === 2 && line.endsWith(':')) {
      service = line.slice(0, -1);
      services[service] = {
        environment: {},
        capDrop: [],
        securityOpt: [],
        tmpfs: [],
        volumes: [],
        ports: [],
      };
      currentKey = null;
      continue;
    }
    if (!service) continue;
    const entry = services[service];
    if (indent === 4) {
      const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!match) continue;
      const [, key, value] = match;
      currentKey = key;
      if (key === 'env_file') entry.envFile = value;
      else if (key === 'user') entry.user = value;
      else if (key === 'read_only') entry.readOnly = value === 'true';
      else if (key === 'cap_drop') {
        entry.capDrop = value.replace(/^\[|\]$/g, '').split(',').map((v) => v.trim()).filter(Boolean);
      } else if (key === 'security_opt') {
        entry.securityOpt = value.replace(/^\[|\]$/g, '').split(',').map((v) => v.trim()).filter(Boolean);
      } else if (key === 'command') entry.command = value;
      else if (key === 'stop_grace_period') entry.stopGracePeriod = value;
      else if (key === 'ports') entry.ports.push(value);
      continue;
    }
    if (indent === 6) {
      if (currentKey === 'environment') {
        const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
        if (match) entry.environment[match[1]] = match[2];
      } else if (line.startsWith('- ')) {
        const value = line.slice(2).trim();
        if (currentKey === 'tmpfs') entry.tmpfs.push(value);
        if (currentKey === 'volumes') entry.volumes.push(value);
        if (currentKey === 'ports') entry.ports.push(value);
      }
    }
  }
  return services;
}

const compose = parseCompose(composeText);
const relayerEnv = parseEnvFile(relayerEnvText);
const radarEnv = parseEnvFile(radarEnvText);
const tunnelEnv = parseEnvFile(tunnelEnvText);

function productionRelayerConfig() {
  const keypair = Keypair.random();
  const fillers = {
    RELAYER_STELLAR_SECRET: keypair.secret(),
    RELAYER_BASE_PRIVKEY: `0x${'11'.repeat(32)}`,
    ZERODEV_PROJECT_ID: 'test-zerodev-project',
    RELAYER_PROXY_KEY: 'a'.repeat(64),
    RELAYER_PUBLIC_ORIGIN: 'https://relayer.example',
    AGENT_INDEX_REPORTER_URL: 'https://index.example/api/agent-index',
    AGENT_INDEX_REPORTER_SECRET: 'test-reporter-secret',
    RELAYER_SESSION_KEY_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 7).toString('base64')}`,
  };
  const env = {};
  for (const [key, value] of Object.entries(relayerEnv)) {
    if (!value.includes('FILL_ME')) {
      env[key] = value;
      continue;
    }
    if (!Object.hasOwn(fillers, key)) throw new Error(`no valid test value for placeholder ${key}`);
    env[key] = fillers[key];
  }
  // The example pins the production cross-chain relayer public key; use a throwaway keypair
  // here because the real secret is not tracked in the repository.
  env.RELAYER_STELLAR_PUBLIC = keypair.publicKey();
  Object.assign(env, compose.relayer.environment);
  const realFacts = loadDeploymentFacts();
  const facts = {
    ...realFacts,
    stellar: { ...realFacts.stellar, relayerPublic: keypair.publicKey() },
  };
  return loadConfig(env, { loadDeploymentFactsFn: () => facts });
}

describe('Task 16 container contract', () => {
  it('uses Node 24, the official node user, owned copies, and tracked deployment facts', () => {
    expect(dockerfile).toMatch(/^FROM node:24-slim/m);
    expect(dockerfile).toMatch(/USER node/);
    expect(dockerfile).toMatch(/COPY --chown=node:node/);
    expect(dockerfile).toMatch(/deployments\/stellar-testnet\.json/);
    expect(dockerfile).not.toMatch(/\.env|\.dev\.vars|SECRET|PRIVATE_KEY/);
  });

  it('hardens the radar image to the same non-root read-only contract', () => {
    expect(keeperDockerfile).toMatch(/^FROM node:24-slim/m);
    expect(keeperDockerfile).toMatch(/USER node/);
    expect(keeperDockerfile).toMatch(/COPY --chown=node:node/);
    expect(keeperDockerfile).not.toMatch(/\.env|\.dev\.vars|SECRET|PRIVATE_KEY/);
  });

  it('pins the hardened Compose runtime with separate overrideable env files', () => {
    expect(compose.relayer.envFile).toBe('${RELAYER_ENV_FILE:-relayer.env}');
    expect(compose.radar.envFile).toBe('${RADAR_ENV_FILE:-radar.env}');
    expect(compose.relayer.envFile).not.toBe(compose.radar.envFile);
    expect(compose.relayer.environment.NODE_ENV).toBe('production');
    expect(compose.relayer.environment.RELAYER_DB_PATH).toBe('/data/relayer.db');
    for (const name of ['relayer', 'radar']) {
      expect(compose[name].user).toMatch(/^["']?1000:1000["']?$/);
      expect(compose[name].readOnly).toBe(true);
      expect(compose[name].capDrop).toEqual(['ALL']);
      expect(compose[name].securityOpt).toContain('no-new-privileges:true');
      expect(compose[name].tmpfs).toContain('/tmp');
      expect(compose[name].ports).toEqual([]);
    }
    expect(compose.relayer.volumes).toContain('relayer-data:/data');
    expect(compose.cloudflared.command).toContain('${CLOUDFLARED_TUNNEL_TOKEN}');
  });

  it('root dockerignore permits parsed COPY sources while denying secrets', () => {
    const rules = readFileSync(join(root, '.dockerignore'), 'utf8')
      .split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
    const sources = (text) => text.split(/\r?\n/).flatMap((line) => {
      const match = line.match(/^COPY(?:\s+--[^ ]+)*\s+(.+)$/);
      return match ? match[1].trim().split(/\s+/).slice(0, -1) : [];
    });
    const runnerInputs = sources(runnerDockerfile);
    expect(runnerInputs).toEqual(expect.arrayContaining([
      'frontend/src/strategy/liveLimits.js',
      'relayer/src/secretEnvelope.mjs',
    ]));

    // Directory COPYs must include every runtime module, even nested imports.
    // Derive the allowed files independently from the ignore rules.
    const files = new Set(['runner/Dockerfile', 'relayer/Dockerfile']);
    for (const source of [...sources(dockerfile), ...runnerInputs]) {
      const path = source.replace(/\*$/, '');
      const absolute = join(root, path);
      if (!statSync(absolute).isDirectory()) {
        files.add(path);
        continue;
      }
      for (const name of readdirSync(absolute, { recursive: true })) {
        if (name.endsWith('.mjs')) files.add(path + '/' + name.replaceAll('\\', '/'));
      }
    }

    // Only literal file exceptions and immediately re-closed parents are permitted.
    const directories = new Set();
    for (const path of files) {
      const parts = path.split('/');
      while (parts.length > 1) {
        parts.pop();
        directories.add(parts.join('/'));
      }
    }
    expect(rules[0]).toBe('*');
    const allowed = new Set();
    for (let i = 1; i < rules.length; i++) {
      expect(rules[i]).toMatch(/^![^*?[\]]+$/);
      const path = rules[i].slice(1);
      const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')));
      if (parent) expect(allowed.has(parent), path).toBe(true);
      expect(allowed.has(path), path).toBe(false);
      allowed.add(path);
      if (directories.has(path)) expect(rules[++i], path).toBe(path + '/*');
    }
    expect(allowed).toEqual(new Set([...directories, ...files]));
    for (const dir of ['', 'deploy', ...directories]) {
      for (const name of ['.env', '.env.local', '.dev.vars', 'relayer.env', 'runner.env', 'secret.json', 'node_modules/x.js']) {
        const path = dir ? dir + '/' + name : name;
        expect(allowed.has(path), path).toBe(false);
      }
    }
    for (const path of ['frontend/src/App.jsx', 'relayer/test/x.mjs', 'runner/test/runner.test.mjs']) {
      expect(allowed.has(path), path).toBe(false);
    }
  });

  it('root dockerignore whitelists only relayer build inputs and deployment facts', () => {
    expect(composeText).toMatch(/context:\s*\.\./);
    const rootDockerignore = readFileSync(join(root, '.dockerignore'), 'utf8');
    const lines = rootDockerignore.split(/\r?\n/);
    for (const pattern of [
      '*',
      '!relayer',
      '!relayer/package.json',
      '!relayer/package-lock.json',
      '!relayer/server-runner.mjs',
      '!relayer/src',
      '!deployments',
      '!deployments/stellar-testnet.json',
      '!deployments/base-sepolia.json',
    ]) {
      expect(lines).toContain(pattern);
    }
    const patterns = lines.filter((line) => line && !line.startsWith('#'));
    expect(patterns.some((line) => line.includes('deploy/'))).toBe(false);
    expect(patterns.some((line) => line.includes('.env'))).toBe(false);
  });

  it('keeps the graceful shutdown deadline below Compose relayer stop grace (default 10s)', async () => {
    const { DEFAULT_SHUTDOWN_TIMEOUT_MS } = await import('../src/server.mjs');
    expect(Number.isSafeInteger(DEFAULT_SHUTDOWN_TIMEOUT_MS)).toBe(true);
    expect(compose.relayer.stopGracePeriod).toBeUndefined();
    const composeDefaultStopGraceMs = 10_000;
    expect(DEFAULT_SHUTDOWN_TIMEOUT_MS).toBeLessThan(composeDefaultStopGraceMs);
  });

  it('keeps .env limited to the tunnel token and rejects real env files while tracking examples', () => {
    expect(Object.keys(tunnelEnv)).toEqual(['CLOUDFLARED_TUNNEL_TOKEN']);
    const check = (path) => spawnSync(
      'git', ['check-ignore', '--no-index', path], { cwd: root, encoding: 'utf8' },
    ).status;
    expect(check('deploy/.env')).toBe(0);
    expect(check('deploy/relayer.env')).toBe(0);
    expect(check('deploy/radar.env')).toBe(0);
    expect(check('deploy/.env.example')).toBe(1);
    expect(check('deploy/relayer.env.example')).toBe(1);
    expect(check('deploy/radar.env.example')).toBe(1);
  });

  it('sets the VPS cross-chain relayer public key and documents its difference from relayer in one line', () => {
    expect(relayerEnv.RELAYER_STELLAR_PUBLIC).toBe(CROSS_CHAIN_RELAYER);
    const explanationLines = relayerEnvText
      .split(/\r?\n/)
      .filter((line) => line.includes('crossChainRelayer'));
    expect(explanationLines).toHaveLength(1);
    expect(explanationLines[0]).toMatch(/^#/);
    expect(explanationLines[0]).toMatch(/\brelayer\b/);
  });

  it('accepts the production relayer example after placeholders are filled with valid test values', () => {
    for (const key of [
      'NODE_ENV', 'SOROBAN_RPC_URL', 'STELLAR_NETWORK_PASSPHRASE',
      'RELAYER_STELLAR_SECRET', 'RELAYER_BASE_PRIVKEY', 'ZERODEV_PROJECT_ID',
      'IRIS_URL', 'RELAYER_PUBLIC_ORIGIN', 'AGENT_INDEX_REPORTER_URL',
      'AGENT_INDEX_REPORTER_SCHEMA', 'AGENT_INDEX_REPORTER_SECRET',
      'RELAYER_PROXY_KEY', 'RELAYER_DB_PATH', 'RELAYER_SESSION_KEY_ENCRYPTION_KEYS',
    ]) {
      expect(relayerEnv).toHaveProperty(key);
      expect(relayerEnv[key]).not.toBe('');
    }
    expect(relayerEnv).not.toHaveProperty('STELLAR_KEEPER_SECRET');
    const config = productionRelayerConfig();
    expect(config.mode).toBe('production');
    expect(config.publicOrigin).toBe('https://relayer.example');
    expect(config.reporter).toMatchObject({ schema: 1, hasSecret: true });
    expect(config.readiness.ready).toBe(true);
  });

  it('keeps radar secrets out of the relayer example and relayer secrets out of the radar example', () => {
    const radarRequired = [
      'SOROBAN_RPC_URL', 'NETWORK_PASSPHRASE', 'VAULT_ADDRESS', 'POOL_1', 'USDC',
      'STELLAR_KEEPER_SECRET',
    ];
    for (const key of radarRequired) {
      expect(radarEnv).toHaveProperty(key);
      expect(radarEnv[key]).not.toBe('');
    }
    expect(relayerEnv).not.toHaveProperty('STELLAR_KEEPER_SECRET');
    for (const key of [
      'RELAYER_STELLAR_SECRET', 'RELAYER_STELLAR_PUBLIC', 'RELAYER_BASE_PRIVKEY',
      'ZERODEV_PROJECT_ID', 'RELAYER_PROXY_KEY', 'RELAYER_PROXY_KEY_PREVIOUS',
      'AGENT_INDEX_REPORTER_SECRET', 'RELAYER_SESSION_KEY_ENCRYPTION_KEYS', 'IRIS_URL',
    ]) {
      expect(radarEnv).not.toHaveProperty(key);
    }
  });

  it('documents the split migration and rollback without printing env values', () => {
    const docPath = join(root, 'deploy', 'README.md');
    expect(existsSync(docPath)).toBe(true);
    const doc = readFileSync(docPath, 'utf8');
    expect(doc).toMatch(/relayer\.env/);
    expect(doc).toMatch(/radar\.env/);
    expect(doc).toMatch(/rollback|kembali/i);
  });
});

const README = readFileSync(join(root, 'deploy', 'README.md'), 'utf8');
const KEEPER_ENV_KEYS = [
  'AGENT_INDEX_INGEST_SECRET',
  'AGENT_INDEX_URL',
  'BLND',
  'COOLDOWN_S',
  'LIFEBOAT_ALL_CLEAR_LEDGERS',
  'LIFEBOAT_LIQ_DROP_ENGAGE_BPS',
  'LIFEBOAT_ORACLE_DIV_ENGAGE_BPS',
  'LIFEBOAT_ORACLE_DIV_RESUME_BPS',
  'LIFEBOAT_REF_PRICE',
  'LIFEBOAT_REF_URLS',
  'LIFEBOAT_UTIL_ENGAGE_BPS',
  'LIFEBOAT_UTIL_RESUME_BPS',
  'MIN_COMPOUND',
  'NETWORK_ID',
  'NETWORK_PASSPHRASE',
  'POOL_1',
  'POOL_2',
  'POOL_ADDRESS',
  'POOL_ORACLE',
  'REBALANCE_BPS',
  'SLIPPAGE_BPS',
  'SOROBAN_RPC_URL',
  'SOROSWAP_ROUTER',
  'STELLAR_KEEPER_SECRET',
  'STRATEGY_1',
  'STRATEGY_2',
  'USDC',
  'USDC_DECIMALS',
  'VAULT_ADDRESS',
  'VAULT_DECIMALS',
];
const RELAYER_ENV_KEYS = [
  'AGENT_INDEX_REPORTER_SCHEMA',
  'AGENT_INDEX_REPORTER_SECRET',
  'AGENT_INDEX_REPORTER_URL',
  'BASE_EXIT_SWEEPER_ADDRESS',
  'BASE_SEPOLIA_RPC_URL',
  'IRIS_URL',
  'NODE_ENV',
  'RELAYER_ALLOW_OPEN_PROXY',
  'RELAYER_BASE_PRIVKEY',
  'RELAYER_DEBUG_ERRORS',
  'RELAYER_DB_PATH',
  'RELAYER_INGRESS_MAX_PER_MIN',
  'RELAYER_INGRESS_WINDOW_MS',
  'RELAYER_OFFLINE_KEY_MIGRATION',
  'RELAYER_PROXY_KEY',
  'RELAYER_PROXY_KEY_PREVIOUS',
  'RELAYER_PUBLIC_ORIGIN',
  'RELAYER_SESSION_KEY_ENCRYPTION_KEYS',
  'RELAYER_STELLAR_PUBLIC',
  'RELAYER_STELLAR_SECRET',
  'RELAYER_STORE_PATH',
  'SOROBAN_RPC_URL',
  'STELLAR_NETWORK_PASSPHRASE',
  'YIELD_ROUTER_ADDRESS',
  'ZERODEV_PROJECT_ID',
];
const SHARED_ENV_KEYS = ['SOROBAN_RPC_URL'];
const KEEPER_SECRET_KEYS = ['STELLAR_KEEPER_SECRET', 'AGENT_INDEX_INGEST_SECRET'];
const RELAYER_SECRET_KEYS = [
  'RELAYER_STELLAR_SECRET', 'RELAYER_BASE_PRIVKEY', 'RELAYER_PROXY_KEY',
  'RELAYER_PROXY_KEY_PREVIOUS', 'AGENT_INDEX_REPORTER_SECRET',
  'RELAYER_SESSION_KEY_ENCRYPTION_KEYS',
];
const TUNNEL_KEY = 'CLOUDFLARED_TUNNEL_TOKEN';
const UNMATCHED_KEY = 'ORPHAN_UNMATCHED_KEY';

function readmeBashBlocks(markdown) {
  return [...markdown.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1]);
}

function readmeBashBlock(markdown, predicate, label) {
  const block = readmeBashBlocks(markdown).find(predicate);
  if (!block) throw new Error(`README bash block not found: ${label}`);
  return block;
}

function fakePreSplitEnv() {
  const values = {
    [TUNNEL_KEY]: 'cloudflare-tunnel-token-SENTINEL',
    [UNMATCHED_KEY]: 'orphan-value-SENTINEL',
  };
  for (const key of [...KEEPER_ENV_KEYS, ...RELAYER_ENV_KEYS]) {
    if (Object.hasOwn(values, key)) continue;
    values[key] = `${key.toLowerCase()}-value`;
  }
  for (const key of KEEPER_SECRET_KEYS) values[key] = `keeper-${key}-SENTINEL`;
  for (const key of RELAYER_SECRET_KEYS) values[key] = `relayer-${key}-SENTINEL`;
  return values;
}

function writeEnvLines(path, values) {
  const order = [TUNNEL_KEY, UNMATCHED_KEY, ...KEEPER_ENV_KEYS, ...RELAYER_ENV_KEYS];
  const seen = new Set();
  const lines = [];
  for (const key of order) {
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`${key}=${values[key]}`);
  }
  writeFileSync(path, `${lines.join('\n')}\n`);
}

describe('deploy README env split instructions', () => {
  it('executes the split, comparison, and unmatched-key commands on a fake env without leaking values', () => {
    const directory = mkdtempSync(join(tmpdir(), 'vf-deploy-split-'));
    const fake = fakePreSplitEnv();
    writeEnvLines(join(directory, '.env'), fake);
    copyFileSync(join(root, 'deploy', 'relayer.env.example'), join(directory, 'relayer.env.example'));
    copyFileSync(join(root, 'deploy', 'radar.env.example'), join(directory, 'radar.env.example'));

    const splitBlock = readmeBashBlock(
      README,
      (block) => block.includes('cp -p .env .env.pre-split'),
      'split',
    );
    const unmatchedBlock = readmeBashBlock(
      README,
      (block) => block.includes('/tmp/pre-split.keys') && block.includes('comm -23'),
      'unmatched keys',
    );
    const compareBlock = readmeBashBlock(
      README,
      (block) => block.includes('relayer.env.example') && block.includes('radar.env.example'),
      'comparison',
    );
    expect(compareBlock).not.toContain('deploy/relayer.env.example');
    expect(compareBlock).not.toContain('deploy/radar.env.example');

    const run = (block) => spawnSync(
      'bash',
      ['-euo', 'pipefail', '-c', block.replaceAll('/opt/vibingfarmer/deploy', directory)],
      { cwd: directory, encoding: 'utf8' },
    );

    const split = run(splitBlock);
    expect(split.status, split.stderr).toBe(0);

    const env = parseEnvFile(readFileSync(join(directory, '.env'), 'utf8'));
    const relayer = parseEnvFile(readFileSync(join(directory, 'relayer.env'), 'utf8'));
    const radar = parseEnvFile(readFileSync(join(directory, 'radar.env'), 'utf8'));

    expect(Object.keys(env)).toEqual([TUNNEL_KEY]);
    expect(env[TUNNEL_KEY]).toBe(fake[TUNNEL_KEY]);
    for (const key of KEEPER_ENV_KEYS) {
      expect(radar, `radar.env missing ${key}`).toHaveProperty(key, fake[key]);
      if (!SHARED_ENV_KEYS.includes(key)) {
        expect(relayer, `relayer.env must not contain keeper key ${key}`).not.toHaveProperty(key);
      }
    }
    for (const key of RELAYER_ENV_KEYS) {
      expect(relayer, `relayer.env missing ${key}`).toHaveProperty(key, fake[key]);
      if (!SHARED_ENV_KEYS.includes(key)) {
        expect(radar, `radar.env must not contain relayer key ${key}`).not.toHaveProperty(key);
      }
    }
    for (const key of [UNMATCHED_KEY]) {
      expect(env).not.toHaveProperty(key);
      expect(relayer).not.toHaveProperty(key);
      expect(radar).not.toHaveProperty(key);
    }

    const relayerText = readFileSync(join(directory, 'relayer.env'), 'utf8');
    const radarText = readFileSync(join(directory, 'radar.env'), 'utf8');
    const tunnelText = readFileSync(join(directory, '.env'), 'utf8');
    for (const key of KEEPER_SECRET_KEYS) {
      expect(relayerText).not.toContain(fake[key]);
      expect(tunnelText).not.toContain(fake[key]);
    }
    for (const key of RELAYER_SECRET_KEYS) {
      expect(radarText).not.toContain(fake[key]);
      expect(tunnelText).not.toContain(fake[key]);
    }
    expect(relayerText).not.toContain(fake[TUNNEL_KEY]);
    expect(radarText).not.toContain(fake[TUNNEL_KEY]);

    const unmatched = run(unmatchedBlock);
    expect(unmatched.status, unmatched.stderr).toBe(0);
    expect(unmatched.stdout.trim().split(/\r?\n/)).toEqual([UNMATCHED_KEY]);
    expect(`${unmatched.stdout}${unmatched.stderr}`).not.toContain(fake[UNMATCHED_KEY]);

    const compare = run(compareBlock);
    expect(compare.status, compare.stderr).toBe(0);
    expect(compare.stdout).toBe('');
  });

  it('keeps documented keeper keys aligned with every env key read by keeper source', () => {
    const source = readFileSync(join(root, 'keeper', 'src', 'chain.js'), 'utf8')
      + readFileSync(join(root, 'keeper', 'src', 'index.js'), 'utf8')
      + readFileSync(join(root, 'keeper', 'src', 'lifeboat.js'), 'utf8')
      + readFileSync(join(root, 'keeper', 'src', 'radar.js'), 'utf8')
      + readFileSync(join(root, 'keeper', 'src', 'refprices.js'), 'utf8')
      + readFileSync(join(root, 'keeper', 'src', 'radar-runner.mjs'), 'utf8')
      + readFileSync(join(root, 'keeper', 'src', 'agentIndex.js'), 'utf8');
    const used = new Set();
    for (const match of source.matchAll(/\benv(?:\?\.|\.)([A-Z][A-Z0-9_]*)/g)) {
      used.add(match[1]);
    }
    for (const match of source.matchAll(/\bnum\('([A-Z][A-Z0-9_]*)'/g)) {
      used.add(match[1]);
    }
    for (const key of ['LIFEBOAT_REF_PRICE', 'POOL_2', 'BLND', 'COOLDOWN_S', 'MIN_COMPOUND',
      'REBALANCE_BPS', 'SLIPPAGE_BPS', 'SOROSWAP_ROUTER']) {
      expect(KEEPER_ENV_KEYS).toContain(key);
    }
    expect([...used].filter((key) => !KEEPER_ENV_KEYS.includes(key))).toEqual([]);
    expect(KEEPER_ENV_KEYS.filter((key) => !used.has(key))).toEqual([]);
  });

  it('documents a restart that rebuilds the radar image after keeper/Dockerfile changes', () => {
    const service = readFileSync(join(root, 'deploy', 'vibingfarmer.service'), 'utf8');
    expect(service).toMatch(/Type=oneshot/);
    expect(service).toMatch(/RemainAfterExit=true/);
    expect(service).toMatch(/ExecStart=.*docker compose up -d --build/);
    expect(service).toMatch(/ExecStop=.*docker compose down/);
    expect(README).toMatch(/keeper\/Dockerfile/);
    expect(README).toMatch(/systemctl restart vibingfarmer\.service/);
    expect(README).toMatch(/docker compose up -d --build/);
    expect(README).toMatch(/docker compose restart/);
    expect(README).toMatch(/rebuil|build ulang|membangun ulang/i);
  });
});
