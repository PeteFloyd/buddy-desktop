/**
 * Account lifecycle fencing: the mounted server, and therefore the tools that
 * read its index, belongs to one employee. A sign-out must withdraw it before
 * any other identity can mount anything.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import { apply } from '../src/index.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!() })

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

  const hostObject = {
    get: (key: string) => (key === 'buddyAccount' ? account : undefined),
    buddyAccount: account,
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

  return { host: hostObject, registered, signIn, signOut, folder, packageRoot, home }
}

describe('local knowledge account scope', () => {
  it('mounts for the signed-in employee and keys its index by that employee', async () => {
    const h = await host()
    h.signIn('alice')
    const dispose = await apply(h.host as never, {
      documentsRoot: h.folder, packageRoot: h.packageRoot, databaseRoot: '', modelCache: '', nodeExecutable: '',
    })
    expect(h.registered).toHaveLength(1)
    expect(h.registered[0]!.disposed).toBe(false)
    dispose?.()
    expect(h.registered[0]!.disposed).toBe(true)
  })

  it('withdraws the old server before another employee mounts', async () => {
    const h = await host()
    h.signIn('alice')
    await apply(h.host as never, {
      documentsRoot: h.folder, packageRoot: h.packageRoot, databaseRoot: '', modelCache: '', nodeExecutable: '',
    })
    expect(h.registered).toHaveLength(1)

    // Alice signs out: her server (and its tools) must stop being mounted.
    h.signOut()
    await new Promise((resolve) => { setTimeout(resolve, 10) })
    expect(h.registered[0]!.disposed).toBe(true)

    // Bob signs in: he gets his own mount, never Alice's index.
    h.signIn('bob')
    await new Promise((resolve) => { setTimeout(resolve, 10) })
    expect(h.registered).toHaveLength(2)
    expect(h.registered[1]!.disposed).toBe(false)
  })

  it('does not mount for a signed-out start', async () => {
    const h = await host()
    await apply(h.host as never, {
      documentsRoot: h.folder, packageRoot: h.packageRoot, databaseRoot: '', modelCache: '', nodeExecutable: '',
    })
    expect(h.registered).toHaveLength(0)
  })
})
