/**
 * The loopback callback fragment the company redirect delivers. Pure decoding:
 * the coordinator owns the listener, the gateway owns the code exchange.
 */

import { timingSafeEqual } from 'node:crypto'

/** Compare the returned state with the nonce held by this attempt. */
export function matchesState(actual: string, expected: string): boolean {
  const a = Buffer.from(actual), b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** One received callback: exactly one authorization code and the state it was issued for. */
export interface SsoCallback {
  readonly code: string
  readonly state: string
}

/** A callback that carries the state of this attempt but no code: the provider cancelled. */
export interface SsoCancellation {
  readonly state: string
}

/**
 * Decode a callback query string.
 *
 * The identity provider returns a `code` for an approval and only the original
 * `state` for a dismissal, so both callbacks address this exact attempt. A
 * cancellation is therefore decodable — it just has no code to exchange.
 * @param query - `code` and/or `state` as the identity provider appended them.
 * @returns the approval or cancellation for this attempt, or undefined when the
 * callback is malformed or carries a different attempt's state.
 */
export function parseSsoCallback(query: string): SsoCallback | SsoCancellation | undefined {
  const params = new URLSearchParams(query)
  const [state, ...extraStates] = params.getAll('state')
  const [code, ...extraCodes] = params.getAll('code')
  if (extraStates.length !== 0 || state === undefined || state === '') return undefined
  const errors = params.getAll('error')
  if (errors.length > 1 || (errors.length && code !== undefined)) return undefined
  if (code === undefined) return { state }
  if (extraCodes.length !== 0 || !/^[\x21-\x7e]{1,4096}$/u.test(code)) return undefined
  return { code, state }
}
