/**
 * Buddy account behavior over a real local HTTP gateway: sign-in success and
 * each rejection class, restart restore, sign-out revocation, the revoked
 * signal, running-task reports, and generation-guarded 401 handling.
 */
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { BuddyAccount } from '../src/index.ts'
import { parseGrant, parseLoginResponse, resolveAuthOrigin, signInErrorCode } from '../src/core.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

const RECORD = credentialKey('buddy-account', 'default')

/** One scripted gateway whose every response the test owns. */
interface Gateway {
  meCalls: number
  origin: string
  /** Reject logins with this status and code; `undefined` accepts them. */
  loginFailure: { status: number; code?: string } | undefined
  /** Reject /me with this status; `undefined` accepts. */
  meStatus: number | undefined
  /** Hold /me open until released, so a concurrent sign-in or sign-out can race it. */
  holdMe: Promise<void> | undefined
  /** Hold /login open until released, so a concurrent sign-out can race it. */
  holdLogin: Promise<void> | undefined
  readonly logouts: string[]
  readonly logins: Array<{ username: string; password: string }>
  ssoStarts: number
  readonly desktopStarts: string[]
  readonly desktopCompletions: unknown[]
  readonly ssoCompletions: Array<{ attemptId: string; proof: string; code: string; state: string }>
  /** Cancellations the client sent, so revoking an abandoned response is observable. */
  readonly ssoCancellations: Array<{ attemptId: string; proof: string }>
  holdSso: Promise<void> | undefined
  holdSsoStart: Promise<void> | undefined
  ssoExpiresAt: number | undefined
}

/** A promise the test settles by hand, so a request can be held open across a race. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  const { promise, resolve } = Promise.withResolvers<undefined>()
  return { promise, resolve: () => { resolve(undefined) } }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

/** Start a gateway whose responses the returned record scripts. */
async function gateway(): Promise<Gateway> {
  const state: Gateway = {
    meCalls: 0, origin: '', loginFailure: undefined, meStatus: undefined,
    holdMe: undefined, holdLogin: undefined, logouts: [], logins: [],
    ssoStarts: 0, desktopStarts: [], desktopCompletions: [], ssoCompletions: [], ssoCancellations: [],
    holdSso: undefined, holdSsoStart: undefined, ssoExpiresAt: undefined,
  }
  const server: Server = createServer((req, res) => {
    void (async () => {
      const body = await readBody(req)
      if (req.url === '/api/auth/sso/desktop-direct/start') {
        const input = JSON.parse(body) as { state: string }
        state.desktopStarts.push(input.state)
        await state.holdSsoStart
        send(res, 200, { attemptId: `direct-${state.desktopStarts.length}`, proof: 'direct-proof', expiresAt: Date.now() + 60_000 })
        return
      }
      if (req.url === '/api/auth/sso/desktop-direct/complete') {
        state.desktopCompletions.push(JSON.parse(body))
        await state.holdSso
        send(res, 200, { token: 'direct-session', user: SESSION.user })
        return
      }
      if (req.url === '/api/auth/sso/start') {
        const id = ++state.ssoStarts
        await state.holdSsoStart
        send(res, 200, { attemptId: `a${id}`, proof: `proof-${id}`,
          authorizeUrl: `https://tyrz.crec.cn/idp/oauth2/authorize?client_id=client&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A3000%2Fcallback&state=state-${id}`,
          expiresAt: state.ssoExpiresAt ?? Date.now() + 60_000 })
        return
      }
      if (req.url === '/api/auth/sso/complete') {
        const input = JSON.parse(body) as Gateway['ssoCompletions'][number]
        state.ssoCompletions.push(input)
        await state.holdSso
        send(res, 200, { token: `sso-${input.attemptId}`, user: SESSION.user })
        return
      }
      if (req.url === '/api/auth/sso/cancel') {
        state.ssoCancellations.push(JSON.parse(body) as { attemptId: string; proof: string })
        send(res, 200, { ok: true })
        return
      }
      if (req.url === '/api/auth/login' && req.method === 'POST') {
        state.logins.push(JSON.parse(body) as { username: string; password: string })
        if (state.holdLogin !== undefined) await state.holdLogin
        const failure = state.loginFailure
        if (failure !== undefined) {
          send(res, failure.status, failure.code === undefined ? { message: 'rejected' } : { code: failure.code, message: 'rejected' })
          return
        }
        // A distinct token per login makes a stale write observable as the wrong token.
        send(res, 200, { token: `tok-${state.logins.length}`, user: { id: 'u1', username: 'demo', displayName: '演示用户' } })
        return
      }
      if (req.url === '/api/auth/me' && req.method === 'GET') {
        state.meCalls++
        if (state.holdMe !== undefined) await state.holdMe
        const status = state.meStatus
        if (status !== undefined) { send(res, status, { code: 'SESSION_INVALID' }); return }
        send(res, 200, { user: { id: 'u1', username: 'demo', displayName: '演示用户' } })
        return
      }
      if (req.url === '/api/auth/logout' && req.method === 'POST') {
        state.logouts.push(req.headers.authorization ?? '')
        send(res, 200, { ok: true })
        return
      }
      send(res, 404, { code: 'NOT_FOUND' })
    })()
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing listener')
  state.origin = `http://127.0.0.1:${address.port}`
  cleanups.push(async () => {
    await new Promise<void>((resolve) => { server.close(() => { resolve() }); server.closeAllConnections() })
  })
  return state
}

/** Mount the service over a real credential store in a temporary harness home. */
async function mount(authOrigin: string) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-buddy-account-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const ctx = new Context()
  const credentials = ctx.plugin(LocalCredentialProvider, { path: join(home, 'credentials.yaml'), watch: false })
  await credentials
  let provider = ctx.plugin(BuddyAccount, { authOrigin, requestTimeoutMs: 2_000 })
  await provider
  cleanups.push(async () => { await provider.dispose(); await credentials.dispose() })
  return {
    ctx,
    account: (): BuddyAccount => ctx.buddyAccount,
    /** Replace the service as a settings reload does; the stored grant survives. */
    remount: async (): Promise<BuddyAccount> => {
      await provider.dispose()
      provider = ctx.plugin(BuddyAccount, { authOrigin, requestTimeoutMs: 2_000 })
      await provider
      return ctx.buddyAccount
    },
    storedGrant: async (): Promise<unknown> => {
      const record = await ctx.credentials.readRecord(RECORD)
      return record?.kind === 'grant' ? record.payload : undefined
    },
  }
}

const SESSION = {
  status: 'signed_in',
  user: { id: 'u1', username: 'demo', displayName: '演示用户' },
} as const

describe('buddy account sign-in', () => {
  it('publishes the signed-in identity and stores a versioned grant', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    expect(await f.account().getState()).toEqual({ status: 'signed_out', reason: 'initial' })

    const state = await f.account().signIn('  demo  ', 'secret')
    expect(state).toEqual(SESSION)
    expect(script.logins).toEqual([{ username: 'demo', password: 'secret' }])
    expect(await f.storedGrant()).toEqual({ version: 1, token: 'tok-1', origin: script.origin, user: SESSION.user })
    expect(JSON.stringify(state)).not.toContain('secret')
    expect(JSON.stringify(state)).not.toContain('tok-1')
  })

  it.each([
    [{ status: 401, code: 'INVALID_CREDENTIALS' }, 'INVALID_CREDENTIALS'],
    [{ status: 403, code: 'ACCOUNT_DISABLED' }, 'ACCOUNT_DISABLED'],
    [{ status: 401 }, 'INVALID_CREDENTIALS'],
    [{ status: 403 }, 'ACCOUNT_DISABLED'],
    [{ status: 500 }, 'NETWORK_ERROR'],
  ] as const)('maps %o to the %s the form renders', async (failure, expected) => {
    const script = await gateway()
    script.loginFailure = failure
    const f = await mount(script.origin)
    expect(await f.account().signIn('demo', 'wrong')).toEqual({
      status: 'sign_in_failed', username: 'demo', errorCode: expected,
    })
    expect(await f.storedGrant()).toBeUndefined()
  })

  it('reports a gateway that never answered as a network failure', async () => {
    const f = await mount('http://127.0.0.1:1')
    expect(await f.account().signIn('demo', 'secret')).toEqual({
      status: 'sign_in_failed', username: 'demo', errorCode: 'NETWORK_ERROR',
    })
  })

  it('restores the stored session after a remount', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    await f.account().signIn('demo', 'secret')
    expect(await (await f.remount()).getState()).toEqual(SESSION)
  })
})

describe('buddy account session lifetime', () => {
  it('signs out locally first, ends the generation, and revokes in the background', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    await f.account().signIn('demo', 'secret')
    const credential = f.account().resolveRequestCredential()
    expect(credential?.headers.authorization).toBe('Bearer tok-1')

    expect(await f.account().signOut()).toEqual({ status: 'signed_out', reason: 'manual_logout' })
    expect(credential?.revoked.aborted).toBe(true)
    expect(await f.storedGrant()).toBeUndefined()
    expect(f.account().resolveRequestCredential()).toBeUndefined()
    await vi.waitFor(() => { expect(script.logouts).toEqual(['Bearer tok-1']) })
  })

  it('treats a rejection from the active generation as an expired session', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    await f.account().signIn('demo', 'secret')
    const expired: string[] = []
    f.ctx.on('buddy-account/session-expired', () => { expired.push('session-expired') })

    const credential = f.account().resolveRequestCredential()!
    await credential.reject()
    expect(await f.account().getState()).toEqual({ status: 'signed_out', reason: 'session_expired' })
    expect(await f.storedGrant()).toBeUndefined()
    expect(credential.revoked.aborted).toBe(true)
    expect(expired).toEqual(['session-expired'])
  })

  it('does not resurrect a credential when sign-out lands during an in-flight sign-in', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    const release = deferred()
    script.holdLogin = release.promise

    const signingIn = f.account().signIn('demo', 'secret')
    await vi.waitFor(() => { expect(script.logins).toHaveLength(1) })
    await f.account().signOut()
    release.resolve()
    expect(await signingIn).toEqual({ status: 'signed_out', reason: 'manual_logout' })
    expect(await f.storedGrant()).toBeUndefined()
    expect(await f.account().getState()).toEqual({ status: 'signed_out', reason: 'manual_logout' })
  })

  it('keeps a newer credential when a delayed /me response arrives after it', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    await f.account().signIn('demo', 'secret')
    const release = deferred()
    script.holdMe = release.promise
    script.meStatus = 200
    const refreshing = f.account().refreshMe()
    await vi.waitFor(() => { expect(script.logins).toHaveLength(1) })

    await f.account().signOut()
    await f.account().signIn('demo', 'secret')
    release.resolve()
    await refreshing
    // The second login's token survives; the delayed /me answer for the first does not overwrite it.
    expect(await f.storedGrant()).toEqual({
      version: 1, token: 'tok-2', origin: script.origin, user: SESSION.user,
    })
    expect(f.account().resolveRequestCredential()?.headers.authorization).toBe('Bearer tok-2')
  })

  it('ignores a rejection that belongs to an older generation', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    await f.account().signIn('demo', 'secret')
    const stale = f.account().resolveRequestCredential()!
    await f.account().signOut()
    await f.account().signIn('demo', 'secret')

    await stale.reject()
    expect((await f.account().getState()).status).toBe('signed_in')
    expect(await f.storedGrant()).toBeDefined()
  })

  it('does not let an old rejection delete a grant before the newer generation activates', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    await f.account().signIn('demo', 'secret')
    const oldCredential = f.account().resolveRequestCredential()!
    let delayedRejection: Promise<void> | undefined
    const stop = f.ctx.on('credentials/record-updated', (key) => {
      if (key === RECORD && delayedRejection === undefined) delayedRejection = oldCredential.reject()
    })

    await f.account().signIn('demo', 'secret')
    stop()
    await delayedRejection

    expect(await f.storedGrant()).toEqual({
      version: 1, token: 'tok-2', origin: script.origin, user: SESSION.user,
    })
    expect((await f.account().getState()).status).toBe('signed_in')
  })

  it('reports running work so sign-out can ask before interrupting it', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    expect(f.account().hasRunningAccountTasks()).toBe(false)
    let running = true
    const dispose = f.account().registerRunningTaskReport(() => running)
    expect(f.account().hasRunningAccountTasks()).toBe(true)
    running = false
    expect(f.account().hasRunningAccountTasks()).toBe(false)
    dispose()
    expect(f.account().hasRunningAccountTasks()).toBe(false)
  })

  it('coalesces identity reads for one sign-in generation', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    await f.account().signIn('demo', 'secret')
    await Promise.all([f.account().refreshMe(), f.account().refreshMe()])
    expect(script.meCalls).toBe(1)
    await f.account().refreshMe()
    expect(script.meCalls).toBe(2)
  })

  it('refreshes the identity from /me and expires the session when it is rejected', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    await f.account().signIn('demo', 'secret')
    expect(await f.account().refreshMe()).toEqual(SESSION)
    script.meStatus = 401
    expect(await f.account().refreshMe()).toEqual({ status: 'signed_out', reason: 'session_expired' })
  })

  it('publishes state changes to watchers, starting with the current state', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    const lifetime = new AbortController()
    const seen: string[] = []
    const watching = (async () => {
      for await (const state of f.account().watch(lifetime.signal)) seen.push(state.status)
    })()
    await f.account().signIn('demo', 'secret')
    lifetime.abort()
    await watching
    expect(seen.at(0)).toBe('signed_out')
    expect(seen).toContain('signed_in')
  })
})

describe('buddy account pure decisions', () => {
  it('accepts HTTPS and loopback or RFC1918 private LAN HTTP origins only', () => {
    expect(resolveAuthOrigin('https://auth.example.com/')).toBe('https://auth.example.com')
    expect(resolveAuthOrigin('http://127.0.0.1:8788')).toBe('http://127.0.0.1:8788')
    expect(resolveAuthOrigin('http://10.43.5.1:8787')).toBe('http://10.43.5.1:8787')
    expect(resolveAuthOrigin('http://192.168.1.20:8787')).toBe('http://192.168.1.20:8787')
    expect(resolveAuthOrigin('http://172.16.0.5:8787')).toBe('http://172.16.0.5:8787')
    expect(resolveAuthOrigin('')).toBe('http://127.0.0.1:8788')
    expect(() => resolveAuthOrigin('http://auth.example.com')).toThrow('authOrigin')
    expect(() => resolveAuthOrigin('http://8.8.8.8:8787')).toThrow('authOrigin')
    expect(() => resolveAuthOrigin('https://auth.example.com/path')).toThrow('authOrigin')
    expect(() => resolveAuthOrigin('https://user:pw@auth.example.com')).toThrow('authOrigin')
  })

  it('classifies sign-in rejections from what the gateway reports', () => {
    expect(signInErrorCode(401, 'INVALID_CREDENTIALS')).toBe('INVALID_CREDENTIALS')
    expect(signInErrorCode(403, 'ACCOUNT_DISABLED')).toBe('ACCOUNT_DISABLED')
    expect(signInErrorCode(0)).toBe('NETWORK_ERROR')
    expect(signInErrorCode(502)).toBe('NETWORK_ERROR')
  })

  it('rejects unusable login payloads and foreign grants', () => {
    const user = { id: 'u1', username: 'demo', displayName: 'D' }
    expect(parseLoginResponse({ token: 'tok', user })).toEqual({ token: 'tok', user })
    expect(parseLoginResponse({ token: '', user })).toBeUndefined()
    expect(parseLoginResponse({ token: 'tok' })).toBeUndefined()
    expect(parseLoginResponse(null)).toBeUndefined()

    const grant = { version: 1, token: 'tok', origin: 'https://auth.example.com', user }
    expect(parseGrant(grant, 'https://auth.example.com')).toEqual(grant)
    expect(parseGrant(grant, 'https://other.example.com')).toBeUndefined()
    expect(parseGrant({ ...grant, version: 2 }, 'https://auth.example.com')).toBeUndefined()
  })
})

describe('Buddy SSO account lifetime', () => {
  async function start(account: BuddyAccount) {
    const result = await account.startSso()
    if (!result.ok) throw new Error(result.errorCode)
    return { attemptId: result.attempt.attemptId, proof: result.attempt.proof,
      state: new URL(result.attempt.authorizeUrl).searchParams.get('state')!, code: 'company-code' }
  }

  it('serializes cancelling an exchange, logout and a subsequent login', async () => {
    const script = await gateway(), f = await mount(script.origin), account = f.account()
    const input = await start(account)
    const held = deferred()
    script.holdSso = held.promise
    const pending = account.completeSso(input)
    await vi.waitFor(() => expect(script.ssoCompletions).toHaveLength(1))
    const cancel = account.cancelSso(input.attemptId, input.proof)
    const logout = account.signOut()
    const login = account.signIn('demo', 'secret')
    held.resolve()
    await Promise.all([pending, cancel, logout, login])
    expect(await (await f.remount()).getState()).toEqual(SESSION)
  })

  it('rolls back a committed SSO grant when cancellation crosses the completion reply', async () => {
    const script = await gateway(), f = await mount(script.origin), account = f.account()
    const input = await start(account)
    const completion = account.completeSso(input)
    await vi.waitFor(() => expect(account.resolveRequestCredential()).toBeDefined())
    const grant = account.resolveRequestCredential()
    await account.cancelSso(input.attemptId, input.proof)
    expect((await completion).ok).toBe(true)
    expect(grant?.revoked.aborted).toBe(true)
    expect(await f.storedGrant()).toBeUndefined()
    expect(await (await f.remount()).getState()).toMatchObject({ status: 'signed_out' })
    await f.account().signIn('demo', 'secret')
    await f.account().cancelSso(input.attemptId, input.proof)
    expect(await (await f.remount()).getState()).toEqual(SESSION)
  })

  it.each([true, false])('retires a late SSO cancellation during password replacement (fails=%s)', async (fails) => {
    const script = await gateway(), f = await mount(script.origin), account = f.account()
    const input = await start(account)
    expect((await account.completeSso(input)).ok).toBe(true)
    const held = deferred()
    script.holdLogin = held.promise
    if (fails) script.loginFailure = { status: 401 }
    const login = account.signIn('demo', 'secret')
    try {
      await vi.waitFor(() => expect(script.logins).toHaveLength(1))
      await account.cancelSso(input.attemptId, input.proof)
    } finally { held.resolve() }
    expect((await login).status).toBe(fails ? 'sign_in_failed' : 'signed_in')
    expect((await (await f.remount()).getState()).status).toBe(fails ? 'signed_out' : 'signed_in')
  })

  it('stores the ordinary grant, restores it, and refuses replay after logout', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    const input = await start(f.account())
    expect(await f.account().completeSso(input)).toEqual({ ok: true, state: SESSION })
    expect(await f.storedGrant()).toMatchObject({ token: 'sso-a1', user: SESSION.user })
    expect(await (await f.remount()).getState()).toEqual(SESSION)
    await f.account().signOut()
    expect(await f.account().completeSso(input)).toMatchObject({ ok: false })
    expect(script.ssoCompletions).toHaveLength(1)
    expect(await f.storedGrant()).toBeUndefined()
  })

  it('rejects wrong state and duplicate callbacks without superseding the first exchange', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    const input = await start(f.account())
    expect(await f.account().completeSso({ ...input, state: 'old' })).toMatchObject({ ok: false })
    expect(script.ssoCompletions).toEqual([])
    const held = deferred()
    script.holdSso = held.promise
    const completing = f.account().completeSso(input)
    try {
      await vi.waitFor(() => expect(script.ssoCompletions).toHaveLength(1))
      expect(await f.account().completeSso(input)).toMatchObject({ ok: false })
    } finally { held.resolve() }
    expect(await completing).toEqual({ ok: true, state: SESSION })
    expect(script.ssoCompletions).toHaveLength(1)
  })

  it.each(['cancel', 'logout', 'password', 'replace', 'dispose'] as const)('does not persist a late exchange after %s', async (action) => {
    const script = await gateway()
    const f = await mount(script.origin)
    const account = f.account()
    const input = await start(account)
    const held = deferred()
    script.holdSso = held.promise
    const completing = account.completeSso(input)
    try {
      await vi.waitFor(() => expect(script.ssoCompletions).toHaveLength(1))
      if (action === 'cancel') await account.cancelSso(input.attemptId, input.proof)
      if (action === 'logout') await account.signOut()
      if (action === 'password') await account.signIn('demo', 'secret')
      if (action === 'replace') await start(account)
      if (action === 'dispose') await f.remount()
    } finally { held.resolve() }
    expect(await completing).toMatchObject({ ok: false })
    if (action === 'password') expect(await f.storedGrant()).toMatchObject({ token: 'tok-1' })
    else expect(await f.storedGrant()).toBeUndefined()
    // Dropping the token is not enough: that session must be revoked, and no
    // other attempt's cancellation may be sent.
    expect(script.ssoCancellations.map(call => call.attemptId)).toContain(input.attemptId)
    expect(new Set(script.ssoCancellations.map(call => call.attemptId))).toEqual(new Set([input.attemptId]))
  })

  it('a logout invalidates a start response still in flight', async () => {
    const script = await gateway()
    const f = await mount(script.origin)
    const held = deferred()
    script.holdSsoStart = held.promise
    const starting = f.account().startSso()
    try {
      await vi.waitFor(() => expect(script.ssoStarts).toBe(1))
      await f.account().signOut()
    } finally { held.resolve() }
    expect(await starting).toEqual({ ok: false, errorCode: 'SSO_CANCELLED' })
    expect(await f.storedGrant()).toBeUndefined()
  })

  it('refuses an expired attempt before exchange', async () => {
    const script = await gateway()
    script.ssoExpiresAt = Date.now() - 1
    const f = await mount(script.origin)
    expect(await f.account().completeSso(await start(f.account())))
      .toEqual({ ok: false, errorCode: 'SSO_ATTEMPT_EXPIRED' })
    expect(script.ssoCompletions).toEqual([])
    expect(await f.storedGrant()).toBeUndefined()
  })
})


describe('desktop direct SSO account lifetime', () => {
  const identity = { uid: 'company-uid', loginname: 'Employee.Mixed', displayName: '员工姓名' }
  const authorizeUrl = 'https://tyrz.crec.cn/idp/oauth2/authorize?state=local-random-state'
  it('registers only local state and commits the ordinary grant from the direct endpoint', async () => {
    const script = await gateway(), f = await mount(script.origin)
    const result = await f.account().startDesktopSso({ authorizeUrl, expiresAt: Date.now() + 60_000 })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.attempt.authorizeUrl).toBe(authorizeUrl)
    expect(script.desktopStarts).toEqual(['local-random-state']); expect(script.ssoStarts).toBe(0)
    const input = { attemptId: result.attempt.attemptId, proof: result.attempt.proof, state: 'local-random-state', identity }
    expect(await f.account().completeDesktopSso(input)).toEqual({ ok: true, state: SESSION })
    expect(script.desktopCompletions).toEqual([input]); expect(script.ssoCompletions).toEqual([])
    expect(await f.storedGrant()).toMatchObject({ token: 'direct-session' })
    expect(await (await f.remount()).getState()).toEqual(SESSION)
  })

  it.each(['cancel', 'logout', 'password', 'replace', 'dispose'] as const)('never persists a late direct response after %s', async (action) => {
    const script = await gateway(), f = await mount(script.origin), account = f.account()
    const started = await account.startDesktopSso({ authorizeUrl, expiresAt: Date.now() + 60_000 })
    if (!started.ok) throw new Error(started.errorCode)
    const input = { attemptId: started.attempt.attemptId, proof: started.attempt.proof, state: 'local-random-state', identity }
    const held = deferred(); script.holdSso = held.promise
    const completing = account.completeDesktopSso(input)
    try {
      await vi.waitFor(() => expect(script.desktopCompletions).toHaveLength(1))
      if (action === 'cancel') await account.cancelSso(input.attemptId, input.proof)
      if (action === 'logout') await account.signOut()
      if (action === 'password') await account.signIn('demo', 'secret')
      if (action === 'replace') await account.startDesktopSso({ authorizeUrl, expiresAt: Date.now() + 60_000 })
      if (action === 'dispose') await f.remount()
    } finally { held.resolve() }
    expect((await completing).ok).toBe(false)
    if (action === 'password') expect(await f.storedGrant()).toMatchObject({ token: 'tok-1' })
    else expect(await f.storedGrant()).toBeUndefined()
    expect(script.ssoCancellations).toContainEqual({ attemptId: input.attemptId, proof: input.proof })
  })

  it('refuses callbacks through the other completion mode before any gateway exchange', async () => {
    const script = await gateway(), f = await mount(script.origin), account = f.account()
    const direct = await account.startDesktopSso({ authorizeUrl, expiresAt: Date.now() + 60_000 })
    if (!direct.ok) throw new Error(direct.errorCode)
    expect((await account.completeSso({ attemptId: direct.attempt.attemptId, proof: direct.attempt.proof, state: 'local-random-state', code: 'code' })).ok).toBe(false)
    const normal = await account.startSso(); if (!normal.ok) throw new Error(normal.errorCode)
    expect((await account.completeDesktopSso({ attemptId: normal.attempt.attemptId, proof: normal.attempt.proof, state: 'state-1', identity })).ok).toBe(false)
    expect(script.desktopCompletions).toEqual([]); expect(script.ssoCompletions).toEqual([])
  })

})
