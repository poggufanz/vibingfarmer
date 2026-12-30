import { createHash, timingSafeEqual } from 'node:crypto'
import { Buffer } from 'node:buffer'

const testnet = 'Test SDF Network ; September 2015'
const fingerprint = (value) => createHash('sha256').update(value).digest()
export function runnerKeyValid(env, key) {
  const expected = env.RUNNER_PROXY_KEY
  if (
    typeof expected !== 'string' ||
    !expected.trim() ||
    expected.trim() !== expected ||
    typeof key !== 'string' ||
    key.includes(',')
  )
    return false
  const wanted = fingerprint(expected)
  const collisions = [
    'RELAYER_PROXY_KEY',
    'HARNESS_RUNNER_INGEST_SECRET',
    'AGENT_INDEX_INGEST_SECRET',
    'STELLAR_RELAYER_SECRET',
  ]
  if (
    collisions.some(
      (name) =>
        typeof env[name] === 'string' && timingSafeEqual(fingerprint(env[name].trim()), wanted)
    )
  )
    return false
  return timingSafeEqual(fingerprint(key), wanted)
}
export function runnerNetworkValid(env) {
  return (
    env.STELLAR_NETWORK_ID === 'stellar-testnet' &&
    env.STELLAR_NETWORK_PASSPHRASE === testnet &&
    (env.NETWORK_PASSPHRASE ?? testnet) === testnet &&
    (env.STELLAR_NETWORK ?? 'testnet') === 'testnet'
  )
}
function requireProof(condition) {
  if (!condition) throw new Error('Runner authorization refused')
}
export async function verifyRunnerSubmission({ sdk, env, config, source, encoded, server }) {
  const { Address, Contract, TransactionBuilder, Keypair, StrKey, hash, xdr, scValToNative } = sdk
  requireProof(
    config.network === 'testnet' && config.passphrase === testnet && runnerNetworkValid(env)
  )
  const tx = TransactionBuilder.fromXDR(encoded, testnet)
  requireProof(!tx.innerTransaction && tx.source === source && tx.operations.length === 1)
  const [op] = tx.operations
  requireProof(!op.source && op.type === 'invokeHostFunction' && op.auth.length === 1)
  const root = op.func.invokeContract(),
    method = root.functionName().toString()
  const entry = method === 'enter',
    transfer = method === 'transfer'
  requireProof(entry || transfer || method === 'redeem')
  const args = root.args(),
    values = args.map((v) => scValToNative(v))
  const agent = values[entry ? 4 : 0]
  requireProof(
    args[entry ? 4 : 0]?.switch().name === 'scvAddress' &&
      StrKey.isValidContract(agent) &&
      args.length === (entry ? 6 : transfer ? 3 : 2) &&
      args.at(-1).switch().name === 'scvI128' &&
      values.at(-1) > 0n
  )
  const grant = await env.VF_DB.prepare(
    `SELECT g.*,s.entry_pubkey_hex,s.exit_pubkey_hex FROM harness_grants g
 JOIN harness_signer_sets s ON g.signer_set_id=s.id AND s.owner=g.owner AND s.mode=g.mode
 WHERE g.agent_address=? AND s.status='bound' AND NOT EXISTS
 (SELECT 1 FROM harness_grant_actions a WHERE a.permission_id=g.permission_id AND a.action='owner_withdraw')`
  )
    .bind(agent)
    .first()
  requireProof(
    grant &&
      grant.router_address === env.HARNESS_ROUTER &&
      config.routerAddresses.includes(grant.router_address) &&
      grant.vault_address === config.vaultAddress &&
      grant.token_address === config.tokenAddress &&
      StrKey.isValidEd25519PublicKey(grant.owner)
  )
  const target = entry ? grant.router_address : transfer ? grant.token_address : grant.vault_address
  requireProof(Address.fromScAddress(root.contractAddress()).toString() === target)
  if (entry)
    requireProof(
      args[2].switch().name === 'scvU32' &&
        [0, 1, 3].every(
          (i) => args[i].switch().name === 'scvBytes' && args[i].bytes().length === 32
        ) &&
        grant.status === 'active' &&
        grant.guard_address === env.HARNESS_GUARD &&
        StrKey.isValidContract(env.HARNESS_GUARD) &&
        Buffer.from(values[0]).toString('hex') === grant.permission_id
    )
  if (transfer) requireProof(values[1] === grant.owner && args[1].switch().name === 'scvAddress')
  const [auth] = op.auth
  requireProof(auth.credentials().switch().name === 'sorobanCredentialsAddress')
  const creds = auth.credentials().address(),
    invocation = auth.rootInvocation()
  requireProof(Address.fromScAddress(creds.address()).toString() === agent)
  const check = (node, expected) => {
    requireProof(node.function().contractFn().toXDR('base64') === expected.toXDR('base64'))
    return node.subInvocations()
  }
  let children = check(invocation, root)
  if (entry) {
    const nested = (id, name, ...params) =>
      new Contract(id)
        .call(name, ...params)
        .body()
        .invokeHostFunctionOp()
        .hostFunction()
        .invokeContract()
    requireProof(children.length === 1)
    children = check(children[0], nested(grant.vault_address, 'deposit', args[4], args[5]))
    if (children.length === 1)
      children = check(
        children[0],
        nested(
          grant.token_address,
          'transfer',
          args[4],
          Address.fromString(grant.vault_address).toScVal(),
          args[5]
        )
      )
  }
  requireProof(children.length === 0)
  const expiry = creds.signatureExpirationLedger()
  requireProof(
    expiry === tx.ledgerBounds?.maxLedger &&
      expiry > 0 &&
      creds.signature().switch().name === 'scvBytes'
  )
  const bytes = Buffer.from(creds.signature().bytes())
  requireProof(entry ? bytes.length === 64 : bytes.length === 65 && bytes[0] === 1)
  const payload = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(testnet)),
      nonce: creds.nonce(),
      signatureExpirationLedger: expiry,
      invocation,
    })
  )
  const publicKey = StrKey.encodeEd25519PublicKey(
    Buffer.from(entry ? grant.entry_pubkey_hex : grant.exit_pubkey_hex, 'hex')
  )
  requireProof(Keypair.fromPublicKey(publicKey).verify(hash(payload.toXDR()), bytes.subarray(-64)))
  requireProof((await server.getNetwork()).passphrase === testnet)
  const { sequence } = await server.getLatestLedger()
  requireProof(
    Number.isSafeInteger(sequence) &&
      sequence > 0 &&
      sequence < expiry &&
      expiry <= sequence + 20 &&
      (!entry || sequence < grant.live_until_ledger)
  )
}
