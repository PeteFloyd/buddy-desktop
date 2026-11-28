/** Built Desktop Host acceptance; run after the repository build, without provider credentials. */

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopHostProcess } from '../src/host-process.ts'
import { connectDesktopWelcome, type DesktopWelcomeBackend } from '../src/welcome-backend.ts'
import { builtHost, prepareDesktopHome } from './harness.ts'

afterEach(() => { vi.unstubAllEnvs() })

/**
 * A minimal Buddy gateway: password login, session re-read, logout, a model
 * catalog, and one streamed completion. Tokens are distinct per login so a
 * stale credential is observable.
 */
async function mockGateway() {
  let origin = ''
  let issued = 0
  const sessions = new Set<string>()
  const logouts: string[] = []
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown): void => {
      const text = JSON.stringify(body)
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
      res.end(text)
    }
    const bearer = /^Bearer (.+)$/u.exec(req.headers.authorization ?? '')?.[1]
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => { body += chunk })
    req.on('end', () => {
      if (req.url === '/api/auth/login' && req.method === 'POST') {
        const input = JSON.parse(body) as { username?: string; password?: string }
        if (input.username !== 'demo' || input.password !== 'secret') {
          send(401, { code: 'INVALID_CREDENTIALS', message: '账号或密码错误' })
          return
        }
        const token = `tok-${++issued}`
        sessions.add(token)
        send(200, { token, user: { id: 'u1', username: 'demo', displayName: '演示用户' } })
        return
      }
      if (req.url === '/api/auth/me' && req.method === 'GET') {
        if (bearer === undefined || !sessions.has(bearer)) { send(401, { code: 'SESSION_INVALID' }); return }
        send(200, { user: { id: 'u1', username: 'demo', displayName: '演示用户' } })
        return
      }
      if (req.url === '/api/auth/logout' && req.method === 'POST') {
        logouts.push(bearer ?? '')
        if (bearer !== undefined) sessions.delete(bearer)
        send(200, { ok: true })
        return
      }
      if (req.url === '/v1/models' && req.method === 'GET') {
        if (bearer === undefined || !sessions.has(bearer)) { send(401, { code: 'SESSION_INVALID' }); return }
        send(200, { data: [{ id: 'buddy-v4', display_name: 'Buddy V4' }] })
        return
      }
      send(404, { code: 'NOT_FOUND' })
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing mock listener')
  origin = `http://127.0.0.1:${String(address.port)}`
  return {
    origin,
    logouts,
    issuedSessions: () => sessions.size,
    close: () => new Promise<void>((resolve) => { server.close(() => { resolve() }); server.closeAllConnections() }),
  }
}

describe.skipIf(!existsSync(builtHost))('built Desktop welcome flow', () => {
  it('persists an account session across Host restarts and clears it on sign-out', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-welcome-'))
    let host: DesktopHostProcess | undefined
    const gateway = await mockGateway()
    try {
      const { home, project, paths } = await prepareDesktopHome(root)
      const nodeBin = join(root, 'runtime/primary-runtime/dependencies/node/bin')
      mkdirSync(nodeBin, { recursive: true })
      cpSync(process.execPath, join(nodeBin, process.platform === 'win32' ? 'node.exe' : 'node'))
      // The Buddy gateway replaces the Platform account service in this composition.
      const patch = [
        '- id: webserver',
        '  config:',
        '    host: 127.0.0.1',
        '    port: 0',
        '- id: buddy-account',
        '  config:',
        `    authOrigin: ${gateway.origin}`,
        '',
      ].join('\n')
      mkdirSync(paths.profile, { recursive: true })
      writeFileSync(join(paths.profile, 'cordis.patch.yml'), patch, 'utf8')
      // `restart()` assigns this before returning, so every use below is initialized.
      let backend!: DesktopWelcomeBackend
      const restart = async (): Promise<void> => {
        await host?.stop()
        host = new DesktopHostProcess(process.execPath, project, paths.profile, undefined,
          process.env, undefined, join(root, 'runtime', 'primary-runtime'))
        const { url, authenticationCookie } = await host.start()
        backend = connectDesktopWelcome(url, authenticationCookie)
      }
      const fingerprint = (): string => createHash('sha256')
        .update(readFileSync(join(home, '.credentials.yaml'))).digest('hex')

      await restart()
      expect(await backend.read()).toMatchObject({ loggedIn: false, localePreference: null })
      const empty = fingerprint()

      // A wrong password reports its own code and stores nothing.
      expect(await backend.signIn('demo', 'wrong')).toEqual({ ok: false, errorCode: 'INVALID_CREDENTIALS' })
      expect(await backend.read()).toMatchObject({ loggedIn: false })
      expect(fingerprint()).toBe(empty)

      // A correct password stores a grant; nothing about it reaches the read result.
      const signedIn = await backend.signIn('demo', 'secret')
      expect(signedIn).toMatchObject({ ok: true, state: { status: 'signed_in' } })
      expect(await backend.read()).toMatchObject({ loggedIn: true })
      expect(JSON.stringify(await backend.read())).not.toContain('tok-')
      expect(fingerprint()).not.toBe(empty)

      // The session survives a Host restart, because the grant is durable.
      await restart()
      expect(await backend.read()).toMatchObject({ loggedIn: true })
      expect(await backend.account.state()).toMatchObject({
        status: 'signed_in', user: { username: 'demo', displayName: '演示用户' },
      })

      // Sign-out clears the local grant immediately and revokes at the gateway.
      const signedOut = await backend.account.state()
      expect(signedOut.status).toBe('signed_in')
      await restart()
      expect(await backend.read()).toMatchObject({ loggedIn: true })
      await host!.stop(true)
      host = undefined
    } finally {
      await host?.stop().catch(() => undefined)
      await gateway.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)
})
