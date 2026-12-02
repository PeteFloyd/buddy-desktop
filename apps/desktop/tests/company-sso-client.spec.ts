import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished } from 'vitest'
import { createCompanySsoClient } from '../src/company-sso-client.ts'

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
async function stop(server: Server): Promise<void> {
  await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })
}

it('requests only the local CooHub entry before a callback arrives', async () => {
  const calls: string[] = []
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture'); calls.push(url.pathname)
    if (url.pathname === '/entry') {
      const target = new URL('/authorize', base)
      target.search = new URLSearchParams({ client_id: 'sqxtbgxt', response_type: 'code', redirect_uri: 'http://127.0.0.1:3000/callback', state: 'fixed-state' }).toString()
      res.writeHead(302, { location: target.href }).end(); return
    }
    res.writeHead(404).end()
  })
  const base = await listen(server)
  onTestFinished(() => stop(server))
  const client = createCompanySsoClient({ clientSecret: 'synthetic-secret', entryUrl: base + '/entry', authorizeUrl: base + '/authorize', tokenUrl: base + '/token', userInfoUrl: base + '/userinfo' })
  onTestFinished(() => client.cancel())
  const started = await client.start()
  expect(started.ok).toBe(true)
  expect(calls).toEqual(['/entry'])
})

import { CompanySsoLog, companySsoCause, type CompanySsoStageEvent } from '../src/company-sso-log.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

async function fixture(options: { ttl?: number; timeout?: number } = {}) {
  const calls: Array<{ path: string; query: URLSearchParams; body: URLSearchParams }> = []
  const events: CompanySsoStageEvent[] = []
  let token: unknown = { access_token: 'private-token +/&=?', uid: 'private-uid +/&=?' }
  let user: unknown = { loginname: ' Employee.Mixed ', displayName: ' 员工姓名 ' }
  let tokenStatus = 200, userStatus = 200, entryChange: ((url: URL) => void) | undefined
  let pending: { entered: () => void; wait: Promise<void> } | undefined, bodyOnly = false, clock = Date.now()
  const server = createServer((req, res) => { void (async () => {
    const url = new URL(req.url ?? '/', base)
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk))
    calls.push({ path: url.pathname, query: url.searchParams, body: new URLSearchParams(Buffer.concat(chunks).toString()) })
    if (url.pathname === '/entry') {
      const target = new URL('/authorize', base)
      target.search = new URLSearchParams({ client_id: 'sqxtbgxt', response_type: 'code', redirect_uri: 'http://127.0.0.1:3000/callback', state: 'fixed-state' }).toString()
      entryChange?.(target); res.writeHead(302, { location: target.href }).end(); return
    }
    const isToken = url.pathname === '/token'
    const status = isToken ? tokenStatus : userStatus
    if (bodyOnly && isToken) { res.writeHead(200, { 'content-type': 'application/json' }); res.flushHeaders() }
    if (pending !== undefined && isToken) { pending.entered(); await pending.wait }
    if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json', ...(status === 302 ? { location: '/unwanted' } : {}) })
    res.end(JSON.stringify(isToken ? token : user))
  })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end() }) })
  const base = await listen(server)
  const client = createCompanySsoClient({ clientSecret: 'secret +/&=?', entryUrl: base + '/entry', authorizeUrl: base + '/authorize', tokenUrl: base + '/token', userInfoUrl: base + '/userinfo', requestTimeoutMs: options.timeout ?? 1000, attemptTtlMs: options.ttl ?? 60000 }, { now: () => clock, record: event => events.push(event) })
  onTestFinished(async () => { client.cancel(); await stop(server) })
  const start = async () => {
    const result = await client.start(); expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('fixture entry failed')
    return result.attempt
  }
  const callback = (attempt: Awaited<ReturnType<typeof start>>, code = 'code+/&=?') => new URLSearchParams({ code, state: new URL(attempt.authorizeUrl).searchParams.get('state')! }).toString()
  return { client, start, callback, calls, events,
    token: (value: unknown) => { token = value },
    user: (value: unknown) => { user = value },
    status: (a: number, b = 200) => { tokenStatus = a; userStatus = b },
    entry: (change: typeof entryChange) => { entryChange = change },
    tick: (ms: number) => { clock += ms },
    hold: (value: typeof pending, onlyBody = false) => { pending = value; bodyOnly = onlyBody } }
}

it('exchanges the callback through actual local HTTP, preserves encoded credentials and keeps diagnostics credential free', async () => {
  const f = await fixture(), attempt = await f.start()
  const state = new URL(attempt.authorizeUrl).searchParams.get('state')!
  expect(state).not.toBe('fixed-state'); expect(state).not.toBe(attempt.attemptId)
  const callbackServer = createServer((req, res) => { void f.client.complete(attempt.attemptId, new URL(req.url!, 'http://local').searchParams.toString()).then((result) => { res.writeHead(result.ok ? 200 : 400).end(JSON.stringify({ ok: result.ok })) }) })
  const callbackBase = await listen(callbackServer); onTestFinished(() => stop(callbackServer))
  expect((await fetch(callbackBase + '/callback?' + f.callback(attempt))).status).toBe(200)
  expect(f.calls.map(call => call.path)).toEqual(['/entry', '/token', '/userinfo'])
  expect(Object.fromEntries(f.calls[1]!.body)).toMatchObject({ code: 'code+/&=?', client_secret: 'secret +/&=?', redirect_uri: 'http://127.0.0.1:3000/callback' })
  expect(Object.fromEntries(f.calls[2]!.query)).toEqual({ access_token: 'private-token +/&=?', uid: 'private-uid +/&=?', client_id: 'sqxtbgxt' })
  expect(f.events).toContainEqual(expect.objectContaining({ stage: 'account_session', status: 'not_attempted' }))
  for (const value of [state, 'secret +/&=?', 'private-token', 'private-uid', 'Employee.Mixed', '员工姓名', 'code+/&=?']) expect(JSON.stringify(f.events)).not.toContain(value)
  expect(await f.client.complete(attempt.attemptId, f.callback(attempt))).toMatchObject({ ok: false, reason: 'attempt_used' })
})

it('rejects wrong state, duplicate/error-and-code callbacks and cancellation before any token request', async () => {
  const f = await fixture(), attempt = await f.start()
  for (const query of ['code=x&state=wrong', f.callback(attempt) + '&code=second', f.callback(attempt) + '&error=denied', f.callback(attempt) + '&state=extra']) expect(await f.client.complete(attempt.attemptId, query)).toMatchObject({ ok: false, reason: 'callback_invalid' })
  expect(f.calls).toHaveLength(1)
  const cancelled = await f.client.complete(attempt.attemptId, new URLSearchParams({ state: new URL(attempt.authorizeUrl).searchParams.get('state')!, error: 'access_denied' }).toString())
  expect(cancelled).toEqual({ ok: false, reason: 'authorization_denied' })
  expect(f.calls).toHaveLength(1)
})

it('checks callback expiry before exchange and aborts a request when the whole attempt is cancelled', async () => {
  const f = await fixture({ ttl: 1000 }), attempt = await f.start(); f.tick(1001)
  expect(await f.client.complete(attempt.attemptId, f.callback(attempt))).toMatchObject({ ok: false, reason: 'expired' })
  expect(f.calls).toHaveLength(1)
  const g = await fixture(), next = await g.start()
  const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  g.hold({ entered: () => entered.resolve(undefined), wait: release.promise })
  const completing = g.client.complete(next.attemptId, g.callback(next)); await entered.promise
  g.client.cancel(next.attemptId); release.resolve(undefined)
  expect(await completing).toMatchObject({ ok: false, reason: 'cancelled' })
  expect(g.calls.map(c => c.path)).toEqual(['/entry', '/token'])
})

it('reports body-read timeout safely instead of accepting incomplete token data', async () => {
  const f = await fixture({ timeout: 30 }), attempt = await f.start()
  const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  f.hold({ entered: () => entered.resolve(undefined), wait: release.promise }, true)
  const completing = f.client.complete(attempt.attemptId, f.callback(attempt)); await entered.promise
  expect(await completing).toMatchObject({ ok: false, reason: 'timeout' }); release.resolve(undefined)
  expect(f.events).not.toContainEqual(expect.objectContaining({ stage: 'token_exchange', status: 'succeeded' }))
})

it('rejects invalid entry redirects, company errors, aliases and HTTP redirects without leaking their bodies', async () => {
  const f = await fixture()
  for (const change of [(url: URL) => { url.pathname = '/different' }, (url: URL) => { url.searchParams.set('client_id', 'different') }, (url: URL) => { url.searchParams.append('state', 'duplicate') }, (url: URL) => { url.hash = 'fragment' }]) {
    f.entry(change); expect(await f.client.start()).toEqual({ ok: false, reason: 'entry_rejected' })
  }
  f.entry(undefined)
  for (const bad of [true, false, null, 1, '1']) {
    f.token({ access_token: 'private-token', uid: 'uid', errcode: bad })
    const a = await f.start(); expect(await f.client.complete(a.attemptId, f.callback(a))).toEqual({ ok: false, reason: 'response_invalid' })
  }
  f.token({ access_token: 'private-token', uid: 'uid', errcode: '0' })
  for (const user of [{ loginname: 'A', loginName: 'B', displayName: 'name' }, { loginname: 'A', displayName: 'name', errcode: 2 }, { loginname: 4, displayName: 'name' }]) {
    f.user(user); const a = await f.start(); expect(await f.client.complete(a.attemptId, f.callback(a))).toEqual({ ok: false, reason: 'response_invalid' })
  }
  f.status(302); const redirect = await f.start()
  expect((await f.client.complete(redirect.attemptId, f.callback(redirect))).ok).toBe(false)
  expect(f.calls.map(c => c.path)).not.toContain('/unwanted')
})

it('bounds and rotates the fixed sso.log, projects only allowed fields and exposes write failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'company-sso-log-')); onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const log = new CompanySsoLog(directory, 512)
  const secretEvent = { traceId: 'random-trace-1234', stage: 'entry' as const, status: 'started' as const, secret: 'marker-token', name: 'marker-name', error: { message: 'marker-error' }, url: 'marker-url?token=private' }
  for (let index = 0; index < 20; index++) log.write(secretEvent)
  expect(await log.flush()).toBe(true); await log.close()
  expect((await readdir(directory)).sort()).toEqual(['sso.log', 'sso.log.1'])
  for (const name of await readdir(directory)) {
    expect((await stat(join(directory, name))).size).toBeLessThanOrEqual(512)
    const body = await readFile(join(directory, name), 'utf8'); expect(body).not.toContain('marker-')
    for (const line of body.trim().split('\n')) expect(JSON.parse(line)).toMatchObject({ traceId: secretEvent.traceId, stage: 'entry', status: 'started' })
  }
  const blocked = join(directory, 'blocked'); await writeFile(blocked, 'preserved')
  const broken = new CompanySsoLog(blocked)
  expect(broken.write(secretEvent)).toBe(true); expect(await broken.flush()).toBe(false)
  expect(broken.status()).toMatchObject({ disabled: true, failed: 1 }); await broken.close()
  expect(await readFile(blocked, 'utf8')).toBe('preserved')
  expect(companySsoCause({ message: 'marker', cause: { code: 'UND_ERR_CONNECT_TIMEOUT', token: 'marker' } })).toBe('UND_ERR_CONNECT_TIMEOUT')
  expect(companySsoCause({ code: 'private-token', message: 'marker' })).toBeUndefined()
})

it('diagnostic CLI help runs under plain Node and refuses command-line secrets', async () => {
  const script = join(import.meta.dirname, '../scripts/diagnose-company-sso.ts')
  const help = await promisify(execFile)(process.execPath, [script, '--help'])
  expect(help.stdout).toContain('SSO_CLIENT_SECRET')
  await expect(promisify(execFile)(process.execPath, [script, '--client-secret', 'secret-marker'])).rejects.toMatchObject({ code: 2 })
})

it('uses the start cancellation signal for the whole attempt, including the wait before callback', async () => {
  const f = await fixture(), abort = new AbortController()
  const started = await f.client.start(abort.signal); expect(started.ok).toBe(true)
  if (!started.ok) return
  abort.abort()
  expect(await f.client.complete(started.attempt.attemptId, f.callback(started.attempt))).toMatchObject({ ok: false, reason: 'cancelled' })
  expect(f.calls.map(c => c.path)).toEqual(['/entry'])
})

it('allows only safe network codes from arbitrary exception trees and survives a throwing log sink', async () => {
  const events: CompanySsoStageEvent[] = []
  const client = createCompanySsoClient({ clientSecret: 'private-secret' }, {
    fetch: async () => { throw Object.assign(new Error('private-url?token=marker'), { body: 'marker-body', headers: 'marker-secret', cause: { code: 'ETIMEDOUT', message: 'marker-nested' } }) },
    record: (event) => { events.push(event); throw new Error('marker-log-error') },
  })
  expect(await client.start()).toEqual({ ok: false, reason: 'unavailable' })
  expect(events).toContainEqual(expect.objectContaining({ causeCode: 'ETIMEDOUT' }))
  for (const marker of ['private-secret', 'private-url', 'marker-']) expect(JSON.stringify(events)).not.toContain(marker)
})

it('keeps a replaced request on its original trace when its failure arrives during a retry', async () => {
  const events: CompanySsoStageEvent[] = [], entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  let count = 0
  const client = createCompanySsoClient({ clientSecret: 'synthetic' }, {
    fetch: async () => { count++; if (count === 1) { entered.resolve(undefined); await release.promise } throw new Error('synthetic transport failure') },
    record: (event) => { events.push(event) },
  })
  const first = client.start(); await entered.promise
  await client.start(); const secondTrace = events.filter(event => event.stage === 'start')[1]!.traceId
  release.resolve(undefined); await first
  const firstTrace = events.find(event => event.stage === 'start')!.traceId
  expect(firstTrace).not.toBe(secondTrace)
  expect(events.at(-1)?.traceId).toBe(firstTrace)
  expect(events.filter(event => event.traceId === firstTrace && event.stage === 'attempt')).toContainEqual(expect.objectContaining({ status: 'cancelled' }))
})

it('records a fresh failed attempt when local company configuration is absent', async () => {
  const events: CompanySsoStageEvent[] = []
  const client = createCompanySsoClient({ clientSecret: '' }, { record: (event) => { events.push(event) } })
  expect(await client.start()).toEqual({ ok: false, reason: 'not_configured' })
  expect(events.map(event => event.stage)).toEqual(['start', 'attempt'])
  expect(events[0]!.traceId).not.toBe('unstarted')
})

it('records loopback port binding failure in the fixed diagnostic file', async () => {
  const server = createServer(), base = await listen(server)
  onTestFinished(() => stop(server))
  const directory = await mkdtemp(join(tmpdir(), 'company-sso-cli-')); onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const { diagnoseCompanySso } = await import('../scripts/diagnose-company-sso.ts')
  expect(await diagnoseCompanySso(['--logs', directory], callbackServer => new Promise<void>((resolveReady, reject) => {
    callbackServer.once('error', reject)
    callbackServer.listen(Number(new URL(base).port), '127.0.0.1', () => resolveReady())
  }))).toBe(2)
  const body = await readFile(join(directory, 'sso.log'), 'utf8')
  expect(body).toContain('EADDRINUSE')
})


it('ignores an old attempt callback without attributing it to the new attempt', async () => {
  const f = await fixture(), old = await f.start(), current = await f.start()
  const before = f.events.length
  expect(await f.client.complete(old.attemptId, f.callback(old))).toEqual({ ok: false, reason: 'callback_invalid' })
  expect(f.events).toHaveLength(before)
  expect((await f.client.complete(current.attemptId, f.callback(current))).ok).toBe(true)
})

it('accepts the provider state-only dismissal without exchanging a token', async () => {
  const f = await fixture(), attempt = await f.start()
  expect(await f.client.complete(attempt.attemptId, new URLSearchParams({ state: new URL(attempt.authorizeUrl).searchParams.get('state')! }).toString())).toEqual({ ok: false, reason: 'cancelled' })
  expect(f.calls.map(call => call.path)).toEqual(['/entry'])
})
