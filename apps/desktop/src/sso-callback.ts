/**
 * The loopback callback fragment the company redirect delivers. Pure decoding:
 * the coordinator owns the listener, the gateway owns the code exchange.
 */

/** One received callback: exactly one authorization code and the state it was issued for. */
export interface SsoCallback {
  readonly code: string
  readonly state: string
}

/**
 * Decode a callback query string.
 * @param query - `code` and `state` as the identity provider appended them.
 * @returns both values, or undefined when either is missing.
 */
export function parseSsoCallback(query: string): SsoCallback | undefined {
  const params = new URLSearchParams(query)
  if (params.getAll('code').length !== 1 || params.getAll('state').length !== 1) return undefined
  const code = params.get('code') ?? ''
  const state = params.get('state') ?? ''
  if (code === '' || state === '') return undefined
  return { code, state }
}
