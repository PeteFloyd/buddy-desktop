/** Client-safe Buddy account state, stored grant, and the request credential consumers carry. */
import type {} from '@deepseek-ai/cordis'

/** Failure the sign-in form renders as its own message. */
export type BuddySignInErrorCode = 'INVALID_CREDENTIALS' | 'ACCOUNT_DISABLED' | 'NETWORK_ERROR'

/**
 * Failure the single-sign-on panel renders. Cancelling is separate from an
 * expired attempt: only the first invites an immediate retry.
 */
export type BuddySsoErrorCode =
  | 'SSO_CANCELLED'
  | 'SSO_ATTEMPT_EXPIRED'
  | 'SSO_IDENTITY_UNBOUND'
  | 'SSO_ACCOUNT_DISABLED'
  | 'SSO_UNAVAILABLE'
  | 'SSO_CALLBACK_UNAVAILABLE'
  | 'SSO_FAILED'

/** One started single-sign-on attempt as the desktop receives it. */
export interface BuddySsoAttempt {
  readonly attemptId: string
  /** Company authorization entry the system browser opens. */
  readonly authorizeUrl: string
  /** Proof only this initiating window holds; required to complete or cancel. */
  readonly proof: string
  readonly expiresAt: number
}

/** Client-provided identity accepted only by the explicitly enabled desktop inner-test gateway. */
export interface BuddyDesktopSsoIdentity {
  readonly uid: string
  readonly loginname: string
  readonly displayName: string
}

/** Main-only direct completion; no company token or client secret crosses this API. */
export interface BuddyDesktopSsoComplete {
  readonly attemptId: string
  readonly proof: string
  readonly state: string
  readonly identity: BuddyDesktopSsoIdentity
}

/** Signed-in identity as the gateway reports it; never carries a token. */
export interface BuddyUser {
  readonly id: string
  readonly username: string
  readonly displayName: string
}

/**
 * Every account state the desktop renders, as one discriminated union: a
 * separate set of booleans would let two of them disagree.
 */
export type BuddyAccountState =
  | { readonly status: 'signed_out'; readonly reason: 'initial' | 'manual_logout' | 'session_expired' }
  | { readonly status: 'signing_in'; readonly username: string }
  | {
    readonly status: 'sign_in_failed'
    readonly username: string
    readonly errorCode: BuddySignInErrorCode
  }
  | { readonly status: 'signed_in'; readonly user: BuddyUser }

/** One sign-in request; the password is never stored, logged, or published in state. */
export interface BuddySignInRequest {
  readonly username: string
  readonly password: string
}

/**
 * Stored grant payload under the `buddy-account/default` record key. Binding
 * the issuing origin keeps a grant from one gateway from authenticating
 * against another.
 */
export interface BuddyGrantPayload {
  readonly version: 1
  readonly token: string
  readonly origin: string
  readonly user: BuddyUser
}

/**
 * The credential one gateway request carries, together with its invalidation.
 * Host-only: it holds the token and never crosses the Remote wire.
 */
export interface BuddyRequestCredential {
  /** Headers authenticating the request against the gateway. */
  readonly headers: Readonly<Record<string, string>>
  /** Sign-in generation this credential belongs to. */
  readonly tokenGeneration: number
  /** Aborts when the sign-in that issued this token ends, by the user or by a rejection. */
  readonly revoked: AbortSignal
  /**
   * Report that the gateway rejected this token. Only the active generation
   * clears the stored credential, so a late rejection cannot delete a newer
   * sign-in.
   * @returns settlement after the removal attempt.
   */
  reject(): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * The stored grant was removed locally. Listeners run before the `revoked`
     * signal of that sign-in's credentials aborts, so in-flight work observes
     * the sign-out after anything that reacts to it.
     * @mode emit
     */
    'buddy-account/signed-out'(): void
    /**
     * The gateway rejected the active credential, so the client returns to the
     * sign-in window. Not replayed to later subscribers.
     * @mode emit
     */
    'buddy-account/session-expired'(): void
  }
}
