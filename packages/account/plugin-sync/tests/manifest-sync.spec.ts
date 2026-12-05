/**
 * Role-driven silent plugin hot update: the pure reconciliation rules, and the
 * service-level barriers that keep one employee's manifest from ever reaching
 * another employee's install tree.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import {
  compareVersions,
  digestOf,
  reconcileManifest,
  satisfiesMinimum,
  verifyDigest,
} from '../src/manifest-sync.ts'
import type { ManagedRecord } from '../src/manifest-sync.ts'
import PluginSyncService from '../src/index.ts'
import type { PluginManifestItem, PluginSyncSnapshot } from '../src/contracts.ts'
import type { InstalledPluginView } from '../src/types.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

const PAYLOAD = new Uint8Array([1, 2, 3, 4, 5])
const PAYLOAD_SHA = digestOf(PAYLOAD)

function manifestItem(overrides: Partial<PluginManifestItem> = {}): PluginManifestItem {
  return {
    packageName: '@acme/demo',
    displayName: 'Demo',
    version: '0.1.0',
    url: 'https://gateway.test/plugins/demo.tgz',
    sha256: PAYLOAD_SHA,
    capabilityKey: 'demo',
    // The automatic path only installs a required capability; a case that wants
    // the optional wording passes it explicitly.
    installMode: 'required',
    minDshVersion: '^0.2.0',
    ...overrides,
  }
}

function manifestResponse(items: readonly PluginManifestItem[], principalKey: string, loginName: string): Response {
  return new Response(JSON.stringify({ schemaVersion: 1, principalKey, loginName, plugins: items }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function record(overrides: Partial<ManagedRecord> = {}): ManagedRecord {
  return { packageName: '@acme/demo', version: '0.1.0', sha256: PAYLOAD_SHA, ...overrides }
}

describe('compareVersions', () => {
  it('orders releases above their prereleases', () => {
    expect(compareVersions('0.2.3-alpha.2', '0.2.3')).toBeLessThan(0)
    expect(compareVersions('0.2.3', '0.2.3-alpha.2')).toBeGreaterThan(0)
    expect(compareVersions('0.2.3', '0.2.3')).toBe(0)
  })

  it('compares numeric core segments numerically, not lexically', () => {
    expect(compareVersions('0.2.10', '0.2.9')).toBeGreaterThan(0)
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0)
  })

  it('orders prerelease segments and tolerates a leading v', () => {
    expect(compareVersions('0.2.3-alpha.2', '0.2.3-alpha.10')).toBeLessThan(0)
    expect(compareVersions('0.2.3-alpha.1', '0.2.3-beta.1')).toBeLessThan(0)
    expect(compareVersions('v0.2.3', '0.2.3')).toBe(0)
  })
})

describe('satisfiesMinimum', () => {
  it('accepts a later prerelease of the caret floor', () => {
    expect(satisfiesMinimum('^0.2.3-alpha.0', '0.2.3-alpha.2')).toBe(true)
    expect(satisfiesMinimum('^0.2.3', '0.2.3-alpha.2')).toBe(false)
  })

  it('rejects a host below the floor', () => {
    expect(satisfiesMinimum('^0.2.3-alpha.0', '0.2.2')).toBe(false)
    expect(satisfiesMinimum('>=0.2.3', '0.2.2')).toBe(false)
    expect(satisfiesMinimum('0.2.3', '0.2.2')).toBe(false)
  })

  it('pins the minor line for a tilde range', () => {
    expect(satisfiesMinimum('~0.2.3', '0.2.9')).toBe(true)
    expect(satisfiesMinimum('~0.2.3', '0.3.0')).toBe(false)
    expect(satisfiesMinimum('~0.2.3', '0.2.2')).toBe(false)
  })

  it('treats an empty floor as unrestricted', () => {
    expect(satisfiesMinimum('', '0.2.3')).toBe(true)
    expect(satisfiesMinimum('   ', '0.2.3')).toBe(true)
  })
})

describe('verifyDigest', () => {
  it('accepts only the exact payload', () => {
    expect(verifyDigest(PAYLOAD, PAYLOAD_SHA)).toBe(true)
    expect(verifyDigest(PAYLOAD, ` ${PAYLOAD_SHA.toUpperCase()} `)).toBe(true)
    expect(verifyDigest(new Uint8Array([1, 2, 3, 4, 6]), PAYLOAD_SHA)).toBe(false)
    expect(verifyDigest(PAYLOAD, '')).toBe(false)
  })
})

describe('reconcileManifest barriers', () => {
  it('installs a package this account does not manage yet', () => {
    const decisions = reconcileManifest([manifestItem()], [], [], '0.2.3')
    expect(decisions.map(decision => decision.action)).toEqual(['install'])
  })

  it('upgrades a managed package to the manifest version', () => {
    const decisions = reconcileManifest(
      [manifestItem({ version: '0.1.1' })],
      [record()],
      [{ packageName: '@acme/demo', version: '0.1.0' }],
      '0.2.3',
    )
    expect(decisions.map(decision => decision.action)).toEqual(['install'])
  })

  it('keeps a managed package only while it is really installed at that version', () => {
    // The ledger alone is not evidence: a package the user removed through the
    // manager must be reinstalled, so an empty install tree yields `install`.
    expect(reconcileManifest([manifestItem()], [record()], [], '0.2.3').map(d => d.action)).toEqual(['install'])
    expect(reconcileManifest(
      [manifestItem()],
      [record()],
      [{ packageName: '@acme/demo', version: '0.1.0' }],
      '0.2.3',
    ).map(d => d.action)).toEqual(['keep'])
  })

  it('never installs an optional capability that is not already managed', () => {
    const optional = manifestItem({ installMode: 'optional' })
    expect(reconcileManifest([optional], [], [], '0.2.3').map(d => d.action)).toEqual(['keep'])
    // A managed optional entry stays managed and still upgrades.
    expect(reconcileManifest(
      [manifestItem({ installMode: 'optional', version: '0.2.0' })],
      [record()],
      [{ packageName: '@acme/demo', version: '0.1.0' }],
      '0.2.3',
    ).map(d => d.action)).toEqual(['install'])
  })

  it('retries a managed record whose last attempt failed', () => {
    const decisions = reconcileManifest([manifestItem()], [record({ state: 'failed' })], [], '0.2.3')
    expect(decisions.map(decision => decision.action)).toEqual(['install'])
  })

  it('removes only packages in the managed ledger, never a user-installed one', () => {
    const installed: InstalledPluginView[] = [
      { packageName: '@acme/demo', version: '0.1.0' },
      { packageName: 'user-choice', version: '3.0.0' },
    ]
    const decisions = reconcileManifest([], [record()], installed, '0.2.3')
    expect(decisions).toEqual([
      {
        item: expect.objectContaining({ packageName: '@acme/demo', version: '0.1.0' }),
        action: 'remove',
      },
    ])
  })

  it('yields exactly one remove for a managed package a manifest no longer lists', () => {
    const decisions = reconcileManifest(
      [manifestItem({ packageName: '@acme/other' })],
      [record(), record({ packageName: '@acme/other', sha256: 'a'.repeat(64) })],
      [],
      '0.2.3',
    )
    const removals = decisions.filter(decision => decision.action === 'remove')
    expect(removals).toHaveLength(1)
    expect(removals[0]!.item.packageName).toBe('@acme/demo')
  })

  it('keeps a user-installed package at the same version instead of adopting it', () => {
    const decisions = reconcileManifest(
      [manifestItem({ packageName: 'user-choice' })],
      [],
      [{ packageName: 'user-choice', version: '0.1.0' }],
      '0.2.3',
    )
    expect(decisions.map(decision => decision.action)).toEqual(['keep'])
  })

  it('skips an entry whose compatibility floor the host does not meet', () => {
    const manifest = [manifestItem({ minDshVersion: '^9.0.0' })]
    expect(reconcileManifest(manifest, [], [], '0.2.3')).toEqual([])
    // Ownership survives the skip, so a later revocation can still remove it.
    expect(reconcileManifest(manifest, [record()], [], '0.2.3')).toEqual([])
  })
})

/** Scripted gateway the bench answers its manifest reads with. */
interface Gateway {
  /** Authorization header of every manifest request, in arrival order. */
  readonly manifests: string[]
  readonly installs: string[]
  readonly removals: string[]
  /** Answer every employee with these items, until replaced. */
  respond(items: readonly PluginManifestItem[]): void
  /** Answer one employee with these items. */
  respondFor(id: string, items: readonly PluginManifestItem[]): void
  /** Answer every manifest read with this status. */
  fail(status: number): void
  /** Hold this employee's manifest read until the returned release runs. */
  hold(id: string): () => void
}

async function bench(existing?: Map<string, Map<string, unknown>>): Promise<{
  account: { signIn: (id: string) => void; signOut: () => void }
  gateway: Gateway
  service: PluginSyncService
  snapshot: () => Promise<PluginSyncSnapshot>
  settled: (check: () => boolean | Promise<boolean>) => Promise<void>
  /** Installed bundles the manager reports, keyed by package name. */
  installed: Map<string, string>
  /** Make one removal fail on the next call. */
  failRemoval: (packageName: string) => void
  /** The durable rows this run reads and writes. */
  storage: Map<string, Map<string, unknown>>
  /** Tear the context down, as a process exit would. */
  close: () => Promise<void>
}> {
  const manifests: string[] = []
  const installs: string[] = []
  const removals: string[] = []
  const perEmployee = new Map<string, readonly PluginManifestItem[]>()
  const held = new Map<string, { readonly promise: Promise<void>; readonly release: () => void }>()
  let hold = new Set<string>()
  let failure: number | undefined
  let offered: readonly PluginManifestItem[] = []
  const gateway: Gateway = {
    manifests,
    installs,
    removals,
    respond: (items) => { offered = items },
    respondFor: (id, items) => { perEmployee.set(id, items) },
    fail: (status) => { failure = status },
    hold: (id) => {
      const { promise, resolve } = Promise.withResolvers<undefined>()
      const gate = { promise, release: () => { resolve(undefined) } }
      held.set(id, gate)
      hold = new Set([...hold, id])
      return () => {
        hold = new Set([...hold].filter(entry => entry !== id))
        resolve()
      }
    },
  }
  const employeeOf = (authorization: string): string => authorization.replace(/^Bearer /u, '')

  const fetchStub = vi.fn(async (input: URL | string, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.href
    const headers = (init?.headers ?? {}) as Record<string, string>
    if (url.endsWith('/api/plugins/manifest')) {
      const employee = employeeOf(headers.authorization ?? '')
      manifests.push(headers.authorization ?? '')
      const gate = held.get(employee)
      if (gate !== undefined && hold.has(employee)) await gate.promise
      if (failure !== undefined) return new Response('gateway unavailable', { status: failure })
      const items = perEmployee.get(employee) ?? offered
      return manifestResponse(items, `principal-${employee}`, employee)
    }
    if (url.endsWith('/plugins/demo.tgz')) return new Response(PAYLOAD, { status: 200 })
    return new Response('null', { status: 404 })
  })
  const ambientFetch = globalThis.fetch
  globalThis.fetch = fetchStub as typeof fetch
  cleanups.push(() => {
    globalThis.fetch = ambientFetch
    return Promise.resolve()
  })

  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  // A real in-memory domain, so the ledger and queue a run writes are what the
  // next run reads — which is what the restart and switch barriers exercise.
  const domains = existing ?? new Map<string, Map<string, unknown>>()
  const tableFor = (name: string) => ({
    get: async (key: string) => domains.get(name)?.get(key),
    put: async (key: string, value: unknown) => { domains.set(name, (domains.get(name) ?? new Map()).set(key, value)) },
    keys: () => (domains.get(name) ?? new Map()).keys(),
  })
  ctx.provide('storageDomain', {
    open: async () => ({ table: (name: string) => tableFor(name), close: async () => {} }),
  } as never)

  let state: BuddyAccountState = { status: 'signed_out', reason: 'initial' }
  const listeners = new Set<() => void>()
  class Account extends Service {
    constructor(context: Context) { super(context, 'buddyAccount') }
    async *watch(signal: AbortSignal): AsyncIterable<BuddyAccountState> {
      let wake = (): void => {}
      const listener = (): void => { wake() }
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
    originOf(): string { return 'https://gateway.test' }
    resolveRequestCredential(): { headers: Record<string, string> } | undefined {
      if (state.status !== 'signed_in') return undefined
      return { headers: { authorization: `Bearer ${state.user.id}` } }
    }
  }
  await ctx.plugin(Account)
  ctx.provide('sessions', { flush: () => Promise.resolve(true) } as never)
  ctx.provide('sessionPersistence', { stat: () => Promise.resolve(undefined) } as never)
  const installed = new Map<string, string>()
  const failingRemovals = new Set<string>()
  ctx.provide('pluginManager', {
    listBundles: () => Promise.resolve([...installed].map(([name, version]) => ({
      name, version, enabled: true, installed: true, official: false, availability: 'profile', removable: true,
    }))),
    installBundle: (spec: string, options?: { expected?: { name: string; version: string } }) => {
      installs.push(spec)
      if (options?.expected !== undefined) installed.set(options.expected.name, options.expected.version)
      return Promise.resolve({ changed: true, application: 'applied', stage: 'install', target: spec })
    },
    removeBundle: (name: string) => {
      removals.push(name)
      if (failingRemovals.delete(name)) return Promise.reject(new Error('remove failed'))
      installed.delete(name)
      return Promise.resolve({ changed: true, application: 'applied', stage: 'remove', target: name })
    },
  } as never)
  await ctx.plugin(PluginSyncService)
  const service = ctx.get('pluginSync') as PluginSyncService

  return {
    account: {
      signIn: (id) => {
        state = { status: 'signed_in', user: { id, username: id, displayName: id } }
        for (const listener of listeners) listener()
      },
      signOut: () => {
        state = { status: 'signed_out', reason: 'manual_logout' }
        for (const listener of listeners) listener()
      },
    },
    gateway,
    service,
    installed,
    storage: domains,
    close: async () => { await ctx.fiber.dispose() },
    failRemoval: (packageName) => { failingRemovals.add(packageName) },
    snapshot: () => service.getSnapshot(),
    settled: async (check) => {
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5))
        if (await check()) return
      }
      throw new Error('condition did not settle')
    },
  }
}

describe('PluginSyncService barriers', () => {
  it('never adopts a user-installed package into the managed ledger', async () => {
    const b = await bench()
    b.installed.set('user-choice', '0.1.0')
    b.gateway.respond([manifestItem({ packageName: 'user-choice' })])
    b.account.signIn('employee-a')
    await b.settled(async () => (await b.snapshot()).lastSyncAt !== null)
    expect((await b.snapshot()).managedPlugins).toEqual([])
    expect(b.gateway.installs).toEqual([])
    // The user's own package survives the revocation that follows.
    b.gateway.respond([])
    await b.service.refresh()
    expect(b.gateway.removals).toEqual([])
    expect(b.installed.get('user-choice')).toBe('0.1.0')
  })

  it('removes a managed package the manifest no longer lists, once', async () => {
    const b = await bench()
    b.gateway.respond([manifestItem()])
    b.account.signIn('employee-a')
    await b.settled(async () => (await b.snapshot()).lastSyncAt !== null)
    b.gateway.respond([])
    await b.service.refresh()
    expect(b.gateway.removals).toEqual(['@acme/demo'])
    expect(await b.snapshot()).toMatchObject({ managedPlugins: [], syncState: 'ok' })
    await b.service.refresh()
    expect(b.gateway.removals).toEqual(['@acme/demo'])
  })

  it('retains a managed record whose removal failed, and retries it', async () => {
    const b = await bench()
    b.gateway.respond([manifestItem()])
    b.account.signIn('employee-a')
    await b.settled(async () => (await b.snapshot()).lastSyncAt !== null)
    b.gateway.respond([])
    b.failRemoval('@acme/demo')
    await b.service.refresh()
    const failed = await b.snapshot()
    expect(failed.syncState).toBe('degraded')
    expect(failed.managedPlugins.map(entry => entry.packageName)).toEqual(['@acme/demo'])
    expect(b.installed.get('@acme/demo')).toBe('0.1.0')
    await b.service.refresh()
    expect(b.gateway.removals).toEqual(['@acme/demo', '@acme/demo'])
    expect(await b.snapshot()).toMatchObject({ managedPlugins: [], syncState: 'ok' })
  })

  it('records a checksum mismatch as failed and never installs it', async () => {
    const b = await bench()
    b.gateway.respond([manifestItem({ sha256: 'b'.repeat(64) })])
    b.account.signIn('employee-a')
    await b.settled(async () => (await b.snapshot()).lastSyncAt !== null)
    const snapshot = await b.snapshot()
    // A failed attempt never becomes ownership: recording it would let a later
    // revocation uninstall a user's own package under the same name.
    expect(snapshot.managedPlugins).toEqual([])
    expect(b.gateway.installs).toEqual([])
  })

  it('keeps the ledger and removes nothing when the manifest read fails', async () => {
    const b = await bench()
    b.gateway.respond([manifestItem()])
    b.account.signIn('employee-a')
    await b.settled(async () => (await b.snapshot()).lastSyncAt !== null)
    b.gateway.fail(503)
    await b.service.refresh()
    const snapshot = await b.snapshot()
    expect(snapshot.syncState).toBe('degraded')
    expect(snapshot.lastSyncError).toBe('HTTP_503')
    expect(snapshot.managedPlugins.map(entry => entry.packageName)).toEqual(['@acme/demo'])
    expect(b.gateway.removals).toEqual([])
  })

  it('drops the previous employee’s manifest when it lands after a switch', async () => {
    const b = await bench()
    b.gateway.respondFor('employee-a', [manifestItem()])
    const releaseA = b.gateway.hold('employee-a')
    b.account.signIn('employee-a')
    await b.settled(() => b.gateway.manifests.length === 1)
    b.account.signOut()
    b.account.signIn('employee-b')
    await b.settled(async () => {
      const snapshot = await b.snapshot()
      return snapshot.principalKey === 'principal-employee-b' && snapshot.lastSyncAt !== null
    })
    const before = await b.snapshot()
    expect(before.managedPlugins).toEqual([])
    // A's manifest now arrives for an epoch this service no longer owns.
    releaseA()
    await b.settled(() => b.gateway.manifests.length === 2)
    const after = await b.snapshot()
    expect(after.principalKey).toBe('principal-employee-b')
    expect(after.managedPlugins).toEqual([])
    expect(b.gateway.installs).toEqual([])
    expect(b.gateway.removals).toEqual([])
  })
})

describe('plugin-sync durable ownership', () => {
  it('removes a package it managed in an earlier run after a restart', async () => {
    // Run one: employee A is granted a plugin, and the ledger is persisted.
    const storage = new Map<string, Map<string, unknown>>()
    const first = await bench(storage)
    first.gateway.respond([manifestItem()])
    first.account.signIn('employee-a')
    await first.settled(async () => (await first.snapshot()).lastSyncAt !== null)
    expect(first.installed.get('@acme/demo')).toBe('0.1.0')
    const key = [...storage.get('managed')!.keys()][0]
    expect(key).toBeDefined()
    await first.close()

    // Run two: a fresh process, the same storage, and A's role now revoked.
    const second = await bench(storage)
    second.installed.set('@acme/demo', '0.1.0')
    second.gateway.respond([])
    second.account.signIn('employee-a')
    await second.settled(async () => (await second.snapshot()).lastSyncAt !== null)
    // The restored ledger is what tells this run that @acme/demo is A's to remove.
    expect(second.gateway.removals).toEqual(['@acme/demo'])
    expect(second.installed.has('@acme/demo')).toBe(false)
    await second.close()
  })

  it('removes the previous owner\'s plugins on switch and keeps a user-installed one', async () => {
    const storage = new Map<string, Map<string, unknown>>()
    const first = await bench(storage)
    first.gateway.respond([manifestItem()])
    first.account.signIn('employee-a')
    await first.settled(async () => (await first.snapshot()).lastSyncAt !== null)
    expect(first.installed.get('@acme/demo')).toBe('0.1.0')
    await first.close()

    // A restart keeps A's package installed, plus a bundle the user added by
    // hand — which this plugin must never adopt or remove.
    const second = await bench(storage)
    second.installed.set('@acme/demo', '0.1.0')
    second.installed.set('user-choice', '2.0.0')
    second.gateway.respond([])
    // B signs in on the same machine: A's plugin belongs to A and must leave.
    second.account.signIn('employee-b')
    await second.settled(async () => (await second.snapshot()).lastSyncAt !== null)
    await second.settled(async () => !second.installed.has('@acme/demo'))

    expect(second.gateway.removals).toEqual(['@acme/demo'])
    expect(second.installed.has('@acme/demo')).toBe(false)
    expect(second.installed.get('user-choice')).toBe('2.0.0', 'a user-installed bundle is never touched')
    expect((await second.snapshot()).managedPlugins).toEqual([])
    await second.close()
  })
})
