/**
 * Pure decisions of the Buddy account plugin: origin validation, response
 * decoding, sign-in error classification, and stored-grant reading. Nothing
 * here performs I/O, so the whole sign-in contract is unit-testable under a
 * second.
 *
 * @module @deepseek-ai/dsh-buddy-account/core
 */

import type { BuddyGrantPayload, BuddySignInErrorCode, BuddySsoAttempt, BuddySsoErrorCode, BuddyUser } from './types.ts'

/** Development gateway origin used when the deployment names none. */
export const DEFAULT_AUTH_ORIGIN = 'http://127.0.0.1:8788'

const LOOPBACK_HOSTS: Readonly<Record<string, true>> = {
  localhost: true, '127.0.0.1': true, '[::1]': true,
}

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map(p => (/^\d{1,3}$/u.test(p) ? Number(p) : -1))
  if (octets.some(n => n < 0 || n > 255)) return false
  const [a, b] = octets as [number, number, number, number]
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/**
 * Read the gateway origin a deployment configured, accepting HTTPS anywhere
 * and plain HTTP only on loopback or RFC1918 private LAN IPs.
 * @param raw - configured origin, or the empty string for the development default.
 * @returns the normalized origin without a trailing slash.
 * @throws Error naming the offending field when the value is not an acceptable origin.
 */
export function resolveAuthOrigin(raw: string): string {
  const value = raw.trim() === '' ? DEFAULT_AUTH_ORIGIN : raw.trim()
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('buddy-account: authOrigin must be an absolute URL')
  }
  const localOrLan = Object.hasOwn(LOOPBACK_HOSTS, url.hostname) || isPrivateIpv4(url.hostname)
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && localOrLan)
  if (!secure || url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw new Error('buddy-account: authOrigin must be an HTTPS origin, or HTTP on loopback/private LAN, without credentials, path, query or fragment')
  }
  return url.origin
}

/**
 * Classify a rejected sign-in by what the gateway actually knows.
 * @param httpStatus - response status; `0` reports a request that never reached a server.
 * @param code - gateway error code from the body, when the body carried one.
 * @returns the code the sign-in form renders.
 */
export function signInErrorCode(httpStatus: number, code?: string): BuddySignInErrorCode {
  if (code === 'ACCOUNT_DISABLED') return 'ACCOUNT_DISABLED'
  if (code === 'INVALID_CREDENTIALS') return 'INVALID_CREDENTIALS'
  if (httpStatus === 401) return 'INVALID_CREDENTIALS'
  if (httpStatus === 403) return 'ACCOUNT_DISABLED'
  return 'NETWORK_ERROR'
}

/**
 * Decode one gateway user object, rejecting a payload that could not render.
 * @param value - decoded JSON member.
 * @returns the display identity, or undefined when a required field is missing.
 */
export function parseBuddyUser(value: unknown): BuddyUser | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const { id, username, displayName } = record
  if (typeof id !== 'string' || id === '' || typeof username !== 'string' || username === '') return undefined
  if (typeof displayName !== 'string') return undefined
  return { id, username, displayName: displayName.trim() || username }
}

/**
 * Decode `POST /api/auth/login` as `{ token, user }`.
 * @param value - decoded response body.
 * @returns the token and identity, or undefined for a body this client cannot use.
 */
export function parseLoginResponse(value: unknown): { token: string; user: BuddyUser } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { token, user } = value as Record<string, unknown>
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) return undefined
  const parsed = parseBuddyUser(user)
  return parsed === undefined ? undefined : { token, user: parsed }
}

/**
 * Decode `GET /api/auth/me` as `{ user }`.
 * @param value - decoded response body.
 * @returns the identity, or undefined for a body this client cannot use.
 */
export function parseMeResponse(value: unknown): BuddyUser | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  return parseBuddyUser((value as Record<string, unknown>).user)
}

/**
 * Read a stored grant, refusing one issued for another deployment so a
 * development session can never authenticate against production.
 * @param payload - decoded record payload.
 * @param origin - gateway origin this runtime talks to.
 * @returns the grant, or undefined when absent, malformed, or foreign.
 */
export function parseGrant(payload: unknown, origin: string): BuddyGrantPayload | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const record = payload as Record<string, unknown>
  if (record.version !== 1 || typeof record.token !== 'string' || !/^[\x21-\x7e]+$/.test(record.token)) return undefined
  if (record.origin !== origin) return undefined
  const user = parseBuddyUser(record.user)
  return user === undefined ? undefined : { version: 1, token: record.token, origin, user }
}

/** Decode `POST /api/auth/sso/start` as one attempt. */
export function parseSsoStart(value: unknown): BuddySsoAttempt | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { attemptId, authorizeUrl, proof, expiresAt } = value as Record<string, unknown>
  if (typeof attemptId !== 'string' || attemptId === '' || typeof proof !== 'string' || proof === '') return undefined
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return undefined
  if (typeof authorizeUrl !== 'string') return undefined
  let url: URL
  try { url = new URL(authorizeUrl) } catch { return undefined }
  // The browser leaves for the company authorization center; never a local page.
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
  const states = url.searchParams.getAll('state')
  if (url.username !== '' || url.password !== '' || states.length !== 1 || states[0] === '') return undefined
  return { attemptId, authorizeUrl: url.href, proof, expiresAt }
}


/**
 * Map one rejected single-sign-on response onto the panel's message.
 * @param httpStatus - response status. @param code - gateway error code, when present.
 */
export function ssoErrorCode(httpStatus: number, code?: string): BuddySsoErrorCode {
  if (code === 'SSO_ATTEMPT_CANCELLED') return 'SSO_CANCELLED'
  if (code === 'SSO_ATTEMPT_INVALID') return 'SSO_ATTEMPT_EXPIRED'
  if (code === 'SSO_IDENTITY_UNBOUND') return 'SSO_IDENTITY_UNBOUND'
  if (code === 'ACCOUNT_DISABLED') return 'SSO_ACCOUNT_DISABLED'
  if (code === 'SSO_NOT_CONFIGURED') return 'SSO_UNAVAILABLE'
  if (httpStatus === 409) return 'SSO_ATTEMPT_EXPIRED'
  if (httpStatus === 403) return 'SSO_IDENTITY_UNBOUND'
  if (httpStatus === 503) return 'SSO_UNAVAILABLE'
  return 'SSO_FAILED'
}

/**
 * Trim and judge the sign-in form's two fields before any I/O.
 * @param username - account field as typed.
 * @param password - password field as typed.
 * @returns the trimmed request, or undefined when either field is blank.
 */
export function readSignInRequest(username: string, password: string): { username: string; password: string } | undefined {
  const account = username.trim()
  return account === '' || password === '' ? undefined : { username: account, password }
}
