/**
 * The single-sign-on coordinator is the whole trust boundary between the
 * company browser flow and the welcome window: one loopback listener, one live
 * attempt, exactly one terminal result. These cases pin that boundary without
 * any company service.
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SSO_CALLBACK,
  createSsoCoordinator,
  resolveSsoCallback,
  type SsoCallbackAddress,
  type SsoCoordinatorDeps,
  type SsoStartResult,
} from '../src/sso-coordinator.ts'
import type { WelcomeSsoResult } from '../src/welcome-api.ts'

/** A port nothing listens on, so the coordinator can bind the registered address. */
async function freePort(): Promise<number> {
  const probe = createServer()
  const port = await new Promise<number>((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address() as AddressInfo
      resolve(address.port)
    })
  })
  await new Promise<void>((resolve) => { probe.close(() => { resolve() }) })
  return port
}

interface Harness {
  readonly deps: SsoCoordinatorDeps
  readonly results: WelcomeSsoResult[]
  readonly opened: string[]
  readonly cancelled: Array<{ attemptId: string; proof: string }>
  readonly completed: Array<{ attemptId: string; proof: string; code: string; state: string }>
  /** Queue the next attempts `start` will hand out, in order. */
  readonly attempts: Array<{ attemptId: string; authorizeUrl: string; proof: string; expiresAt: number }>
  readonly startFailure: { current?: { ok: false; errorCode: 'SSO_UNAVAILABLE' } }
  readonly address: { current: SsoCallbackAddress | undefined }
}

function harness(port: number): Harness {
  const state: Harness = {
    results: [], opened: [], cancelled: [], completed: [], attempts: [],
    startFailure: {},
    address: { current: { host: '127.0.0.1', port, path: '/callback' } },
    deps: undefined as never,
  }
  const deps: SsoCoordinatorDeps = {
    start: async () => {
      if (state.startFailure.current !== undefined) return state.startFailure.current
      const attempt = state.attempts.shift()
      if (attempt === undefined) throw new Error('no queued attempt')
      return { ok: true, attempt }
    },
    complete: async (input) => {
      state.completed.push(input)
      // A successful completion is the normal product path; the test may override.
      return { ok: true, state: { status: 'signed_in', user: { id: 'u1', username: 'demo', displayName: '演示用户' } } }
    },
    cancel: async (attemptId, proof) => { state.cancelled.push({ attemptId, proof }) },
    openUrl: async (url) => { state.opened.push(url) },
    onResult: (result) => { state.results.push(result) },
    address: state.address.current,
    now: () => Date.now(),
  }
  Object.assign(state, { deps })
  return state
}

function attempt(attemptId: string, ttlMs = 60_000): {
  attemptId: string
  authorizeUrl: string
  proof: string
  expiresAt: number
} {
  return {
    attemptId,
    authorizeUrl: `https://tyrz.example.test/authorize?state=${attemptId}`,
    proof: `proof-${attemptId}`,
    expiresAt: Date.now() + ttlMs,
  }
}

/** Deliver one callback as the company redirect would. */
async function callback(port: number, query: string): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${port}/callback?${query}`)
  await response.text()
  return response.status
}

const running: Array<() => Promise<void>> = []
afterEach(async () => {
  while (running.length > 0) await running.pop()!()
  vi.useRealTimers()
})

describe('SSO callback address', () => {
  it('accepts only the registered loopback address', () => {
    expect(resolveSsoCallback(DEFAULT_SSO_CALLBACK)).toEqual({ host: '127.0.0.1', port: 3000, path: '/callback' })
    expect(resolveSsoCallback('http://localhost:3000/callback')).toEqual({ host: '127.0.0.1', port: 3000, path: '/callback' })
    // A callback registered elsewhere cannot be served by this machine.
    expect(resolveSsoCallback('https://example.test/callback')).toBeUndefined()
    expect(resolveSsoCallback('http://10.0.0.5:3000/callback')).toBeUndefined()
    expect(resolveSsoCallback('http://127.0.0.1:3000/callback?x=1')).toBeUndefined()
    expect(resolveSsoCallback('not a url')).toBeUndefined()
  })
})

describe('SSO coordinator', () => {
  let port: number
  beforeEach(async () => { port = await freePort() })

  it('opens the company page and settles once when the registered callback arrives', async () => {
    const h = harness(port)
    const coordinator = createSsoCoordinator(h.deps)
    running.push(() => coordinator.dispose())
    h.attempts.push(attempt('a1'))

    const started = await coordinator.begin()
    expect(started).toMatchObject({ ok: true, attempt: { attemptId: 'a1' } })
    expect(h.opened).toEqual(['https://tyrz.example.test/authorize?state=a1'])

    expect(await callback(port, 'code=company-code&state=a1')).toBe(200)
    await vi.waitFor(() => { expect(h.results).toHaveLength(1) })
    expect(h.results[0]).toMatchObject({ ok: true, state: { status: 'signed_in' } })
    expect(h.completed).toEqual([{ attemptId: 'a1', proof: 'proof-a1', code: 'company-code', state: 'a1' }])
    // The listener is gone once the attempt settles. (A refused connection can be
    // rewritten by the environment's HTTP proxy, so the state, not the error, is asserted.)
    expect(coordinator.listening()).toBe(false)
  })

  it('answers both callback outcomes with the brand page, never plain text', async () => {
    const port = await freePort(), h = harness(port)
    const coordinator = createSsoCoordinator(h.deps)
    running.push(() => coordinator.dispose())
    h.attempts.push(attempt('a1'), attempt('a2'))

    await coordinator.begin()
    const cancelled = await fetch(`http://127.0.0.1:${port}/callback?state=a1`)
    expect(cancelled.status).toBe(200)
    expect(cancelled.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(cancelled.headers.get('cache-control')).toBe('no-store')
    const cancelledBody = await cancelled.text()
    expect(cancelledBody).toContain('已取消单点登录')
    expect(cancelledBody).not.toContain('state=a1')

    await coordinator.begin()
    const received = await fetch(`http://127.0.0.1:${port}/callback?code=private-code&state=a2`)
    expect(received.status).toBe(200)
    expect(received.headers.get('content-type')).toBe('text/html; charset=utf-8')
    const receivedBody = await received.text()
    expect(receivedBody).toContain('授权已收到，正在返回山桥AI平台完成登录')
    expect(receivedBody).toContain("history.replaceState(null, '', '/callback')")
    expect(receivedBody).not.toContain('private-code')
    expect(receivedBody).not.toContain('a2')
    await vi.waitFor(() => { expect(h.results).toHaveLength(2) })
  })

  it('refuses a malformed callback and keeps waiting for a real one', async () => {
    const h = harness(port)
    const coordinator = createSsoCoordinator(h.deps)
    running.push(() => coordinator.dispose())
    h.attempts.push(attempt('a1'))
    await coordinator.begin()

    // Unaddressed or unreadable callbacks cannot belong to this attempt.
    expect(await callback(port, 'code=c')).toBe(400)
    expect(await callback(port, 'code=c&state=')).toBe(400)
    expect(await callback(port, 'state=stale')).toBe(400)
    expect(h.completed).toHaveLength(0)
    expect(coordinator.busy()).toBe(true)
    expect(await callback(port, 'code=c&state=a1')).toBe(200)
    await vi.waitFor(() => { expect(h.results).toHaveLength(1) })
  })

  it('serves the callback path only', async () => {
    const h = harness(port)
    const coordinator = createSsoCoordinator(h.deps)
    running.push(() => coordinator.dispose())
    h.attempts.push(attempt('a1'))
    await coordinator.begin()
    const other = await fetch(`http://127.0.0.1:${port}/other?code=c&state=a1`)
    expect(other.status).toBe(404)
    expect(h.completed).toHaveLength(0)
  })

  it('reports a cancelled attempt and lets the window retry at once', async () => {
    const h = harness(port)
    const coordinator = createSsoCoordinator(h.deps)
    running.push(() => coordinator.dispose())
    h.attempts.push(attempt('a1'), attempt('a2'))

    await coordinator.begin()
    await coordinator.cancel('a1')
    expect(h.cancelled).toEqual([{ attemptId: 'a1', proof: 'proof-a1' }])
    expect(h.results).toEqual([{ ok: false, errorCode: 'SSO_CANCELLED' }])
    expect(coordinator.listening()).toBe(false)
    // The gateway is told once, and the retry binds the same registered port.
    const second = await coordinator.begin()
    expect(second).toMatchObject({ ok: true, attempt: { attemptId: 'a2' } })
    expect(h.cancelled).toEqual([{ attemptId: 'a1', proof: 'proof-a1' }])
  })

  it('ignores a cancel aimed at an attempt it is no longer waiting for', async () => {
    const h = harness(port)
    const coordinator = createSsoCoordinator(h.deps)
    running.push(() => coordinator.dispose())
    h.attempts.push(attempt('a1'), attempt('a2'))
    await coordinator.begin()
    await coordinator.cancel('stale-attempt')
    expect(h.cancelled).toHaveLength(0)
    expect(h.results).toHaveLength(0)
    expect(coordinator.busy()).toBe(true)
  })

  it('expires an attempt nobody completed and releases the port', async () => {
    const h = harness(port)
    const coordinator = createSsoCoordinator(h.deps)
    running.push(() => coordinator.dispose())
    // An attempt already past its deadline settles on the next tick.
    h.attempts.push({ ...attempt('a1'), expiresAt: Date.now() - 1 })
    const started = await coordinator.begin()
    expect(started).toMatchObject({ ok: true })
    await vi.waitFor(() => { expect(h.results).toEqual([{ ok: false, errorCode: 'SSO_ATTEMPT_EXPIRED' }]) })
    expect(h.completed).toHaveLength(0)
  })

  it('a superseded attempt cannot settle the current one', async () => {
    const h = harness(port)
    const coordinator = createSsoCoordinator(h.deps)
    running.push(() => coordinator.dispose())
    h.attempts.push(attempt('a1'), attempt('a2'))

    // Start a1, then retry without cancelling: a2 replaces it.
    await coordinator.begin()
    await coordinator.begin()
    expect(h.cancelled).toEqual([{ attemptId: 'a1', proof: 'proof-a1' }])

    // A late callback for a1 belongs to nobody: the live listener answers a2 only.
    const response = await fetch(`http://127.0.0.1:${port}/callback?code=late&state=a1`)
    expect(response.status).toBe(400)
    expect(h.completed).toHaveLength(0)
    expect(await callback(port, 'code=fresh&state=a2')).toBe(200)
    await vi.waitFor(() => { expect(h.completed).toHaveLength(1) })
    expect(h.completed[0]).toMatchObject({ attemptId: 'a2', code: 'fresh' })
  })

  it('reports a busy registered port as recoverable and cancels the attempt', async () => {
    const h = harness(port)
    // Occupy the registered port with an unrelated listener.
    const squatter = createServer((_req, res) => { res.end('busy') })
    await new Promise<void>((resolve) => { squatter.listen(port, '127.0.0.1', () => { resolve() }) })
    running.push(async () => { await new Promise<void>((resolve) => { squatter.close(() => { resolve() }) }) })
    h.attempts.push(attempt('a1'))

    const coordinator = createSsoCoordinator(h.deps)
    running.push(() => coordinator.dispose())
    const started = await coordinator.begin()
    expect(started).toEqual({ ok: false, errorCode: 'SSO_CALLBACK_UNAVAILABLE' })
    // The gateway attempt is released, so nothing lingers server-side.
    expect(h.cancelled).toEqual([{ attemptId: 'a1', proof: 'proof-a1' }])
    expect(h.opened).toHaveLength(0)
  })

  it('refuses to start when the deployment names no loopback callback', async () => {
    const h = harness(port)
    h.address.current = undefined
    const deps = { ...h.deps, address: undefined }
    const coordinator = createSsoCoordinator(deps)
    running.push(() => coordinator.dispose())
    expect(await coordinator.begin()).toEqual({ ok: false, errorCode: 'SSO_CALLBACK_UNAVAILABLE' })
  })

  it('reports a failed gateway start without opening a browser', async () => {
    const h = harness(port)
    h.startFailure.current = { ok: false, errorCode: 'SSO_UNAVAILABLE' }
    const coordinator = createSsoCoordinator(h.deps)
    running.push(() => coordinator.dispose())
    expect(await coordinator.begin()).toEqual({ ok: false, errorCode: 'SSO_UNAVAILABLE' })
    expect(h.opened).toHaveLength(0)
    expect(coordinator.busy()).toBe(false)
  })

  it('cancels rather than leaks the attempt when the browser cannot open', async () => {
    const h = harness(port)
    const deps: SsoCoordinatorDeps = {
      ...h.deps,
      openUrl: async () => { throw new Error('no default browser') },
    }
    h.attempts.push(attempt('a1'))
    const coordinator = createSsoCoordinator(deps)
    running.push(() => coordinator.dispose())
    expect(await coordinator.begin()).toEqual({ ok: false, errorCode: 'SSO_UNAVAILABLE' })
    await vi.waitFor(() => { expect(h.results).toEqual([{ ok: false, errorCode: 'SSO_UNAVAILABLE' }]) })
    // The port is free again for a retry.
    const retry = createSsoCoordinator(h.deps)
    running.push(() => retry.dispose())
    h.attempts.push(attempt('a2'))
    expect(await retry.begin()).toMatchObject({ ok: true, attempt: { attemptId: 'a2' } })
  })

  it('a window close releases the listener and applies no late result', async () => {
    const h = harness(port)
    const coordinator = createSsoCoordinator(h.deps)
    h.attempts.push(attempt('a1'))
    await coordinator.begin()
    await coordinator.dispose()
    // Nothing may arrive at a disposed coordinator.
    expect(coordinator.listening()).toBe(false)
    await coordinator.cancel('a1')
    expect(h.results).toHaveLength(0)
  })

  it('treats a provider dismissal as this attempt\'s cancellation and lets the window retry', async () => {
    const h = harness(port)
    const coordinator = createSsoCoordinator(h.deps)
    running.push(() => coordinator.dispose())
    h.attempts.push(attempt('a1'), attempt('a2'))
    await coordinator.begin()
    // The identity provider returns only the state it was given: no code to exchange.
    expect(await callback(port, 'state=a1')).toBe(200)
    await vi.waitFor(() => { expect(h.results).toEqual([{ ok: false, errorCode: 'SSO_CANCELLED' }]) })
    // Nothing was exchanged, and the gateway is told the attempt is abandoned.
    expect(h.completed).toHaveLength(0)
    expect(h.cancelled).toEqual([{ attemptId: 'a1', proof: 'proof-a1' }])
    expect(coordinator.busy()).toBe(false)
    expect(await coordinator.begin()).toMatchObject({ ok: true, attempt: { attemptId: 'a2' } })
  })

  it('does not report a cancellation failure for an attempt nobody owns any more', async () => {
    const h = harness(port)
    const failures: string[] = []
    // The attempt's cancellation is held, then rejected after the window closed.
    let releaseRejection = (): void => {}
    const rejected = new Promise<void>((resolve) => { releaseRejection = resolve })
    let calls = 0
    const coordinator = createSsoCoordinator({
      ...h.deps,
      cancel: async () => {
        calls += 1
        if (calls !== 1) return
        await rejected
        throw new Error('gateway unreachable')
      },
      onCancelFailure: (attemptId) => { failures.push(attemptId) },
    })
    h.attempts.push(attempt('a1'))
    await coordinator.begin()
    const closing = coordinator.dispose()
    releaseRejection()
    await closing
    // Closed window: the stale failure must not reach any surface.
    expect(failures).toEqual([])
    expect(h.results).toEqual([])
  })

  it('reports a Host cancellation failure instead of staying busy', async () => {
    const h = harness(port)
    const failures: unknown[] = []
    const coordinator = createSsoCoordinator({
      ...h.deps,
      cancel: async () => { throw new Error('gateway unreachable') },
      onCancelFailure: (error) => { failures.push(error) },
    })
    running.push(() => coordinator.dispose())
    h.attempts.push(attempt('a1'))
    await coordinator.begin()
    await coordinator.cancel('a1')
    // The listener is gone and the window is told; it may retry or switch to a password.
    expect(coordinator.listening()).toBe(false)
    expect(coordinator.busy()).toBe(false)
    expect(h.results).toEqual([{ ok: false, errorCode: 'SSO_CANCELLED' }])
    expect(failures).toHaveLength(1)
  })

  it('surfaces an exchange failure as a retryable result, not a hang', async () => {
    const h = harness(port)
    const deps: SsoCoordinatorDeps = {
      ...h.deps,
      complete: async () => ({ ok: false, errorCode: 'SSO_IDENTITY_UNBOUND' }),
    }
    h.attempts.push(attempt('a1'))
    const coordinator = createSsoCoordinator(deps)
    running.push(() => coordinator.dispose())
    await coordinator.begin()
    expect(await callback(port, 'code=c&state=a1')).toBe(200)
    await vi.waitFor(() => { expect(h.results).toEqual([{ ok: false, errorCode: 'SSO_IDENTITY_UNBOUND' }]) })
  })

  it('claims a callback before exchange and rejects duplicate query fields', async () => {
    const h = harness(port)
    const exchange = Promise.withResolvers<WelcomeSsoResult>()
    const complete = vi.fn(() => exchange.promise)
    const coordinator = createSsoCoordinator({ ...h.deps, complete })
    running.push(() => coordinator.dispose())
    h.attempts.push(attempt('a1'))
    await coordinator.begin()
    expect(await callback(port, 'code=c&code=d&state=a1')).toBe(400)
    expect(await callback(port, 'code=c&state=a1&state=a1')).toBe(400)
    expect(await callback(port, 'code=c&state=a1')).toBe(200)
    expect(await callback(port, 'code=c&state=a1')).toBe(409)
    expect(complete).toHaveBeenCalledOnce()
    exchange.resolve({ ok: false, errorCode: 'SSO_IDENTITY_UNBOUND' })
    await vi.waitFor(() => expect(h.results).toEqual([{ ok: false, errorCode: 'SSO_IDENTITY_UNBOUND' }]))
  })

  it.each(['resolve', 'reject'] as const)('ignores a replaced exchange that later %ss', async (outcome) => {
    const h = harness(port)
    const exchange = Promise.withResolvers<WelcomeSsoResult>()
    const complete = vi.fn(h.deps.complete).mockImplementationOnce(() => exchange.promise)
    const coordinator = createSsoCoordinator({ ...h.deps, complete })
    running.push(() => coordinator.dispose())
    h.attempts.push(attempt('a1'), attempt('a2'))
    await coordinator.begin()
    expect(await callback(port, 'code=old&state=a1')).toBe(200)
    await coordinator.begin()
    if (outcome === 'resolve') exchange.resolve({ ok: false, errorCode: 'SSO_IDENTITY_UNBOUND' })
    else exchange.reject(new Error('old exchange failed'))
    await exchange.promise.catch(() => undefined)
    expect(h.results).toEqual([])
    expect(await callback(port, 'code=new&state=a2')).toBe(200)
    await vi.waitFor(() => expect(h.results).toHaveLength(1))
    expect(h.results[0]).toMatchObject({ ok: true })
  })

  it('does not open a browser when start finishes after window disposal', async () => {
    const h = harness(port)
    const started = Promise.withResolvers<SsoStartResult>()
    const start = vi.fn(() => started.promise)
    const coordinator = createSsoCoordinator({ ...h.deps, start })
    const opening = coordinator.begin()
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    await coordinator.dispose()
    started.resolve({ ok: true, attempt: attempt('a1') })
    expect(await opening).toEqual({ ok: false, errorCode: 'SSO_CANCELLED' })
    expect(h.opened).toEqual([])
    expect(h.cancelled).toEqual([{ attemptId: 'a1', proof: 'proof-a1' }])
    expect(h.results).toEqual([])
  })

  it('does not let delayed browser rejection fail a retry', async () => {
    const h = harness(port)
    const opened = Promise.withResolvers<undefined>()
    const openUrl = vi.fn(h.deps.openUrl).mockImplementationOnce(() => opened.promise)
    const coordinator = createSsoCoordinator({ ...h.deps, openUrl })
    running.push(() => coordinator.dispose())
    h.attempts.push(attempt('a1'), attempt('a2'))
    const first = coordinator.begin()
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledOnce())
    await coordinator.begin()
    opened.reject(new Error('old browser failure'))
    await first
    expect(h.results).toEqual([])
    expect(await callback(port, 'code=c&state=a2')).toBe(200)
    await vi.waitFor(() => expect(h.results).toHaveLength(1))
  })
})

it('records one safe trace for the real gateway flow while a failed diagnostic sink cannot change sign-in', async () => {
  const port = await freePort(), h = harness(port), records: import('../src/company-sso-log.ts').CompanySsoStageEvent[] = []
  const next = attempt('credential-state-marker'); h.attempts.push(next)
  const coordinator = createSsoCoordinator({ ...h.deps, record: (event) => { records.push(event); if (event.stage === 'browser_open') throw new Error('private-error-marker') } })
  running.push(() => coordinator.dispose())
  expect((await coordinator.begin()).ok).toBe(true)
  expect(await callback(port, 'code=private-code-marker&state=credential-state-marker')).toBe(200)
  await vi.waitFor(() => { expect(h.results).toHaveLength(1) })
  expect(h.results[0]?.ok).toBe(true)
  expect(new Set(records.map(event => event.traceId)).size).toBe(1)
  expect(records).toContainEqual(expect.objectContaining({ stage: 'account_session', status: 'succeeded' }))
  expect(records).toContainEqual(expect.objectContaining({ stage: 'token_exchange', status: 'server_delegated' }))
  for (const marker of ['private-code-marker', 'credential-state-marker', 'proof-', 'private-error-marker']) expect(JSON.stringify(records)).not.toContain(marker)
})

it('records a trace and safe failure even when the callback address cannot be configured', async () => {
  const h = harness(await freePort()), records: import('../src/company-sso-log.ts').CompanySsoStageEvent[] = []
  const coordinator = createSsoCoordinator({ ...h.deps, address: undefined, record: (event) => { records.push(event) } })
  running.push(() => coordinator.dispose())
  expect(await coordinator.begin()).toEqual({ ok: false, errorCode: 'SSO_CALLBACK_UNAVAILABLE' })
  expect(records.map(event => event.stage)).toEqual(['start', 'attempt'])
  expect(records[1]).toMatchObject({ status: 'failed', errorCode: 'SSO_CALLBACK_UNAVAILABLE' })
})

it('keeps cancelled and successful retries on distinct traces and ignores a cancelled late completion', async () => {
  const port = await freePort(), h = harness(port), events: import('../src/company-sso-log.ts').CompanySsoStageEvent[] = [], resultTraces: string[] = []
  const late = Promise.withResolvers<WelcomeSsoResult>()
  let completed = 0
  const coordinator = createSsoCoordinator({ ...h.deps, record: (event) => { events.push(event) },
    complete: async (input) => { completed++; return completed === 1 ? late.promise : h.deps.complete(input) },
    onResult: (result, traceId) => { h.results.push(result); resultTraces.push(traceId) },
  })
  running.push(() => coordinator.dispose()); h.attempts.push(attempt('first'), attempt('second'))
  await coordinator.begin(); expect(await callback(port, 'code=old&state=first')).toBe(200)
  await coordinator.cancel('first'); await coordinator.begin()
  const firstTrace = events.find(event => event.stage === 'start')!.traceId
  const secondTrace = events.filter(event => event.stage === 'start')[1]!.traceId
  late.resolve({ ok: true, state: { status: 'signed_in', user: { id: 'old', username: 'old', displayName: 'old' } } })
  await callback(port, 'code=new&state=second'); await vi.waitFor(() => expect(h.results).toHaveLength(2))
  expect(firstTrace).not.toBe(secondTrace); expect(resultTraces).toEqual([firstTrace, secondTrace])
  expect(events.filter(event => event.traceId === firstTrace)).not.toContainEqual(expect.objectContaining({ stage: 'backend_complete', status: 'succeeded' }))
  expect(events.filter(event => event.traceId === secondTrace)).toContainEqual(expect.objectContaining({ stage: 'account_session', status: 'succeeded' }))
})

it.each(['server', 'desktop-direct'] as const)('rejects ambiguous %s callbacks', async (exchangeMode) => {
  const port = await freePort(), h = harness(port)
  const coordinator = createSsoCoordinator({ ...h.deps, ...exchangeMode === 'server' ? {} : { exchangeMode } })
  running.push(() => coordinator.dispose()); h.attempts.push(attempt('direct-state'))
  await coordinator.begin()
  expect(await callback(port, 'code=valid-looking&state=direct-state&error=access_denied')).toBe(400)
  expect(await callback(port, 'state=direct-state&error=denied&error=again')).toBe(400)
  expect(h.completed).toHaveLength(0)
  expect(await callback(port, 'code=valid-looking&state=direct-state')).toBe(200)
  await vi.waitFor(() => expect(h.results).toHaveLength(1))
})
