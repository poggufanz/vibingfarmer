import { afterEach, describe, expect, it, vi } from 'vitest';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { main } from '../../smoke/smoke-farm.mjs';
import { canonicalizeExpectation } from '../../src/store.mjs';
import { BASE_SEPOLIA } from '../../src/cctp/constants.mjs';

const SMART_ACCOUNT = '0x00000000000000000000000000000000000000aa';
const STELLAR_TOKEN_MESSENGER = 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP';
const STELLAR_USDC_SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const YIELD_ROUTER = '0xF80aa8F571E6d24Ea72F051FcF6F9A9C516727B6d';

const STELLAR_PASSPHRASE = 'Test SDF Network ; September 2015';
const EVM_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

function activeConfig(overrides = {}) {
  return {
    base: {
      chain: { id: 84532 },
      rpcUrl: 'https://sepolia.base.org',
      bundlerRpcUrl: 'https://bundler.example',
      yieldRouterAddress: YIELD_ROUTER,
      usdcAddress: EVM_USDC,
      baseCrossChainAvailable: true,
      unavailableReason: null,
      ...overrides.base,
    },
    stellar: {
      server: { fake: 'stellar-rpc' },
      passphrase: STELLAR_PASSPHRASE,
      tokenMessengerMinter: STELLAR_TOKEN_MESSENGER,
      usdcSac: STELLAR_USDC_SAC,
      ...overrides.stellar,
    },
    domains: { stellar: 27, base: 6 },
    ...overrides,
  };
}

function smokeEnv(publicKey) {
  return {
    SMOKE_STELLAR_SECRET: Keypair.random().secret(),
    SMOKE_STELLAR_PUBLIC: publicKey,
    SMOKE_SESSION_APPROVAL: 'approval-blob',
    SMOKE_SESSION_PRIVKEY: `0x${'11'.repeat(32)}`,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('smoke-farm', () => {
  it.each([
    ['false', { baseCrossChainAvailable: false }],
    ['missing', { baseCrossChainAvailable: undefined }],
    ['truthy non-boolean', { baseCrossChainAvailable: 'true' }],
  ])('stops before any Stellar burn when Base availability is %s', async (_label, baseOverride) => {
    const approveAndBurnStellar = vi.fn(async () => {
      throw new Error('approveAndBurnStellar must not run while Base is unavailable');
    });
    const reconstructSessionClient = vi.fn();
    const createOrchestrator = vi.fn();
    const createWatcher = vi.fn();
    const createFarmFlow = vi.fn();
    const loadConfig = vi.fn(() => ({
      base: {
        baseCrossChainAvailable: baseOverride.baseCrossChainAvailable,
        unavailableReason: 'Hardened Base deployment is not active.',
      },
    }));

    await expect(
      main({
        env: {},
        deps: {
          loadConfig,
          approveAndBurnStellar,
          reconstructSessionClient,
          createOrchestrator,
          createWatcher,
          createFarmFlow,
          Keypair: { fromSecret: vi.fn() },
          writeFileSync: vi.fn(),
        },
      }),
    ).rejects.toThrow(
      /Base cross-chain route is not active.*Hardened Base deployment is not active/i,
    );

    expect(loadConfig).toHaveBeenCalledTimes(1);
    expect(approveAndBurnStellar).not.toHaveBeenCalled();
    expect(reconstructSessionClient).not.toHaveBeenCalled();
    expect(createOrchestrator).not.toHaveBeenCalled();
    expect(createWatcher).not.toHaveBeenCalled();
    expect(createFarmFlow).not.toHaveBeenCalled();
  });

  it('forwards baseCrossChainAvailable to the orchestrator and gives farm() a canonical expectation', async () => {
    const smokeKey = Keypair.random();
    const burnTxHash = 'ab'.repeat(32);
    const farm = vi.fn(async () => ({
      mintResult: { status: 'minted', mintTxHash: '0x' + 'cd'.repeat(32) },
      depositResults: [{ status: 'fulfilled' }],
    }));
    const reconstructSessionClient = vi.fn(async () => ({
      account: { address: SMART_ACCOUNT },
    }));
    const createOrchestrator = vi.fn(() => ({ orchestrator: true }));
    const createWatcher = vi.fn(() => ({ watcher: true }));
    const createFarmFlow = vi.fn(() => ({ farm }));
    const writeFileSync = vi.fn();
    const approveAndBurnStellar = vi.fn(async () => burnTxHash);
    const config = activeConfig();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await main({
      env: smokeEnv(smokeKey.publicKey()),
      deps: {
        loadConfig: vi.fn(() => config),
        Keypair: { fromSecret: vi.fn(() => smokeKey) },
        approveAndBurnStellar,
        reconstructSessionClient,
        createWatcher,
        createOrchestrator,
        createFarmFlow,
        writeFileSync,
      },
    });

    expect(approveAndBurnStellar).toHaveBeenCalledTimes(1);
    expect(createOrchestrator).toHaveBeenCalledWith(expect.objectContaining({
      baseCrossChainAvailable: true,
    }));
    expect(farm).toHaveBeenCalledTimes(1);
    const farmArgs = farm.mock.calls[0][0];
    expect(farmArgs).toMatchObject({
      burnTxHash,
      execId: `smoke-farm-${burnTxHash}`,
      approval: 'approval-blob',
    });

    const expectedMessageSender = `0x${Buffer.from(
      StrKey.decodeEd25519PublicKey(smokeKey.publicKey()),
    ).toString('hex')}`;
    const expectedBurnToken = `0x${Buffer.from(StrKey.decodeContract(STELLAR_USDC_SAC)).toString('hex')}`;
    const expectedSender = `0x${Buffer.from(
      StrKey.decodeContract(STELLAR_TOKEN_MESSENGER),
    ).toString('hex')}`;
    expect(farmArgs.expectation).toEqual({
      version: 1,
      direction: 'stellar-to-base',
      sourceDomain: 27,
      destinationDomain: 6,
      sender: expectedSender,
      recipient: `0x${'00'.repeat(12)}${BASE_SEPOLIA.tokenMessengerV2.slice(2).toLowerCase()}`,
      destinationCaller: `0x${'00'.repeat(32)}`,
      burnToken: expectedBurnToken,
      mintRecipient: `0x${'00'.repeat(12)}${SMART_ACCOUNT.slice(2).toLowerCase()}`,
      messageSender: expectedMessageSender,
      amount: '1000000',
      burnUnits7: '10000000',
      maxFee: '0',
      minFinalityThreshold: 2000,
      hookData: '0x',
    });
    expect(() => canonicalizeExpectation(farmArgs.expectation)).not.toThrow();
    expect(writeFileSync).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalled();
  });
});
