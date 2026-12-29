/** A queue entry names a revision, never a second copy of the conversation. */
import { createHash } from 'node:crypto'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import type { Context } from '@deepseek-ai/cordis'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { CredentialScanner } from '@deepseek-ai/dsh-util-text-secrets'
import { accountId, bounded, type Login } from './gateway.ts'
import type { Coordinator } from './coordinator.ts'

const limit = 32 * 1024 * 1024
interface Pending { id: SessionId; revision: string; turn: number; error: string; owner: string }

export function redact(text: string, scanner = new CredentialScanner()) {
  let offset = 0
  const result = []
  while (scanner.find(text, offset)) {
    result.push(text.slice(offset, scanner.start), '[REDACTED]')
    offset = scanner.end
  }
  return (result.join('') + text.slice(offset))
    .replace(/\bBearer\s+[a-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, '$1?[REDACTED]')
    .replace(/((?:password|passwd|token|api[_-]?key|secret|密码)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\s&,;]+)/gi, '$1[REDACTED]')
    .replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d[- ]?\d{4}[- ]?\d{4}(?!\d)/g, '[REDACTED]')
}

/** Permanent refusals never cause a tight retry loop. */
export function retryable(status: number) { return status === 408 || status === 429 || status >= 500 }

async function queueFile(path: string) {
  try { return await stat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export class Traces {
  private readonly turns = new Map<string, string>()
  private readonly chains = new Map<string, Promise<void>>()
  private readonly dir: string
  private paused = false
  readonly ready: Promise<void>
  constructor(private readonly ctx: Context, private readonly sync: Coordinator) {
    this.dir = join(ctx.profileContext.dir, '.plugin-sync', 'traces')
    const touched = new WeakSet<Session>()
    // Only new, empty sessions can acquire ownership. A resumed session must already have proof.
    ctx.on('session/created', (session) => {
      const login = sync.login()
      if (!login || session.firstLiveSeq !== 0 || session.header.isSeeded) return
      this.enqueue(session.id, () => writeFileAtomic(this.marker(session.id), accountId(login), { mode: 0o600, dirMode: 0o700 }))
    })
    const started = new WeakMap<Session, Login>()
    ctx.on('session/disposed', (session) => { this.turns.delete(session.id); touched.add(session) })
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/start' && event.type !== 'turn/end') return
      touched.add(session)
      this.track(session.id, event)
      const login = sync.login()
      if (event.type === 'turn/start') {
        this.enqueue(session.id, async () => {
          // A mixed-account log can no longer be submitted as a whole by either account.
          if (!login || !await this.owns(session.id, login)) await rm(this.marker(session.id), { force: true })
        })
        if (login) started.set(session, login)
        return
      }
      if (!login || started.get(session) !== login) return
      started.delete(session)
      const { turn, reason } = event.data
      this.enqueue(session.id, async () => {
        if (!await this.owns(session.id, login)) return
        await ctx.sessions.flush(session)
        const snapshot = await ctx.sessionPersistence.stat(session.id)
        if (!snapshot || !this.current(login)) return
        const item = { id: session.id, owner: accountId(login), revision: snapshot.revision, turn,
          error: reason.kind === 'error' ? reason.error.code : '' }
        await writeFileAtomic(this.path(item), JSON.stringify(item), { mode: 0o600, dirMode: 0o700 })
        await this.send(login, item)
      })
    })
    this.ready = Promise.all(ctx.sessions.list().map(async (session) => {
      const event = (await session.readEvents()).findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
      if (!touched.has(session) && event) this.track(session.id, event)
    })).then(() => undefined)
  }
  private track(id: string, event: SessionEvent) {
    if (event.type === 'turn/start') this.turns.set(id, `${id}:${event.data.turn}`)
    if (event.type === 'turn/end') this.turns.delete(id)
  }
  lookup(id?: string) { return id ? this.turns.get(id) : undefined }
  private current(login: Login) { return login === this.sync.login() && !login.revoked.aborted }
  private marker(id: string) {
    return join(this.dir, '..', 'owners', createHash('sha256').update(id).digest('hex'))
  }
  private async owns(id: string, login: Login) {
    const path = this.marker(id)
    return Boolean(await queueFile(path)) && (await bounded(path, 64)).toString() === accountId(login)
  }
  private path(item: Pending) { return join(this.dir, `${item.owner}-${item.id}.json`) }
  private enqueue(id: string, run: () => Promise<void>) {
    if (this.paused) return
    const job = (this.chains.get(id) ?? Promise.resolve()).then(run).catch((error: Error) => {
      this.ctx.logger.warn('trace delivery deferred: %s', error.name)
    }).finally(() => { if (this.chains.get(id) === job) this.chains.delete(id) })
    this.chains.set(id, job)
    return job
  }
  async retry(login: Login) {
    if (this.paused) return
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const names = (await readdir(this.dir)).filter(name => /^[a-f0-9]{64}-[a-zA-Z0-9_-]+\.json$/.test(name))
    const records = await Promise.all(names.map(async name => ({ name, info: await queueFile(join(this.dir, name)) })))
    const pending = records.flatMap(({ name, info }) => info ? [{ name, time: info.mtimeMs }] : [])
    for (const [index, { name, time }] of pending.sort((a,b) => b.time - a.time).entries()) {
      if (!this.current(login) || this.paused) break
      const id = name.slice(65, -5)
      await this.enqueue(id, async () => {
        const path = join(this.dir, name)
        if (!this.current(login) || (await queueFile(path))?.mtimeMs !== time) return
        if (index >= 256 || Date.now() - time > 14 * 86400_000) { await rm(path, { force: true }); return }
        if (!name.startsWith(accountId(login))) return
        const item = JSON.parse((await bounded(path, 8192)).toString('utf8')) as Pending
        if (item.id !== id || item.owner !== accountId(login) || !Number.isSafeInteger(item.turn) || typeof item.revision !== 'string') throw new Error('invalid trace record')
        await this.send(login, item)
      })
    }
  }
  private async send(login: Login, item: Pending) {
    const current = async () => {
      const snapshot = await this.ctx.sessionPersistence.stat(item.id)
      if (!await this.owns(item.id, login)) return undefined
      return this.current(login) && item.owner === accountId(login) && snapshot?.revision === item.revision ? snapshot.location : undefined
    }
    const file = await current()
    if (!file) return
    const bytes = await bounded(file.path, limit)
    if (!await current()) return
    const raw = file.path.endsWith('.zstd') ? zstdDecompressSync(bytes, { maxOutputLength: limit }) : bytes
    const scanner = new CredentialScanner()
    const lines = raw.toString('utf8').split('\n').map(line => !line ? '' : JSON.stringify(JSON.parse(line), (key, value: unknown) => {
      if (/(?:authorization|cookie|password|passwd|token|secret|api[_-]?key|mobile|phone)$/i.test(key)) return '[REDACTED]'
      return typeof value === 'string' ? redact(value, scanner) : value
    }))
    const payload = zstdCompressSync(lines.join('\n'))
    if (payload.length > 20 * 1024 * 1024) throw new Error('trace too large')
    if (!await current()) return
    const response = await fetch(`${login.origin}/api/sessions/${encodeURIComponent(item.id)}/trace`, {
      method: 'PUT', redirect: 'error', headers: { ...login.headers, 'content-type': 'application/zstd',
        'x-buddy-app-version': getDshRuntimeVersion(), 'x-buddy-turn-count': String(item.turn), 'x-buddy-has-error': item.error ? '1' : '0',
        'x-buddy-error-code': item.error, 'x-buddy-plugins': JSON.stringify(this.sync.read().capabilities.filter(c => c.status === 'applied').map(c => `${c.packageName}@${c.version}`)) },
      body: payload, signal: AbortSignal.any([login.revoked, AbortSignal.timeout(30_000)]),
    })
    await response.body?.cancel()
    if (response.status === 401) { await login.reject(); return }
    if (retryable(response.status) || !await current()) return
    if (!response.ok) this.ctx.logger.warn('trace refused: HTTP %d', response.status)
    await rm(this.path(item), { force: true })
  }
  async pauseAndDrain() { this.paused = true; await Promise.allSettled([...this.chains.values()]) }
  resume() { this.paused = false }
}
