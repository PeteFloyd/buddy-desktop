/**
 * Coordinates one company single-sign-on attempt for the welcome window: the
 * system browser leaves for the company identity provider, and a loopback
 * server the desktop owns receives the registered callback. The proof, the
 * authorization code and the company token never enter the renderer; only the
 * outcome does.
 */

import { createServer, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import type { BuddySsoAttempt, BuddySsoErrorCode } from '@deepseek-ai/dsh-buddy-account/types'
import { parseSsoCallback } from './sso-callback.ts'
import { SSO_CALLBACK_PAGE_HEADERS, ssoCallbackPage } from './sso-callback-page.ts'
import type { WelcomeSsoAttempt, WelcomeSsoResult, WelcomeSsoStartResult } from './welcome-api.ts'
import { companySsoCause, type CompanySsoStageEvent } from './company-sso-log.ts'

/** The registered callback is loopback-only; the company redirects the browser here. */
export const DEFAULT_SSO_CALLBACK = 'http://127.0.0.1:3000/callback'

export interface SsoCallbackAddress {
  readonly host: string
  readonly port: number
  readonly path: string
}

/**
 * Resolve the loopback callback this desktop listens on. A registered address on
 * any other host cannot be served locally, so it is refused rather than
 * silently replaced.
 * @param raw - configured callback URL.
 * @returns the address to bind, or undefined when it is not a loopback URL.
 */
export function resolveSsoCallback(
  raw: string = process.env.DSH_DESKTOP_SSO_CALLBACK ?? DEFAULT_SSO_CALLBACK,
): SsoCallbackAddress | undefined {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:') return undefined
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '[::1]') return undefined
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
  const port = Number(url.port === '' ? '80' : url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  return { host: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname === '[::1]' ? '::1' : url.hostname, port, path: url.pathname }
}

/** Host response retained by main; its proof never enters the welcome renderer. */
export type SsoStartResult = { ok: true; attempt: BuddySsoAttempt } | { ok: false; errorCode: BuddySsoErrorCode }

/** What the coordinator needs from the account service and the shell. */
export interface SsoCoordinatorDeps {
  /** Optional main-only diagnostic projection; never receives raw callback or credentials. */
  record?(event: CompanySsoStageEvent): void
  /** Direct mode owns local transport diagnostics; absence preserves delegated exchange. */
  exchangeMode?: 'desktop-direct'
  /** Start one owned attempt; replacement aborts its local network operations. */
  start(context: { traceId: string; signal: AbortSignal }): Promise<SsoStartResult>
  /** Finish one attempt with the callback it received. */
  complete(input: { attemptId: string; proof: string; code: string; state: string }): Promise<WelcomeSsoResult>
  /** Cancel an abandoned attempt, including a grant issued while it was being abandoned. */
  cancel(attemptId: string, proof: string): Promise<void>
  /**
   * Report a cancellation the gateway did not accept. The attempt is over
   * locally, so the surface is told rather than left waiting — but only while
   * no newer attempt owns the window, so a stale failure cannot clear it.
   * @param attemptId - the attempt whose cancellation failed.
   * @param error - what the Host cancellation rejected with.
   */
  onCancelFailure?(attemptId: string, error: unknown): void
  /** Open the company authorization entry in the system browser. */
  openUrl(url: string): Promise<void>
  /** Deliver the single terminal result of one attempt. */
  onResult(result: WelcomeSsoResult, traceId: string): void
  /** Registered loopback address; unset when the deployment names no local callback. */
  address: SsoCallbackAddress | undefined
  now?: () => number
}

interface Pending {
  readonly traceId: string
  readonly began: number
  readonly controller: AbortController
  attempt?: BuddySsoAttempt
  phase: 'starting' | 'waiting' | 'exchanging' | 'settled'
  timer?: NodeJS.Timeout
  server?: Server
  binding?: Promise<void>
  cleanup?: Promise<void>
  terminalRecorded?: boolean
}

/**
 * Own one window's attempts. Replacement, cancellation and disposal invalidate
 * the operation before awaiting I/O; callbacks and results retain that identity.
 * @param deps - Host account operations and the registered local callback.
 * @returns the window's start, cancel and disposal operations.
 */
export function createSsoCoordinator(deps: SsoCoordinatorDeps) {
  const now = deps.now ?? Date.now
  let pending: Pending | undefined
  let closed = false
  let closing: Promise<void> = Promise.resolve()

  const current = (operation: Pending): boolean => !closed && pending === operation && operation.phase !== 'settled'
  const record = (operation: Pending, event: Omit<CompanySsoStageEvent, 'traceId' | 'durationMs'>): void => {
    try { deps.record?.({ ...event, traceId: operation.traceId, durationMs: Math.max(0, now() - operation.began) }) }
    catch (_diagnosticFailure) { /* A failed diagnostic sink cannot change sign-in ownership. */ }
  }

  /**
   * Release one attempt's listener and, optionally, tell the gateway it is over.
   * The Host cancellation is retained and awaited by every waiter, and a failed
   * one is reported through `onCancelFailure`: the surface must never keep
   * showing a busy attempt whose listener nobody owns any more.
   * @param operation - attempt to release.
   * @param cancel - whether the gateway must also be told.
   */
  const release = (operation: Pending, cancel: boolean): Promise<void> => {
    if (operation.cleanup !== undefined) return operation.cleanup
    operation.phase = 'settled'
    operation.controller.abort()
    if (cancel && !operation.terminalRecorded) {
      operation.terminalRecorded = true
      record(operation, { stage: 'attempt', status: 'cancelled', errorCode: 'cancelled' })
    }
    clearTimeout(operation.timer)
    const cancellation = cancel && operation.attempt !== undefined
      ? deps.cancel(operation.attempt.attemptId, operation.attempt.proof)
        .catch((error: unknown) => {
          // A cancellation that could not be delivered is named, not swallowed:
          // the attempt's local ownership is already gone. A newer attempt now
          // owns the window, though, and its state must not be cleared by this.
          console.warn('desktop SSO: Host cancellation failed')
          const causeCode = companySsoCause(error)
          record(operation, { stage: 'attempt', status: 'failed', errorCode: 'SSO_UNAVAILABLE', ...(causeCode === undefined ? {} : { causeCode }) })
          const attemptId = operation.attempt?.attemptId ?? ''
          // Only a live wait is told: after a dispose or a replacement nobody is
          // waiting on this attempt, and its failure must not clear a newer one.
          if (!closed && pending === operation) deps.onCancelFailure?.(attemptId, error)
        })
      : Promise.resolve()
    operation.cleanup = (async () => {
      // Binding can finish after the window closes; that listener is still ours.
      await operation.binding?.catch(() => undefined)
      const server = operation.server
      delete operation.server
      if (server !== undefined) {
        const stopped = Promise.withResolvers<void>()
        server.close(() => { stopped.resolve() })
        server.closeAllConnections()
        await stopped.promise
      }
      await cancellation
    })()
    closing = Promise.all([closing, operation.cleanup]).then(() => {}, () => {})
    return operation.cleanup
  }

  const settle = (operation: Pending, result: WelcomeSsoResult): void => {
    if (!current(operation)) return
    operation.terminalRecorded = true
    record(operation, result.ok ? { stage: 'account_session', status: 'succeeded' }
      : { stage: 'attempt', status: result.errorCode === 'SSO_ATTEMPT_EXPIRED' ? 'expired' : result.errorCode === 'SSO_CANCELLED' ? 'cancelled' : 'failed', errorCode: result.errorCode })
    pending = undefined
    void release(operation, !result.ok).catch(() => {
      // Local ownership is already invalidated; remote cancellation is uncertain.
      console.warn('desktop SSO: failed to cancel the abandoned Host attempt')
    })
    deps.onResult(result, operation.traceId)
  }

  const listen = (operation: Pending, attempt: BuddySsoAttempt, address: SsoCallbackAddress, state: string): Promise<void> => {
    const server = createServer((req, res) => {
      const target = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method !== 'GET' || target.pathname !== address.path) {
        res.writeHead(404).end('not found')
        return
      }
      record(operation, { stage: 'callback_received', status: 'started' })
      const parsed = parseSsoCallback(target.searchParams.toString())
      const errors = target.searchParams.getAll('error')
      const ambiguousError = deps.exchangeMode === 'desktop-direct'
        && (errors.length > 1 || (errors.length === 1 && target.searchParams.has('code')))
      if (parsed === undefined || parsed.state !== state || ambiguousError) {
        record(operation, { stage: 'callback_validated', status: 'failed', errorCode: 'callback_invalid' })
        res.writeHead(400).end('invalid callback')
        return
      }
      record(operation, { stage: 'callback_validated', status: 'succeeded' })
      if (!current(operation) || operation.phase !== 'waiting') {
        res.writeHead(409).end('attempt already consumed')
        return
      }
      if (attempt.expiresAt <= now()) {
        res.writeHead(410).end('attempt expired')
        settle(operation, { ok: false, errorCode: 'SSO_ATTEMPT_EXPIRED' })
        return
      }
      if (!('code' in parsed)) {
        // The provider dismissed the flow: the same attempt, no code to exchange.
        // Claim it before answering, so one dismissal can settle only once.
        operation.phase = 'exchanging'
        res.writeHead(200, SSO_CALLBACK_PAGE_HEADERS).end(ssoCallbackPage('cancelled'))
        settle(operation, { ok: false, errorCode: 'SSO_CANCELLED' })
        return
      }
      // Claim before calling the Host, including while its exchange is pending.
      operation.phase = 'exchanging'
      if (deps.exchangeMode !== 'desktop-direct') {
        record(operation, { stage: 'token_exchange', status: 'server_delegated' })
        record(operation, { stage: 'userinfo', status: 'server_delegated' })
        record(operation, { stage: 'backend_complete', status: 'started' })
      }
      // Answer the browser before the exchange runs: the page never claims the
      // sign-in finished, and a slow Host cannot make the tab hang.
      res.writeHead(200, SSO_CALLBACK_PAGE_HEADERS).end(ssoCallbackPage('received'))
      void deps.complete({ attemptId: attempt.attemptId, proof: attempt.proof, ...parsed })
        .then((result) => { if (!current(operation)) return; if (deps.exchangeMode !== 'desktop-direct') record(operation, { stage: 'backend_complete', status: result.ok ? 'succeeded' : 'failed', ...result.ok ? {} : { errorCode: result.errorCode } }); settle(operation, result) }, (error: unknown) => {
          if (!current(operation)) return
          const causeCode = companySsoCause(error)
          record(operation, { stage: 'backend_complete', status: 'failed', errorCode: 'SSO_FAILED', ...(causeCode === undefined ? {} : { causeCode }) })
          settle(operation, { ok: false, errorCode: 'SSO_FAILED' })
        })
    })
    operation.server = server
    const bound = Promise.withResolvers<void>()
    server.once('error', bound.reject)
    server.listen(address.port, address.host, () => {
      server.off('error', bound.reject)
      bound.resolve()
    })
    operation.binding = bound.promise
    return operation.binding
  }

  const begin = async (): Promise<WelcomeSsoStartResult> => {
    const operation: Pending = { controller: new AbortController(), phase: 'starting', traceId: randomBytes(18).toString('base64url'), began: now() }
    record(operation, { stage: 'start', status: 'started' })
    if (closed || deps.address === undefined) {
      const errorCode = closed ? 'SSO_UNAVAILABLE' : 'SSO_CALLBACK_UNAVAILABLE'
      record(operation, { stage: 'attempt', status: 'failed', errorCode })
      return { ok: false, errorCode }
    }
    const previous = pending
    pending = operation
    if (previous !== undefined) await release(previous, true)
    await closing
    if (!current(operation)) return { ok: false, errorCode: 'SSO_CANCELLED' }
    let started: SsoStartResult
    try {
      if (deps.exchangeMode !== 'desktop-direct') record(operation, { stage: 'gateway_start', status: 'started' })
      started = await deps.start({ traceId: operation.traceId, signal: operation.controller.signal })
    } catch (error) {
      const causeCode = companySsoCause(error)
      record(operation, { stage: 'gateway_start', status: 'failed', errorCode: 'SSO_UNAVAILABLE', ...(causeCode === undefined ? {} : { causeCode }) })
      record(operation, { stage: 'attempt', status: 'failed', errorCode: 'SSO_UNAVAILABLE' })
      if (current(operation)) pending = undefined
      return { ok: false, errorCode: 'SSO_UNAVAILABLE' }
    }
    if (!started.ok) {
      if (deps.exchangeMode !== 'desktop-direct') record(operation, { stage: 'gateway_start', status: 'failed', errorCode: started.errorCode })
      record(operation, { stage: 'attempt', status: 'failed', errorCode: started.errorCode })
      if (current(operation)) pending = undefined
      return started
    }
    if (deps.exchangeMode !== 'desktop-direct') record(operation, { stage: 'gateway_start', status: 'succeeded' })
    const attempt = started.attempt
    operation.attempt = attempt
    if (!current(operation)) {
      await deps.cancel(attempt.attemptId, attempt.proof)
      return { ok: false, errorCode: 'SSO_CANCELLED' }
    }
    let states: string[]
    try {
      states = new URL(attempt.authorizeUrl).searchParams.getAll('state')
    } catch {
      states = []
    }
    const state = states[0]
    if (states.length !== 1 || state === undefined || state === '') {
      operation.terminalRecorded = true
      record(operation, { stage: 'attempt', status: 'failed', errorCode: 'SSO_FAILED' })
      pending = undefined
      await release(operation, true)
      return { ok: false, errorCode: 'SSO_FAILED' }
    }
    try {
      await listen(operation, attempt, deps.address, state)
    } catch (error) {
      const causeCode = companySsoCause(error)
      record(operation, { stage: 'callback_validated', status: 'failed', errorCode: 'SSO_CALLBACK_UNAVAILABLE', ...(causeCode === undefined ? {} : { causeCode }) })
      operation.terminalRecorded = true
      record(operation, { stage: 'attempt', status: 'failed', errorCode: 'SSO_CALLBACK_UNAVAILABLE' })
      if (current(operation)) pending = undefined
      await release(operation, true)
      return { ok: false, errorCode: 'SSO_CALLBACK_UNAVAILABLE' }
    }
    if (!current(operation)) return { ok: false, errorCode: 'SSO_CANCELLED' }
    operation.phase = 'waiting'
    operation.timer = setTimeout(() => {
      settle(operation, { ok: false, errorCode: 'SSO_ATTEMPT_EXPIRED' })
    }, Math.max(0, attempt.expiresAt - now()))
    operation.timer.unref()
    try {
      record(operation, { stage: 'browser_open', status: 'started' })
      await deps.openUrl(attempt.authorizeUrl)
      record(operation, { stage: 'browser_open', status: 'succeeded' })
    } catch (error) {
      const causeCode = companySsoCause(error)
      record(operation, { stage: 'browser_open', status: 'failed', errorCode: 'SSO_UNAVAILABLE', ...(causeCode === undefined ? {} : { causeCode }) })
      settle(operation, { ok: false, errorCode: 'SSO_UNAVAILABLE' })
      return { ok: false, errorCode: 'SSO_UNAVAILABLE' }
    }
    const view: WelcomeSsoAttempt = { attemptId: attempt.attemptId, authorizeUrl: attempt.authorizeUrl, expiresAt: attempt.expiresAt }
    return { ok: true, attempt: view }
  }

  return {
    begin,
    /** @param attemptId - only this attempt may be cancelled. */
    async cancel(attemptId: string): Promise<void> {
      const operation = pending
      if (operation?.attempt?.attemptId !== attemptId) return
      // A failed Host cancellation must not be reported as a successful cancel.
      await release(operation, true)
      if (closed || pending !== operation) return
      pending = undefined
      deps.onResult({ ok: false, errorCode: 'SSO_CANCELLED' }, operation.traceId)
    },
    /** @returns whether this window owns an attempt, including start or exchange. */
    busy(): boolean { return pending !== undefined },
    /** @returns whether the current attempt owns the loopback listener. */
    listening(): boolean { return pending?.server?.listening === true },
    /** Invalidate the attempt and release its listener when the window closes. */
    async dispose(): Promise<void> {
      closed = true
      const operation = pending
      pending = undefined
      if (operation !== undefined) await release(operation, true)
      await closing
    },
  }
}
