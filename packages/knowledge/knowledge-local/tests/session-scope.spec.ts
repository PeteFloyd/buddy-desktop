/**
 * One mounted server per Session: two Agents open on different folders must
 * each answer from their own index. This drives the real Cordis services and
 * real stdio MCP servers, so a regression in scope ownership or in awaiting
 * activation fails here rather than in a hand-built stub.
 */
import { existsSync } from 'node:fs'
import { copyFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as KnowledgeLocal from '../src/index.ts'
import { FIRST_USE_TOOL } from '../src/index.ts'

/** The pinned server answers with a JSON document in a text block. */
function hitsOf(result: unknown): Array<{ filePath: string }> {
  const value = (result as { value?: { content?: Array<{ type?: string; text?: string }> } }).value
  const text = value?.content?.find(block => block.type === 'text')?.text
  if (typeof text !== 'string') return []
  const parsed: unknown = JSON.parse(text)
  return Array.isArray(parsed) ? parsed as Array<{ filePath: string }> : []
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  vi.unstubAllEnvs()
})

/** The signed-in employee a mount is scoped to. */
class FakeAccount extends Service {
  constructor(ctx: Context) { super(ctx, 'buddyAccount') }
  getState() {
    return Promise.resolve({ status: 'signed_in' as const, user: { id: 'alice', username: 'alice', displayName: 'alice' } })
  }
  async *watch(signal: AbortSignal): AsyncIterable<never> {
    while (!signal.aborted) await new Promise(() => {})
  }
}

async function preparedHome(root: string, packageRoot: string): Promise<void> {
  const entry = join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist')
  await mkdir(entry, { recursive: true })
  // A runnable stand-in for the pinned server, so the mount is a real process
  // handshake rather than a stubbed registration.
  // The pinned entry point name is what the mount runs, and it must be a real
  // process speaking MCP over stdio.
  // The pinned entry point is what the mount runs; this one is real MCP over stdio.
  await copyFile(fileURLToPath(new URL('./fixtures/per-folder-server.mjs', import.meta.url)), join(entry, 'index.js'))
  // `prepared()` verifies the pinned metadata beside the entry point.
  await writeFile(join(packageRoot, 'node_modules', 'mcp-local-rag', 'package.json'),
    JSON.stringify({ name: 'mcp-local-rag', version: '0.23.3' }))
  await mkdir(join(root, 'home'), { recursive: true })
}

describe('per-Session document scope', () => {
  it('answers each Session from its own folder, and returns to it after another', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-sessions-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    const packageRoot = join(root, 'package')
    await preparedHome(root, packageRoot)
    vi.stubEnv('DSH_HOME', join(root, 'home'))

    const folderA = join(root, 'project-a')
    const folderB = join(root, 'project-b')
    await mkdir(folderA)
    await mkdir(folderB)
    await writeFile(join(folderA, 'note.md'), 'ALPHA-MARKER 项目甲的资料')
    await writeFile(join(folderB, 'note.md'), 'BETA-MARKER 项目乙的资料')

    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(FakeAccount)
    // The loop must exist before Agents can be created; its handle is unused here.
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(KnowledgeLocal as never, {
      documentsRoot: '',
      packageRoot,
      databaseRoot: join(root, 'db'),
      modelCache: join(root, 'mc'),
      // The preparation already happened; this is the Node that runs the server.
      nodeExecutable: process.execPath,
    })

    // Handles, so one Session can be disposed while the other stays live.
    const firstHandle = await ctx.agents.create({
      sessionId: brandString<SessionId>('session-a'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: folderA },
    })
    const secondHandle = await ctx.agents.create({
      sessionId: brandString<SessionId>('session-b'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: folderB },
    })
    const first = firstHandle.agent
    const second = secondHandle.agent
    cleanups.push(async () => { await secondHandle.dispose(); await firstHandle.dispose() })

    // One Agent's first use starts and syncs only its own server, and awaits
    // the connection: the tools are callable as soon as it returns.
    const prepared = await ctx.tools.get(FIRST_USE_TOOL, first)!.execute({}, {
      callId: brandString('first-a'), name: FIRST_USE_TOOL, arguments: {}, agent: first, signal: new AbortController().signal,
    }) as string
    expect(prepared).toContain('已就绪')

    // Each Session's server is its own registration, and its index is its own.
    // The tools are on demand, so each Session loads them into its own scope.
    const load = async (agent: typeof first) => {
      await ctx.tools.execute({
        agent,
        signal: new AbortController().signal,
        calls: [{
          type: 'tool-call', id: brandString('load'), name: 'mcp__local-knowledge__load_tools',
          arguments: JSON.stringify({ tools: ['query_documents'] }),
        }],
      })
    }
    const ask = async (agent: typeof first, query: string) => {
      const batch = await ctx.tools.execute({
        agent,
        signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: brandString('q'), name: 'mcp__local-knowledge__query_documents', arguments: JSON.stringify({ query }) }],
      })
      return hitsOf(batch.results[0]!.result)
    }

    await load(first)
    // A answers from A, and only A's file is in A's index.
    expect((await ask(first, 'ALPHA-MARKER')).map(hit => hit.filePath)).toEqual([join(folderA, 'note.md')])

    // B has not been prepared yet, so its tools are not registered anywhere.
    expect(ctx.tools.get('mcp__local-knowledge__query_documents', second)).toBeUndefined()

    await ctx.tools.get(FIRST_USE_TOOL, second)!.execute({}, {
      callId: brandString('first-b'), name: FIRST_USE_TOOL, arguments: {}, agent: second, signal: new AbortController().signal,
    })
    await load(second)
    // B answers from B, and never sees A's marker.
    expect((await ask(second, 'BETA-MARKER')).map(hit => hit.filePath)).toEqual([join(folderB, 'note.md')])
    expect(await ask(second, 'ALPHA-MARKER')).toEqual([])

    // Back to A: still its own server and its own index, not B's.
    expect((await ask(first, 'ALPHA-MARKER')).map(hit => hit.filePath)).toEqual([join(folderA, 'note.md')])

    // Disposing one Session withdraws that Session's server only, and the
    // other Session keeps answering from its own index.
    await secondHandle.dispose()
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__local-knowledge__load_tools', second)).toBeUndefined() })
    expect((await ask(first, 'ALPHA-MARKER')).map(hit => hit.filePath)).toEqual([join(folderA, 'note.md')])
  }, 120_000)

  it('mounts two Sessions concurrently without cancelling either', async () => {
    // Two first uses can start in the same turn. Withdrawing B must not
    // invalidate A's in-flight preparation and mount.
    const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-overlap-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    const packageRoot = join(root, 'package')
    await preparedHome(root, packageRoot)
    vi.stubEnv('DSH_HOME', join(root, 'home'))
    const folderA = join(root, 'over-a')
    const folderB = join(root, 'over-b')
    await mkdir(folderA)
    await mkdir(folderB)
    await writeFile(join(folderA, 'note.md'), 'OVER-A-MARKER 甲')
    await writeFile(join(folderB, 'note.md'), 'OVER-B-MARKER 乙')

    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(FakeAccount)
    const harness = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(KnowledgeLocal as never, {
      documentsRoot: '', packageRoot, databaseRoot: join(root, 'db'), modelCache: join(root, 'mc'), nodeExecutable: process.execPath,
    })
    const a = await harness.create(brandString<SessionId>('over-a'), { provider: 'mock', model: 'mock' }, { cwd: folderA })
    const b = await harness.create(brandString<SessionId>('over-b'), { provider: 'mock', model: 'mock' }, { cwd: folderB })

    // Both first uses are in flight together, as two turns of one step would be.
    const [readyA, readyB] = await Promise.all([
      ctx.tools.get(FIRST_USE_TOOL, a)!.execute({}, { callId: brandString('a'), name: FIRST_USE_TOOL, arguments: {}, agent: a, signal: new AbortController().signal }) as Promise<string>,
      ctx.tools.get(FIRST_USE_TOOL, b)!.execute({}, { callId: brandString('b'), name: FIRST_USE_TOOL, arguments: {}, agent: b, signal: new AbortController().signal }) as Promise<string>,
    ])
    // Neither was silently cancelled: each reported readiness, not a retry.
    expect(readyA).toContain('已就绪')
    expect(readyB).toContain('已就绪')

    // And each answers from its own folder afterwards.
    const ask = async (agent: typeof a, query: string) => {
      await ctx.tools.execute({
        agent,
        signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: brandString('load'), name: 'mcp__local-knowledge__load_tools', arguments: JSON.stringify({ tools: ['query_documents'] }) }],
      })
      const batch = await ctx.tools.execute({
        agent,
        signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: brandString('q'), name: 'mcp__local-knowledge__query_documents', arguments: JSON.stringify({ query }) }],
      })
      return hitsOf(batch.results[0]!.result).map(hit => hit.filePath)
    }
    expect(await ask(a, 'OVER-A-MARKER')).toEqual([join(folderA, 'note.md')])
    expect(await ask(b, 'OVER-B-MARKER')).toEqual([join(folderB, 'note.md')])
  }, 120_000)

  it('makes a concurrent second use wait for the same session’s sync', async () => {
    // Readiness covers activation AND the first reconciliation, so a second
    // caller cannot observe an empty index while the first one is syncing.
    const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-wait-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    const packageRoot = join(root, 'package')
    await preparedHome(root, packageRoot)
    vi.stubEnv('DSH_HOME', join(root, 'home'))
    const folder = join(root, 'wait-docs')
    await mkdir(folder)
    await writeFile(join(folder, 'note.md'), 'WAIT-MARKER 等')

    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(FakeAccount)
    const harness = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(KnowledgeLocal as never, {
      documentsRoot: '', packageRoot, databaseRoot: join(root, 'db'), modelCache: join(root, 'mc'), nodeExecutable: process.execPath,
    })
    const agent = await harness.create(brandString<SessionId>('wait-one'), { provider: 'mock', model: 'mock' }, { cwd: folder })
    const firstUse = async (): Promise<string> => await ctx.tools.get(FIRST_USE_TOOL, agent)!.execute({}, {
      callId: brandString('first'), name: FIRST_USE_TOOL, arguments: {}, agent, signal: new AbortController().signal,
    }) as string

    // Two first uses overlap; both must report a completed sync, never an
    // early "ready" while the other is still reconciling.
    const [one, two] = await Promise.all([firstUse(), firstUse()])
    expect(one).toContain('已就绪')
    expect(two).toContain('已就绪')
    expect(one).not.toContain('未完成')
    expect(two).not.toContain('未完成')

    // Immediately afterwards the folder's file is already searchable.
    await ctx.tools.execute({
      agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: brandString('load'), name: 'mcp__local-knowledge__load_tools', arguments: JSON.stringify({ tools: ['query_documents'] }) }],
    })
    const batch = await ctx.tools.execute({
      agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: brandString('q'), name: 'mcp__local-knowledge__query_documents', arguments: JSON.stringify({ query: 'WAIT-MARKER' }) }],
    })
    expect(hitsOf(batch.results[0]!.result).map(hit => hit.filePath)).toEqual([join(folder, 'note.md')])
  }, 120_000)

  it('waits at the gate for a held sync, and a cancelled query stops waiting', async () => {
    // Two releaseable barriers, no sleeps: the fixture holds its first
    // sync_status answer until the test releases it, and a prepended listener
    // observes the query's own entry into `tools/execute` before the
    // knowledge gate. That tells us exactly where the query is paused.
    const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-gate-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    const packageRoot = join(root, 'package')
    await preparedHome(root, packageRoot)
    vi.stubEnv('DSH_HOME', join(root, 'home'))
    // The stand-in server waits at this barrier before answering its first
    // sync_status, so "mounted but not yet reconciled" is deterministic.
    const barrier = join(root, 'barrier')
    await mkdir(barrier)
    vi.stubEnv('SYNC_BARRIER_DIR', barrier)
    const folder = join(root, 'gate-docs')
    await mkdir(folder)
    await writeFile(join(folder, 'note.md'), 'GATE-MARKER 门')

    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(FakeAccount)
    const harness = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(KnowledgeLocal as never, {
      documentsRoot: '', packageRoot, databaseRoot: join(root, 'db'), modelCache: join(root, 'mc'), nodeExecutable: process.execPath,
    })
    const agent = await harness.create(brandString<SessionId>('gate-one'), { provider: 'mock', model: 'mock' }, { cwd: folder })

    const call = async (name: string, args: Record<string, unknown>, signal = new AbortController().signal): Promise<unknown> => {
      const batch = await ctx.tools.execute({
        agent, signal,
        calls: [{ type: 'tool-call', id: brandString('c'), name, arguments: JSON.stringify(args) }],
      })
      return batch.results[0]?.result
    }

    // Start the first use: it mounts, then blocks inside its own sync.
    const firstUse = ctx.tools.get(FIRST_USE_TOOL, agent)!.execute({}, {
      callId: brandString('first'), name: FIRST_USE_TOOL, arguments: {}, agent, signal: new AbortController().signal,
    }) as Promise<string>
    let firstUseSettled = false
    void firstUse.finally(() => { firstUseSettled = true })

    // The mount is live and its sync is parked at the barrier.
    await vi.waitFor(() => { expect(ctx.tools.get('mcp__local-knowledge__load_tools', agent)).toBeDefined() })
    await vi.waitFor(() => { expect(existsSync(join(barrier, 'reached'))).toBe(true) })
    await call('mcp__local-knowledge__load_tools', { tools: ['query_documents'] })

    // Observe the query entering the gateway, before the knowledge gate runs.
    const { promise: entered, resolve: markEntered } = Promise.withResolvers<undefined>()
    ctx.on('tools/execute', async (exec, next) => {
      if (exec.name === 'mcp__local-knowledge__query_documents') markEntered(undefined)
      return next()
    }, { prepend: true })

    const abort = new AbortController()
    const query = ctx.tools.execute({
      agent, signal: abort.signal,
      calls: [{ type: 'tool-call', id: brandString('q'), name: 'mcp__local-knowledge__query_documents', arguments: JSON.stringify({ query: 'GATE-MARKER' }) }],
    })
    // The query is now provably inside the gateway, with the sync still held.
    await entered
    // The sync is parked at the barrier, so the query can only settle by
    // bypassing the gate. A long window suffices — no outcome interpretation.
    const settledEarly = await Promise.race([
      query.then(() => true, () => true),
      new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false) }, 2_000) }),
    ])
    expect(settledEarly).toBe(false)
    expect(firstUseSettled).toBe(false)

    // Cancelling this query releases only its own wait, not the shared mount.
    // A cancelled call is reported as an aborted outcome; the registry settles
    // it without running the body, which is what lets a stuck wait end promptly.
    abort.abort()
    const outcome = await query.then(batch => batch.results[0]?.result, () => undefined)
    expect(outcome?.isError).toBe(true)
    expect(['TOOL_ABORTED', 'ABORTED_BEFORE_DISPATCH']).toContain(outcome?.error?.info?.code)
    // The first use is still waiting on the releaseable sync.
    expect(firstUseSettled).toBe(false)

    // Release the held sync: the mount finishes and the first use completes.
    await writeFile(join(barrier, 'release'), '')
    expect(await firstUse).toContain('已就绪')
  }, 120_000)

  it('re-scopes only the Session that moved, never the other', async () => {
    // A Session's own move must not change what another open Session sees.
    const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-move-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    const packageRoot = join(root, 'package')
    await preparedHome(root, packageRoot)
    vi.stubEnv('DSH_HOME', join(root, 'home'))
    const folderA = join(root, 'move-a')
    const folderC = join(root, 'move-c')
    await mkdir(folderA)
    await mkdir(folderC)
    await writeFile(join(folderA, 'note.md'), 'A-MARKER 甲')
    await writeFile(join(folderC, 'note.md'), 'C-MARKER 丙')

    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(FakeAccount)
    const harness = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(KnowledgeLocal as never, {
      documentsRoot: '', packageRoot, databaseRoot: join(root, 'db'), modelCache: join(root, 'mc'), nodeExecutable: process.execPath,
    })
    const moving = await harness.create(brandString<SessionId>('session-move'), { provider: 'mock', model: 'mock' }, { cwd: folderA })
    const still = await harness.create(brandString<SessionId>('session-still'), { provider: 'mock', model: 'mock' }, { cwd: folderA })

    await ctx.tools.get(FIRST_USE_TOOL, moving)!.execute({}, {
      callId: brandString('m1'), name: FIRST_USE_TOOL, arguments: {}, agent: moving, signal: new AbortController().signal,
    })
    await ctx.tools.get(FIRST_USE_TOOL, still)!.execute({}, {
      callId: brandString('s1'), name: FIRST_USE_TOOL, arguments: {}, agent: still, signal: new AbortController().signal,
    })

    // Move only `moving`; the event is dispatched and its re-scope awaited.
    await ctx.get('workingDirectory')!.set(moving, folderC)
    let movedNow = ''
    for (let attempt = 0; attempt < 100 && movedNow !== folderC; attempt++) {
      await new Promise((resolve) => { setTimeout(resolve, 100) })
      await ctx.tools.execute({
        agent: moving,
        signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: brandString('load'), name: 'mcp__local-knowledge__load_tools', arguments: JSON.stringify({ tools: ['query_documents'] }) }],
      })
      const batch = await ctx.tools.execute({
        agent: moving,
        signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: brandString('q'), name: 'mcp__local-knowledge__query_documents', arguments: JSON.stringify({ query: 'C-MARKER' }) }],
      })
      const files = hitsOf(batch.results[0]!.result).map(hit => hit.filePath)
      movedNow = files.includes(join(folderC, 'note.md')) ? folderC : ''
    }
    expect(movedNow).toBe(folderC)

    // The Session that did not move still answers from A: its own server and
    // index are untouched by the other Session's move.
    await ctx.tools.execute({
      agent: still,
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: brandString('load'), name: 'mcp__local-knowledge__load_tools', arguments: JSON.stringify({ tools: ['query_documents'] }) }],
    })
    const stillBatch = await ctx.tools.execute({
      agent: still,
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: brandString('q'), name: 'mcp__local-knowledge__query_documents', arguments: JSON.stringify({ query: 'A-MARKER' }) }],
    })
    expect(hitsOf(stillBatch.results[0]!.result).map(hit => hit.filePath)).toEqual([join(folderA, 'note.md')])
  }, 120_000)
})
