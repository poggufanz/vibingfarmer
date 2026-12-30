import { vi } from 'vitest'
import {
  Address,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk/base'
import { SOROBAN_BLEND_USDC_ADDRESS as usdc } from '../../src/stellar/config.js'

export const oracle = Address.contract(new Uint8Array(32).fill(3)).toString()

export const huge = 900719925474099312345n
export const addr = (a) => new Address(a).toScVal()
export const int = (n) => nativeToScVal(n, { type: 'i128' })
export const map = (fields) =>
  xdr.ScVal.scvMap(
    Object.entries(fields)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val }))
  )
export const reserve = (changes = {}) =>
  map({
    asset: addr(usdc),
    data: map({
      b_supply: int(huge),
      b_rate: int(2000000000000n),
      d_supply: int(huge - 1n),
      d_rate: int(1000000000000n),
      ...changes,
    }),
  })
export const price = (now, offset = 0, value = huge) =>
  map({
    price: int(value),
    timestamp: nativeToScVal(BigInt(Math.floor(now / 1000) + offset), { type: 'u64' }),
  })
export function createChainFixture({ now, overrides = {}, intercept }) {
  const values = {
    get_reserve: reserve(),
    balance: int(huge),
    price_per_share: int(huge + 1n),
    get_config: map({ oracle: addr(oracle) }),
    lastprice: price(now, 0, 10000000n),
    decimals: nativeToScVal(7, { type: 'u32' }),
  }
  const calls = []
  const fetchImpl = vi.fn(async (url, init) => {
    const req = JSON.parse(init.body)
    const tx = TransactionBuilder.fromXDR(req.params.transaction, Networks.TESTNET)
    const invocation = tx.operations[0].func.invokeContract()
    const method = invocation.functionName().toString()
    calls.push([
      method,
      Address.fromScAddress(invocation.contractAddress()).toString(),
      invocation.args().map((a) => a.toXDR('base64')),
      tx.operations.length,
      tx.signatures.length,
      url,
      init.method,
      req.jsonrpc,
      req.method,
      init.signal,
    ])
    const result = { results: [{ xdr: { ...values, ...overrides }[method].toXDR('base64') }] }
    return (
      intercept?.(method, req.id, calls.length) ??
      Response.json({ jsonrpc: '2.0', id: req.id, result })
    )
  })
  return { calls, fetchImpl }
}
