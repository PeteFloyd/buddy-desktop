/**
 * The local-knowledge mount must stay inside Shanqiao's home and per folder.
 * Its first use is a Cordis plugin, so the tests mount it on a real Context.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as KnowledgeLocal from '../src/index.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EMBEDDING_MODEL,
  FIRST_USE_TOOL,
  PACKAGE_SPEC,
  PLUGIN_VERSION,
  folderKey,
  knowledgeServerEntry,
  resolveKnowledgePaths,
  apply,
  applyGuidance,
} from '../src/index.ts'
import { prepared, prepareInvocation } from '../src/prepare.ts'

const config = { documentsRoot: '', packageRoot: '', databaseRoot: '', modelCache: '', nodeExecutable: '' }

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  vi.unstubAllEnvs()
})

describe('local knowledge paths', () => {
  it('pins the plugin version and model', () => {
    expect(PLUGIN_VERSION).toBe('0.23.3')
    expect(PACKAGE_SPEC).toBe('mcp-local-rag@0.23.3')
    expect(EMBEDDING_MODEL).toBe('Xenova/all-MiniLM-L6-v2')
  })

  it('keeps the install tree, index and model cache inside Shanqiao home', () => {
    const home = join(homedir(), '.shanqiao')
    vi.stubEnv('DSH_HOME', home)
    const paths = resolveKnowledgePaths(config, 'D:\\项目资料')
    expect(paths.packageRoot.startsWith(home)).toBe(true)
    expect(paths.database.startsWith(home)).toBe(true)
    expect(paths.modelCache.startsWith(home)).toBe(true)
    expect(paths.entry).toBe(join(paths.packageRoot, 'node_modules', 'mcp-local-rag', 'dist', 'index.js'))
  })

  it('gives each folder AND each employee its own index', () => {
    vi.stubEnv('DSH_HOME', join(homedir(), '.shanqiao'))
    const alice = resolveKnowledgePaths(config, '/docs', 'alice')
    const bob = resolveKnowledgePaths(config, '/docs', 'bob')
    const anonymous = resolveKnowledgePaths(config, '/docs')
    // Same folder, different employee: never the same index.
    expect(alice.database).not.toBe(bob.database)
    expect(alice.database).not.toBe(anonymous.database)
    // Same employee and folder: stable across restarts.
    expect(resolveKnowledgePaths(config, '/docs', 'alice').database).toBe(alice.database)
  })

  it('gives each folder its own index', () => {
    vi.stubEnv('DSH_HOME', join(homedir(), '.shanqiao'))
    const first = resolveKnowledgePaths(config, '/docs/alpha')
    const second = resolveKnowledgePaths(config, '/docs/beta')
    expect(first.database).not.toBe(second.database)
    expect(folderKey('/docs/alpha')).toBe(folderKey('/docs/alpha'))
    expect(folderKey('/docs/alpha')).not.toBe(folderKey('/docs/beta'))
    // The key is a digest, so a Windows path never becomes a directory name.
    expect(folderKey('D:\\项目资料')).toMatch(/^[0-9a-f]{8}$/u)
  })

  it('keys an explicit index root by employee and folder too', () => {
    const paths = resolveKnowledgePaths({ ...config, packageRoot: '/opt/k', databaseRoot: '/opt/db', modelCache: '/opt/m' }, '/docs', 'alice')
    expect(paths).toEqual({
      packageRoot: '/opt/k',
      // One configured parent, but never one shared index across scopes.
      database: join('/opt/db', `alice-${folderKey('/docs')}`),
      modelCache: '/opt/m',
      entry: join('/opt/k', 'node_modules', 'mcp-local-rag', 'dist', 'index.js'),
    })
    expect(resolveKnowledgePaths({ ...config, databaseRoot: '/opt/db' }, '/docs', 'bob').database)
      .not.toBe(paths.database)
  })

  it('reports an unprepared tree instead of pretending it is ready', async () => {
    expect(await prepared('/definitely/missing/index.js')).toBe(false)
  })
})

/** The two deployment services a first use reads; only this test needs stubs. */
class FakeAccount extends Service {
  constructor(ctx: Context) { super(ctx, 'buddyAccount') }
  originOf(): string { return '' }
  getState(): Promise<{ status: 'signed_out'; reason: 'initial' }> { return Promise.resolve({ status: 'signed_out', reason: 'initial' }) }
  async *watch(signal: AbortSignal): AsyncIterable<{ status: 'signed_out'; reason: 'initial' }> {
    while (!signal.aborted) await new Promise(() => {})
  }
}
class FakeManager extends Service {
  constructor(ctx: Context) { super(ctx, 'mcpManager') }
  register(): () => void { return () => {} }
  list(): never[] { return [] }
}

describe('Cordis loading', () => {
  it('activates on a real Cordis context and registers its first-use tool', async () => {
    // The failure the review reproduced came from a bare function plugin: only
    // the module object carries `inject`, and Cordis refuses an undeclared read.
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(FakeAccount)
    await ctx.plugin(FakeManager)
    try {
      // Import the whole module so its `inject` reaches Cordis with `apply`.
      await ctx.plugin(KnowledgeLocal as never, { documentsRoot: '' })
      // Activation succeeded: the undeclared-access failure is gone, and the
      // plugin published exactly the tool a first use needs.
      expect(ctx.get('tools')!.get(FIRST_USE_TOOL, undefined)).toBeDefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('the managed server entry', () => {
  it('hands the folder, index and cache to the third-party server as environment', () => {
    const paths = resolveKnowledgePaths(config, '/docs')
    const entry = knowledgeServerEntry(config, paths, '/docs')
    expect(entry).toMatchObject({
      transport: 'stdio',
      args: [paths.entry],
      cwd: '/docs',
      env: { BASE_DIR: '/docs', DB_PATH: paths.database, CACHE_DIR: paths.modelCache, MODEL_NAME: EMBEDDING_MODEL },
      toolLoading: 'on-demand',
    })
    // The first start downloads the embedding model, so discovery is budgeted well above the default.
    expect(entry.startupTimeoutMs).toBeGreaterThanOrEqual(300_000)
  })

  it('requires the GPU-free preparation path', () => {
    const paths = resolveKnowledgePaths(config, '/docs')
    const command = prepareInvocation(
      { node: process.execPath, pnpm: '/app/pnpm.cjs', registry: '', ...paths },
      PACKAGE_SPEC,
      `${paths.packageRoot}.staging`,
    )
    // Without this flag the onnxruntime postinstall fetches a GPU runtime and hangs.
    expect(command.args).toContain('--ignore-scripts')
    expect(command.env.npm_config_ignore_scripts).toBe('true')
    expect(command.args).toContain(PACKAGE_SPEC)
  })
})

describe('folder selection', () => {
  it('uses the configured folder when one is set, otherwise the Session working directory', async () => {
    // Never write into an employee's real Shanqiao home: every path is scoped here.
    const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-folder-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    vi.stubEnv('DSH_HOME', join(root, 'home'))
    const packageRoot = join(root, 'pkg')
    await mkdir(join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist'), { recursive: true })
    await writeFile(join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist', 'index.js'), '{}')
    await writeFile(join(packageRoot, 'node_modules', 'mcp-local-rag', 'package.json'),
      JSON.stringify({ name: 'mcp-local-rag', version: '0.23.3' }))
    const calls: string[] = []
    const tools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
    const ctx = {
      get: (key: string) => {
        if (key === 'buddyAccount') return {
          getState: async () => ({ status: 'signed_in', user: { id: 'alice', username: 'alice', displayName: 'alice' } }),
          watch: async function* (signal: AbortSignal) { while (!signal.aborted) await new Promise(() => {}) },
        }
        if (key === 'workingDirectory') return { get: () => join(root, 'docs', 'chosen'), defaultDirectory: join(root, 'docs', 'default') }
        if (key === 'sessions') return { list: () => [{ id: 's1' }] }
        return undefined
      },
      systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
      effect: (factory: () => () => void) => { factory(); return () => {} },
      tools: { register: (definition: { name: string }) => { tools.set(definition.name, definition); return () => {} } },
      plugin: () => ({ dispose: async () => {} }),
      mcpManager: { register: (_n: string, entry: { cwd: string }) => { calls.push(entry.cwd); return () => {} } },
    }
    // No configured folder: the requesting session's directory is what the employee opened.
    await apply(ctx as never, {
      documentsRoot: '',
      packageRoot,
      databaseRoot: join(root, 'db'),
      modelCache: join(root, 'mc'),
      nodeExecutable: '',
    }).catch(() => undefined)
    // A plain load mounts nothing; the first use is what selects the folder.
    expect(calls).toEqual([])
    await tools.get('prepare_personal_documents')!.execute({}, { signal: new AbortController().signal })
    expect(calls).toEqual([join(root, 'docs', 'chosen')])
  })

  it('follows the employee to another project after startup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-move-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    vi.stubEnv('DSH_HOME', join(root, 'home'))
    const packageRoot = join(root, 'pkg')
    await mkdir(join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist'), { recursive: true })
    await writeFile(join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist', 'index.js'), '{}')
    await writeFile(join(packageRoot, 'node_modules', 'mcp-local-rag', 'package.json'),
      JSON.stringify({ name: 'mcp-local-rag', version: '0.23.3' }))
    const calls: string[] = []
    const tools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
    const listeners = new Set<(session: unknown, event: unknown) => void>()
    let cwd = join(root, 'project-a')
    const ctx = {
      get: (key: string) => {
        if (key === 'buddyAccount') return {
          getState: async () => ({ status: 'signed_in', user: { id: 'alice', username: 'alice', displayName: 'alice' } }),
          watch: async function* (signal: AbortSignal) { while (!signal.aborted) await new Promise(() => {}) },
        }
        if (key === 'workingDirectory') return { get: () => cwd, defaultDirectory: join(root, 'project-default') }
        if (key === 'sessions') return { list: () => [{ id: 's1' }] }
        return undefined
      },
      systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
      effect: (factory: () => () => void) => { factory(); return () => {} },
      on: (_name: string, listener: (session: unknown, event: unknown) => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      plugin: () => ({ dispose: async () => {} }),
      tools: { register: (definition: { name: string }) => { tools.set(definition.name, definition); return () => {} } },
      mcpManager: { register: (_n: string, entry: { cwd: string }) => { calls.push(entry.cwd); return () => {} } },
    }
    await apply(ctx as never, {
      documentsRoot: '', packageRoot, databaseRoot: join(root, 'db'), modelCache: join(root, 'mc'), nodeExecutable: '',
    })
    // A plain load mounts nothing; a first use in project A does.
    expect(calls).toEqual([])
    await tools.get('prepare_personal_documents')!.execute({}, { signal: new AbortController().signal })
    expect(calls).toEqual([join(root, 'project-a')])
    expect(listeners.size).toBeGreaterThan(0)
    cwd = join(root, 'project-b')
    // `scope` is async, so the event is dispatched and then awaited.
    for (const listener of listeners) listener({}, { type: 'workspace-root/change' })
    await new Promise((resolve) => { setTimeout(resolve, 50) })
    expect(calls).toContain(join(root, 'project-b'))
    // B's mount comes after A's, and A is torn down first.
    expect(calls.at(-1)).toBe(join(root, 'project-b'))
  })

  it('tells the model to re-sync before answering from a changed file', () => {
    // The server owns indexing; the model must refresh it, never answer stale.
    const sections: Array<{ name: string; text: string }> = []
    const ctx = {
      get: () => undefined,
      systemPrompt: { section: (s: { name: string; text: string }) => { sections.push(s); return () => {} }, getSectionOrder: () => 0 },
      effect: () => () => {},
      plugin: () => ({ dispose: async () => {} }),
      mcpManager: { register: () => () => {} },
    }
    applyGuidance(ctx as never)
    const text = sections[0]?.text ?? ''
    expect(text).toContain('sync_start')
    expect(text).toContain('sync_status')
    expect(text).toContain('stale answer is not acceptable')
  })
})
