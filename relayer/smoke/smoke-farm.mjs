// Live testnet smoke for the forward leg: simulates the user's burn (approveAndBurnStellar,
// dev-only), then drives the SAME farm() the production API will call. Requires SMOKE_* env
// vars (a throwaway dev keypair playing the "user") in addition to the relayer's own config.
// Requires an SP3 mandate approval already produced (SMOKE_SESSION_APPROVAL) and the ZeroDev
// paymaster's gas-sponsorship policy configured for Base Sepolia (deploy-checklist item).
// Refuses to burn any Stellar USDC unless the approved Base cross-chain route is active.
// Run: node --env-file=.dev.vars smoke/smoke-farm.mjs
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { loadConfig } from '../src/config.mjs';
import { approveAndBurnStellar } from '../src/cctp/forward.mjs';
import { createWatcher } from '../src/cctp/watcher.mjs';
import { createOrchestrator } from '../src/base/orchestrator.mjs';
import { createFarmFlow } from '../src/flows/farm.mjs';
import { reconstructSessionClient } from '../src/base/session.mjs';
import {
  MIN_FINALITY_STANDARD,
  MAX_FEE_STANDARD,
  BASE_SEPOLIA,
} from '../src/cctp/constants.mjs';
import { canonicalizeExpectation } from '../src/store.mjs';
import deployments from '../../deployments/base-sepolia.json' with { type: 'json' };

const BURN_AMOUNT_7DP = 10_000_000n; // 1.0 USDC at 7dp -> bridges to 1.0 USDC (1_000_000 at 6dp)
const APPROVE_ALLOWANCE_7DP = 100_000_000n;
const BURN_AMOUNT_6DP = BURN_AMOUNT_7DP / 10n;

const need = (env, k) => {
  if (!env[k] || /FILL_ME/.test(env[k])) throw new Error(`env ${k} missing/unfilled`);
  return env[k];
};

function stellarAddressBytes32(address, field) {
  if (StrKey.isValidContract(address)) {
    return `0x${Buffer.from(StrKey.decodeContract(address)).toString('hex')}`;
  }
  if (StrKey.isValidEd25519PublicKey(address)) {
    return `0x${Buffer.from(StrKey.decodeEd25519PublicKey(address)).toString('hex')}`;
  }
  throw new Error(`${field} must be a canonical Stellar address`);
}

function evmAddressBytes32(address, field) {
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(`${field} must be an EVM address`);
  }
  return `0x${'00'.repeat(12)}${address.slice(2).toLowerCase()}`;
}

/**
 * Build the immutable canonical CCTP expectation for the direct Stellar burn this smoke makes,
 * using the exact schema farm() forwards to watcher.relayMint(). Validated through
 * canonicalizeExpectation before any transaction is sent so malformed fields fail pre-burn.
 */
export function buildFarmSmokeExpectation({
  config,
  sourcePub,
  mintRecipient,
  burnUnits7 = BURN_AMOUNT_7DP,
}) {
  const expectation = {
    version: 1,
    direction: 'stellar-to-base',
    sourceDomain: config.domains.stellar,
    destinationDomain: config.domains.base,
    sender: stellarAddressBytes32(config.stellar.tokenMessengerMinter, 'tokenMessengerMinter'),
    recipient: evmAddressBytes32(BASE_SEPOLIA.tokenMessengerV2, 'baseTokenMessenger'),
    destinationCaller: `0x${'00'.repeat(32)}`,
    burnToken: stellarAddressBytes32(config.stellar.usdcSac, 'usdcSac'),
    mintRecipient: evmAddressBytes32(mintRecipient, 'mintRecipient'),
    messageSender: stellarAddressBytes32(sourcePub, 'sourcePub'),
    amount: (burnUnits7 / 10n).toString(10),
    burnUnits7: burnUnits7.toString(10),
    maxFee: MAX_FEE_STANDARD.toString(10),
    minFinalityThreshold: MIN_FINALITY_STANDARD,
    hookData: '0x',
  };
  return Object.freeze(canonicalizeExpectation(expectation));
}

const DEFAULT_DEPS = {
  loadConfig,
  Keypair,
  approveAndBurnStellar,
  reconstructSessionClient,
  createWatcher,
  createOrchestrator,
  createFarmFlow,
  writeFileSync,
};

export async function main({ env = process.env, deps = {} } = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  const config = d.loadConfig(env);
  if (config.base?.baseCrossChainAvailable !== true) {
    const reason = config.base?.unavailableReason ? ` (${config.base.unavailableReason})` : '';
    throw new Error(
      `Base cross-chain route is not active${reason}; aborting before the Stellar burn. `
      + 'Enable the approved hardened Base deployment before running smoke-farm.',
    );
  }

  const smokeKp = d.Keypair.fromSecret(need(env, 'SMOKE_STELLAR_SECRET'));
  const smokePub = need(env, 'SMOKE_STELLAR_PUBLIC');
  const approval = need(env, 'SMOKE_SESSION_APPROVAL'); // from smoke/mint-mandate.mjs (or an SP3 ceremony)
  const sessionPrivateKey = need(env, 'SMOKE_SESSION_PRIVKEY');
  const pool = deployments.yieldRouter.allowedPools[0];

  // The bridged USDC must land where the deposit runs FROM: the ZeroDev smart account, not the
  // relayer EOA. Reconstruct the session client to learn that address, then burn to it.
  const sessionClient = await d.reconstructSessionClient({
    chain: config.base.chain, rpcUrl: config.base.rpcUrl, bundlerRpcUrl: config.base.bundlerRpcUrl,
    approval, sessionPrivateKey,
  });
  const smartAccount = sessionClient.account.address;
  console.log('  smart account (mint recipient):', smartAccount, '| pool:', pool);

  // Build + validate the full canonical expectation BEFORE sending any Stellar transaction.
  const expectation = buildFarmSmokeExpectation({
    config,
    sourcePub: smokePub,
    mintRecipient: smartAccount,
  });

  console.log('[1/3] Stellar burn (simulating the user passkey signature)...');
  const burnTxHash = await d.approveAndBurnStellar({
    server: config.stellar.server, kp: smokeKp, sourcePub: smokePub, passphrase: config.stellar.passphrase,
    tokenMessengerMinter: config.stellar.tokenMessengerMinter, usdcSac: config.stellar.usdcSac,
    amount7dp: BURN_AMOUNT_7DP, allowance7dp: APPROVE_ALLOWANCE_7DP,
    baseRecipient: smartAccount,
    destDomain: config.domains.base, minFinality: MIN_FINALITY_STANDARD, maxFee: MAX_FEE_STANDARD,
  });
  console.log('  burn tx:', burnTxHash);

  const watcher = d.createWatcher(config);
  const orchestrator = d.createOrchestrator({
    chain: config.base.chain, rpcUrl: config.base.rpcUrl, bundlerRpcUrl: config.base.bundlerRpcUrl,
    yieldRouterAddress: config.base.yieldRouterAddress, usdcAddress: config.base.usdcAddress, sessionPrivateKey,
    baseCrossChainAvailable: config.base.baseCrossChainAvailable,
  });
  const { farm } = d.createFarmFlow({ watcher, orchestrator, domains: config.domains });

  console.log('[2-3/3] relay mint + dispatch deposits...');
  const result = await farm({
    burnTxHash, execId: `smoke-farm-${burnTxHash}`, approval, expectation,
    allocations: [{ pool, amount: BURN_AMOUNT_6DP, minShares: 1n }], // deposit the 1.0 USDC (6dp) that bridged
  });

  const summary = `## Farm smoke — ${new Date().toISOString()}\n- Stellar burn: ${burnTxHash}\n- Base mint: ${result.mintResult.mintTxHash} (${result.mintResult.status})\n- Deposits: ${JSON.stringify(result.depositResults)}\n`;
  d.writeFileSync(new URL('../SMOKE.md', import.meta.url), summary, { flag: 'a' });
  console.log(summary);
  return result;
}

const isDirectRun = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirectRun) {
  main().catch((e) => { console.error('SMOKE FAILED:', e?.message || e); process.exitCode = 1; });
}
