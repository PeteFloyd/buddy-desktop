import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { readDesktopDirectSsoConfig, desktopDirectSsoOperations } from '../src/desktop-direct-sso.ts'
import { CompanySsoLog } from '../src/company-sso-log.ts'
import type { CompanySsoStageEvent } from '../src/company-sso-log.ts'
import type { DesktopWelcomeBackend } from '../src/welcome-backend.ts'
import type { WelcomeSsoResult } from '../src/welcome-api.ts'

it('requires an explicit private-file opt-in and never changes the process environment', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'direct-sso-config-')); onTestFinished(() => rm(directory, { recursive: true, force: true }))
  expect(await readDesktopDirectSsoConfig(directory)).toEqual({ mode: 'server' })
  const before = process.env.SSO_CLIENT_SECRET
  await writeFile(join(directory, 'sso-client.env'), 'SSO_DESKTOP_DIRECT_DEMO=1\nSSO_CLIENT_ID=fixture\nSSO_CLIENT_SECRET=private-file-secret\n')
  expect(await readDesktopDirectSsoConfig(directory)).toMatchObject({ mode: 'desktop-direct', company: { clientSecret: 'private-file-secret' } })
  expect(process.env.SSO_CLIENT_SECRET).toBe(before)
  await writeFile(join(directory, 'sso-client.env'), 'SSO_DESKTOP_DIRECT_DEMO=1\n')
  expect(await readDesktopDirectSsoConfig(directory)).toEqual({ mode: 'invalid' })
  await writeFile(join(directory, 'sso-client.env'), 'SSO_DESKTOP_DIRECT_DEMO=0\n')
  expect(await readDesktopDirectSsoConfig(directory)).toEqual({ mode: 'server' })
})

async function fixture(tokenFailure = false) {
  const calls: string[] = [], results: WelcomeSsoResult[] = [], events: CompanySsoStageEvent[] = []
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', base); calls.push(url.pathname)
    if (url.pathname === '/entry') {
      const target = new URL('/authorize', base)
      target.search = new URLSearchParams({ client_id: 'fixture', response_type: 'code', redirect_uri: 'http://127.0.0.1:3000/callback' }).toString()
      res.writeHead(302, { location: target.href }).end(); return
    }
    if (url.pathname === '/token') { res.writeHead(tokenFailure ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: 'private-access-token', uid: 'private-company-uid' })); return }
    if (url.pathname === '/userinfo') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ loginname: 'Employee.Mixed', displayName: '测试员工' })); return }
    res.writeHead(404).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); if (address === null || typeof address === 'string') throw new Error('fixture bind failed')
  const base = `http://127.0.0.1:${address.port}`
  onTestFinished(async () => { await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }) })
  const directory = await mkdtemp(join(tmpdir(), 'direct-sso-log-')); onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const log = new CompanySsoLog(directory)
  onTestFinished(async () => { await log.close() })
  const record = (event: CompanySsoStageEvent): void => { events.push(event); log.write(event) }
  const start = vi.fn<DesktopWelcomeBackend['startDesktopSso']>(async input => ({ ok: true, attempt: { attemptId: 'gateway-attempt', proof: 'gateway-proof', ...input } }))
  const complete = vi.fn<DesktopWelcomeBackend['completeDesktopSso']>(async () => ({ ok: true, state: { status: 'signed_in', user: { id: 'u1', username: 'sso_user', displayName: '测试员工' } } }))
  const cancel = vi.fn<DesktopWelcomeBackend['cancelSso']>(async () => {})
  const operations = desktopDirectSsoOperations({ mode: 'desktop-direct', company: { clientId: 'fixture', clientSecret: 'private-client-secret',
    entryUrl: base + '/entry', authorizeUrl: base + '/authorize', tokenUrl: base + '/token', userInfoUrl: base + '/userinfo' } },
  { startDesktopSso: start, completeDesktopSso: complete, cancelSso: cancel }, record)
  return { calls, results, events, log, record, start, complete, cancel, operations }
}

it('uses local HTTP exchange, sends only identity to Host and persists one safe trace', async () => {
  const f = await fixture()
  const controller = new AbortController()
  const started = await f.operations.start({ traceId: 'safe-fixed-trace', signal: controller.signal })
  expect(started.ok).toBe(true); if (!started.ok) return
  const authorizeUrl = started.attempt.authorizeUrl
  const state = new URL(authorizeUrl).searchParams.get('state'); if (state === null) throw new Error('missing local state')
  const result = await f.operations.complete({ attemptId: started.attempt.attemptId, proof: started.attempt.proof, state, code: 'private-code' })
  expect(result.ok).toBe(true)
  expect(f.calls).toEqual(['/entry', '/token', '/userinfo'])
  expect(f.complete).toHaveBeenCalledWith({ attemptId: 'gateway-attempt', proof: 'gateway-proof', state,
    identity: { uid: 'private-company-uid', loginname: 'Employee.Mixed', displayName: '测试员工' } })
  expect(f.events).not.toContainEqual(expect.objectContaining({ status: 'server_delegated' }))
  expect(f.events).not.toContainEqual(expect.objectContaining({ stage: 'account_session', status: 'not_attempted' }))
  expect(new Set(f.events.map(event => event.traceId))).toEqual(new Set(['safe-fixed-trace']))
  expect(await f.log.flush()).toBe(true)
  const body = await readFile(f.log.path, 'utf8')
  for (const marker of ['private-client-secret', 'private-access-token', 'private-company-uid', 'private-code', 'gateway-proof', 'Employee.Mixed', '测试员工', state]) expect(body).not.toContain(marker)
})

it('stops a company token failure before any account completion and records the distinct stage', async () => {
  const f = await fixture(true), controller = new AbortController()
  const started = await f.operations.start({ traceId: 'failure-safe-trace', signal: controller.signal })
  expect(started.ok).toBe(true); if (!started.ok) return
  const state = new URL(started.attempt.authorizeUrl).searchParams.get('state'); if (state === null) throw new Error('missing state')
  expect((await f.operations.complete({ attemptId: started.attempt.attemptId, proof: started.attempt.proof, state, code: 'synthetic-code' })).ok).toBe(false)
  expect(f.complete).not.toHaveBeenCalled()
  expect(f.events).toContainEqual(expect.objectContaining({ stage: 'token_exchange', status: 'response_received', httpStatus: 503 }))
  expect(f.events).not.toContainEqual(expect.objectContaining({ stage: 'backend_complete' }))
  await f.operations.cancel(started.attempt.attemptId, started.attempt.proof)
})

it('fails closed for invalid private configuration without asking the delegated backend', async () => {
  const start = vi.fn<DesktopWelcomeBackend['startDesktopSso']>()
  const operations = desktopDirectSsoOperations({ mode: 'invalid' }, { startDesktopSso: start, completeDesktopSso: vi.fn(), cancelSso: vi.fn() }, () => {})
  expect(await operations.start({ traceId: 'invalid-config-trace', signal: new AbortController().signal })).toEqual({ ok: false, errorCode: 'SSO_UNAVAILABLE' })
  expect(start).not.toHaveBeenCalled()
})
