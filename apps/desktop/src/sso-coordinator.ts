/**
 * Coordinates one company single-sign-on attempt for the welcome window: the
 * system browser leaves for the company identity provider, and a loopback
 * server the desktop owns receives the registered callback. The proof, the
 * authorization code and the company token never enter the renderer; only the
 * outcome does.
 */

import { createServer, type Server } from 'node:http'
import type { BuddySsoAttempt, BuddySsoErrorCode } from '@deepseek-ai/dsh-buddy-account/types'
import { parseSsoCallback } from './sso-callback.ts'
import type { WelcomeSsoAttempt, WelcomeSsoResult, WelcomeSsoStartResult } from './welcome-api.ts'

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
  /** Start one gateway attempt. */
  start(): Promise<SsoStartResult>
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
  onResult(result: WelcomeSsoResult): void
  /** Registered loopback address; unset when the deployment names no local callback. */
  address: SsoCallbackAddress | undefined
  now?: () => number
}

interface Pending {
  attempt?: BuddySsoAttempt
  phase: 'starting' | 'waiting' | 'exchanging' | 'settled'
  timer?: NodeJS.Timeout
  server?: Server
  binding?: Promise<void>
  cleanup?: Promise<void>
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
    clearTimeout(operation.timer)
    const cancellation = cancel && operation.attempt !== undefined
      ? deps.cancel(operation.attempt.attemptId, operation.attempt.proof)
        .catch((error: unknown) => {
          // A cancellation that could not be delivered is named, not swallowed:
          // the attempt's local ownership is already gone. A newer attempt now
          // owns the window, though, and its state must not be cleared by this.
          console.warn('desktop SSO: Host cancellation failed', error)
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
    pending = undefined
    void release(operation, !result.ok).catch(() => {
      // Local ownership is already invalidated; remote cancellation is uncertain.
      console.warn('desktop SSO: failed to cancel the abandoned Host attempt')
    })
    deps.onResult(result)
  }

  const listen = (operation: Pending, attempt: BuddySsoAttempt, address: SsoCallbackAddress, state: string): Promise<void> => {
    const server = createServer((req, res) => {
      const target = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method !== 'GET' || target.pathname !== address.path) {
        res.writeHead(404).end('not found')
        return
      }
      const parsed = parseSsoCallback(target.searchParams.toString())
      if (parsed === undefined || parsed.state !== state) {
        res.writeHead(400).end('invalid callback')
        return
      }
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
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('cancelled')
        settle(operation, { ok: false, errorCode: 'SSO_CANCELLED' })
        return
      }
      // Claim before calling the Host, including while its exchange is pending.
      operation.phase = 'exchanging'
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('completed')
      void deps.complete({ attemptId: attempt.attemptId, proof: attempt.proof, ...parsed })
        .then((result) => { settle(operation, result) }, () => {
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
    if (closed) return { ok: false, errorCode: 'SSO_UNAVAILABLE' }
    if (deps.address === undefined) return { ok: false, errorCode: 'SSO_CALLBACK_UNAVAILABLE' }
    const previous = pending
    const operation: Pending = { phase: 'starting' }
    pending = operation
    if (previous !== undefined) await release(previous, true)
    await closing
    if (!current(operation)) return { ok: false, errorCode: 'SSO_CANCELLED' }
    let started: SsoStartResult
    try {
      started = await deps.start()
    } catch {
      if (current(operation)) pending = undefined
      return { ok: false, errorCode: 'SSO_UNAVAILABLE' }
    }
    if (!started.ok) {
      if (current(operation)) pending = undefined
      return started
    }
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
      pending = undefined
      await release(operation, true)
      return { ok: false, errorCode: 'SSO_FAILED' }
    }
    try {
      await listen(operation, attempt, deps.address, state)
    } catch {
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
      await deps.openUrl(attempt.authorizeUrl)
    } catch {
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
      deps.onResult({ ok: false, errorCode: 'SSO_CANCELLED' })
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
