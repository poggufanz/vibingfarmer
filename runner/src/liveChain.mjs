import {
  Networks,
  Address,
  Contract,
  Account,
  TransactionBuilder,
  BASE_FEE,
  hash,
  xdr,
  nativeToScVal,
  scValToNative,
} from '@stellar/stellar-sdk'
const networkPassphrase = Networks.TESTNET
const address = (v) => Address.fromString(v).toScVal()
const bytes = (v) => xdr.ScVal.scvBytes(Buffer.from(v, 'hex'))
const u32 = (v) => nativeToScVal(v, { type: 'u32' })
const amount = (v) => nativeToScVal(BigInt(v), { type: 'i128' })
const ensure = (v) => {
  if (!v) throw new Error('Invalid chain evidence')
}
const call = (c, m, ...args) => new Contract(c).call(m, ...args)
const build = (source, op) =>
  new TransactionBuilder(source, { networkPassphrase, fee: BASE_FEE })
    .addOperation(op)
    .setTimeout(90)
function match(node, op) {
  const expected = op.body().invokeHostFunctionOp().hostFunction().invokeContract()
  ensure(node.function().contractFn().toXDR().equals(expected.toXDR()))
  return node.subInvocations()
}
export function signInvocation(tx, g, r, service) {
  const a = address(g.agent_address),
    n = amount(r.amount_units)
  const exit = r.tick_kind === 'exit'
  const op = exit
    ? r.leg === 1
      ? call(g.token_address, 'transfer', a, address(g.owner), n)
      : call(g.vault_address, 'redeem', a, n)
    : call(
        g.router_address,
        'enter',
        bytes(g.permission_id),
        bytes(r.run_id),
        u32(r.step),
        bytes(r.decision_digest),
        a,
        n
      )
  const [actual] = tx.operations
  ensure(
    tx.operations.length === 1 &&
      actual.func.toXDR().equals(op.body().invokeHostFunctionOp().hostFunction().toXDR()) &&
      actual.auth.length === 1
  )
  const [entry] = actual.auth,
    creds = entry.credentials().address(),
    invocation = entry.rootInvocation()
  ensure(creds.address().toXDR().equals(a.address().toXDR()))
  let children = match(invocation, op)
  if (!exit) {
    ensure(children.length === 1)
    children = match(children[0], call(g.vault_address, 'deposit', a, n))
    if (children.length === 1)
      children = match(
        children[0],
        call(g.token_address, 'transfer', a, address(g.vault_address), n)
      )
  }
  ensure(!children.length)
  const signatureExpirationLedger = r.tx_max_ledger
  creds.signatureExpirationLedger(signatureExpirationLedger)
  const payload = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(networkPassphrase)),
      nonce: creds.nonce(),
      signatureExpirationLedger,
      invocation,
    })
  )
  creds.signature(
    xdr.ScVal.scvBytes(service.sign(g, exit ? 'exit' : 'entry', hash(payload.toXDR())))
  )
  return TransactionBuilder.fromXDR(tx.toXDR(), networkPassphrase)
}
export function liveChain({ server, source, service, relay }) {
  const ledger = async () => {
    const { sequence } = await server.getLatestLedger()
    ensure(Number.isSafeInteger(sequence) && sequence > 0)
    return sequence
  }
  async function read(op, minLedger = 0) {
    const result = await server.simulateTransaction(build(new Account(source, '0'), op).build())
    ensure(
      !result.error &&
        result.result?.retval &&
        Number.isSafeInteger(result.latestLedger) &&
        result.latestLedger >= minLedger
    )
    return { value: scValToNative(result.result.retval), ledger: result.latestLedger }
  }
  return {
    ledger,
    async balance(c, a) {
      return (await read(call(c, 'balance', address(a)), await ledger())).value
    },
    async scope(g) {
      const { value } = await read(call(g.agent_address, 'scope_of'), await ledger())
      ensure(
        value.owner === g.owner &&
          value.token === g.token_address &&
          value.target === g.vault_address &&
          value.kind === 0 &&
          typeof value.revoked === 'boolean' &&
          typeof value.expiry === 'bigint'
      )
      return value
    },
    async snapshot(g) {
      const scope = await this.scope(g)
      ensure(!scope.revoked && scope.expiry > BigInt(Math.floor(Date.now() / 1000)))
      const current = await ledger(),
        id = bytes(g.permission_id)
      const { value: rec, ledger: recordLedger } = await read(
        call(g.router_address, 'permission_harness', id),
        current
      )
      const { value: auth, ledger: authorityLedger } = await read(
        call(g.router_address, 'authority', id),
        recordLedger
      )
      ensure(
        rec.owner === g.owner &&
          rec.harness.guard === g.guard_address &&
          rec.harness.guardian === g.guardian_address &&
          rec.token === g.token_address &&
          rec.vault === g.vault_address &&
          rec.permission_id instanceof Uint8Array &&
          Buffer.from(rec.permission_id).toString('hex') === g.permission_id &&
          rec.mandate_ceiling === BigInt(g.mandate_ceiling_units) &&
          rec.live_until_ledger === g.live_until_ledger &&
          authorityLedger < rec.live_until_ledger &&
          typeof rec.paused === 'boolean' &&
          rec.paused === auth.paused &&
          typeof rec.revoked === 'boolean' &&
          rec.revoked === auth.revoked &&
          g.configuredGuard === rec.harness.guard &&
          Buffer.from(rec.harness.playbook).toString('hex') === g.playbook_digest
      )
      const age = (t) => Math.max(0, Math.floor(Date.now() / 1000) - Number(t))
      return {
        ...auth,
        harness: rec.harness,
        history: {
          completedRuns: rec.completed_runs,
          enteredUnits: Number((rec.entered_in_version * 10000n) / rec.mandate_ceiling),
          level: auth.level + 1,
          versionAgeSeconds: age(rec.version_started_at),
          sinceLastActionSeconds: age(rec.last_enter_ts),
        },
      }
    },
    async revalidate(g, r) {
      const scope = await this.scope(g)
      const amount = await this.balance(g.token_address, g.agent_address)
      const reason_code = scope.revoked
        ? 'agent_revoked'
        : scope.expiry <= Math.floor(Date.now() / 1000)
          ? 'agent_expired'
          : amount <= 0n || amount !== BigInt(r.amount_units)
            ? 'balance_changed'
            : null
      return { safe: !reason_code, amount, reason_code }
    },
    async stepUsed(g, r) {
      const result = await read(
        call(g.router_address, 'step_used', bytes(g.permission_id), bytes(r.run_id), u32(r.step)),
        await ledger()
      )
      return { used: result.value, ledger: result.ledger }
    },
    async prepare(g, r) {
      const a = address(g.agent_address),
        n = amount(r.amount_units)
      const op =
        r.tick_kind === 'entry'
          ? call(
              g.router_address,
              'enter',
              bytes(g.permission_id),
              bytes(r.run_id),
              u32(r.step),
              bytes(r.decision_digest),
              a,
              n
            )
          : r.leg === 1
            ? call(g.token_address, 'transfer', a, address(g.owner), n)
            : call(g.vault_address, 'redeem', a, n)
      const raw = build(await server.getAccount(source), op)
        .setLedgerbounds(0, r.tx_max_ledger)
        .build()
      const simulated = await server.prepareTransaction(raw)
      if (r.tick_kind === 'entry') {
        const fresh = await this.snapshot(g)
        ensure(
          !fresh.revoked &&
            !fresh.paused &&
            fresh.next_enter_ts <= Date.now() / 1000 &&
            fresh.remaining_in_level >= BigInt(r.amount_units) &&
            fresh.remaining_in_mandate >= BigInt(r.amount_units) &&
            fresh.harness.min_tranche <= BigInt(r.amount_units) &&
            fresh.harness.max_tranche >= BigInt(r.amount_units)
        )
      }
      const signed = signInvocation(simulated, g, r, service)
      const tx = await server.prepareTransaction(signed)
      ensure(tx.operations[0].auth[0].toXDR().equals(signed.operations[0].auth[0].toXDR()))
      return { xdr: tx.toXDR(), hash: tx.hash().toString('hex') }
    },
    submit: (prepared) => relay(prepared.xdr),
    async confirm(r, prepared) {
      const result = await server.getTransaction(r.tx_hash)
      if (!['SUCCESS', 'FAILED'].includes(result.status)) return 'UNKNOWN'
      const outer = TransactionBuilder.fromXDR(
        result.envelopeXdr?.toXDR?.('base64') ?? result.envelopeXdr,
        networkPassphrase
      )
      ensure(
        (outer.hash().toString('hex') === r.tx_hash || r.tx_hash === r.inner_hash) &&
          (outer.innerTransaction ?? outer).hash().toString('hex') ===
            (prepared?.hash ?? r.inner_hash)
      )
      const tx_hash = outer.hash().toString('hex')
      if (result.status === 'FAILED')
        ensure(Number.isSafeInteger(result.ledger) && result.ledger > 0)
      return { status: result.status, tx_hash, ledger: result.ledger }
    },
  }
}
