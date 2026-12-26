import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Keypair } from '@stellar/stellar-sdk';
import { loadConfig } from '../src/config.mjs';
import { loadDeploymentFacts } from '../src/deploymentFacts.mjs';

const root = join(import.meta.dirname, '..', '..');
const dockerfile = readFileSync(join(root, 'relayer', 'Dockerfile'), 'utf8');
const keeperDockerfile = readFileSync(join(root, 'keeper', 'Dockerfile'), 'utf8');
const composeText = readFileSync(join(root, 'deploy', 'docker-compose.yml'), 'utf8');
const relayerEnvText = readFileSync(join(root, 'deploy', 'relayer.env.example'), 'utf8');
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
    RELAYER_STELLAR_PUBLIC: keypair.publicKey(),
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
