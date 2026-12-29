/** Native welcome operations using the shared Web authentication and RPC APIs. */

import type { ProductEvent } from '@deepseek-ai/dsh-client-product-analytics/types'
import type { BuddyAccountState, BuddySignInErrorCode, BuddySsoErrorCode, BuddyDesktopSsoComplete } from '@deepseek-ai/dsh-buddy-account/types'
import { randomUUID } from 'node:crypto'
import { accountState, desktopAccountBackend, type DesktopAccountBackend } from './account-backend.ts'

/** Metadata needed before the native entry or workspace becomes visible. */
export interface WelcomeState {
  readonly loggedIn: boolean
  readonly writable: boolean
  readonly localePreference: string | null
  /** Effective Host theme preference; absent or invalid optional theme settings use system appearance. */
  readonly themePreference: 'light' | 'dark' | 'system'
}

/** Narrow operations available to the native welcome flow. */
export interface DesktopWelcomeBackend {
  /** @returns the current Host policy; every read observes live configuration. */
  analyticsEnabled(): Promise<boolean>
  readonly account: DesktopAccountBackend
  /** @param event - desktop-owned fields. @returns after local Host intake. */
  report(event: ProductEvent): Promise<void>
  /** @returns account presence and the shared language and theme preferences, without credential values. */
  read(): Promise<WelcomeState>
  /** @returns The saved UI language without account or provider requests. */
  readLocalePreference(): Promise<string | null>
  /**
   * Submit one password sign-in through the Host's account service.
   * @param username - account identifier as typed.
   * @param password - password as typed; the Host never returns it.
   * @returns the signed-in state, or the failure code the form renders.
   */
  signIn(username: string, password: string): Promise<
    { readonly ok: true; readonly state: BuddyAccountState } | { readonly ok: false; readonly errorCode: BuddySignInErrorCode }
  >
  /**
   * Begin one company single-sign-on attempt.
   * @returns the browser entry and attempt identity, or the panel's failure code.
   */
  startSso(): Promise<
    { readonly ok: true; readonly attempt: { attemptId: string; authorizeUrl: string; proof: string; expiresAt: number } }
    | { readonly ok: false; readonly errorCode: BuddySsoErrorCode }
  >
  /**
   * Finish one attempt with the callback it received.
   * @param input - attempt, proof, authorization code and returned state.
   * @returns the signed-in state, or the panel's failure code.
   */
  completeSso(input: { attemptId: string; proof: string; code: string; state: string }): Promise<
    { readonly ok: true; readonly state: BuddyAccountState } | { readonly ok: false; readonly errorCode: BuddySsoErrorCode }
  >
  /**
   * Register an explicitly enabled main-process browser attempt.
   * @param input - Local browser URL and expiry; never contains a company secret.
   * @returns The private gateway attempt or a safe panel error.
   */
  startDesktopSso(input: { authorizeUrl: string; expiresAt: number }): ReturnType<DesktopWelcomeBackend['startSso']>
  /**
   * Complete an inner-test attempt after main authenticated directly with the company.
   * @param input - Gateway proof, original state and main-only identity.
   * @returns The ordinary signed-in state or a safe panel error.
   */
  completeDesktopSso(input: BuddyDesktopSsoComplete): ReturnType<DesktopWelcomeBackend['completeSso']>
  /** @param attemptId - attempt to cancel. @param proof - the attempt's proof. */
  cancelSso(attemptId: string, proof: string): Promise<void>
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Narrow one SSO failure code to the set the panel can render. */
function ssoFailure(value: unknown): BuddySsoErrorCode {
  switch (value) {
    case 'SSO_CANCELLED': case 'SSO_ATTEMPT_EXPIRED': case 'SSO_IDENTITY_UNBOUND':
    case 'SSO_ACCOUNT_DISABLED': case 'SSO_UNAVAILABLE': case 'SSO_CALLBACK_UNAVAILABLE': case 'SSO_FAILED':
      return value
    default: return 'SSO_FAILED'
  }
}

/** Read one failed attempt's safe error code, defaulting to a connection failure. */
function failureCode(state: BuddyAccountState): BuddySignInErrorCode {
  return state.status === 'sign_in_failed' ? state.errorCode : 'NETWORK_ERROR'
}

/**
 * Connect the native HTTP client to the Desktop Host; every request sends `cookie` explicitly and uses no cookie jar.
 * @param hostUrl - URL of the running Desktop Host; only its origin is used.
 * @param cookie - Desktop-private authentication header for this owned Host.
 * @param send - HTTP client for Host requests.
 * @returns metadata reads and the sign-in operations over standard RPC.
 */
export function connectDesktopWelcome(
  hostUrl: string,
  cookie: string,
  send: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): DesktopWelcomeBackend {
  const origin = new URL(hostUrl).origin
  const invoke = async (
    request: { namespace: string; method: string; args: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const rpcId = randomUUID()
    const method = `${request.namespace}/${request.method}`
    const response = await send(new URL(`/api/${method}`, origin).href, {
      method: 'POST', redirect: 'error', ...(signal === undefined ? {} : { signal }),
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: request.args } }),
    })
    if (!response.ok) throw new Error('desktop welcome: Web request failed')
    const envelope: unknown = await response.json()
    if (!record(envelope) || envelope.type !== 'server-response' || envelope.rpcId !== rpcId
      || !record(envelope.result) || envelope.result.ok !== true) {
      throw new Error('desktop welcome: Web RPC failed')
    }
    return envelope.result.value
  }
  const account = desktopAccountBackend(origin, invoke, cookie)
  /** One preferences read: the language and theme live in the settings namespaces. */
  const preferences = async (): Promise<{ localePreference: string | null; themePreference: WelcomeState['themePreference'] }> => {
    const settings = await invoke({ namespace: 'settings', method: 'describe', args: {} })
    if (!record(settings) || !Array.isArray(settings.namespaces)) throw new Error('desktop welcome: missing settings namespaces')
    const namespaces: unknown[] = settings.namespaces
    const namespace = (name: string): Record<string, unknown> | undefined => {
      const found = namespaces.find((item): item is Record<string, unknown> => record(item) && item.ns === name)
      return found
    }
    const locale = namespace('locale')
    if (!record(locale) || !record(locale.value)
      || (locale.value.preference !== undefined && typeof locale.value.preference !== 'string')) {
      throw new Error('desktop welcome: invalid locale preference')
    }
    const theme = namespace('ui-theme')
    let themePreference: WelcomeState['themePreference'] = 'system'
    if (theme !== undefined) {
      const preference = record(theme.value) ? theme.value.preference : undefined
      if (preference === 'light' || preference === 'dark' || preference === 'system') themePreference = preference
      else console.warn('desktop appearance: invalid Host theme preference; using system appearance')
    }
    return { localePreference: typeof locale.value.preference === 'string' ? locale.value.preference : null, themePreference }
  }
  const startSso = async (method: 'startSso' | 'startDesktopSso', input?: { authorizeUrl: string; expiresAt: number }): ReturnType<DesktopWelcomeBackend['startSso']> => {
    try {
      const result = await invoke({ namespace: 'buddyAccount', method, args: input === undefined ? {} : { input } })
      if (!record(result)) throw new Error('desktop welcome: invalid SSO start result')
      if (result.ok === true && record(result.attempt)) {
        const { attemptId, authorizeUrl, proof, expiresAt } = result.attempt
        if (typeof attemptId !== 'string' || typeof authorizeUrl !== 'string'
          || typeof proof !== 'string' || typeof expiresAt !== 'number') throw new Error('desktop welcome: invalid SSO attempt')
        return { ok: true, attempt: { attemptId, authorizeUrl, proof, expiresAt } }
      }
      return { ok: false, errorCode: ssoFailure(result.errorCode) }
    } catch { return { ok: false, errorCode: 'SSO_UNAVAILABLE' } }
  }
  const completeSso = async (
    method: 'completeSso' | 'completeDesktopSso', input: Parameters<DesktopWelcomeBackend['completeSso']>[0] | BuddyDesktopSsoComplete,
  ): ReturnType<DesktopWelcomeBackend['completeSso']> => {
    try {
      const result = await invoke({ namespace: 'buddyAccount', method, args: { input } })
      if (!record(result)) throw new Error('desktop welcome: invalid SSO result')
      if (result.ok === true) {
        const state = accountState(result.state)
        if (state.status !== 'signed_in') throw new Error('desktop welcome: invalid SSO state')
        return { ok: true, state }
      }
      return { ok: false, errorCode: ssoFailure(result.errorCode) }
    } catch { return { ok: false, errorCode: 'SSO_UNAVAILABLE' } }
  }
  return {
    account,
    async read() {
      const [{ localePreference, themePreference }, state] = await Promise.all([preferences(), account.state()])
      return { loggedIn: state.status === 'signed_in', writable: true, localePreference, themePreference }
    },
    async analyticsEnabled() {
      const enabled = await invoke({ namespace: 'productAnalytics', method: 'enabled', args: {} }, AbortSignal.timeout(1000))
      if (typeof enabled !== 'boolean') throw new Error('desktop analytics: invalid collection policy')
      return enabled
    },
    async report(event) { await invoke({ namespace: 'productAnalytics', method: 'report', args: { event } }, AbortSignal.timeout(1000)) },
    async readLocalePreference() { return (await preferences()).localePreference },
    startSso: () => startSso('startSso'),
    startDesktopSso: input => startSso('startDesktopSso', input),
    completeSso: input => completeSso('completeSso', input),
    completeDesktopSso: input => completeSso('completeDesktopSso', input),
    async cancelSso(attemptId, proof) {
      await invoke({ namespace: 'buddyAccount', method: 'cancelSso', args: { attemptId, proof } }, AbortSignal.timeout(10_000))
    },
    async signIn(username, password) {
      try {
        const state = await invoke({ namespace: 'buddyAccount', method: 'signIn', args: { username, password } })
        const view = state as BuddyAccountState
        if (!record(view) || typeof view.status !== 'string') throw new Error('desktop welcome: invalid account state')
        return view.status === 'signed_in' ? { ok: true, state: view } : { ok: false, errorCode: failureCode(view) }
      } catch {
        // The sign-in form owns its copy; a transport failure reaches it as a connection problem.
        return { ok: false, errorCode: 'NETWORK_ERROR' }
      }
    },
  }
}
