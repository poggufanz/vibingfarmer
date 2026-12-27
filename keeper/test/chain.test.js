// keeper/test/chain.test.js — pure-helper unit tests for chain.js's RPC-free math (T2 Fix 2:
// real pending-interest so the MIN_COMPOUND gate in decide.js's decideCompound stops being dead).
// No RPC, no @stellar/stellar-sdk network calls — computePendingInterest is a plain function of
// (positions, reserveIndex, bRate, principal).
import http from 'node:http';
import { describe, it, expect, vi } from 'vitest';
import {
  rpc,
  Keypair,
  Account,
  Address,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  computePendingInterest,
  computeStrategyLiquidity,
  readLifeboatChainState,
  submit,
} from '../src/chain.js';

const SCALAR_12 = 1_000_000_000_000n;
const U7 = 10_000_000n;

describe('computePendingInterest', () => {
  it('computes live bToken valuation (bTokenAmount * bRate / SCALAR_12) minus book principal', () => {
    const positions = { supply: { 3: 100_0000000n } }; // reserve index 3 -> 100 bToken units
    const bRate = 1_050_000_000_000n; // 1.05x (SCALAR_12 scale) — 5% appreciation since supply
    const principal = 100_0000000n; // 100 units originally supplied (blend_strategy.rs balance())
    expect(computePendingInterest(positions, 3, bRate, principal)).toBe(5_0000000n);
  });

  it('clamps to 0n on a pool shortfall (live value below book principal)', () => {
    const positions = { supply: { 3: 100_0000000n } };
    const bRate = 950_000_000_000n; // 0.95x — live value dropped below principal
    const principal = 100_0000000n;
    expect(computePendingInterest(positions, 3, bRate, principal)).toBe(0n);
  });

  it('treats a missing reserve-index entry as zero bToken balance rather than throwing', () => {
    const positions = { supply: {} };
    expect(computePendingInterest(positions, 3, SCALAR_12, 0n)).toBe(0n);
  });

  it('tolerates a null positions object without throwing (best-effort caller already degrades to 0n on RPC failure — this proves the pure fn itself is equally safe)', () => {
    expect(computePendingInterest(null, 3, SCALAR_12, 0n)).toBe(0n);
  });

  it('indexes positions.supply by a plain-number reserveIndex against string-keyed entries, matching scValToNative\'s Object.fromEntries decoding of a Blend Map<u32, i128>', () => {
    const positions = { supply: { '7': 250_0000000n } };
    expect(computePendingInterest(positions, 7, SCALAR_12, 200_0000000n)).toBe(50_0000000n);
  });
});

describe('computeStrategyLiquidity — mirrors blend_strategy partial-withdraw cap', () => {
  const reserve = ({ bSupply, bRate, dSupply, dRate }) => ({
    data: { b_supply: bSupply, b_rate: bRate, d_supply: dSupply, d_rate: dRate },
  });

  it('caps at utilization boundary at par b_rate=1e12', () => {
    const liq = computeStrategyLiquidity(
      reserve({
        bSupply: 100n * U7,
        bRate: SCALAR_12,
        dSupply: 95n * U7,
        dRate: SCALAR_12,
      }),
      100n * U7,
      5n * U7,
    );
    // required = ceil(95e7 * 1e7 / 9999999) = 95000096;
    // min_b_supply = ceil(95000096 * 1e12 / 1e12) = 95000096;
    // cap = floor((100e7 - 95000096) * 1e12 / 1e12) = 49999904
    expect(liq).toEqual({
      position: 100n * U7,
      free: 49_999_904n,
      withdrawable: 49_999_904n,
    });
  });

  it('handles b_rate below 1 (0.9e12)', () => {
    const liq = computeStrategyLiquidity(
      reserve({
        bSupply: 100n * U7,
        bRate: 900_000_000_000n,
        dSupply: 85n * U7,
        dRate: SCALAR_12,
      }),
      100n * U7,
      15n * U7,
    );
    // required=85000086; min_b_supply=calc ceil(85000086*1e12/0.9e12)=944444540;
    // cap=floor((100e7-944444540)*0.9)=49999914; cash 15e7
    expect(liq).toEqual({
      position: 90n * U7,
      free: 49_999_914n,
      withdrawable: 49_999_914n,
    });
  });

  it('handles b_rate above 1 (1.1e12) using exact Blend bToken conversions', () => {
    const liq = computeStrategyLiquidity(
      reserve({
        bSupply: 100n * U7,
        bRate: 1_100_000_000_000n,
        dSupply: 100n * U7,
        dRate: SCALAR_12,
      }),
      100n * U7,
      10n * U7,
    );
    // required=1000000101; min_b_supply=ceil(1000000101*1e12/1.1e12)=909091001;
    // cap=floor((100e7-909091001)*1.1)=99999898; cash 10e7
    expect(liq).toEqual({
      position: 110n * U7,
      free: 99_999_898n,
      withdrawable: 99_999_898n,
    });
  });

  it('ignores utilization when there are zero borrows: cash and position only', () => {
    const liq = computeStrategyLiquidity(
      reserve({
        bSupply: 100n * U7,
        bRate: SCALAR_12,
        dSupply: 0n,
        dRate: SCALAR_12,
      }),
      100n * U7,
      2n * U7,
    );
    expect(liq).toEqual({
      position: 100n * U7,
      free: 2n * U7,
      withdrawable: 2n * U7,
    });
  });

  it('caps withdrawable at the strategy position', () => {
    const liq = computeStrategyLiquidity(
      reserve({
        bSupply: 100n * U7,
        bRate: SCALAR_12,
        dSupply: 0n,
        dRate: SCALAR_12,
      }),
      5n * U7,
      20n * U7,
    );
    expect(liq).toEqual({ position: 5n * U7, free: 20n * U7, withdrawable: 5n * U7 });
  });

  it('clamps to zero when the utilization cap is negative', () => {
    const liq = computeStrategyLiquidity(
      reserve({
        bSupply: 100n * U7,
        bRate: SCALAR_12,
        dSupply: 100n * U7,
        dRate: SCALAR_12,
      }),
      100n * U7,
      100n * U7,
    );
    expect(liq).toEqual({ position: 100n * U7, free: 0n, withdrawable: 0n });
  });

  it('returns null on malformed/negative pool data (read failure)', () => {
    expect(
      computeStrategyLiquidity(
        reserve({
          bSupply: 100n * U7,
          bRate: SCALAR_12,
          dSupply: -1n,
          dRate: SCALAR_12,
        }),
        100n * U7,
        1n,
      ),
    ).toBeNull();
    expect(computeStrategyLiquidity(null, 0n, 0n)).toBeNull();
    expect(
      computeStrategyLiquidity({ data: { b_rate: 'garbage' } }, 0n, 0n),
    ).toBeNull();
  });
});

// Real testnet protocol 30 ledger (sequence 6443805) captured from getLatestLedger.
// metadataXdr is synthetic: a minimal v0 LedgerCloseMeta with a neutral StellarValue ext,
// present only because the SDK response parser unconditionally decodes metadataXdr (the
// real 577KB metadataXdr is deliberately not copied here). headerXdr is the real header
// whose StellarValue ext member 3 (stellarValueSignedMs) 16.0.1 cannot decode.
const PROTOCOL_30_LEDGER = {
  id: '6127115b319b7afd1b0a84a1d1425159cf40030e2d113ce7b6e8e15039655f97',
  protocolVersion: 30,
  sequence: 6443805,
  closeTime: '1798242684',
  headerXdr:
    'AAAAHrI3Isf921gN08a+t/F4hQCg0Jzm2bZMmk/SDxe/22M5Jbc09WnTDxE8PflY96nYox7SbTuOMNRcKHJid8pj1fEAAAAAay8BfAAAAAAAAAADAAABoq+d0BcAAAAAqCTNGLyddQZNKZpbW6ykO8OqLzJpOBU9jC+btctt8DMAAABApXNDCQuU3Tuo2HsU3Ax3sg1++gBr2pyaqSfX5R6SECo6J9Zgl0i43ONszERSbmFzZuGaVfPc95fNxdCH08LcAgxx8fcIqLnjJmwd2Va1Y8jWG1bM19BC2zil5qSq610w8QlFC5CD82pCV+CDSptJcwIWk0jmrzx/OcLIwsyQE/sAYlMdDeC2s6dkAAAAAHSBRn0PiAAAAAAAAAAAABZCPAAAAGQATEtAAAAAyO+dQiOuOkIeQuKZI8EIw/KL44iJpsToNoVV2eup6n1XMph4YT2vmt94WYqZClGcuw4GOEFOYgmzMKPN6vdeBXob/S4Ol5iUjZkLLzDbNJt2ZEvTRY4q1wKSSGRm3LkiudagLr30gwHyZqrZeJzjR4hxJnYj1fqpC48clitFun9VAAAAAA==',
  metadataXdr:
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHrI3Isf921gN08a+t/F4hQCg0Jzm2bZMmk/SDxe/22M5Jbc09WnTDxE8PflY96nYox7SbTuOMNRcKHJid8pj1fEAAAAAay8BfAAAAAAAAAAADHHx9wioueMmbB3ZVrVjyNYbVszX0ELbOKXmpKrrXTDxCUULkIPzakJX4INKm0lzAhaTSOavPH85wsjCzJAT+wBiUx0N4Lazp2QAAAAAdIFGfQ+IAAAAAAAAAAAAFkI8AAAAZABMS0AAAADI751CI646Qh5C4pkjwQjD8ovjiImmxOg2hVXZ66nqfVcymHhhPa+a33hZipkKUZy7DgY4QU5iCbMwo83q914Fehv9Lg6XmJSNmQsvMNs0m3ZkS9NFjirXApJIZGbcuSK51qAuvfSDAfJmqtl4nONHiHEmdiPV+qkLjxyWK0W6f1UAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
};

describe('rpc.Server.getLatestLedger protocol 30', () => {
  it('decodes the protocol 30 headerXdr and returns sequence and closeTime', async () => {
    let seenMethod;
    const httpServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        seenMethod = JSON.parse(body).method;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: PROTOCOL_30_LEDGER }));
      });
    });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const { port } = httpServer.address();
    try {
      const server = new rpc.Server(`http://127.0.0.1:${port}`, { allowHttp: true });
      const latest = await server.getLatestLedger();
      expect(seenMethod).toBe('getLatestLedger');
      expect(latest.sequence).toBe(6443805);
      expect(latest.closeTime).toBe('1798242684');
      expect(latest.protocolVersion).toBe(30);
      expect(latest.headerXdr.ledgerVersion()).toBe(30);
    } finally {
      httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(resolve));
    }
  });
});

describe('simulation account reads', () => {
  const env = {
    SOROBAN_RPC_URL: 'https://127.0.0.1:1',
    STELLAR_KEEPER_SECRET: Keypair.random().secret(),
    NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
    VAULT_ADDRESS: 'CDWHNHIHOGBPXAK23NCU37BCXRRHCNNCEG6IPE4Q7FXBYLTJ7UYYKM77',
    POOL_1: 'CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF',
    USDC: 'CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU',
  };

  it('reads the source account at most once per lifecycle tick across simulations', async () => {
    const getAccount = vi.fn(async (id) => new Account(id, '7'));
    const simulate = vi.fn(async () => ({ error: 'read unavailable' }));
    const getAccountSpy = vi.spyOn(rpc.Server.prototype, 'getAccount').mockImplementation(getAccount);
    const simulateSpy = vi
      .spyOn(rpc.Server.prototype, 'simulateTransaction')
      .mockImplementation(simulate);
    try {
      await expect(readLifeboatChainState(env)).rejects.toThrow(/simulate .* failed/);
      expect(simulate.mock.calls.length).toBeGreaterThan(1);
      expect(getAccount).toHaveBeenCalledTimes(1);
    } finally {
      getAccountSpy.mockRestore();
      simulateSpy.mockRestore();
    }
  });

  it('submit still fetches a fresh account for every real transaction', async () => {
    let seq = 10;
    const getAccount = vi.fn(async (id) => new Account(id, String(++seq)));
    const prepare = vi.fn(async () => {
      throw new Error('prepare stop');
    });
    const getAccountSpy = vi.spyOn(rpc.Server.prototype, 'getAccount').mockImplementation(getAccount);
    const prepareSpy = vi.spyOn(rpc.Server.prototype, 'prepareTransaction').mockImplementation(prepare);
    try {
      await expect(submit(env, { type: 'resume' })).rejects.toThrow(/prepare stop/);
      await expect(submit(env, { type: 'resume' })).rejects.toThrow(/prepare stop/);
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(getAccount).toHaveBeenCalledTimes(2);
    } finally {
      getAccountSpy.mockRestore();
      prepareSpy.mockRestore();
    }
  });
});

describe('readLifeboatChainState - multiple pools and shared strategy pools', () => {
  const U7 = 10_000_000n;
  const USDC = 'CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU';
  const VAULT = 'CDWHNHIHOGBPXAK23NCU37BCXRRHCNNCEG6IPE4Q7FXBYLTJ7UYYKM77';
  const POOL_1 = 'CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF';
  const POOL_2 = 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP';
  const STRATEGY_1 = 'CAR7XFFRKMUYSERYBSLQ4LXRY2E2W7G7WG4VQI55FWLSJWQVLNTAFVBE';
  const STRATEGY_2 = 'CB675TTSFM6COTGHGB7K2I7IODPQ3HTHOTTTXU2LJHXXNGTS45NOTRSE';

  function reserve({ bSupply, dSupply }) {
    return {
      data: {
        b_supply: bSupply,
        b_rate: SCALAR_12,
        d_supply: dSupply,
        d_rate: SCALAR_12,
      },
    };
  }

  function mockChain({ poolCash, reserves, strategyPositions, registeredStrategies }) {
    const positions = new Map(Object.entries(strategyPositions));
    const simulate = vi.fn(async (tx) => {
      const inv = tx.operations[0].func.invokeContract();
      const contract = Address.fromScAddress(inv.contractAddress()).toString();
      const method = inv.functionName().toString();
      const args = inv.args().map((arg) => scValToNative(arg));
      const reply = (retval) => ({ result: { retval } });
      if (contract === VAULT && method === 'strategies') {
        return reply(xdr.ScVal.scvVec(registeredStrategies.map((s) => Address.fromString(s).toScVal())));
      }
      if (contract === VAULT && method === 'lifeboat_state') {
        return reply(nativeToScVal({ derisked: false, mandate_expiry: 9_999_999_999n }));
      }
      if (contract === VAULT && method === 'pending_upgrade') {
        return { result: {} };
      }
      if (contract === USDC && method === 'balance') {
        return reply(nativeToScVal(poolCash[args[0]], { type: 'i128' }));
      }
      if ((contract === POOL_1 || contract === POOL_2) && method === 'get_reserve_list') {
        return reply(xdr.ScVal.scvVec([Address.fromString(USDC).toScVal()]));
      }
      if ((contract === POOL_1 || contract === POOL_2) && method === 'get_reserve') {
        const r = reserves[contract];
        return reply(nativeToScVal({
          data: {
            b_supply: r.bSupply,
            b_rate: SCALAR_12,
            d_supply: r.dSupply,
            d_rate: SCALAR_12,
          },
        }));
      }
      if ((contract === POOL_1 || contract === POOL_2) && method === 'get_positions') {
        const bTokens = positions.get(`${contract}:${args[0]}`) ?? 0n;
        return reply(nativeToScVal({ supply: { 0: bTokens } }));
      }
      throw new Error(`unexpected simulation ${contract}.${method}(${args.join(',')})`);
    });
    const getAccount = vi.fn(async (id) => new Account(id, '1'));
    const getLatestLedger = vi.fn(async () => ({ sequence: 1, closeTime: '1000' }));
    const simulateSpy = vi.spyOn(rpc.Server.prototype, 'simulateTransaction').mockImplementation(simulate);
    const accountSpy = vi.spyOn(rpc.Server.prototype, 'getAccount').mockImplementation(getAccount);
    const ledgerSpy = vi
      .spyOn(rpc.Server.prototype, 'getLatestLedger')
      .mockImplementation(getLatestLedger);
    return () => {
      simulateSpy.mockRestore();
      accountSpy.mockRestore();
      ledgerSpy.mockRestore();
    };
  }

  function envFor({ pool2 = POOL_2 } = {}) {
    return {
      SOROBAN_RPC_URL: 'https://127.0.0.1:1',
      STELLAR_KEEPER_SECRET: Keypair.random().secret(),
      NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
      VAULT_ADDRESS: VAULT,
      USDC,
      STRATEGY_1,
      STRATEGY_2,
      POOL_1,
      ...(pool2 ? { POOL_2: pool2 } : {}),
    };
  }

  it('does not double-count free liquidity when two strategies share one pool', async () => {
    const restore = mockChain({
      poolCash: { [POOL_1]: 30n * U7 },
      reserves: { [POOL_1]: { bSupply: 100n * U7, dSupply: 0n } },
      strategyPositions: {
        [`${POOL_1}:${STRATEGY_1}`]: 100n * U7,
        [`${POOL_1}:${STRATEGY_2}`]: 100n * U7,
      },
      registeredStrategies: [STRATEGY_1, STRATEGY_2],
    });
    try {
      const state = await readLifeboatChainState(envFor({ pool2: POOL_1 }));
      expect(state.remaining).toBe(200n * U7);
      expect(state.freeLiquidity).toBe(30n * U7);
      expect(state.withdrawable).toBe(30n * U7);
      expect(state.availableLiquidity).toBe(30n * U7);
    } finally {
      restore();
    }
  });

  it('surfaces pool 2 utilization and liquidity instead of reading POOL_1 only', async () => {
    const restore = mockChain({
      poolCash: { [POOL_1]: 30n * U7, [POOL_2]: 20n * U7 },
      reserves: {
        [POOL_1]: { bSupply: 100n * U7, dSupply: 40n * U7 },
        [POOL_2]: { bSupply: 100n * U7, dSupply: 96n * U7 },
      },
      strategyPositions: {
        [`${POOL_1}:${STRATEGY_1}`]: 100n * U7,
        [`${POOL_2}:${STRATEGY_2}`]: 100n * U7,
      },
      registeredStrategies: [STRATEGY_1, STRATEGY_2],
    });
    try {
      const state = await readLifeboatChainState(envFor());
      expect(state.utilizationBps).toBe(9600);
      expect(state.availableLiquidity).toBe(50n * U7);
      expect(state.remaining).toBe(200n * U7);
    } finally {
      restore();
    }
  });
});
