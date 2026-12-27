/** Fail closed when a broadcast transaction receipt did not succeed. */
export function assertSuccessfulReceipt(receipt, label) {
  if (!receipt || receipt.status !== 'success') {
    throw new Error(`${label} transaction did not succeed (status=${receipt?.status ?? 'missing'})`);
  }
  return receipt;
}

/** Fail closed when a contract deployment receipt does not name a deployed address. */
export function assertDeployedAddress(receipt, label) {
  assertSuccessfulReceipt(receipt, label);
  if (!receipt.contractAddress) {
    throw new Error(`${label} deployment receipt has no contractAddress`);
  }
  return receipt.contractAddress;
}
