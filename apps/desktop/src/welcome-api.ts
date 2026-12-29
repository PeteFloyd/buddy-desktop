/** Operations available to the isolated native welcome renderer. */

import type { BuddyAccountState, BuddySignInErrorCode, BuddySsoErrorCode } from '@deepseek-ai/dsh-buddy-account/types'
import type { ProductEventMap } from '@deepseek-ai/dsh-client-product-analytics/types'
import type { DesktopLocale } from './locale.ts'

/** Private native welcome channels, installed only while its window exists. */
export const WELCOME_IPC = {
  analytics: 'dsh-welcome:analytics',
  analyticsEnabled: 'dsh-welcome:analytics-enabled',
  signIn: 'dsh-welcome:sign-in',
  startSso: 'dsh-welcome:start-sso',
  cancelSso: 'dsh-welcome:cancel-sso',
  ssoResult: 'dsh-welcome:sso-result',
  state: 'dsh-welcome:state',
  takeNotice: 'dsh-welcome:take-notice',
} as const

/** One completed sign-in, safe to hand to the renderer. */
export type WelcomeSignInResult =
  | { readonly ok: true; readonly state: BuddyAccountState }
  | { readonly ok: false; readonly errorCode: BuddySignInErrorCode }

/** One single-sign-on attempt as the renderer sees it: the proof stays in main. */
export interface WelcomeSsoAttempt {
  readonly attemptId: string
  readonly authorizeUrl: string
  readonly expiresAt: number
}

/** Renderer-visible result of starting one attempt. */
export type WelcomeSsoStartResult =
  | { readonly ok: true; readonly attempt: WelcomeSsoAttempt }
  | { readonly ok: false; readonly errorCode: BuddySsoErrorCode }

/** Renderer-visible result of finishing (or failing) one attempt. */
export type WelcomeSsoResult =
  | { readonly ok: true; readonly state: BuddyAccountState }
  | { readonly ok: false; readonly errorCode: BuddySsoErrorCode }

/** One-time notification retained by the main process until Welcome receives it. */
export type WelcomeNotice = 'session-expired' | 'credentials-reset'

type WelcomeEventName = 'auth_page_view' | 'auth_page_click'

/** Host-owned operations used by the welcome window. */
export interface WelcomeHostOperations {
  /** @param eventName - allowed welcome event. @param attributes - approved fields without credentials. */
  analytics?<K extends WelcomeEventName>(eventName: K, attributes: ProductEventMap[K]): Promise<void>
  /** @returns the Host's current effective collection policy. */
  analyticsEnabled(): Promise<boolean>
  /** @returns the pending notification, clearing it before another renderer can receive it. */
  takeNotice(): Promise<WelcomeNotice | undefined>
  /**
   * Submit one password sign-in through the Host, which forwards it to the
   * account service; the renderer never sees a token.
   * @param username - account identifier as typed.
   * @param password - password as typed.
   * @returns the state on success, or the error code the form renders.
   */
  signIn(username: string, password: string): Promise<WelcomeSignInResult>
}

/** Operations exposed to the isolated welcome renderer. */
export interface WelcomeOperations extends WelcomeHostOperations {
  /**
   * Begin a company single-sign-on attempt: the main process opens the system
   * browser, owns the loopback callback and forwards only the outcome.
   * @returns the attempt for presentation, or the panel's failure code.
   */
  startSso(): Promise<WelcomeSsoStartResult>
  /**
   * Cancel the attempt a previous start produced; the window may retry at once.
   * @param attemptId - attempt to cancel.
   */
  cancelSso(attemptId: string): Promise<void>
}

/** Main-process half of the single-sign-on flow, owned by the coordinator. */
export interface WelcomeSsoOperations {
  /** @returns the browser entry for presentation, or the panel's failure code. */
  start(): Promise<WelcomeSsoStartResult>
  /** @param attemptId - attempt the renderer is abandoning. */
  cancel(attemptId: string): Promise<void>
  /** @param listener - receives each attempt's single terminal result. @returns disposer. */
  subscribe(listener: (result: WelcomeSsoResult) => void): () => void
}

/** The renderer receives localized copy, sign-in, and safe account snapshots. */
export type WelcomeApi = DesktopLocale & WelcomeOperations & {
  /** @param listener - safe account snapshot recipient. @returns subscription disposer. */
  onAccountState(listener: (state: BuddyAccountState) => void): () => void
  /**
   * @param listener - receives this window's current attempt's final result;
   * main discards results from replaced or disposed attempts.
   * @returns subscription disposer.
   */
  onSsoResult(listener: (result: WelcomeSsoResult) => void): () => void
}

/** Authentication facts supplied at cold start or after a completed sign-out. */
export interface WelcomeAuthentication {
  readonly loggedIn: boolean
}

/**
 * Decide whether a startup or sign-out requires the welcome window. The
 * account session is the only way into the product, so a signed-out account
 * always asks for sign-in.
 * @param authentication - whether a session is currently stored.
 * @returns true only when no session is stored.
 */
export function needsWelcome(authentication: WelcomeAuthentication): boolean {
  return !authentication.loggedIn
}
