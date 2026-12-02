/** Local main-process company OAuth transport. Its success is not a gateway account assertion. */
import { randomBytes } from 'node:crypto'
import { parseSsoCallback } from './sso-callback.ts'
import { companySsoCause, type CompanySsoReason, type CompanySsoStage, type CompanySsoStageEvent } from './company-sso-log.ts'

/** Company-registered loopback redirect used by the local transport. */
export const COMPANY_SSO_CALLBACK = 'http://127.0.0.1:3000/callback'
const ENTRY = 'http://121.22.44.8:9000/api/rest/ma/api/exec/CooHub/-interfaceMethod-externalLoginCallback-newRedirectuRL'
const IDP = 'https://tyrz.crec.cn/idp/oauth2/'
/** Explicit main-only credentials and request policy; no environment is read by this module. */
export interface CompanySsoConfig {
  readonly clientSecret: string
  readonly clientId?: string
  readonly entryUrl?: string
  readonly authorizeUrl?: string
  readonly tokenUrl?: string
  readonly userInfoUrl?: string
  readonly requestTimeoutMs?: number
  readonly attemptTtlMs?: number
}
/** Browser handoff; its state-bearing URL belongs only to the current attempt. */
export interface CompanySsoAttempt {
  readonly attemptId: string
  readonly authorizeUrl: string
  readonly expiresAt: number
}
/** Safe result available without retaining or exposing an upstream response. */
export type CompanySsoFailure = { readonly ok: false; readonly reason: CompanySsoReason }
/** Main-only value: never pass this credential or identity through renderer IPC or diagnostics. */
export interface CompanySsoApproval {
  readonly ok: true
  readonly credential: { readonly accessToken: string; readonly uid: string }
  readonly identity: { readonly loginname: string; readonly displayName: string }
  readonly credentialShape: { readonly hasIdToken: boolean; readonly accessTokenJwtShape: boolean }
}
interface Operation {
  readonly attemptId: string
  readonly state: string
  readonly expiresAt: number
  readonly controller: AbortController
  readonly timer: NodeJS.Timeout
  phase: 'starting' | 'waiting' | 'exchanging' | 'settled'
  reason?: 'cancelled' | 'expired'
  removeExternal?: () => void
  terminalRecorded?: boolean
}
interface Dependencies {
  readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>
  readonly now?: () => number
  readonly record?: (event: CompanySsoStageEvent) => void
}
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function endpoint(raw: string): string | undefined {
  try {
    const url = new URL(raw)
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash) return undefined
    return url.href
  } catch (_invalidUrl) { return undefined }
}
function successful(body: Record<string, unknown>): boolean {
  return !Object.hasOwn(body, 'errcode') || body.errcode === 0 || body.errcode === '0'
}
function text(value: unknown, max: number): value is string { return typeof value === 'string' && value.trim() !== '' && value.length <= max }
async function json(response: Response): Promise<unknown> {
  if (response.body === null) return undefined
  const reader = response.body.getReader(), parts: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      bytes += part.value.byteLength
      if (bytes > 65536) { await reader.cancel(); return undefined }
      parts.push(part.value)
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown
  } catch (_invalidBody) { return undefined }
  finally { reader.releaseLock() }
}

/**
 * Create one local flow owner. Requests run in the caller's process, retain TLS verification,
 * and receive explicit secret configuration; no environment, Host process or renderer is changed.
 * @param config - Main-only credentials and company endpoint configuration.
 * @param deps - Instance-local transport, clock and diagnostic sink.
 * @returns The local start, callback completion and cancellation operations.
 */
export function createCompanySsoClient(config: CompanySsoConfig, deps: Dependencies = {}) {
  const now = deps.now ?? Date.now, send = deps.fetch ?? fetch
  const clientId = config.clientId ?? 'sqxtbgxt', ttl = config.attemptTtlMs ?? 600000, timeout = config.requestTimeoutMs ?? 10000
  const entry = config.entryUrl ?? ENTRY, authorize = endpoint(config.authorizeUrl ?? IDP + 'authorize')
  const tokenUrl = endpoint(config.tokenUrl ?? IDP + 'getToken'), userInfoUrl = endpoint(config.userInfoUrl ?? IDP + 'getUserInfo')
  const valid = text(config.clientSecret, 16384) && text(clientId, 255) && (entry === ENTRY || endpoint(entry) !== undefined)
    && authorize !== undefined && tokenUrl !== undefined && userInfoUrl !== undefined
    && Number.isSafeInteger(ttl) && ttl > 0 && ttl <= 1800000 && Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 60000
  let operation: Operation | undefined
  const emit = (op: Pick<Operation, 'attemptId'>, event: Omit<CompanySsoStageEvent, 'traceId'>): void => {
    try { deps.record?.({ ...event, traceId: op.attemptId }) }
    catch (_diagnosticFailure) { /* Diagnostics cannot change the authentication outcome. */ }
  }
  const fail = (op: Pick<Operation, 'attemptId'>, stage: CompanySsoStage, reason: CompanySsoReason): CompanySsoFailure => {
    emit(op, { stage, status: reason === 'cancelled' || reason === 'expired' ? reason : 'failed', errorCode: reason })
    return { ok: false, reason }
  }
  const finish = (op: Operation, reason?: CompanySsoReason): void => {
    if (op.terminalRecorded) return
    op.terminalRecorded = true
    op.phase = 'settled'; clearTimeout(op.timer); op.removeExternal?.(); op.controller.abort()
    emit(op, { stage: 'attempt', status: reason === undefined ? 'succeeded' : reason === 'cancelled' || reason === 'expired' ? reason : 'failed', ...(reason === undefined ? {} : { errorCode: reason }) })
  }
  const stop = (op: Operation, reason: 'cancelled' | 'expired'): void => {
    if (op.phase === 'settled') return
    op.reason = reason; finish(op, reason)
  }
  const ended = (op: Operation): CompanySsoReason | undefined => {
    if (op.reason !== undefined) return op.reason
    if (now() >= op.expiresAt) { stop(op, 'expired'); return 'expired' }
    if (operation !== op) return 'cancelled'
    return undefined
  }
  const request = async (
    op: Operation, stage: CompanySsoStage, url: string, init: RequestInit, signal?: AbortSignal,
  ): Promise<{ ok: true; response: Response; signal: AbortSignal; began: number } | CompanySsoFailure> => {
    const expired = ended(op)
    if (expired !== undefined) return fail(op, stage, expired)
    const deadline = AbortSignal.timeout(timeout)
    const cancellation = AbortSignal.any([op.controller.signal, deadline, ...(signal === undefined ? [] : [signal])])
    const began = now()
    emit(op, { stage, status: 'started' })
    try {
      const response = await send(url, { ...init, signal: cancellation })
      const reason = ended(op) ?? (signal?.aborted ? 'cancelled' : undefined)
      if (reason !== undefined) { await response.body?.cancel().catch(() => undefined); return fail(op, stage, reason) }
      emit(op, { stage, status: 'response_received', httpStatus: response.status, durationMs: Math.max(0, now() - began) })
      return { ok: true, response, signal: cancellation, began }
    } catch (error) {
      const reason = ended(op) ?? (signal?.aborted ? 'cancelled' : deadline.aborted ? 'timeout' : 'unavailable')
      const causeCode = companySsoCause(error)
      emit(op, { stage, status: 'failed', errorCode: reason, ...(causeCode === undefined ? {} : { causeCode }) })
      return { ok: false, reason }
    }
  }

  return {
    /** Start locally; only the URL containing this attempt's random state may be opened in the browser. */
    async start(signal?: AbortSignal): Promise<{ ok: true; attempt: CompanySsoAttempt } | CompanySsoFailure> {
      if (operation !== undefined) stop(operation, 'cancelled')
      const initial = { attemptId: randomBytes(18).toString('base64url') }
      emit(initial, { stage: 'start', status: 'started' })
      if (!valid || authorize === undefined) return fail(initial, 'attempt', 'not_configured')
      const expiresAt = now() + ttl
      const op: Operation = { attemptId: initial.attemptId, state: randomBytes(24).toString('base64url'), expiresAt,
        controller: new AbortController(), phase: 'starting', timer: setTimeout(() => { stop(op, 'expired') }, ttl) }
      op.timer.unref(); operation = op
      if (signal !== undefined) {
        const abort = () => { stop(op, 'cancelled') }
        signal.addEventListener('abort', abort, { once: true })
        op.removeExternal = () => { signal.removeEventListener('abort', abort) }
        if (signal.aborted) abort()
      }
      const result = await request(op, 'entry', entry, { method: 'GET', redirect: 'manual' }, signal)
      if (!result.ok) { finish(op, result.reason); return result }
      const location = result.response.headers.get('location')
      await result.response.body?.cancel().catch(() => undefined)
      let target: URL
      try { target = new URL(location ?? '', entry) } catch (_invalidRedirect) { finish(op, 'entry_rejected'); return fail(op, 'entry', 'entry_rejected') }
      const expected = new URL(authorize)
      const parameters: ReadonlyArray<readonly [string, string]> = [
        ['client_id', clientId], ['response_type', 'code'], ['redirect_uri', COMPANY_SSO_CALLBACK],
      ]
      const accepted = result.response.status === 302 && location !== null
        && target.origin === expected.origin && target.pathname === expected.pathname
        && target.username === '' && target.password === '' && target.hash === ''
        && parameters.every(([key, value]) => target.searchParams.getAll(key).length === 1 && target.searchParams.get(key) === value)
        && target.searchParams.getAll('state').length <= 1
      if (!accepted) { finish(op, 'entry_rejected'); return fail(op, 'entry', 'entry_rejected') }
      emit(op, { stage: 'entry', status: 'succeeded', httpStatus: 302, durationMs: Math.max(0, now() - result.began) })
      target.searchParams.set('state', op.state); op.phase = 'waiting'
      return { ok: true, attempt: { attemptId: op.attemptId, authorizeUrl: target.href, expiresAt } }
    },

    /** Consume this callback once; approval stays main-only and is not a Shanqiao account session. */
    async complete(attemptId: string, query: string, signal?: AbortSignal): Promise<CompanySsoApproval | CompanySsoFailure> {
      const op = operation
      if (op === undefined || op.attemptId !== attemptId) return { ok: false, reason: 'callback_invalid' }
      emit(op, { stage: 'callback_received', status: 'started' })
      const expired = ended(op)
      if (expired !== undefined) return fail(op, 'callback_validated', expired)
      if (op.phase !== 'waiting') return fail(op, 'callback_validated', 'attempt_used')
      const params = new URLSearchParams(query), parsed = parseSsoCallback(query)
      const errors = params.getAll('error'), codes = params.getAll('code'), code = codes[0]
      if (parsed === undefined || parsed.state !== op.state || errors.length > 1 || codes.length > 1
        || (errors.length + codes.length > 1) || (code !== undefined && !/^[\x21-\x7e]{1,4096}$/u.test(code))) return fail(op, 'callback_validated', 'callback_invalid')
      if (code === undefined) {
        const reason = errors.length === 1 ? 'authorization_denied' : 'cancelled'
        finish(op, reason); return fail(op, 'callback_validated', reason)
      }
      if (tokenUrl === undefined || userInfoUrl === undefined) return fail(op, 'attempt', 'not_configured')
      const tokenEndpoint = tokenUrl, userEndpoint = userInfoUrl
      op.phase = 'exchanging'; emit(op, { stage: 'callback_validated', status: 'succeeded' })
      const exchange = async (): Promise<CompanySsoApproval | CompanySsoFailure> => {
        const tokenReply = await request(op, 'token_exchange', tokenEndpoint, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({ client_id: clientId, client_secret: config.clientSecret, grant_type: 'authorization_code', code, redirect_uri: COMPANY_SSO_CALLBACK }).toString() }, signal)
        if (!tokenReply.ok) return tokenReply
        if (!tokenReply.response.ok) { await tokenReply.response.body?.cancel().catch(() => undefined); return fail(op, 'token_exchange', 'http_error') }
        const token = await json(tokenReply.response)
        const tokenEnd = ended(op) ?? (signal?.aborted ? 'cancelled' : tokenReply.signal.aborted ? 'timeout' : undefined)
        if (tokenEnd !== undefined) return fail(op, 'token_exchange', tokenEnd)
        if (!record(token) || !successful(token) || !text(token.access_token, 16384) || !text(token.uid, 4096)) return fail(op, 'token_exchange', 'response_invalid')
        emit(op, { stage: 'token_exchange', status: 'succeeded', durationMs: Math.max(0, now() - tokenReply.began) })
        const userUrl = new URL(userEndpoint)
        userUrl.search = new URLSearchParams({ access_token: token.access_token, uid: token.uid, client_id: clientId }).toString()
        const userReply = await request(op, 'userinfo', userUrl.href, { method: 'GET', redirect: 'error', headers: { accept: 'application/json' } }, signal)
        if (!userReply.ok) return userReply
        if (!userReply.response.ok) { await userReply.response.body?.cancel().catch(() => undefined); return fail(op, 'userinfo', 'http_error') }
        const user = await json(userReply.response)
        const userEnd = ended(op) ?? (signal?.aborted ? 'cancelled' : userReply.signal.aborted ? 'timeout' : undefined)
        if (userEnd !== undefined) return fail(op, 'userinfo', userEnd)
        if (!record(user) || !successful(user)) return fail(op, 'userinfo', 'response_invalid')
        const login = Object.hasOwn(user, 'loginname') ? user.loginname : user.loginName
        if (!text(login, 255) || !text(user.displayName, 255)
          || (Object.hasOwn(user, 'loginname') && Object.hasOwn(user, 'loginName') && (!text(user.loginName, 255) || user.loginName.trim() !== login.trim()))) return fail(op, 'userinfo', 'response_invalid')
        const reason = ended(op) ?? (signal?.aborted ? 'cancelled' : undefined)
        if (reason !== undefined) return fail(op, 'attempt', reason)
        emit(op, { stage: 'userinfo', status: 'succeeded', durationMs: Math.max(0, now() - userReply.began) })
        emit(op, { stage: 'account_session', status: 'not_attempted' })
        return {
          ok: true, credential: { accessToken: token.access_token, uid: token.uid },
          identity: { loginname: login.trim(), displayName: user.displayName.trim() },
          credentialShape: {
            hasIdToken: text(token.id_token, 65536),
            accessTokenJwtShape: /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token.access_token),
          },
        }
      }
      const result = await exchange()
      finish(op, result.ok ? undefined : result.reason)
      return result
    },

    /** Cancel without retaining credentials or making any remote gateway/HQ call. */
    cancel(attemptId?: string): void {
      if (operation !== undefined && operation.phase !== 'settled' && (attemptId === undefined || operation.attemptId === attemptId)) { stop(operation, 'cancelled') }
    },
  }
}
