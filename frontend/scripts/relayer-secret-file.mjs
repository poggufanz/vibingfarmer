const SECRET_LINE = /^STELLAR_RELAYER_SECRET=.*$/m

/** Replace only the active STELLAR_RELAYER_SECRET assignment (never comments or prefixes). */
export function updateRelayerSecret(content, secret) {
  if (typeof content !== 'string') throw new TypeError('content must be a string')
  if (typeof secret !== 'string' || !/^S[A-Z2-7]+$/.test(secret)) {
    throw new TypeError('a Stellar secret key is required')
  }
  const line = `STELLAR_RELAYER_SECRET=${secret}`
  if (SECRET_LINE.test(content)) return content.replace(SECRET_LINE, () => line)
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const separator = content.length > 0 && !content.endsWith('\n') ? eol : ''
  return `${content}${separator}${line}${eol}`
}
