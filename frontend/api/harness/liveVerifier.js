import { Buffer } from 'node:buffer'
import { harnessFields, encodeField } from '../../src/stellar/harnessTx.js'
import { compilePlaybook } from '../../src/strategy/playbookCompiler.js'
const assert = (ok) => {
  if (!ok) throw new Error('Incomplete transaction proof')
}
const hex = (v) => (v instanceof Uint8Array ? Buffer.from(v).toString('hex') : null)
const state = (rec) => (rec.revoked ? 'revoked' : rec.paused ? 'paused' : 'active')
export function createLiveVerifier(sdk, server, { router, guard, token, vault }) {
  const native = (v) => sdk.scValToNative(v)
  async function read(owner, contract, method, args = [], ledger = 0) {
    const tx = new sdk.TransactionBuilder(new sdk.Account(owner, '0'), {
      fee: sdk.BASE_FEE,
      networkPassphrase: sdk.Networks.TESTNET,
    })
      .addOperation(
        new sdk.Contract(contract).call(method, ...args.map((a) => encodeField(sdk, a)))
      )
      .setTimeout(60)
      .build()
    const r = await server.simulateTransaction(tx)
    assert(!r.error && r.result?.retval && r.latestLedger >= ledger)
    return native(r.result.retval)
  }
  return {
    async failed(g, r) {
      const result = await server.getTransaction(r.tx_hash)
      assert(result.status === 'FAILED' && result.ledger === r.failure_ledger && result.ledger > 0)
      const outer = sdk.TransactionBuilder.fromXDR(
        result.envelopeXdr?.toXDR?.('base64') ?? result.envelopeXdr,
        sdk.Networks.TESTNET
      )
      const inner = outer.innerTransaction ?? outer
      assert(
        hex(outer.hash()) === r.tx_hash &&
          hex(inner.hash()) === r.inner_hash &&
          inner.operations.length === 1
      )
      const call = inner.operations[0].func.invokeContract()
      const entry = r.tick_kind === 'entry',
        transfer = r.leg === 1
      const args = call.args().map(native)
      assert(
        sdk.Address.fromScAddress(call.contractAddress()).toString() ===
          (entry ? g.router_address : transfer ? g.token_address : g.vault_address) &&
          call.functionName().toString() === (entry ? 'enter' : transfer ? 'transfer' : 'redeem') &&
          args[entry ? 4 : 0] === g.agent_address &&
          args.at(-1) === BigInt(r.amount_units)
      )
      if (transfer) assert(args[1] === g.owner)
      if (entry) {
        assert(
          hex(args[0]) === g.permission_id &&
            hex(args[1]) === r.run_id &&
            args[2] === r.step &&
            hex(args[3]) === r.decision_digest
        )
        assert(
          (await read(g.owner, g.router_address, 'step_used', args.slice(0, 3), result.ledger)) ===
            false
        )
      }
      return true
    },
    authority: (g) =>
      read(g.owner, g.router_address, 'authority', [Buffer.from(g.permission_id, 'hex')]),
    async verify({ owner, action, hash, grant, keys, digest, playbook, level }) {
      if (action !== 'owner_withdraw')
        assert([router, guard, token, vault].every((a) => sdk.StrKey.isValidContract(a)))
      const result = await server.getTransaction(hash)
      const { ledger, applicationOrder: order } = result
      assert(
        result.status === 'SUCCESS' &&
          Number.isSafeInteger(ledger) &&
          ledger > 0 &&
          Number.isSafeInteger(order) &&
          order >= 0
      )
      const outer = sdk.TransactionBuilder.fromXDR(
        result.envelopeXdr?.toXDR?.('base64') ?? result.envelopeXdr,
        sdk.Networks.TESTNET
      )
      assert(outer.hash().toString('hex') === hash)
      const tx = outer.innerTransaction ?? outer
      assert(tx.operations.length === 1 && tx.operations[0].type === 'invokeHostFunction')
      const call = tx.operations[0].func.invokeContract()
      if (action === 'owner_withdraw') {
        assert(
          grant.owner === owner &&
            sdk.Address.fromScAddress(call.contractAddress()).toString() === grant.agent_address &&
            call.functionName().toString() === action &&
            call.args().length === 1 &&
            native(call.args()[0]) === owner
        )
        const sweptScVal = result.returnValue
        assert(sweptScVal?.switch?.()?.name === 'scvI128')
        const swept = native(sweptScVal)
        assert(typeof swept === 'bigint' && swept > 0n)
        const scope = await read(owner, grant.agent_address, 'scope_of', [], ledger)
        assert(
          scope.owner === owner &&
            scope.revoked === true &&
            scope.token === grant.token_address &&
            scope.target === grant.vault_address
        )
        return {
          permission_id: grant.permission_id,
          status: 'revoked',
          ledger_seq: ledger,
          tx_index: order,
          swept_amount_units: swept.toString(),
        }
      }
      assert(
        sdk.Address.fromScAddress(call.contractAddress()).toString() === router &&
          call.functionName().toString() === action
      )
      const args = call.args().map(native)
      const creating = action === 'grant_h'
      const returned = creating ? native(result.returnValue) : null
      const id = creating ? returned[0] : args[0],
        permission_id = hex(id)
      assert(permission_id?.length === 64 && (creating || permission_id === grant.permission_id))
      const rec = await read(owner, router, 'permission_harness', [id], ledger)
      assert(
        rec.owner === owner &&
          rec.vault === vault &&
          rec.token === token &&
          hex(rec.permission_id) === permission_id &&
          rec.harness.guard === guard &&
          typeof rec.revoked === 'boolean' &&
          typeof rec.paused === 'boolean'
      )
      assert(hex(rec.harness.playbook) === digest)
      const eventNames = {
        grant_h: 'granted_h',
        set_playbook: 'playbook_h',
        lower: 'lowered_h',
        pause: 'paused_h',
        unpause: 'paused_h',
      }
      let data
      if (action !== 'revoke_h') {
        const events = result.events.contractEventsXdr
          .flat()
          .filter(
            (e) =>
              e.contractId() &&
              sdk.StrKey.encodeContract(e.contractId()) === router &&
              e.type().name === 'contract' &&
              native(e.body().v0().topics()[0]) === eventNames[action]
          )
        assert(events.length === 1)
        const event = events[0].body().v0(),
          topics = event.topics().map(native)
        assert(
          topics.length === (creating ? 3 : 2) &&
            hex(topics.at(-1)) === permission_id &&
            (!creating || topics[1] === owner)
        )
        data = native(event.data())
      }
      const proof = {
        permission_id,
        status: state(rec),
        ledger_seq: ledger,
        tx_index: order,
        guardian_address: rec.harness.guardian,
        guard_address: guard,
      }
      if (!creating)
        assert(
          grant.router_address === router &&
            grant.vault_address === vault &&
            grant.token_address === token &&
            grant.mandate_ceiling_units === String(rec.mandate_ceiling) &&
            grant.live_until_ledger === rec.live_until_ledger
        )
      if (creating || action === 'set_playbook') {
        const compiled = await compilePlaybook(playbook)
        assert(
          compiled.ok && compiled.digest === digest && hex(data.playbook) === digest && !rec.revoked
        )
        const expected = harnessFields({
          playbook,
          digest,
          ceiling: rec.mandate_ceiling,
          initial: grant?.initial_per_execution_max_units,
          minimum: rec.harness.min_tranche,
          guard,
          guardian: creating ? owner : rec.harness.guardian,
        })
        const encoded = encodeField(sdk, expected).toXDR('hex')
        assert(
          call.args()[creating ? 4 : 1].toXDR('hex') === encoded &&
            encodeField(sdk, rec.harness).toXDR('hex') === encoded
        )
        if (!creating) {
          assert(args.length === 2)
          return proof
        }
        const [from, asset, cap, expiry, , agents] = args
        assert(
          args.length === 6 &&
            from === owner &&
            asset === token &&
            cap === rec.mandate_ceiling &&
            expiry === rec.live_until_ledger &&
            expiry > ledger &&
            data.mandate_ceiling === cap &&
            data.live_until_ledger === expiry &&
            data.agents === 1 &&
            agents.length === 1 &&
            returned[1].length === 1
        )
        const init = agents[0],
          agent = returned[1][0]
        assert(
          sdk.StrKey.isValidContract(agent) &&
            hex(init.signer) === keys.entry_pubkey_hex &&
            hex(init.exit_signer) === keys.exit_pubkey_hex &&
            init.cap >= expected.min_tranche &&
            init.target === vault &&
            init.token === token &&
            init.kind === 0
        )
        const [entry, exit, scope] = await Promise.all(
          ['signer', 'exit_signer', 'scope_of'].map((m) => read(owner, agent, m, [], ledger))
        )
        assert(
          hex(entry) === keys.entry_pubkey_hex &&
            hex(exit) === keys.exit_pubkey_hex &&
            scope.owner === owner &&
            scope.token === token &&
            scope.target === vault &&
            scope.kind === 0 &&
            scope.revoked === false &&
            scope.per_execution_max === expected.max_tranche &&
            scope.cap_per_period === init.cap &&
            scope.expiry === init.expiry &&
            scope.period_duration === init.period_duration
        )
        return {
          ...proof,
          router_address: router,
          token_address: token,
          vault_address: vault,
          agent_address: agent,
          mandate_ceiling_units: String(cap),
          live_until_ledger: expiry,
          initial_per_execution_max_units: String(expected.max_tranche),
        }
      }
      if (action === 'revoke_h') assert(args.length === 1 && rec.revoked)
      else if (action === 'lower')
        assert(
          !rec.revoked &&
            args.length === 3 &&
            args[2] === owner &&
            args[1] === level &&
            level === data.max_level &&
            rec.max_level_cap === level
        )
      else {
        assert(
          action === 'pause'
            ? args.length === 2 && args[1] === owner
            : action === 'unpause' && args.length === 1
        )
        assert(!rec.revoked && rec.paused === (action === 'pause') && data.paused === rec.paused)
      }
      return proof
    },
  }
}
