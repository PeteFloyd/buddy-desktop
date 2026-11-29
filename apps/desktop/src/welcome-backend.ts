/** Native welcome operations using the shared Web authentication and RPC APIs. */

import type { ProductEvent } from '@deepseek-ai/dsh-client-product-analytics/types'
import type { BuddyAccountState, BuddySignInErrorCode } from '@deepseek-ai/dsh-buddy-account/types'
import { randomUUID } from 'node:crypto'
import { desktopAccountBackend, type DesktopAccountBackend } from './account-backend.ts'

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
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
