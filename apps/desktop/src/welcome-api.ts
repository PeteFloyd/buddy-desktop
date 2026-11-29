/** Operations available to the isolated native welcome renderer. */

import type { BuddyAccountState, BuddySignInErrorCode } from '@deepseek-ai/dsh-buddy-account/types'
import type { ProductEventMap } from '@deepseek-ai/dsh-client-product-analytics/types'
import type { DesktopLocale } from './locale.ts'

/** Private native welcome channels, installed only while its window exists. */
export const WELCOME_IPC = {
  analytics: 'dsh-welcome:analytics',
  analyticsEnabled: 'dsh-welcome:analytics-enabled',
  signIn: 'dsh-welcome:sign-in',
  state: 'dsh-welcome:state',
  takeNotice: 'dsh-welcome:take-notice',
} as const

/** One completed sign-in, safe to hand to the renderer. */
export type WelcomeSignInResult =
  | { readonly ok: true; readonly state: BuddyAccountState }
  | { readonly ok: false; readonly errorCode: BuddySignInErrorCode }

/** One-time notification retained by the main process until Welcome receives it. */
export type WelcomeNotice = 'session-expired'

type WelcomeEventName = 'auth_page_view' | 'auth_page_click'

/** Host-owned operations used by the welcome window. */
export interface WelcomeOperations {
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

/** The renderer receives localized copy, sign-in, and safe account snapshots. */
export type WelcomeApi = DesktopLocale & WelcomeOperations & {
  /** @param listener - safe account snapshot recipient. @returns subscription disposer. */
  onAccountState(listener: (state: BuddyAccountState) => void): () => void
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
