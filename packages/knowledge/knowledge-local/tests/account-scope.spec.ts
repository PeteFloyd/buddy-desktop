/**
 * Account lifecycle and first-use preparation, driven on a real Cordis Context
 * with a real MCP server process: the mount is a scoped `McpClient` plugin, so
 * an object stub would skip exactly the activation this file must prove.
 *
 * What it pins: signing in mounts nothing, the first use prepares and mounts
 * once, a sign-out withdraws that Session's server, and a failed preparation
 * is named and retried in the same process.
 */
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import * as KnowledgeLocal from '../src/index.ts'
import { FIRST_USE_TOOL } from '../src/index.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  vi.unstubAllEnvs()
})

type Listener = (state: BuddyAccountState) => void

/**
 * A scripted employee stream. Its state lives in a closure: Cordis hands
 * services out through a proxy, which breaks `#private` fields.
 */
function fakeAccount(): { plugin: typeof Service; account: { signIn(id: string): void; signOut(): void } } {
  const listeners = new Set<Listener>()
  let state: BuddyAccountState = { status: 'signed_out', reason: 'initial' }
  class Account extends Service {
    constructor(ctx: Context) { super(ctx, 'buddyAccount') }
    getState(): Promise<BuddyAccountState> { return Promise.resolve(state) }
    async *watch(signal: AbortSignal): AsyncIterable<BuddyAccountState> {
      let wake = (): void => {}
      const listener: Listener = () => { wake() }
      listeners.add(listener)
      signal.addEventListener('abort', () => { wake() }, { once: true })
      try {
        let announced: BuddyAccountState | undefined
        while (!signal.aborted) {
          if (announced !== state) {
            announced = state
            yield state
            continue
          }
          const next = Promise.withResolvers<undefined>()
          wake = () => { next.resolve(undefined) }
          await next.promise
        }
      } finally {
        listeners.delete(listener)
      }
    }
  }
  const notify = (next: BuddyAccountState): void => {
    state = next
    for (const listener of listeners) listener(state)
  }
  return {
    plugin: Account,
    account: {
      signIn: (id) => { notify({ status: 'signed_in', user: { id, username: id, displayName: id } }) },
      signOut: () => { notify({ status: 'signed_out', reason: 'manual_logout' }) },
    },
  }
}

/** A tree the preparer accepts: the pinned entry point and its metadata. */
async function preparedTree(packageRoot: string): Promise<void> {
  const entry = join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist')
  await mkdir(entry, { recursive: true })
  await copyFile(fileURLToPath(new URL('./fixtures/per-folder-server.mjs', import.meta.url)), join(entry, 'index.js'))
  await writeFile(join(packageRoot, 'node_modules', 'mcp-local-rag', 'package.json'),
    JSON.stringify({ name: 'mcp-local-rag', version: '0.23.3' }))
}

async function host() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-scope-'))
  cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
  const packageRoot = join(root, 'package')
  await preparedTree(packageRoot)
  const folder = join(root, 'docs')
  await mkdir(folder)
  await writeFile(join(folder, 'note.md'), 'DOC-MARKER 资料')

  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const { plugin, account } = fakeAccount()
  await ctx.plugin(plugin)
  const harness = await mountAgentLoopTestHarness(ctx)
  vi.stubEnv('DSH_HOME', join(root, 'home'))
  return { ctx, account, harness, folder, root, packageRoot }
}

describe('local knowledge account scope', () => {
  it('mounts only on first use, keyed by the signed-in employee', async () => {
    const h = await host()
    await h.ctx.plugin(KnowledgeLocal as never, {
      documentsRoot: h.folder, packageRoot: h.packageRoot, databaseRoot: '', modelCache: '', nodeExecutable: process.execPath,
    })
    const agent = await h.harness.create(brandString<SessionId>('session-one'), { provider: 'mock', model: 'mock' }, { cwd: h.folder })

    h.account.signIn('alice')
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    // Signing in is not a use: nothing is mounted.
    expect(h.ctx.tools.get('mcp__local-knowledge__load_tools', agent) !== undefined).toBe(false)

    const ready = await h.ctx.tools.get(FIRST_USE_TOOL, agent)!.execute({}, {
      callId: brandString('first'), name: FIRST_USE_TOOL, arguments: {}, agent, signal: new AbortController().signal,
    }) as string
    expect(ready).toContain('已就绪')
    expect(h.ctx.tools.get('mcp__local-knowledge__load_tools', agent) !== undefined).toBe(true)
  }, 120_000)

  it('withdraws a Session’s server when that employee signs out', async () => {
    const h = await host()
    await h.ctx.plugin(KnowledgeLocal as never, {
      documentsRoot: h.folder, packageRoot: h.packageRoot, databaseRoot: '', modelCache: '', nodeExecutable: process.execPath,
    })
    const agent = await h.harness.create(brandString<SessionId>('session-two'), { provider: 'mock', model: 'mock' }, { cwd: h.folder })
    h.account.signIn('alice')
    await h.ctx.tools.get(FIRST_USE_TOOL, agent)!.execute({}, {
      callId: brandString('first'), name: FIRST_USE_TOOL, arguments: {}, agent, signal: new AbortController().signal,
    })
    expect(h.ctx.tools.get('mcp__local-knowledge__load_tools', agent) !== undefined).toBe(true)

    // Alice signs out: her server, and the tools reading its index, must stop.
    h.account.signOut()
    await vi.waitFor(() => { expect(h.ctx.tools.get('mcp__local-knowledge__load_tools', agent) !== undefined).toBe(false) })
  }, 120_000)

  it('prepares once with the bundled Node and pnpm, and retries a failure in-process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-prep-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    const packageRoot = join(root, 'package')
    const folder = join(root, 'docs')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'note.md'), 'DOC-MARKER 资料')
    const pnpm = join(root, 'pnpm.mjs')
    // A package-manager stand-in that writes the tree the preparer verifies,
    // and refuses its first run as a dropped network would. The refused run
    // must be retried in this same process, with no Host restart.
    const installs = join(root, 'installs.jsonl')
    const script = (fail: boolean): string => [
      "import { appendFileSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs'",
      "import { join } from 'node:path'",
      `appendFileSync(${JSON.stringify(installs)}, 'run\\n')`,
      ...(fail ? ["process.stderr.write('{\"code\":\"EAI_AGAIN\"}\\n')", 'process.exit(1)'] : []),
      "const dir = process.argv.find(a => a.startsWith('--dir='))?.slice(6)",
      "const target = join(dir, 'node_modules', 'mcp-local-rag')",
      "mkdirSync(join(target, 'dist'), { recursive: true })",
      `copyFileSync(${JSON.stringify(fileURLToPath(new URL('./fixtures/per-folder-server.mjs', import.meta.url)))}, join(target, 'dist', 'index.js'))`,
      "writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'mcp-local-rag', version: '0.23.3' }))",
    ].join('\n')
    await writeFile(pnpm, script(true))
    vi.stubEnv('DSH_DESKTOP_NODE_EXECUTABLE', process.execPath)
    vi.stubEnv('DSH_DESKTOP_PNPM_ENTRY', pnpm)

    const h = await host()
    const runs = async (): Promise<number> => readFile(installs, 'utf8').then(text => text.split('\n').filter(Boolean).length, () => 0)
    await h.ctx.plugin(KnowledgeLocal as never, {
      documentsRoot: folder, packageRoot, databaseRoot: join(root, 'db'), modelCache: join(root, 'mc'), nodeExecutable: process.execPath,
    })
    const agent = await h.harness.create(brandString<SessionId>('session-prep'), { provider: 'mock', model: 'mock' }, { cwd: folder })
    h.account.signIn('alice')

    // The failure is named, nothing is mounted, and the tree stays absent.
    const failed = await h.ctx.tools.get(FIRST_USE_TOOL, agent)!.execute({}, {
      callId: brandString('first'), name: FIRST_USE_TOOL, arguments: {}, agent, signal: new AbortController().signal,
    }) as string
    expect(failed).toContain('首次准备失败')
    expect(h.ctx.tools.get('mcp__local-knowledge__load_tools', agent) !== undefined).toBe(false)
    expect(await runs()).toBe(1)

    // The very next use retries and succeeds without a restart, then installs no more.
    await writeFile(pnpm, script(false))
    const ready = await h.ctx.tools.get(FIRST_USE_TOOL, agent)!.execute({}, {
      callId: brandString('retry'), name: FIRST_USE_TOOL, arguments: {}, agent, signal: new AbortController().signal,
    }) as string
    expect(ready).toContain('已就绪')
    expect(await runs()).toBe(2)
    await h.ctx.tools.get(FIRST_USE_TOOL, agent)!.execute({}, {
      callId: brandString('third'), name: FIRST_USE_TOOL, arguments: {}, agent, signal: new AbortController().signal,
    })
    expect(await runs()).toBe(2)
  }, 180_000)

  it('honours a denying guard instead of bypassing policy for its own sync', async () => {
    // The sync runs on the shared pipeline, so a policy that denies the sync
    // tools denies it too. The observable proof: the folder's file is never
    // indexed, while the same file is indexed once the denial is lifted.
    const h = await host()
    await h.ctx.plugin(KnowledgeLocal as never, {
      documentsRoot: h.folder, packageRoot: h.packageRoot, databaseRoot: '', modelCache: '', nodeExecutable: process.execPath,
    })
    const agent = await h.harness.create(brandString<SessionId>('session-guard'), { provider: 'mock', model: 'mock' }, { cwd: h.folder })
    h.account.signIn('alice')

    const lift = h.ctx.tools.guard(exec => (exec.name.includes('__sync_') ? 'denied by policy' : undefined))
    const firstUse = async (): Promise<string> => await h.ctx.tools.get(FIRST_USE_TOOL, agent)!.execute({}, {
      callId: brandString('first'), name: FIRST_USE_TOOL, arguments: {}, agent, signal: new AbortController().signal,
    }) as string
    const hits = async (): Promise<Array<{ filePath: string }>> => {
      await h.ctx.tools.execute({
        agent,
        signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: brandString('load'), name: 'mcp__local-knowledge__load_tools', arguments: JSON.stringify({ tools: ['query_documents'] }) }],
      })
      const batch = await h.ctx.tools.execute({
        agent,
        signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: brandString('q'), name: 'mcp__local-knowledge__query_documents', arguments: JSON.stringify({ query: 'DOC-MARKER' }) }],
      })
      const value = (batch.results[0]!.result as { value?: { content?: Array<{ type?: string; text?: string }> } }).value
      const text = value?.content?.find(block => block.type === 'text')?.text
      return typeof text === 'string' ? JSON.parse(text) as Array<{ filePath: string }> : []
    }

    await firstUse()
    // Denied: the mount happened but the folder's file was never indexed.
    expect(await hits()).toEqual([])

    // Lifted, the very next use syncs and the file becomes searchable.
    lift()
    // A second first use does not remount (the folder is unchanged), so sync
    // the folder explicitly as the model would after an edit.
    const loader = h.ctx.tools.get('mcp__local-knowledge__load_tools', agent)!
    await loader.execute({ tools: ['sync_start', 'sync_status'] }, { callId: brandString('load'), name: 'load_tools', arguments: {}, agent, signal: new AbortController().signal } as never)
    const started = await h.ctx.tools.execute({
      agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: brandString('s'), name: 'mcp__local-knowledge__sync_start', arguments: '{}' }],
    })
    expect(started.results[0]?.result.isError).not.toBe(true)
    await vi.waitFor(async () => { expect((await hits()).map(hit => hit.filePath)).toEqual([join(h.folder, 'note.md')]) })
  }, 120_000)

  it('refuses a first use while signed out and mounts nothing', async () => {
    const h = await host()
    await h.ctx.plugin(KnowledgeLocal as never, {
      documentsRoot: h.folder, packageRoot: h.packageRoot, databaseRoot: '', modelCache: '', nodeExecutable: process.execPath,
    })
    const agent = await h.harness.create(brandString<SessionId>('session-out'), { provider: 'mock', model: 'mock' }, { cwd: h.folder })
    const refused = await h.ctx.tools.get(FIRST_USE_TOOL, agent)!.execute({}, {
      callId: brandString('first'), name: FIRST_USE_TOOL, arguments: {}, agent, signal: new AbortController().signal,
    }) as string
    expect(refused).toContain('请先登录')
    expect(h.ctx.tools.get('mcp__local-knowledge__load_tools', agent) !== undefined).toBe(false)
  }, 60_000)
})
