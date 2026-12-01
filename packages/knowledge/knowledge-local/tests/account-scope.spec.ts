/**
 * Account lifecycle fencing: the mounted server, and therefore the tools that
 * read its index, belongs to one employee. A sign-out must withdraw it before
 * any other identity can mount anything.
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import { apply } from '../src/index.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  vi.unstubAllEnvs()
})

type Listener = (state: BuddyAccountState) => void

/** A minimal host: a scripted account stream and a recording MCP manager. */
async function host() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-knowledge-scope-'))
  cleanups.push(async () => { await rm(home, { recursive: true, force: true }) })
  const packageRoot = join(home, 'package')
  await mkdir(join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist'), { recursive: true })
  // A prepared tree: the entry file plus the metadata `prepared()` verifies.
  await writeFile(join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist', 'index.js'), '{}')
  await writeFile(
    join(packageRoot, 'node_modules', 'mcp-local-rag', 'package.json'),
    JSON.stringify({ name: 'mcp-local-rag', version: '0.23.3' }),
  )
  const folder = join(home, 'docs')
  await mkdir(folder)

  const listeners = new Set<Listener>()
  const registered: Array<{ account: string; cwd: string; disposed: boolean }> = []
  let state: BuddyAccountState = { status: 'signed_out', reason: 'initial' }

  const account = {
    getState: async () => state,
    watch: async function* (signal: AbortSignal): AsyncGenerator<BuddyAccountState> {
      let wake: () => void = () => {}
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
          await new Promise<void>((resolve) => { wake = resolve })
        }
      } finally {
        listeners.delete(listener)
      }
    },
  }

  /** Tools registered for the plugin's lifetime; first use is one of them. */
  const tools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
  const hostObject = {
    get: (key: string) => (key === 'buddyAccount' ? account : undefined),
    buddyAccount: account,
    tools: {
      register: (definition: { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }) => {
        tools.set(definition.name, definition)
        return () => { tools.delete(definition.name) }
      },
    },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
    effect: (factory: () => () => void) => {
      const dispose = factory()
      cleanups.push(async () => { dispose() })
      return () => {}
    },
    mcpManager: {
      register: (_name: string, entry: { cwd: string }) => {
        const record = { account: String(registered.length), cwd: entry.cwd, disposed: false }
        registered.push(record)
        return () => { record.disposed = true }
      },
    },
  }

  const signIn = (id: string): void => {
    state = { status: 'signed_in', user: { id, username: id, displayName: id } }
    for (const listener of listeners) listener(state)
  }
  const signOut = (): void => {
    state = { status: 'signed_out', reason: 'manual_logout' }
    for (const listener of listeners) listener(state)
  }

  /** Drive the first-use tool as one agent's call would. */
  const firstUse = (session?: { id: string }): Promise<unknown> => {
    const tool = tools.get('prepare_personal_documents')
    if (tool === undefined) throw new Error('first-use tool is not registered')
    return tool.execute({}, { signal: new AbortController().signal, agent: session === undefined ? undefined : { session } })
  }
  return { host: hostObject, registered, signIn, signOut, folder, packageRoot, home, firstUse }
}

describe('local knowledge account scope', () => {
  it('mounts only on first use, keyed by the signed-in employee', async () => {
    const h = await host()
    const dispose = await apply(h.host as never, {
      documentsRoot: h.folder, packageRoot: h.packageRoot, databaseRoot: '', modelCache: '', nodeExecutable: '',
    })
    h.signIn('alice')
    await new Promise((resolve) => { setTimeout(resolve, 10) })
    // Signing in is not a use: nothing was installed or mounted.
    expect(h.registered).toHaveLength(0)
    expect(await h.firstUse()).toContain('个人资料已就绪')
    expect(h.registered).toHaveLength(1)
    expect(h.registered[0]!.disposed).toBe(false)
    dispose?.()
    expect(h.registered[0]!.disposed).toBe(true)
  })

  it('withdraws the old server before another employee mounts', async () => {
    const h = await host()
    await apply(h.host as never, {
      documentsRoot: h.folder, packageRoot: h.packageRoot, databaseRoot: '', modelCache: '', nodeExecutable: '',
    })
    h.signIn('alice')
    await h.firstUse()
    expect(h.registered).toHaveLength(1)

    // Alice signs out: her server (and its tools) must stop being mounted.
    h.signOut()
    await new Promise((resolve) => { setTimeout(resolve, 10) })
    expect(h.registered[0]!.disposed).toBe(true)

    // Bob signs in and uses it: he gets his own mount, never Alice's index.
    h.signIn('bob')
    await h.firstUse()
    expect(h.registered).toHaveLength(2)
    expect(h.registered[1]!.disposed).toBe(false)
  })

  it('prepares on first use with the bundled Node and pnpm from the Host environment', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-firstuse-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    const packageRoot = join(root, 'package')
    const folder = join(root, 'docs')
    await mkdir(folder, { recursive: true })
    // A package manager stand-in: it writes the tree the preparer must verify.
    const pnpm = join(root, 'pnpm.mjs')
    await writeFile(pnpm, 'import { mkdirSync, writeFileSync } from \'node:fs\'\nimport { join } from \'node:path\'\nconst dir = process.argv.find(a => a.startsWith(\'--dir=\'))?.slice(6)\nconst target = join(dir, \'node_modules\', \'mcp-local-rag\')\nmkdirSync(join(target, \'dist\'), { recursive: true })\nwriteFileSync(join(target, \'dist\', \'index.js\'), \'{}\')\nwriteFileSync(join(target, \'package.json\'), JSON.stringify({ name: \'mcp-local-rag\', version: \'0.23.3\' }))\n')
    vi.stubEnv('DSH_DESKTOP_NODE_EXECUTABLE', process.execPath)
    vi.stubEnv('DSH_DESKTOP_PNPM_ENTRY', pnpm)
    const calls: string[] = []
    const tools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
    /** Every package-manager run, so a second install is visible. */
    const installs = join(root, 'installs.jsonl')
    await writeFile(pnpm, `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'\nimport { join } from 'node:path'\nappendFileSync(${JSON.stringify(installs)}, 'run\\n')\nconst dir = process.argv.find(a => a.startsWith('--dir='))?.slice(6)\nconst target = join(dir, 'node_modules', 'mcp-local-rag')\nmkdirSync(join(target, 'dist'), { recursive: true })\nwriteFileSync(join(target, 'dist', 'index.js'), '{}')\nwriteFileSync(join(target, 'package.json'), JSON.stringify({ name: 'mcp-local-rag', version: '0.23.3' }))\n`)
    const noInstall = async (): Promise<number> => readFile(installs, 'utf8').then(text => text.split('\n').filter(Boolean).length, () => 0)
    const ctx = {
      get: (key: string) => {
        if (key === 'buddyAccount') return {
          getState: async () => ({ status: 'signed_in', user: { id: 'alice', username: 'alice', displayName: 'alice' } }),
          watch: async function* (signal: AbortSignal) { while (!signal.aborted) await new Promise(() => {}) },
        }
        return undefined
      },
      systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
      effect: (factory: () => () => void) => { factory(); return () => {} },
      plugin: () => ({ dispose: async () => {} }),
      tools: { register: (definition: { name: string }) => { tools.set(definition.name, definition); return () => {} } },
      mcpManager: { register: (_n: string, entry: { cwd: string }) => { calls.push(entry.cwd); return () => {} } },
    }
    // An EMPTY managed cache: only a real preparation can mount anything.
    await apply(ctx as never, {
      documentsRoot: folder, packageRoot, databaseRoot: join(root, 'db'), modelCache: join(root, 'mc'), nodeExecutable: '',
    })
    // Loading the plugin and chatting download nothing.
    expect(calls).toEqual([])
    expect(await noInstall()).toBe(0)
    // The first use prepares once and mounts.
    expect(await tools.get('prepare_personal_documents')!.execute({}, { signal: new AbortController().signal }))
      .toContain('个人资料已就绪')
    expect(calls).toEqual([folder])
    expect(await noInstall()).toBe(1)
    expect(await readFile(join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist', 'index.js'), 'utf8')).toBe('{}')
    // A second use of the same prepared tree installs nothing again.
    await tools.get('prepare_personal_documents')!.execute({}, { signal: new AbortController().signal })
    expect(await noInstall()).toBe(1)
  })

  it('reports a failed first preparation and retries it on the next use', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-retry-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    const packageRoot = join(root, 'package')
    const folder = join(root, 'docs')
    await mkdir(folder, { recursive: true })
    const pnpm = join(root, 'pnpm.mjs')
    // The stand-in refuses the first run and succeeds afterwards, as a dropped
    // network would; the plugin must not require a Host restart to recover.
    const installs = join(root, 'installs.jsonl')
    const script = (fail: boolean): string => `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'\nimport { join } from 'node:path'\nappendFileSync(${JSON.stringify(installs)}, 'run\\n')\n${fail ? "process.stderr.write('{\"code\":\"EAI_AGAIN\"}\\n'); process.exit(1)\n" : ''}const dir = process.argv.find(a => a.startsWith('--dir='))?.slice(6)\nconst target = join(dir, 'node_modules', 'mcp-local-rag')\nmkdirSync(join(target, 'dist'), { recursive: true })\nwriteFileSync(join(target, 'dist', 'index.js'), '{}')\nwriteFileSync(join(target, 'package.json'), JSON.stringify({ name: 'mcp-local-rag', version: '0.23.3' }))\n`
    await writeFile(pnpm, script(true))
    vi.stubEnv('DSH_DESKTOP_NODE_EXECUTABLE', process.execPath)
    vi.stubEnv('DSH_DESKTOP_PNPM_ENTRY', pnpm)
    const calls: string[] = []
    const tools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
    const ctx = {
      get: (key: string) => {
        if (key === 'buddyAccount') return {
          getState: async () => ({ status: 'signed_in', user: { id: 'alice', username: 'alice', displayName: 'alice' } }),
          watch: async function* (signal: AbortSignal) { while (!signal.aborted) await new Promise(() => {}) },
        }
        return undefined
      },
      systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
      effect: (factory: () => () => void) => { factory(); return () => {} },
      plugin: () => ({ dispose: async () => {} }),
      tools: { register: (definition: { name: string }) => { tools.set(definition.name, definition); return () => {} } },
      mcpManager: { register: (_n: string, entry: { cwd: string }) => { calls.push(entry.cwd); return () => {} } },
    }
    await apply(ctx as never, {
      documentsRoot: folder, packageRoot, databaseRoot: join(root, 'db'), modelCache: join(root, 'mc'), nodeExecutable: '',
    })
    // The failure is named, and nothing was mounted.
    const failed = await tools.get('prepare_personal_documents')!.execute({}, { signal: new AbortController().signal })
    expect(failed).toContain('首次准备失败')
    expect(failed).toContain('network')
    expect(calls).toEqual([])
    // The very next use retries and succeeds in this same process.
    await writeFile(pnpm, script(false))
    const retried = await tools.get('prepare_personal_documents')!.execute({}, { signal: new AbortController().signal })
    expect(retried).toContain('个人资料已就绪')
    expect(calls).toEqual([folder])
  })

  it('refuses a first use while signed out and mounts nothing', async () => {
    const h = await host()
    await apply(h.host as never, {
      documentsRoot: h.folder, packageRoot: h.packageRoot, databaseRoot: '', modelCache: '', nodeExecutable: '',
    })
    expect(await h.firstUse()).toContain('请先登录')
    expect(h.registered).toHaveLength(0)
  })
})
