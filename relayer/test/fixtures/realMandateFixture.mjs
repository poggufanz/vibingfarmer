import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Keypair } from '@stellar/stellar-sdk';
import { concatHex, encodeAbiParameters, pad, slice, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ParamCondition, toCallPolicy, toTimestampPolicy } from '@zerodev/permissions/policies';

export const REAL_NOW_SECONDS = 2_000_000_000;
export const REAL_VALID_UNTIL = REAL_NOW_SECONDS + 7_200;
export const REAL_OWNER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
export const REAL_KERNEL = `0x${'11'.repeat(20)}`;
export const REAL_SESSION_PRIVATE_KEY = `0x${'22'.repeat(32)}`;
export const REAL_SESSION = privateKeyToAccount(REAL_SESSION_PRIVATE_KEY).address;
export const REAL_CALL_POLICY = '0x9a52283276A0ec8740DF50bF01B28A80D880eaf2';
export const REAL_TIMESTAMP_POLICY = '0xB9f8f524bE6EcD8C945b1b87f9ae5C192FdCE20F';
export const REAL_ECDSA_SIGNER = '0x6A6F069E2a08c2468e7724Ab3250CdBFBA14D4FF';
export const REAL_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const REAL_ROUTER = '0xF80aa8F571E6d24Ea72F051Fc6F9A9C516727B6d';
const REAL_PERMISSION_FLAG = '0x0000';

export const REAL_POLICY = Object.freeze({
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

export const REAL_CONFIG = Object.freeze({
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

export function realSerializedApproval() {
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

export function createRealLegacyV2Db(path) {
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
}
