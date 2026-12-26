import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Keypair } from '@stellar/stellar-sdk';
import { concatHex, encodeAbiParameters, pad, slice, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ParamCondition, toCallPolicy, toTimestampPolicy } from '@zerodev/permissions/policies';
import { runMigration } from '../src/migrateMandateKeys.mjs';
import {
  createLegacyMandateMigrationManifest,
  migrateLegacyMandates,
} from '../src/mandateMigration.mjs';
import { createSecretEnvelope, parseSecretKeyring } from '../src/secretEnvelope.mjs';
import { mandateSessionAad } from '../src/sqliteStores.mjs';

const KEYRING = `2026-08:${Buffer.alloc(32, 0x33).toString('base64')}`;
const SENTINEL = 'T16-MIGRATION-PLAINTEXT-SENTINEL';
const OWNER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0x21)).publicKey();
const KERNEL = `0x${'12'.repeat(20)}`;
const SESSION_ADDRESS = `0x${'34'.repeat(20)}`;
const SESSION_PRIVATE_KEY = 'T16-MIGRATION-SESSION-PRIVATE';
const VALID_UNTIL_SECONDS = 4_102_444_800;

function bindingHash(stellarOwner = OWNER, kernelAddress = KERNEL, sessionKeyAddress = SESSION_ADDRESS) {
  return createHash('sha256')
    .update(`${stellarOwner}|${kernelAddress}|${sessionKeyAddress}|${VALID_UNTIL_SECONDS}`)
    .digest('hex');
}

function canonicalParser(params) {
  return {
    accountAddress: params.kernelAddress,
    sessionKeyAddress: params.sessionKeyAddress,
    stellarOwner: params.stellarOwner,
    validUntilSeconds: params.validUntilSeconds,
    policyDigest: 'b'.repeat(64),
    permissionId: null,
  };
}

const canonicalMigration = {
  createLegacyMandateMigrationManifest,
  migrateLegacyMandates(path, options) {
    return migrateLegacyMandates(path, { ...options, parseCanonicalApproval: canonicalParser });
  },
};

function keyring(id, fill) {
  return `${id}:${Buffer.alloc(32, fill).toString('base64')}`;
}

function legacyDb() {
  const directory = mkdtempSync(join(tmpdir(), 'vf-task16-migration-'));
  const path = join(directory, 'mandates.db');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec(`
    CREATE TABLE mandates (
      approval TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    INSERT INTO mandates VALUES ('${SENTINEL}', '${SENTINEL}', 4102444800000);
  `);
  db.close();
  return { path, directory };
}

function rawDatabaseBytes(directory) {
  return Buffer.concat(readdirSync(directory)
    .filter((name) => name.startsWith('mandates.db'))
    .map((name) => readFileSync(join(directory, name))));
}

function legacyV2Db({ revoked = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'vf-task16-migration-v2-'));
  const path = join(directory, 'mandates.db');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  db.exec(`
    CREATE TABLE mandates_v2 (
      serialized_approval TEXT NOT NULL,
      stellar_owner TEXT NOT NULL,
      kernel_address TEXT NOT NULL,
      session_private_key TEXT NOT NULL,
      session_key_address TEXT NOT NULL,
      relayer_origin TEXT,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      binding_id TEXT,
      binding_hash TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (serialized_approval, stellar_owner, kernel_address)
    );
  `);
  const insert = db.prepare(`
    INSERT INTO mandates_v2 (
      serialized_approval, stellar_owner, kernel_address, session_private_key,
      session_key_address, relayer_origin, expires_at, status, binding_id,
      binding_hash, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run(
    'canonical-approval-fixture', OWNER, KERNEL, SESSION_PRIVATE_KEY, SESSION_ADDRESS,
    'https://relayer.example', VALID_UNTIL_SECONDS * 1000, 'active', 'binding-42', bindingHash(),
    VALID_UNTIL_SECONDS * 1000,
  );
  if (revoked) {
    insert.run(
      `${SENTINEL}-revoked`, OWNER, `0x${'56'.repeat(20)}`, SESSION_PRIVATE_KEY,
      `0x${'78'.repeat(20)}`, null, VALID_UNTIL_SECONDS * 1000, 'revoked',
      'revoked-binding', 'not-used-for-tombstone', VALID_UNTIL_SECONDS * 1000,
    );
  }
  db.close();
  return { path, directory };
}

function legacyBothTablesDb() {
  const directory = mkdtempSync(join(tmpdir(), 'vf-task16-migration-both-'));
  const path = join(directory, 'mandates.db');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  db.exec(`
    CREATE TABLE mandates (
      approval TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE mandates_v2 (
      serialized_approval TEXT NOT NULL,
      stellar_owner TEXT NOT NULL,
      kernel_address TEXT NOT NULL,
      session_private_key TEXT NOT NULL,
      session_key_address TEXT NOT NULL,
      relayer_origin TEXT,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      binding_id TEXT,
      binding_hash TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (serialized_approval, stellar_owner, kernel_address)
    );
  `);
  db.prepare('INSERT INTO mandates VALUES (?, ?, ?)')
    .run(SENTINEL, SENTINEL, VALID_UNTIL_SECONDS * 1000);
  db.prepare(`
    INSERT INTO mandates_v2 (
      serialized_approval, stellar_owner, kernel_address, session_private_key,
      session_key_address, relayer_origin, expires_at, status, binding_id,
      binding_hash, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
  `).run(
    'canonical-approval-with-encrypted-sentinel', OWNER, KERNEL, SENTINEL, SESSION_ADDRESS,
    'https://relayer.example', VALID_UNTIL_SECONDS * 1000, 'binding-42', bindingHash(),
    VALID_UNTIL_SECONDS * 1000,
  );
  db.close();
  return { path, directory };
}

function migrationOptions(extra = {}) {
  return {
    env: { RELAYER_OFFLINE_KEY_MIGRATION: '1' },
    parseCanonicalApproval: canonicalParser,
    ...extra,
  };
}

function writeManifest(path, directory, options = migrationOptions({ quarantineInvalid: true })) {
  const manifestPath = join(directory, 'migration-manifest.json');
  writeFileSync(manifestPath, JSON.stringify(createLegacyMandateMigrationManifest(path, options)));
  return manifestPath;
}

function seedPendingMigration(path, { keyringValue = keyring('old-key', 0x44) } = {}) {
  const manifest = createLegacyMandateMigrationManifest(path, migrationOptions());
  let failure;
  try {
    migrateLegacyMandates(path, {
      ...migrationOptions({ manifest }),
      sessionKeyCipher: createSecretEnvelope(parseSecretKeyring(keyringValue)),
      migrationHooks: {
        afterDestructiveCommit() { throw new Error('interrupt after destructive commit'); },
      },
    });
  } catch (error) {
    failure = error;
  }
  expect(failure?.message).toBe('offline mandate migration cleanup is pending');
  return manifest;
}

const REAL_NOW_SECONDS = 2_000_000_000;
const REAL_VALID_UNTIL = REAL_NOW_SECONDS + 7_200;
const REAL_OWNER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
const REAL_KERNEL = `0x${'11'.repeat(20)}`;
const REAL_SESSION_PRIVATE_KEY = `0x${'22'.repeat(32)}`;
const REAL_SESSION = privateKeyToAccount(REAL_SESSION_PRIVATE_KEY).address;
const REAL_CALL_POLICY = '0x9a52283276A0ec8740DF50bF01B28A80D880eaf2';
const REAL_TIMESTAMP_POLICY = '0xB9f8f524bE6EcD8C945b1b87f9ae5C192FdCE20F';
const REAL_ECDSA_SIGNER = '0x6A6F069E2a08c2468e7724Ab3250CdBFBA14D4FF';
const REAL_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const REAL_ROUTER = '0xF80aa8F571E6d24Ea72F051Fc6F9A9C516727B6d';
const REAL_PERMISSION_FLAG = '0x0000';

const REAL_POLICY = Object.freeze({
  chainId: 84532,
  kernelVersion: '0.3.1',
  kernelImplementation: '0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D',
  entryPointVersion: '0.7',
  entryPointAddress: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  callPolicyVersion: '0.0.4',
  callPolicyAddress: REAL_CALL_POLICY,
  timestampPolicyAddress: REAL_TIMESTAMP_POLICY,
  ecdsaSignerAddress: REAL_ECDSA_SIGNER,
  usdcAddress: REAL_USDC,
  yieldRouterAddress: REAL_ROUTER,
  approveSelector: '0x095ea7b3',
  depositSelector: '0x0efe6a8b',
  callType: 'call',
  nativeValue: '0',
  executionHorizonSeconds: 2700,
});

const REAL_CONFIG = Object.freeze({
  publicOrigin: 'https://relayer.example',
  base: {
    chain: { id: 84532 },
    mandatePolicy: REAL_POLICY,
    baseCrossChainAvailable: true,
    hardenedDeployment: {
      generation: 'hardened-v2',
      chainId: 84532,
      yieldRouter: { address: REAL_ROUTER },
      route: { usdcAddress: REAL_USDC },
    },
  },
});

function realPermissions() {
  const cap = 10_000_000_000n;
  const encodedCap = pad(`0x${cap.toString(16)}`, { size: 32 });
  return [
    {
      target: REAL_USDC,
      valueLimit: '0',
      functionName: 'approve',
      args: [
        { condition: ParamCondition.EQUAL, value: REAL_ROUTER },
        { condition: ParamCondition.LESS_THAN_OR_EQUAL, value: cap.toString() },
      ],
      callType: '0x00',
      selector: '0x095ea7b3',
      rules: [
        { params: [pad(REAL_ROUTER, { size: 32 })], offset: 0, condition: ParamCondition.EQUAL },
        { params: [encodedCap], offset: 32, condition: ParamCondition.LESS_THAN_OR_EQUAL },
      ],
    },
    {
      target: REAL_ROUTER,
      valueLimit: '0',
      functionName: 'deposit',
      args: [null, { condition: ParamCondition.LESS_THAN_OR_EQUAL, value: cap.toString() }, null],
      callType: '0x00',
      selector: '0x0efe6a8b',
      rules: [
        { params: [encodedCap], offset: 32, condition: ParamCondition.LESS_THAN_OR_EQUAL },
      ],
    },
  ];
}

function realPermissionId(entries) {
  const policiesData = encodeAbiParameters(
    [{ name: 'policiesData', type: 'bytes[]' }],
    [entries.map((entry) => concatHex([entry.getPolicyInfoInBytes(), entry.getPolicyData()]))],
  );
  const signerData = encodeAbiParameters(
    [{ name: 'signerData', type: 'bytes' }],
    [concatHex([REAL_ECDSA_SIGNER, REAL_SESSION])],
  );
  return slice(keccak256(encodeAbiParameters(
    [{ name: 'policyAndSignerData', type: 'bytes[]' }],
    [[policiesData, REAL_PERMISSION_FLAG, signerData]],
  )), 0, 4).toLowerCase();
}

function realSerializedApproval() {
  const call = toCallPolicy({ policyVersion: '0.0.4', permissions: realPermissions() });
  const timestamp = toTimestampPolicy({ validAfter: 0, validUntil: REAL_VALID_UNTIL });
  const value = {
    permissionParams: {
      permissionId: realPermissionId([call, timestamp]),
      policies: [call, timestamp],
    },
    action: { selector: '0xe9ae5c53', address: `0x${'00'.repeat(20)}` },
    validityData: { validAfter: 0, validUntil: 0 },
    accountParams: { initCode: '0x', accountAddress: REAL_KERNEL },
    enableSignature: '0x1234',
    isPreInstalled: false,
  };
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

function realLegacyV2Db() {
  const directory = mkdtempSync(join(tmpdir(), 'vf-task16-migration-real-v2-'));
  const path = join(directory, 'mandates.db');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  db.exec(`
    CREATE TABLE mandates_v2 (
      serialized_approval TEXT NOT NULL,
      stellar_owner TEXT NOT NULL,
      kernel_address TEXT NOT NULL,
      session_private_key TEXT NOT NULL,
      session_key_address TEXT NOT NULL,
      relayer_origin TEXT,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      binding_id TEXT,
      binding_hash TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (serialized_approval, stellar_owner, kernel_address)
    );
  `);
  const expectedBinding = createHash('sha256')
    .update(`${REAL_OWNER}|${REAL_KERNEL}|${REAL_SESSION}|${REAL_VALID_UNTIL}`)
    .digest('hex');
  db.prepare(`
    INSERT INTO mandates_v2 (
      serialized_approval, stellar_owner, kernel_address, session_private_key,
      session_key_address, relayer_origin, expires_at, status, binding_id,
      binding_hash, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    realSerializedApproval(), REAL_OWNER, REAL_KERNEL, REAL_SESSION_PRIVATE_KEY, REAL_SESSION,
    'https://relayer.example', REAL_VALID_UNTIL * 1000, 'active', 'binding-real',
    expectedBinding, REAL_VALID_UNTIL * 1000,
  );
  db.close();
  return { path, directory };
}

async function completedRealMigration() {
  const { path, directory } = realLegacyV2Db();
  const manifestPath = join(directory, 'migration-manifest.json');
  writeFileSync(manifestPath, JSON.stringify(createLegacyMandateMigrationManifest(path, {
    env: { RELAYER_OFFLINE_KEY_MIGRATION: '1' },
    config: REAL_CONFIG,
    quarantineInvalid: true,
  })));
  const seeded = await runMigration(
    ['--db', path, '--manifest', manifestPath, '--quarantine-invalid'],
    { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: keyring('old-key', 0x44) },
    { config: REAL_CONFIG },
  );
  expect(seeded).toMatchObject({ code: 'MANDATE_MIGRATION_COMPLETE', migrated: 1 });
  return { path, directory, manifestPath };
}

function sessionEnvelopeForRealRow(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare('SELECT * FROM mandates_v3 WHERE status = ?').get('activation_uncertain');
    return {
      row,
      opened: createSecretEnvelope(parseSecretKeyring(keyring('old-key', 0x44))).open(
        row.session_key_envelope,
        mandateSessionAad({
          mandateId: row.mandate_id,
          approvalDigest: row.approval_digest,
          policyDigest: row.policy_digest,
          stellarOwner: row.stellar_owner,
          kernelAddress: row.kernel_address,
          sessionKeyAddress: row.session_key_address,
          validUntilSeconds: row.valid_until_seconds,
          bindingId: row.binding_id,
        }),
      ),
    };
  } finally {
    db.close();
  }
}

describe('mandates:migrate-encryption wrapper', () => {
  it('delegates an explicit quarantine manifest to the offline migration library without leaking plaintext', async () => {
    const { path, directory } = legacyDb();
    expect(rawDatabaseBytes(directory).includes(Buffer.from(SENTINEL))).toBe(true);
    const manifestPath = join(directory, 'quarantine-manifest.json');
    const manifest = createLegacyMandateMigrationManifest(path, {
      env: { RELAYER_OFFLINE_KEY_MIGRATION: '1' },
      config: REAL_CONFIG,
      quarantineInvalid: true,
    });
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const output = await runMigration(
      ['--db', path, '--manifest', manifestPath, '--quarantine-invalid'],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: KEYRING },
      { config: REAL_CONFIG },
    );

    expect(output.code).toBe('MANDATE_MIGRATION_COMPLETE');
    expect(output).toMatchObject({ migrated: 0, quarantined: 1 });
    expect(JSON.stringify(output)).not.toContain(SENTINEL);
    expect(rawDatabaseBytes(directory).includes(Buffer.from(SENTINEL))).toBe(false);
    for (const file of readdirSync(directory)) {
      expect(readFileSync(join(directory, file)).toString('utf8')).not.toContain(SENTINEL);
    }
    await expect(runMigration(
      ['--db', path, '--manifest', manifestPath, '--quarantine-invalid'],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: KEYRING },
      { config: REAL_CONFIG },
    )).resolves.toMatchObject({ code: 'MANDATE_MIGRATION_ALREADY_COMPLETE' });
  });

  it('cleans plaintext sentinels from both legacy tables and all SQLite artifacts', async () => {
    const { path, directory } = legacyBothTablesDb();
    expect(rawDatabaseBytes(directory).includes(Buffer.from(SENTINEL))).toBe(true);
    const manifestPath = writeManifest(path, directory);
    const output = await runMigration(
      ['--db', path, '--manifest', manifestPath, '--quarantine-invalid'],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: KEYRING },
      { migration: canonicalMigration },
    );

    expect(output).toMatchObject({ code: 'MANDATE_MIGRATION_COMPLETE', migrated: 1, quarantined: 1 });
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND lower(name) IN ('mandates','mandates_v2')",
      ).all()).toEqual([]);
      const retained = db.prepare("SELECT * FROM mandates_v3 WHERE status = 'activation_uncertain'").get();
      expect(retained).toBeTruthy();
      const opened = createSecretEnvelope(parseSecretKeyring(KEYRING)).open(
        retained.session_key_envelope,
        mandateSessionAad({
          mandateId: retained.mandate_id,
          approvalDigest: retained.approval_digest,
          policyDigest: retained.policy_digest,
          stellarOwner: retained.stellar_owner,
          kernelAddress: retained.kernel_address,
          sessionKeyAddress: retained.session_key_address,
          validUntilSeconds: retained.valid_until_seconds,
          bindingId: retained.binding_id,
        }),
      );
      expect(opened.plaintext).toBe(SENTINEL);
    } finally {
      db.close();
    }
    expect(rawDatabaseBytes(directory).includes(Buffer.from(SENTINEL))).toBe(false);
    for (const file of readdirSync(directory)) {
      expect(readFileSync(join(directory, file)).toString('utf8')).not.toContain(SENTINEL);
    }
  });

  it('migrates retained canonical rows and converts revoked legacy rows into authority-free tombstones', async () => {
    const { path, directory } = legacyV2Db({ revoked: true });
    const manifestPath = writeManifest(path, directory);
    const output = await runMigration(
      ['--db', path, '--manifest', manifestPath, '--quarantine-invalid'],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: KEYRING },
      { migration: canonicalMigration },
    );

    expect(output).toMatchObject({ code: 'MANDATE_MIGRATION_COMPLETE', migrated: 1, quarantined: 1 });
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db.prepare('SELECT * FROM mandates_v3 ORDER BY status').all();
      const retained = rows.find((row) => row.status === 'activation_uncertain');
      const tombstone = rows.find((row) => row.status === 'revoked');
      expect(retained).toMatchObject({
        stellar_owner: OWNER,
        kernel_address: KERNEL,
        session_key_address: SESSION_ADDRESS,
        quarantine_reason: null,
      });
      expect(tombstone).toMatchObject({
        stellar_owner: OWNER,
        kernel_address: `0x${'56'.repeat(20)}`,
        quarantine_reason: 'LEGACY_REVOKED',
        serialized_approval: null,
        policy_digest: null,
        session_key_envelope: null,
        session_key_digest: null,
      });
      expect(JSON.stringify(rows)).not.toContain(SENTINEL);
      const opened = createSecretEnvelope(parseSecretKeyring(KEYRING)).open(
        retained.session_key_envelope,
        mandateSessionAad({
          mandateId: retained.mandate_id,
          approvalDigest: retained.approval_digest,
          policyDigest: retained.policy_digest,
          stellarOwner: retained.stellar_owner,
          kernelAddress: retained.kernel_address,
          sessionKeyAddress: retained.session_key_address,
          validUntilSeconds: retained.valid_until_seconds,
          bindingId: retained.binding_id,
        }),
      );
      expect(opened.plaintext).toBe(SESSION_PRIVATE_KEY);
    } finally {
      db.close();
    }
  });

  it('rejects a wrong rotation key before mutation, then rotates and removes the old-key dependency idempotently', async () => {
    const { path } = legacyV2Db();
    seedPendingMigration(path);
    const beforeDb = new DatabaseSync(path, { readOnly: true });
    const before = beforeDb.prepare('SELECT phase FROM mandate_migration_state WHERE id = 1').get();
    const beforeEnvelope = beforeDb.prepare('SELECT session_key_envelope FROM mandates_v3').get();
    beforeDb.close();
    const wrongKey = keyring('wrong-key', 0x55);
    await expect(runMigration(
      ['--db', path, '--rotate'],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: wrongKey },
      { migration: canonicalMigration },
    )).rejects.toMatchObject({ code: 'MANDATE_MIGRATION_FAILED' });
    const checkAfterWrong = new DatabaseSync(path, { readOnly: true });
    try {
      expect(checkAfterWrong.prepare('SELECT phase FROM mandate_migration_state WHERE id = 1').get())
        .toEqual(before);
      expect(checkAfterWrong.prepare('SELECT session_key_envelope FROM mandates_v3').get())
        .toEqual(beforeEnvelope);
    } finally {
      checkAfterWrong.close();
    }

    const rotatingKeys = `${keyring('new-key', 0x66)},${keyring('old-key', 0x44)}`;
    await expect(runMigration(
      ['--db', path, '--rotate'],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: rotatingKeys },
      { migration: canonicalMigration },
    )).resolves.toMatchObject({ code: 'MANDATE_MIGRATION_CLEANUP_RESUMED', migrated: 1 });
    const rotated = new DatabaseSync(path, { readOnly: true });
    try {
      const marker = rotated.prepare('SELECT phase FROM mandate_migration_state WHERE id = 1').get();
      const row = rotated.prepare('SELECT session_key_envelope FROM mandates_v3').get();
      expect(marker.phase).toBe('completed');
      expect(row.session_key_envelope).toMatch(/^v1\.new-key\./);
    } finally {
      rotated.close();
    }
    await expect(runMigration(
      ['--db', path, '--rotate'],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: keyring('new-key', 0x66) },
      { migration: canonicalMigration },
    )).resolves.toMatchObject({ code: 'MANDATE_MIGRATION_ALREADY_COMPLETE', migrated: 1 });
  });

  it('rotates a completed migration transactionally and preserves marker aggregates', async () => {
    const { path, directory } = legacyV2Db();
    const manifestPath = writeManifest(path, directory);
    await expect(runMigration(
      ['--db', path, '--manifest', manifestPath, '--quarantine-invalid'],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: keyring('old-key', 0x44) },
      { migration: canonicalMigration },
    )).resolves.toMatchObject({ code: 'MANDATE_MIGRATION_COMPLETE', migrated: 1 });

    const beforeDb = new DatabaseSync(path, { readOnly: true });
    const beforeMarker = beforeDb.prepare(
      'SELECT phase, manifest_version, source_digest, target_digest, migrated_count, quarantined_count FROM mandate_migration_state WHERE id = 1',
    ).get();
    const beforeRow = beforeDb.prepare('SELECT * FROM mandates_v3 WHERE status = ?').get('activation_uncertain');
    beforeDb.close();
    expect(beforeMarker.phase).toBe('completed');
    expect(beforeRow.session_key_envelope).toMatch(/^v1\.old-key\./);

    const rotatingKeys = `${keyring('new-key', 0x66)},${keyring('old-key', 0x44)}`;
    await expect(runMigration(
      ['--db', path, '--rotate'],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: rotatingKeys },
      { migration: canonicalMigration },
    )).resolves.toMatchObject({ code: 'MANDATE_MIGRATION_ROTATED', migrated: 1 });

    const afterDb = new DatabaseSync(path, { readOnly: true });
    try {
      const afterMarker = afterDb.prepare(
        'SELECT phase, manifest_version, source_digest, target_digest, migrated_count, quarantined_count FROM mandate_migration_state WHERE id = 1',
      ).get();
      const afterRow = afterDb.prepare('SELECT * FROM mandates_v3 WHERE status = ?').get('activation_uncertain');
      expect(afterMarker).toEqual(beforeMarker);
      expect(afterRow.session_key_envelope).toMatch(/^v1\.new-key\./);
      const opened = createSecretEnvelope(parseSecretKeyring(keyring('new-key', 0x66))).open(
        afterRow.session_key_envelope,
        mandateSessionAad({
          mandateId: afterRow.mandate_id,
          approvalDigest: afterRow.approval_digest,
          policyDigest: afterRow.policy_digest,
          stellarOwner: afterRow.stellar_owner,
          kernelAddress: afterRow.kernel_address,
          sessionKeyAddress: afterRow.session_key_address,
          validUntilSeconds: afterRow.valid_until_seconds,
          bindingId: afterRow.binding_id,
        }),
      );
      expect(opened).toMatchObject({ plaintext: SESSION_PRIVATE_KEY, needsRotation: false });
    } finally {
      afterDb.close();
    }
    for (const name of readdirSync(directory).filter((entry) => entry === 'mandates.db-wal')) {
      expect(readFileSync(join(directory, name)).byteLength).toBe(0);
    }
    await expect(runMigration(
      ['--db', path, '--rotate'],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: keyring('new-key', 0x66) },
      { migration: canonicalMigration },
    )).resolves.toMatchObject({ code: 'MANDATE_MIGRATION_ALREADY_COMPLETE', migrated: 1 });
  });

  it.each([
    ['missing', (directory) => join(directory, 'does-not-exist.db'), 'MANDATE_MIGRATION_DB_NOT_FOUND'],
    ['non-regular', (directory) => directory, 'MANDATE_MIGRATION_DB_NOT_REGULAR'],
    ['unreadable', (directory) => {
      const path = join(directory, 'unreadable.db');
      writeFileSync(path, 'not a database');
      chmodSync(path, 0o000);
      return path;
    }, 'MANDATE_MIGRATION_DB_UNREADABLE'],
  ])('rejects an explicit %s --db path before migration and file creation', (_label, pathFor, code) => {
    const directory = mkdtempSync(join(tmpdir(), 'vf-task16-migration-cli-path-'));
    const path = pathFor(directory);
    const child = spawnSync(process.execPath, ['src/migrateMandateKeys.mjs', '--db', path], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        RELAYER_SESSION_KEY_ENCRYPTION_KEYS: KEYRING,
      },
      encoding: 'utf8',
    });
    if (_label === 'unreadable') chmodSync(path, 0o600);
    expect(child.status).toBe(1);
    expect(child.stdout).toBe('');
    expect(JSON.parse(child.stderr)).toEqual({ code });
    if (_label === 'missing') expect(existsSync(path)).toBe(false);
  });

  it('prints one sanitized JSON result on wrapper success with real parser config', async () => {
    const { path } = realLegacyV2Db();
    const stdout = [];
    const stderr = [];
    const output = await runMigration(
      ['--db', path],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: KEYRING },
      {
        config: REAL_CONFIG,
        output: {
          stdout: (line) => stdout.push(line),
          stderr: (line) => stderr.push(line),
        },
      },
    );
    expect(output).toMatchObject({
      code: 'MANDATE_MIGRATION_COMPLETE', migrated: 1, quarantined: 0,
    });
    expect(stderr).toEqual([]);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      code: 'MANDATE_MIGRATION_COMPLETE', migrated: 1, quarantined: 0,
    });
    expect(stdout.join('')).not.toContain(REAL_SESSION_PRIVATE_KEY);
  });

  it('prints only a stable error code on direct CLI failure', async () => {
    const { path } = legacyDb();
    const child = spawnSync(process.execPath, ['src/migrateMandateKeys.mjs', '--db', path], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        RELAYER_SESSION_KEY_ENCRYPTION_KEYS: 'not-a-keyring',
      },
      encoding: 'utf8',
    });
    expect(child.status).toBe(1);
    expect(child.stdout).toBe('');
    expect(JSON.parse(child.stderr)).toEqual({ code: 'MANDATE_MIGRATION_FAILED' });
    expect(child.stderr).not.toContain(SENTINEL);
  });

  it('requires an explicit DB path and never mutates the HTTP offline flag', async () => {
    const previous = process.env.RELAYER_OFFLINE_KEY_MIGRATION;
    delete process.env.RELAYER_OFFLINE_KEY_MIGRATION;
    await expect(runMigration([], { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: KEYRING }))
      .rejects.toMatchObject({ code: 'MANDATE_MIGRATION_INVALID_ARGS' });
    expect(process.env.RELAYER_OFFLINE_KEY_MIGRATION).toBeUndefined();
    if (previous !== undefined) process.env.RELAYER_OFFLINE_KEY_MIGRATION = previous;
  });
});

describe('real canonical parser migration config validation', () => {
  it('rejects missing config before classifying or quarantining a valid V2 row', () => {
    const { path } = realLegacyV2Db();
    expect(() => createLegacyMandateMigrationManifest(path, {
      env: { RELAYER_OFFLINE_KEY_MIGRATION: '1' },
      quarantineInvalid: true,
    })).toThrow(/config/i);

    const manifest = createLegacyMandateMigrationManifest(path, {
      env: { RELAYER_OFFLINE_KEY_MIGRATION: '1' },
      config: REAL_CONFIG,
      quarantineInvalid: true,
    });
    const cipher = createSecretEnvelope(parseSecretKeyring(KEYRING));
    expect(() => migrateLegacyMandates(path, {
      env: { RELAYER_OFFLINE_KEY_MIGRATION: '1' },
      config: undefined,
      sessionKeyCipher: cipher,
      manifest,
      quarantineInvalid: true,
    })).toThrow(/config/i);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mandates_v2'").get())
        .toEqual({ name: 'mandates_v2' });
      expect(db.prepare('SELECT COUNT(*) AS count FROM mandates_v2').get().count).toBe(1);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mandates_v3'").get())
        .toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('migrates a valid V2 row with the real parser when config is supplied', () => {
    const { path } = realLegacyV2Db();
    const options = {
      env: { RELAYER_OFFLINE_KEY_MIGRATION: '1' },
      config: REAL_CONFIG,
      quarantineInvalid: true,
    };
    const manifest = createLegacyMandateMigrationManifest(path, options);
    const result = migrateLegacyMandates(path, {
      ...options,
      manifest,
      sessionKeyCipher: createSecretEnvelope(parseSecretKeyring(KEYRING)),
    });
    expect(result).toEqual({ migrated: 1, quarantined: 0 });
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const row = db.prepare('SELECT * FROM mandates_v3').get();
      expect(row).toMatchObject({
        stellar_owner: REAL_OWNER,
        kernel_address: REAL_KERNEL.toLowerCase(),
        session_key_address: REAL_SESSION.toLowerCase(),
        status: 'activation_uncertain',
        quarantine_reason: null,
      });
    } finally {
      db.close();
    }
  });

  it('fails the CLI with a clear config error instead of quarantining a valid V2 row', () => {
    const { path, directory } = realLegacyV2Db();
    const manifestPath = join(directory, 'migration-manifest.json');
    writeFileSync(manifestPath, JSON.stringify(createLegacyMandateMigrationManifest(path, {
      env: { RELAYER_OFFLINE_KEY_MIGRATION: '1' },
      config: REAL_CONFIG,
      quarantineInvalid: true,
    })));
    const child = spawnSync(process.execPath, [
      'src/migrateMandateKeys.mjs', '--db', path, '--manifest', manifestPath, '--quarantine-invalid',
    ], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        RELAYER_SESSION_KEY_ENCRYPTION_KEYS: KEYRING,
      },
      encoding: 'utf8',
    });
    expect(child.status).toBe(1);
    expect(child.stdout).toBe('');
    expect(JSON.parse(child.stderr)).toEqual({ code: 'MANDATE_MIGRATION_CONFIG_INVALID' });
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS count FROM mandates_v2').get().count).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('real canonical parser non-classifying recovery paths', () => {
  const oldKey = keyring('old-key', 0x44);

  it('reports a completed migration without canonical config', async () => {
    const { path } = await completedRealMigration();
    const before = sessionEnvelopeForRealRow(path);
    const output = await runMigration(
      ['--db', path],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: oldKey },
      {},
    );
    expect(output).toEqual({
      code: 'MANDATE_MIGRATION_ALREADY_COMPLETE', migrated: 1, quarantined: 0,
    });
    const after = sessionEnvelopeForRealRow(path);
    expect(after.row.session_key_envelope).toBe(before.row.session_key_envelope);
    expect(before.opened).toMatchObject({ plaintext: REAL_SESSION_PRIVATE_KEY, needsRotation: false });
  });

  it('rotates a completed migration and replaces its key without canonical config', async () => {
    const { path } = await completedRealMigration();
    const db = new DatabaseSync(path, { readOnly: true });
    let beforeMarker;
    try {
      beforeMarker = db.prepare(
        'SELECT phase, manifest_version, source_digest, target_digest, migrated_count, quarantined_count FROM mandate_migration_state WHERE id = 1',
      ).get();
    } finally {
      db.close();
    }
    expect(sessionEnvelopeForRealRow(path).row.session_key_envelope).toMatch(/^v1\.old-key\./);

    const rotatingKeys = `${keyring('new-key', 0x66)},${oldKey}`;
    const output = await runMigration(
      ['--db', path, '--rotate'],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: rotatingKeys },
      {},
    );
    expect(output).toEqual({ code: 'MANDATE_MIGRATION_ROTATED', migrated: 1, quarantined: 0 });

    const dbAfter = new DatabaseSync(path, { readOnly: true });
    try {
      const marker = dbAfter.prepare(
        'SELECT phase, manifest_version, source_digest, target_digest, migrated_count, quarantined_count FROM mandate_migration_state WHERE id = 1',
      ).get();
      expect(marker).toEqual(beforeMarker);
      const row = dbAfter.prepare('SELECT * FROM mandates_v3 WHERE status = ?').get('activation_uncertain');
      expect(row.session_key_envelope).toMatch(/^v1\.new-key\./);
      const opened = createSecretEnvelope(parseSecretKeyring(keyring('new-key', 0x66))).open(
        row.session_key_envelope,
        mandateSessionAad({
          mandateId: row.mandate_id,
          approvalDigest: row.approval_digest,
          policyDigest: row.policy_digest,
          stellarOwner: row.stellar_owner,
          kernelAddress: row.kernel_address,
          sessionKeyAddress: row.session_key_address,
          validUntilSeconds: row.valid_until_seconds,
          bindingId: row.binding_id,
        }),
      );
      expect(opened).toMatchObject({ plaintext: REAL_SESSION_PRIVATE_KEY, needsRotation: false });
      expect(() => createSecretEnvelope(parseSecretKeyring(oldKey)).open(
        row.session_key_envelope,
        mandateSessionAad({
          mandateId: row.mandate_id,
          approvalDigest: row.approval_digest,
          policyDigest: row.policy_digest,
          stellarOwner: row.stellar_owner,
          kernelAddress: row.kernel_address,
          sessionKeyAddress: row.session_key_address,
          validUntilSeconds: row.valid_until_seconds,
          bindingId: row.binding_id,
        }),
      )).toThrow();
    } finally {
      dbAfter.close();
    }
  });

  it('reports not-needed for an empty database without canonical config', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'vf-task16-migration-not-needed-'));
    const path = join(directory, 'mandates.db');
    const db = new DatabaseSync(path);
    db.close();
    const output = await runMigration(
      ['--db', path],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: oldKey },
      {},
    );
    expect(output).toEqual({ code: 'MANDATE_MIGRATION_NOT_NEEDED', migrated: 0, quarantined: 0 });
  });

  it('resumes pending cleanup without canonical config', async () => {
    const { path } = legacyV2Db();
    seedPendingMigration(path, { keyringValue: oldKey });
    const output = await runMigration(
      ['--db', path],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: oldKey },
      {},
    );
    expect(output).toEqual({
      code: 'MANDATE_MIGRATION_CLEANUP_RESUMED', migrated: 1, quarantined: 0,
    });
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(db.prepare('SELECT phase FROM mandate_migration_state WHERE id = 1').get())
        .toEqual({ phase: 'completed' });
    } finally {
      db.close();
    }
  });

  it('still rejects a database that needs row classification when config is unavailable', async () => {
    const { path } = realLegacyV2Db();
    await expect(runMigration(
      ['--db', path],
      { RELAYER_SESSION_KEY_ENCRYPTION_KEYS: oldKey },
      {},
    )).rejects.toMatchObject({ code: 'MANDATE_MIGRATION_CONFIG_INVALID' });
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS count FROM mandates_v2').get().count).toBe(1);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mandates_v3'").get())
        .toBeUndefined();
    } finally {
      db.close();
    }
  });
});
