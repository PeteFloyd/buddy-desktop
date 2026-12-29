/**
 * Buddy account service: password sign-in against the Buddy gateway, the
 * durable grant the Harness stores, and the request credential model routes
 * carry. Every state the desktop renders comes from one discriminated union;
 * the password and the token never enter it.
 *
 * @module @deepseek-ai/dsh-buddy-account
 */

import { timingSafeEqual } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { CredentialKey } from '@deepseek-ai/dsh-credentials'
import Schema from '@deepseek-ai/schemastery'
import {
  parseGrant, parseLoginResponse, parseMeResponse, parseSsoStart, resolveAuthOrigin, signInErrorCode, ssoErrorCode,
} from './core.ts'
import type {
  BuddyAccountState, BuddyGrantPayload, BuddyRequestCredential, BuddySignInErrorCode, BuddySsoAttempt,
  BuddySsoErrorCode, BuddyDesktopSsoComplete,
} from './types.ts'

export * from './types.ts'
export * from './billing.ts'
export { DEFAULT_AUTH_ORIGIN, resolveAuthOrigin, signInErrorCode } from './core.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    buddyAccount: BuddyAccount
  }
}

/** Deployment choices; both are deployment-varying and therefore configuration, not constants. */
export interface Config {
  /** Gateway origin; the empty default reads `BUDDY_AUTH_ORIGIN`, then the loopback development gateway. */
  authOrigin?: string
  /** Deadline for each gateway request. */
  requestTimeoutMs?: number
}

const Config = Schema.object({
  authOrigin: Schema.string().default(''),
  requestTimeoutMs: Schema.number().min(1).max(120_000).default(10_000),
})

/** The record key owning the stored grant. */
const RECORD: CredentialKey = credentialKey('buddy-account', 'default')

/** One sign-in generation's lifetime, ended by sign-out or its replacement. */
interface Generation {
  readonly number: number
  /** Lifecycle epoch at which this credential became active. */
  readonly epoch: number
  readonly controller: AbortController
  readonly token: string
  readonly sso?: Pick<BuddySsoAttempt, 'attemptId' | 'proof'>
}

/** Account authentication, stored grant, and the request credential model routes carry. */
export class BuddyAccount extends TypertRemoteService {
  static inject = ['credentials']
  static Config = Config

  private readonly origin: string
  private readonly timeout: number
  private state: BuddyAccountState = { status: 'signed_out', reason: 'initial' }
  private generation: Generation | undefined
  private nextGeneration = 1
  /**
   * Lifecycle epoch, advanced by every sign-in start and every sign-out. An
   * operation captures it before its first await and re-reads it at the
   * storage mutation, so a delayed response can neither resurrect a signed-out
   * credential nor overwrite a newer one.
   */
  private epoch = 0
  private readonly listeners = new Set<() => void>()
  private readonly runningTaskReports = new Set<() => boolean>()
  private removing: Promise<BuddyAccountState> | undefined
  private writes: Promise<unknown> = Promise.resolve()
  private refreshing?: { generation: Generation; result: Promise<BuddyAccountState> }
  private closed = false
  private sso: { readonly mode: 'server' | 'desktop-direct'; readonly epoch: number; readonly attempt: BuddySsoAttempt; phase: 'waiting' | 'exchanging' } | undefined

  /**
   * @param ctx - Host with the credentials service.
   * @param config - deployment origin and request deadline.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'buddyAccount', { namespace: 'buddyAccount' })
    const resolved = Config(config)
    this.origin = resolveAuthOrigin(resolved.authOrigin === '' ? process.env.BUDDY_AUTH_ORIGIN ?? '' : resolved.authOrigin)
    this.timeout = resolved.requestTimeoutMs
    ctx.effect(() => async () => {
      const attempt = this.sso?.attempt
      const cancelling = attempt === undefined ? undefined : this.cancelSso(attempt.attemptId, attempt.proof)
      this.closed = true
      this.changed()
      await cancelling
      this.generation?.controller.abort()
    }, 'buddy-account: active sign-in lifetime')
  }

  /**
   * Restore the stored grant at mount. A grant issued for another deployment
   * is dropped rather than published as this deployment's session.
   * @returns completion once the stored state is known.
   */
  async [Service.init](): Promise<void> {
    const stored = await this.readGrant()
    if (stored === undefined) return
    this.activate(stored)
  }

  /**
   * Read the current account state.
   * @returns the state snapshot; credentials are never part of it.
   */
  /**
   * The gateway origin this deployment talks to. Consumers derive their own
   * endpoints from it instead of reading configuration a second way.
   * @returns the validated gateway origin.
   */
  originOf(): string {
    return this.origin
  }

  /**
   * Read the current state.
   * @returns the state snapshot, never carrying credentials.
   */
  @Remote
  getState(): Promise<BuddyAccountState> {
    return Promise.resolve(this.state)
  }

  /**
   * Sign in with a username and password. A credential or network failure
   * becomes a `sign_in_failed` state rather than an error, so the sign-in form
   * renders it without Host diagnostics; only a storage failure propagates.
   * @param username - account identifier as typed.
   * @param password - password as typed; never stored, logged, or published.
   * @returns the state after the attempt.
   */
  @Remote
  async signIn(username: string, password: string): Promise<BuddyAccountState> {
    const account = username.trim()
    if (account === '') throw new Error('buddy-account: a username is required')
    const previous = this.sso?.attempt
    const cancelling = previous === undefined ? undefined : this.cancelSso(previous.attemptId, previous.proof)
    const epoch = ++this.epoch
    await this.removing
    await cancelling
    if (!this.isCurrent(epoch)) return this.state
    this.sso = undefined
    this.state = { status: 'signing_in', username: account }
    this.changed()
    const failed = (errorCode: BuddySignInErrorCode): BuddyAccountState => {
      if (this.isCurrent(epoch)) {
        this.state = { status: 'sign_in_failed', username: account, errorCode }
        this.changed()
      }
      return this.state
    }
    const response = await this.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: account, password }),
    })
    if (response === undefined) return failed('NETWORK_ERROR')
    if (!response.ok) return failed(signInErrorCode(response.status, await this.errorCodeOf(response)))
    const payload = parseLoginResponse(await response.json().catch(() => undefined))
    if (payload === undefined) return failed('NETWORK_ERROR')
    const grant: BuddyGrantPayload = { version: 1, token: payload.token, origin: this.origin, user: payload.user }
    let committed: boolean
    try {
      committed = await this.commitGrant(epoch, grant)
    } catch (error) {
      if (this.isCurrent(epoch)) {
        this.state = { status: 'sign_in_failed', username: account, errorCode: 'NETWORK_ERROR' }
        this.changed()
      }
      throw error
    }
    // No suspension between the epoch check and publication, so a concurrent
    // sign-out cannot slip between them.
    if (committed && this.isCurrent(epoch)) this.activate(grant)
    return this.state
  }

  /**
   * Begin a company single-sign-on attempt. The gateway hands back the browser
   * entry and a proof only this window holds; the attempt itself creates no
   * session until `completeSso`.
   * @returns the attempt, or the panel's failure code.
   */
  @Remote
  async startSso(): Promise<{ ok: true; attempt: BuddySsoAttempt } | { ok: false; errorCode: BuddySsoErrorCode }> {
    return this.beginSso('server')
  }

  /**
   * Register the state of a main-process company browser attempt with the inner-test gateway.
   * @param input - Local authorization URL and expiry; contains no company credential.
   * @returns The gateway attempt with its private proof and the original local URL.
   */
  @Remote
  async startDesktopSso(input: { authorizeUrl: string; expiresAt: number }): Promise<
    { ok: true; attempt: BuddySsoAttempt } | { ok: false; errorCode: BuddySsoErrorCode }
  > {
    const local = parseSsoStart({ attemptId: 'pending', proof: 'pending', ...input })
    if (local === undefined || local.expiresAt <= Date.now() || local.expiresAt > Date.now() + 30 * 60_000) {
      return { ok: false, errorCode: 'SSO_FAILED' }
    }
    return this.beginSso('desktop-direct', local)
  }

  private async beginSso(mode: 'server' | 'desktop-direct', local?: BuddySsoAttempt): Promise<
    { ok: true; attempt: BuddySsoAttempt } | { ok: false; errorCode: BuddySsoErrorCode }
  > {
    const previous = this.sso?.attempt
    const cancelling = previous === undefined ? undefined : this.cancelSso(previous.attemptId, previous.proof)
    const epoch = ++this.epoch
    await this.removing
    await cancelling
    if (!this.isCurrent(epoch)) return { ok: false, errorCode: 'SSO_CANCELLED' }
    const response = await this.request(mode === 'server' ? '/api/auth/sso/start' : '/api/auth/sso/desktop-direct/start', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      ...(local === undefined ? {} : { body: JSON.stringify({ state: new URL(local.authorizeUrl).searchParams.get('state') }) }),
    })
    if (response === undefined) return { ok: false, errorCode: 'SSO_UNAVAILABLE' }
    if (!response.ok) {
      return { ok: false, errorCode: ssoErrorCode(response.status, await this.errorCodeOf(response)) }
    }
    const payload: unknown = await response.json().catch(() => undefined)
    const parsedAttempt = parseSsoStart(local === undefined ? payload
      : typeof payload === 'object' && payload !== null && !Array.isArray(payload)
        ? { ...payload, authorizeUrl: local.authorizeUrl } : undefined)
    const attempt = parsedAttempt === undefined || local === undefined ? parsedAttempt
      : { ...parsedAttempt, expiresAt: Math.min(parsedAttempt.expiresAt, local.expiresAt) }
    if (attempt === undefined) return { ok: false, errorCode: 'SSO_FAILED' }
    if (!this.isCurrent(epoch)) {
      await this.cancelSso(attempt.attemptId, attempt.proof)
      return { ok: false, errorCode: 'SSO_CANCELLED' }
    }
    this.sso = { mode, epoch, attempt, phase: 'waiting' }
    return { ok: true, attempt }
  }

  /**
   * Complete the explicitly enabled desktop inner-test flow with client-provided identity.
   * @param input - Attempt proof, returned state and main-only company identity.
   * @returns The ordinary signed-in account state or safe SSO failure.
   */
  @Remote
  async completeDesktopSso(input: BuddyDesktopSsoComplete): Promise<
    { ok: true; state: BuddyAccountState } | { ok: false; errorCode: BuddySsoErrorCode }
  > {
    return this.finishSso(input, 'desktop-direct')
  }

  /**
   * Finish one attempt with the authorization code its callback received. The
   * result is an ordinary `signed_in` session, identical to a password sign-in.
   * @param input - the attempt, its proof, the callback code and the returned state.
   * @returns the account state after the attempt.
   */
  @Remote
  async completeSso(input: {
    attemptId: string
    proof: string
    code: string
    state: string
  }): Promise<{ ok: true; state: BuddyAccountState } | { ok: false; errorCode: BuddySsoErrorCode }> {
    return this.finishSso(input, 'server')
  }

  private async finishSso(
    input: { attemptId: string; proof: string; code: string; state: string } | BuddyDesktopSsoComplete,
    mode: 'server' | 'desktop-direct',
  ): Promise<{ ok: true; state: BuddyAccountState } | { ok: false; errorCode: BuddySsoErrorCode }> {
    await this.removing
    const operation = this.sso
    const expected = Buffer.from(operation ? new URL(operation.attempt.authorizeUrl).searchParams.get('state') ?? '' : '')
    const received = Buffer.from(input.state)
    if (operation === undefined || operation.mode !== mode || !this.isCurrent(operation.epoch)
      || operation.phase !== 'waiting' || operation.attempt.attemptId !== input.attemptId
      || operation.attempt.proof !== input.proof
      || 'error' in input || !expected.length || expected.length !== received.length || !timingSafeEqual(expected, received)) {
      return { ok: false, errorCode: 'SSO_FAILED' }
    }
    if (operation.attempt.expiresAt <= Date.now()) {
      await this.cancelSso(input.attemptId, input.proof)
      return { ok: false, errorCode: 'SSO_ATTEMPT_EXPIRED' }
    }
    const epoch = operation.epoch
    operation.phase = 'exchanging'
    this.state = { status: 'signing_in', username: 'SSO' }
    this.changed()
    const failed = (errorCode: BuddySsoErrorCode): { ok: false; errorCode: BuddySsoErrorCode } => {
      if (this.isCurrent(epoch)) {
        this.sso = undefined
        // The state union carries password failures only; the panel owns SSO copy.
        this.state = { status: 'signed_out', reason: 'initial' }
        this.changed()
      }
      return { ok: false, errorCode }
    }
    const response = await this.request(mode === 'server' ? '/api/auth/sso/complete' : '/api/auth/sso/desktop-direct/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    if (response === undefined) return failed('SSO_UNAVAILABLE')
    if (!response.ok) return failed(ssoErrorCode(response.status, await this.errorCodeOf(response)))
    const payload = parseLoginResponse(await response.json().catch(() => undefined))
    if (payload === undefined) return failed('SSO_FAILED')
    // A success that arrives after this attempt was abandoned still carries a
    // real session. It may never be published, so the gateway must be told to
    // revoke it — dropping the token alone would leave it usable.
    const abandoned = async (): Promise<void> => {
      await this.request('/api/auth/sso/cancel', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ attemptId: input.attemptId, proof: input.proof }),
      }).catch(() => undefined)
    }
    // A sign-out revokes the stored grant but not this in-flight exchange, so
    // the session it just produced must still be revoked. A cancellation already
    // told the gateway, and that call is idempotent, so a second one is harmless.
    if (!this.isCurrent(epoch)) {
      await abandoned()
      return failed('SSO_CANCELLED')
    }
    if (operation.attempt.expiresAt <= Date.now()) {
      await abandoned()
      return failed('SSO_ATTEMPT_EXPIRED')
    }
    const grant: BuddyGrantPayload = { version: 1, token: payload.token, origin: this.origin, user: payload.user }
    const committed = await this.commitGrant(epoch, grant)
    if (operation.attempt.expiresAt <= Date.now()) {
      await this.cancelSso(input.attemptId, input.proof)
      return failed('SSO_ATTEMPT_EXPIRED')
    }
    // No suspension between the epoch check and publication, so a concurrent
    // sign-out cannot slip between them.
    if (!committed || !this.isCurrent(epoch)) {
      await abandoned()
      return failed('SSO_FAILED')
    }
    this.sso = undefined
    this.activate(grant, operation.attempt)
    return { ok: true, state: this.state }
  }

  /**
   * Cancel an attempt this window no longer wants. A completed sign-in the
   * window never published is revoked, so an abandoned response leaves no
   * usable session behind.
   * @param attemptId - attempt to cancel. @param proof - the proof that attempt issued.
   */
  @Remote
  async cancelSso(attemptId: string, proof: string): Promise<void> {
    const operation = this.sso
    if (operation?.attempt.attemptId === attemptId && operation.attempt.proof === proof
      && this.isCurrent(operation.epoch)) {
      this.epoch++
      this.sso = undefined
      if (operation.phase === 'exchanging') {
        // Queue behind any grant write already admitted by the credential store.
        // New sign-ins wait for removal, so cleanup cannot delete their grant.
        this.removeGrant()
      }
      if (this.state.status === 'signing_in') {
        this.state = { status: 'signed_out', reason: 'initial' }
        this.changed()
      }
    }
    // A cancellation may cross the completion RPC after the grant has already
    // been published. Only the generation issued to that exact attempt can go.
    const current = this.generation
    if (current?.sso?.attemptId === attemptId && current.sso.proof === proof) {
      if (this.isCurrent(current.epoch)) this.epoch++
      this.removeGrant(() => {
        if (this.generation !== current) return
        if (this.state.status === 'signed_in') this.publishSignedOut('manual_logout')
        else {
          this.generation = undefined
          current.controller.abort()
        }
      }, current)
    }
    await Promise.all([this.removing, this.request('/api/auth/sso/cancel', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ attemptId, proof }),
    })])
  }

  /**
   * Re-read the identity the gateway holds for the stored token.
   * @returns the current state; a rejected token returns `signed_out` with `session_expired`.
   */
  @Remote
  async refreshMe(): Promise<BuddyAccountState> {
    const current = this.generation
    if (current === undefined) return this.state
    if (this.refreshing?.generation === current) return this.refreshing.result
    const result = this.refresh(current).finally(() => {
      if (this.refreshing?.result === result) delete this.refreshing
    })
    this.refreshing = { generation: current, result }
    return result
  }

  private async refresh(current: Generation): Promise<BuddyAccountState> {
    const epoch = this.epoch
    const response = await this.request('/api/auth/me', {
      method: 'GET', headers: { authorization: `Bearer ${current.token}` },
    }, current.controller.signal)
    if (response === undefined) return this.state
    if (response.status === 401 || response.status === 403) {
      await this.rejectGeneration(current.number)
      return this.state
    }
    const user = response.ok ? parseMeResponse(await response.json().catch(() => undefined)) : undefined
    if (!response.ok || user === undefined) return this.state
    const stale = (): boolean => this.generation !== current || this.epoch !== epoch
    if (stale()) return this.state
    const grant: BuddyGrantPayload = { version: 1, token: current.token, origin: this.origin, user }
    const committed = await this.commitGrant(epoch, grant, current, true)
    if (!committed || stale()) return this.state
    this.state = { status: 'signed_in', user }
    this.changed()
    return this.state
  }

  /**
   * Sign out: remove the local grant and end the current generation's requests
   * first, so nothing keeps talking with a revoked token, then tell the
   * gateway in the background. Gateway failure never restores the grant.
   * @returns the `signed_out` state after local removal.
   */
  @Remote
  signOut(): Promise<BuddyAccountState> {
    this.epoch++
    const current = this.generation
    this.sso = undefined
    return this.removeGrant(() => {
      if (current === this.generation) {
        this.publishSignedOut('manual_logout')
        if (current !== undefined) void this.revoke(current)
      }
    })
  }

  // Credential storage serializes individual operations. Keep the conditional
  // read/delete together with all local writes, including a concurrent retry.
  private serializeGrant<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.writes.then(operation, operation)
    this.writes = pending
    return pending
  }

  private removeGrant(after?: () => void, expected?: Generation): Promise<BuddyAccountState> {
    const remove = async () => {
      if (expected) {
        const stored = await this.readGrant()
        if (stored && stored.token !== expected.token) return this.state
      }
      await this.ctx.credentials.deleteRecord(RECORD)
      after?.()
      return this.state
    }
    const pending = this.serializeGrant(remove).finally(() => {
      if (this.removing === pending) this.removing = undefined
    })
    this.removing = pending
    return pending
  }

  /**
   * Release the credential one gateway request carries.
   * @returns the request credential, or undefined while signed out.
   */
  resolveRequestCredential(): BuddyRequestCredential | undefined {
    const current = this.generation
    if (current === undefined) return undefined
    return {
      headers: { authorization: `Bearer ${current.token}` },
      tokenGeneration: current.number,
      revoked: current.controller.signal,
      reject: async () => { await this.rejectGeneration(current.number) },
    }
  }

  /**
   * Register work that signing out would interrupt, so the workspace can ask
   * before cutting a running conversation.
   * @param report - answers whether such work is running now.
   * @returns the disposer removing the report.
   */
  registerRunningTaskReport(report: () => boolean): () => void {
    this.runningTaskReports.add(report)
    return () => { this.runningTaskReports.delete(report) }
  }

  /**
   * Inspect running work before sign-out.
   * @returns whether any registered report says a running task uses the account.
   */
  @Remote
  hasRunningAccountTasks(): boolean {
    for (const report of this.runningTaskReports) if (report()) return true
    return false
  }

  /**
   * Subscribe to state changes with a complete initial snapshot.
   * @param signal - subscription lifetime.
   * @returns state snapshots, the first being the current state.
   */
  @Remote({ mode: 'stream' })
  async *watchState(signal: AbortSignal): AsyncIterable<BuddyAccountState> {
    yield* this.watch(signal)
  }

  /**
   * Subscribe to state changes with a complete initial snapshot for Host-local
   * consumers, which do not cross the Remote wire.
   * @param signal - subscription lifetime.
   * @returns state snapshots, the first being the current state.
   */
  async *watch(signal: AbortSignal): AsyncIterable<BuddyAccountState> {
    let dirty = true
    let wake = (): void => {}
    const listener = (): void => { dirty = true; wake() }
    this.listeners.add(listener)
    const abort = (): void => { wake() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      while (!this.closed && !signal.aborted) {
        if (dirty) {
          dirty = false
          yield this.state
          continue
        }
        const next = Promise.withResolvers<void>()
        wake = next.resolve
        await next.promise
      }
    } finally {
      this.listeners.delete(listener)
      signal.removeEventListener('abort', abort)
    }
  }

  private async readGrant(): Promise<BuddyGrantPayload | undefined> {
    const record = await this.ctx.credentials.readRecord(RECORD)
    if (record === undefined) return undefined
    if (record.kind !== 'grant') {
      await this.ctx.credentials.deleteRecord(RECORD)
      return undefined
    }
    const grant = parseGrant(record.payload, this.origin)
    if (grant === undefined) {
      await this.ctx.credentials.deleteRecord(RECORD)
      return undefined
    }
    return grant
  }

  private activate(grant: BuddyGrantPayload, attempt?: BuddySsoAttempt): void {
    this.generation?.controller.abort()
    const controller = new AbortController()
    this.generation = {
      number: this.nextGeneration++, epoch: this.epoch, controller, token: grant.token,
      ...attempt && { sso: { attemptId: attempt.attemptId, proof: attempt.proof } },
    }
    this.state = { status: 'signed_in', user: grant.user }
    this.changed()
  }

  /**
   * Clear the stored grant only when the rejecting generation is still the
   * active one, so a late 401 from a previous sign-in cannot delete a newer
   * credential. Publishing `session_expired` tells the client to show sign-in.
   * @param generation - generation whose credential the gateway rejected.
   */
  private async rejectGeneration(generation: number): Promise<void> {
    const current = this.generation
    if (this.closed || current?.number !== generation || current.epoch !== this.epoch) return
    await this.removeGrant(undefined, current)
    // The deletion awaited above lets a newer sign-in replace the generation.
    const stillCurrent = this.activeGeneration()
    if (stillCurrent?.number !== generation || stillCurrent.epoch !== this.epoch) return
    this.publishSignedOut('session_expired')
    this.ctx.emit('buddy-account/session-expired')
  }

  /**
   * Store `grant` only while the captured epoch still owns the lifecycle, and
   * report whether the record now holds exactly this grant. The decision sits
   * inside the serialized mutation, so a sign-in or sign-out that landed after
   * the epoch was captured keeps its own record.
   * @param epoch - epoch captured before the writing operation's first await.
   * @param grant - the grant to store.
   * @param supersededBy - a generation that must still be the active one, when the caller has one.
   * @param requireExisting - refuse to create the record, for a write that refreshes an existing grant.
   * @returns whether this call's grant is the stored one.
   */
  private async commitGrant(
    epoch: number, grant: BuddyGrantPayload, supersededBy?: Generation, requireExisting = false,
  ): Promise<boolean> {
    const stored = await this.serializeGrant(() => this.ctx.credentials.modifyRecord(RECORD, (present) => {
      const declined = (requireExisting && present === undefined) || !this.isCurrent(epoch)
        || (supersededBy !== undefined && this.generation !== supersededBy)
      return Promise.resolve(declined ? undefined : { kind: 'grant', payload: grant })
    }))
    if (stored === undefined || stored.kind !== 'grant') return false
    const held = parseGrant(stored.payload, this.origin)
    return held !== undefined && held.token === grant.token
      && held.user.id === grant.user.id && held.user.username === grant.user.username
  }

  /**
   * Whether an operation that captured `epoch` still owns the account lifecycle.
   * @param epoch - epoch captured before that operation's first await.
   * @returns true while no sign-in start or sign-out has superseded it.
   */
  private isCurrent(epoch: number): boolean {
    return !this.closed && this.epoch === epoch
  }

  /**
   * The generation requests currently carry. Reading through a call keeps the
   * post-await check honest: a sign-in can replace the field at any suspension.
   * @returns the active generation, or undefined while signed out.
   */
  private activeGeneration(): Generation | undefined {
    return this.generation
  }

  private publishSignedOut(reason: 'manual_logout' | 'session_expired'): void {
    const current = this.generation
    this.generation = undefined
    this.state = { status: 'signed_out', reason }
    try {
      this.ctx.emit('buddy-account/signed-out')
    } finally {
      current?.controller.abort()
      this.changed()
    }
  }

  /** Best-effort gateway revocation; its failure never changes local state. */
  private async revoke(generation: Generation): Promise<void> {
    try {
      await this.request('/api/auth/logout', {
        method: 'POST', headers: { authorization: `Bearer ${generation.token}` },
      })
    } catch (_gatewayUnreachable) {
      // The local grant is already gone; the gateway's session expires on its own schedule.
    }
  }

  /**
   * Issue one gateway request with this plugin's deadline.
   * @param path - gateway path beginning with `/`.
   * @param init - request method, headers, and body.
   * @param revoked - extra cancellation from the calling generation.
   * @returns the response, or undefined when the request never got one.
   */
  private async request(path: string, init: RequestInit, revoked?: AbortSignal): Promise<Response | undefined> {
    const lifetime = AbortSignal.timeout(this.timeout)
    try {
      return await fetch(new URL(path, this.origin), {
        ...init, redirect: 'error',
        signal: revoked === undefined ? lifetime : AbortSignal.any([revoked, lifetime]),
      })
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined
      const category = revoked?.aborted ? 'revoked' : lifetime.aborted ? 'timeout'
        : cause instanceof Error && 'code' in cause ? cause.code : error instanceof Error ? error.name : 'network'
      console.warn('[buddy-account] request failed', { path, category })
      return undefined
    }
  }

  /** The gateway's own error code, when the body carries one. */
  private async errorCodeOf(response: Response): Promise<string | undefined> {
    const body: unknown = await response.json().catch(() => undefined)
    if (typeof body !== 'object' || body === null) return undefined
    const code = (body as Record<string, unknown>).code
    return typeof code === 'string' ? code : undefined
  }

  private changed(): void {
    for (const listener of this.listeners) listener()
  }
}

export default BuddyAccount
