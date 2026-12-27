import assert from 'node:assert/strict'
import { test } from 'node:test'
import { missingChainEnv, parseWhaleReason } from './console-demo.mjs'

test('parseWhaleReason defaults only when the argument is omitted', () => {
  assert.equal(parseWhaleReason(undefined), 2)
  assert.equal(parseWhaleReason('1'), 1)
  assert.equal(parseWhaleReason('2'), 2)
  assert.equal(parseWhaleReason('3'), 3)
})

test('parseWhaleReason rejects invalid and zero reasons instead of defaulting to 2', () => {
  for (const arg of ['abc', '0', '4', '2.5', '', '02']) {
    assert.throws(() => parseWhaleReason(arg), /unknown reason/)
  }
})

test('missingChainEnv requires STRATEGY_1 so rebalance never submits an undefined source', () => {
  const complete = {
    SOROBAN_RPC_URL: 'https://rpc.example',
    NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
    VAULT_ADDRESS: 'CVAULT',
    POOL_1: 'CPOOL',
    USDC: 'CUSDC',
    STELLAR_KEEPER_SECRET: 'S...',
    STRATEGY_1: 'CSTRAT',
  }
  assert.deepEqual(missingChainEnv(complete), [])
  assert.deepEqual(missingChainEnv({ ...complete, STRATEGY_1: '' }), ['STRATEGY_1'])
})
