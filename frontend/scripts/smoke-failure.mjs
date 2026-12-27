const NON_CHAIN_ERROR_NAMES = new Set([
  'TypeError',
  'ReferenceError',
  'RangeError',
  'SyntaxError',
  'RelayRejectedError',
  'RelaySubmissionUnknownError',
])

const CHAIN_REJECTION =
  /Error\(Contract|HostError|Error\(WasmVm|__check_auth|unauthorized|not authorized|invalid action|bad signature|BadSignature|context rule|spending limit|policy|permission|cap exceeded|cap_per_period|per_execution|insufficient|forbidden|not allowed|reject/i

/**
 * True only for a plausible on-chain/contract rejection. Local programming errors and relay
 * transport failures must never make a negative smoke assertion pass.
 */
export function isExpectedOnChainRejection(error) {
  if (!error || typeof error !== 'object') return false
  if (NON_CHAIN_ERROR_NAMES.has(error.name) || error.code === 'VF_SUBMISSION_UNKNOWN') return false
  const message = typeof error.message === 'string' ? error.message : ''
  if (/fetch failed|network|ECONN|ETIMEDOUT|socket|relay (?:unavailable|refused|returned)/i.test(message)) {
    return false
  }
  return CHAIN_REJECTION.test(message)
}
