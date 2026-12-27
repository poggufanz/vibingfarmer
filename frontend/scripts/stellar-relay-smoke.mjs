// Live testnet proof of the fee-bump relay. NOT part of `vitest run`.
// Run: node scripts/stellar-relay-smoke.mjs   (needs a funded STELLAR_RELAYER_SECRET in env)
//
// 1. Generate + friendbot-fund a throwaway inner-source account.
// 2. Build an ALLOWLISTED operation — a pinned smart-account createContractV2 deploy — as the
//    inner tx, simulate+assemble, and sign it with the throwaway source.
// 3. feeBumpAndSubmit() runs the REAL relay guard (loadStellarRelayConfig facts + classic-source
//    signature auth) with no bypass, wraps the tx (relayer pays the fee), and submits.
// 4. Assert SUCCESS + the relayer's XLM dropped while the inner source's XLM is unchanged.
//
// Balance reads go through Horizon (the Soroban rpc.Server.getAccount returns only sequence,
// not balances) — see the plan's XDR/balance note.

import 'dotenv/config'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomBytes, webcrypto } from 'node:crypto'
import {
  Keypair,
  TransactionBuilder,
  FeeBumpTransaction,
  Address,
  Operation,
  Horizon,
  rpc,
  xdr,
  scValToNative,
} from '@stellar/stellar-sdk'
import {
  loadStellarRelayConfig,
  feeBumpAndSubmit,
  _clearSeen,
} from '../api/stellar-relay.js'
import { accountAuthorizationFromEntry } from '../api/stellar-relay-auth.js'

const deployments = JSON.parse(
  readFileSync(new URL('../../deployments/stellar-testnet.json', import.meta.url))
)
const ACCOUNT_WASM_HASH = deployments.smartAccount.accountWasmHash
const WEBAUTHN_VERIFIER_ADDRESS = deployments.smartAccount.webauthnVerifierAddress
const FRIENDBOT = 'https://friendbot.stellar.org'
const sdk = {
  TransactionBuilder,
  FeeBumpTransaction,
  Keypair,
  Address,
  rpc,
  scValToNative,
}

function externalSignerScVal(keyData) {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol('External'),
    xdr.ScVal.scvAddress(Address.fromString(WEBAUTHN_VERIFIER_ADDRESS).toScAddress()),
    xdr.ScVal.scvBytes(Buffer.from(keyData)),
  ])
}

async function makeSyntheticKeyData() {
  const kp = await webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  )
  const pubkey = new Uint8Array(await webcrypto.subtle.exportKey('raw', kp.publicKey))
  if (pubkey.length !== 65 || pubkey[0] !== 0x04) {
    throw new Error(`unexpected smart-account signer pubkey: len=${pubkey.length} prefix=${pubkey[0]}`)
  }
  return Buffer.concat([Buffer.from(pubkey), randomBytes(16)])
}

async function fundFriendbot(pubkey) {
  const res = await fetch(`${FRIENDBOT}?addr=${encodeURIComponent(pubkey)}`)
  if (!res.ok) throw new Error(`Friendbot funding failed (${res.status}) for ${pubkey}`)
}

export async function main({ env = process.env } = {}) {
  const secret = env.STELLAR_RELAYER_SECRET
  if (!secret) throw new Error('STELLAR_RELAYER_SECRET not set (generate + fund a testnet key first)')

  const relayConfig = loadStellarRelayConfig(env)
  if (ACCOUNT_WASM_HASH !== relayConfig.accountWasmHash) {
    throw new Error(
      'deployments/stellar-testnet.json smartAccount.accountWasmHash disagrees with the relay allowlist'
    )
  }
  const server = new rpc.Server(relayConfig.rpcUrl)
  const horizon = new Horizon.Server(env.HORIZON_URL || 'https://horizon-testnet.stellar.org')

  const nativeBalance = async (pubkey) => {
    const acct = await horizon.loadAccount(pubkey)
    return Number(acct.balances.find((b) => b.asset_type === 'native').balance)
  }

  _clearSeen()
  const relayer = Keypair.fromSecret(secret).publicKey()

  // 1. throwaway inner source, friendbot-funded
  const inner = Keypair.random()
  await fundFriendbot(inner.publicKey())
  const innerAccount = await server.getAccount(inner.publicKey())

  // 2. allowlisted operation: deploy the pinned smart-account wasm (no guard bypass, no auth
  //    entry needed beyond the classic source signature the throwaway account provides).
  const keyData = await makeSyntheticKeyData()
  const deployOp = Operation.createCustomContract({
    address: Address.fromString(inner.publicKey()),
    wasmHash: Buffer.from(ACCOUNT_WASM_HASH, 'hex'),
    salt: randomBytes(32),
    constructorArgs: [
      xdr.ScVal.scvVec([externalSignerScVal(keyData)]),
      xdr.ScVal.scvMap([]),
    ],
  })
  const tx = new TransactionBuilder(innerAccount, {
    fee: '100',
    networkPassphrase: relayConfig.passphrase,
  })
    .addOperation(deployOp)
    .setTimeout(60)
    .build()
  const prepared = await server.prepareTransaction(tx) // simulate + assemble (sets resource fee)
  prepared.sign(inner)
  const xdrBase64 = prepared.toEnvelope().toXDR('base64')

  const relayerBefore = await nativeBalance(relayer)
  const innerBefore = await nativeBalance(inner.publicKey())

  const getWasmHash = async (contractId) => {
    const entry = await server.getContractData(
      contractId,
      xdr.ScVal.scvLedgerKeyContractInstance(),
      rpc.Durability.Persistent
    )
    const exec = entry.val.contractData().val().instance().executable()
    if (exec.switch().name !== 'contractExecutableWasm') return null
    return exec.wasmHash().toString('hex')
  }
  const readAccountAuthorization = async (account) =>
    accountAuthorizationFromEntry(await server.getAccountEntry(account))

  // 3. relay it through the real fail-closed guard (same facts the server handler loads).
  const out = await feeBumpAndSubmit({
    xdr: xdrBase64,
    secret,
    passphrase: relayConfig.passphrase,
    expectedNetworkPassphrase: relayConfig.passphrase,
    vaultAddr: relayConfig.vaultAddress,
    tokenAddr: relayConfig.tokenAddress,
    routerAddrs: relayConfig.routerAddresses,
    exitRouterAddr: relayConfig.exitRouterAddress,
    agentAllowlist: env.SOROBAN_AGENT_ALLOWLIST || '',
    accountWasmHash: relayConfig.accountWasmHash,
    agentWasmHashes: relayConfig.agentWasmHashes,
    getWasmHash,
    readAccountAuthorization,
    messengerAddr: env.SOROBAN_TOKEN_MESSENGER_ADDRESS || '',
    sdk,
    rpcServer: server,
  })
  console.log('relay result:', out)

  // 4. gasless assertion
  const relayerAfter = await nativeBalance(relayer)
  const innerAfter = await nativeBalance(inner.publicKey())
  const relayerPaid = relayerBefore - relayerAfter
  const innerPaid = innerBefore - innerAfter
  console.log({ status: out.status, relayerPaidXLM: relayerPaid, innerPaidXLM: innerPaid })
  if (out.status !== 'SUCCESS') throw new Error('expected SUCCESS, got ' + out.status)
  if (relayerPaid <= 0) throw new Error('relayer did not pay the fee — fee-bump not applied')
  if (innerPaid !== 0) throw new Error('inner source paid — NOT gasless')
  console.log('OK — gasless fee-bump verified through the relay allowlist')
}

const isDirectRun = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isDirectRun) {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
