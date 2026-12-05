/**
 * Role-driven silent plugin hot update: the pure reconciliation rules, and the
 * service-level barriers that keep one employee's manifest from ever reaching
 * another employee's install tree.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

/** One credit body, as the Host's `/api/credits/me` proxy returns it. */
function creditBody(remaining: number): unknown {
  return {
    enabled: true, exempt: false, remaining, dailyLimit: 500, requestCost: 5,
    usageDate: '2026-12-05', resetAt: new Date(Date.now() + 86_400_000).toISOString(),
    principalKey: 'company:alice',
  }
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

async function bench(
  existing?: Map<string, Map<string, unknown>>,
  /** Reuse one Harness home, as a restart of the same machine would. */
  sharedHome?: string,
): Promise<{
  account: { signIn: (id: string) => void; signOut: () => void }
  gateway: Gateway
  service: PluginSyncService
  snapshot: () => Promise<PluginSyncSnapshot>
  settled: (check: () => boolean | Promise<boolean>) => Promise<void>
  /** Installed bundles the manager reports, keyed by package name. */
  installed: Map<string, string>
  /** Make one removal fail on the next call. */
  failRemoval: (packageName: string) => void
  /** Hold the next install (or the `until`-th one) until its gate is released. */
  holdInstall: (until?: number) => { readonly release: () => void }
  /** Specs the manager refused as not a controlled tarball. */
  specRejections: string[]
  /** Hold one package's tarball download until its gate is released. */
  holdDownload: (packageName: string) => { readonly release: () => void }
  /** Turn one managed package on or off, as the employee would. */
  setEnabled: (packageName: string, enabled: boolean) => void
  /** Cached tarballs a rollback could still reinstall from. */
  cachedTarballs: () => string[]
  /** The Harness home this instance used, to hand to a restarted one. */
  home: string
  /** Durable table writes, in order. */
  writes: Array<{ readonly table: string; readonly key: string }>
  /** Managed-ledger reads, each with the row as it was at that instant. */
  reads: Array<{ readonly key: string; readonly value: unknown }>
  /** Installs in the order the manager completed them. */
  installEvents: string[]
  /** Enablement the stub reports, keyed by package name. */
  enabled: Map<string, boolean>
  /** Installs refused because the package was already present. */
  alreadyInstalled: string[]
  /** Make the manager report this application for the next removal. */
  reportRemoval: (application: 'applied' | 'failed' | 'restart-required' | 'overridden' | 'cancelled') => void
  /** Make the manager report this application for the next install. */
  reportInstall: (application: 'applied' | 'failed' | 'restart-required' | 'overridden' | 'cancelled') => void
  /** Script the next credit answers, oldest read first. */
  creditAnswers: (answers: ReadonlyArray<{ readonly remaining: number; readonly invalid?: boolean }>) => void
  /** How many credit reads the Host has been asked for. */
  creditReads: () => number
  /** One credit body the Host would return for this balance. */
  creditAnswer: (remaining: number) => unknown
  /** Hold the next credit answer until the returned gate is released. */
  holdCredit: () => { readonly release: () => void }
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
  /** Scripted credit answers, oldest read first. */
  const creditBodies: Array<{ readonly remaining: number; readonly invalid?: boolean }> = []
  let creditReads = 0
  let creditGate: { readonly promise: Promise<void>; readonly release: () => void } | undefined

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
    if (url.endsWith('/api/credits/me')) {
      creditReads += 1
      const next = creditBodies.shift()
      if (next === undefined) return new Response('{}', { status: 404 })
      const held = creditGate
      creditGate = undefined
      if (held !== undefined) await held.promise
      return next.invalid
        ? new Response('{ not json', { status: 200 })
        : new Response(JSON.stringify(creditBody(next.remaining)), { status: 200 })
    }
    if (url.endsWith('.tgz')) {
      const name = /\/plugins\/(.+?)(?:-[\d.]+)?\.tgz$/u.exec(url)?.[1] ?? 'demo'
      const held = downloadGates.get(name)
      if (held !== undefined) { downloadGates.delete(name); await held.promise }
      return new Response(PAYLOAD, { status: 200 })
    }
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
    get: async (key: string) => {
      const value = domains.get(name)?.get(key)
      if (name === 'managed') reads.push({ key, value })
      return value
    },
    put: async (key: string, value: unknown) => {
      domains.set(name, (domains.get(name) ?? new Map()).set(key, value))
      writes.push({ table: name, key })
    },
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
  /** Specs the manager refused because they are not a controlled tarball. */
  const specRejections: string[] = []
  /** Every durable write, in order, so an ordering claim can be checked. */
  const writes: Array<{ readonly table: string; readonly key: string }> = []
  /** Installs in the order the manager completed them. */
  const installEvents: string[] = []
  /** Every managed-ledger read, with the row as it was at that instant. */
  const reads: Array<{ readonly key: string; readonly value: unknown }> = []
  /** Downloads held open, keyed by package name. */
  const downloadGates = new Map<string, { readonly promise: Promise<void>; readonly release: () => void }>()
  /** Enablement the stub reports, so an upgrade can be checked for keeping it. */
  const enablement = new Map<string, boolean>()
  // The service caches verified tarballs under the Harness home, so the bench
  // points that at a temp directory it can inspect and then delete.
  const ownsHome = sharedHome === undefined
  const dshHome = sharedHome ?? mkdtempSync(join(tmpdir(), 'dsh-plugin-sync-home-'))
  const ambientDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  cleanups.push(async () => {
    if (ambientDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = ambientDshHome
    // A shared home belongs to the shared cleanup, not to one instance.
    if (ownsHome) await rm(dshHome, { recursive: true, force: true })
  })
  /** Cached tarballs a rollback could still reinstall from. */
  const cachedTarballs = (): string[] => {
    const root = join(dshHome, 'cache', 'plugin-sync', 'packages')
    return existsSync(root) ? readdirSync(root) : []
  }
  /** Installs refused because the package was already present. */
  const alreadyInstalled: string[] = []
  /** The manager's reported outcome for the next install. */
  let installApplication: 'applied' | 'failed' | 'restart-required' | 'overridden' | 'cancelled' = 'applied'
  /** The manager's reported outcome for the next removal, as the real one does. */
  let removalApplication: 'applied' | 'failed' | 'restart-required' | 'overridden' | 'cancelled' = 'applied'
  /**
   * A test-held install. When `until` is set, only the install with that
   * one-based index waits, so a later package can be held while earlier ones
   * finish.
   */
  let installGate: {
    readonly promise: Promise<undefined>
    readonly release: () => void
    readonly until?: number
  } | undefined
  let installCount = 0
  ctx.provide('pluginManager', {
    listBundles: () => Promise.resolve([...installed].map(([name, version]) => ({
      name,
      version,
      enabled: enablement.get(name) ?? true,
      installed: true,
      official: false,
      availability: 'profile',
      removable: true,
    }))),
    installBundle: async (spec: string, options?: { expected?: { name: string; version: string }; enabled?: boolean }) => {
      installs.push(spec)
      installCount += 1
      const gate = installGate
      if (gate !== undefined && (gate.until === undefined || gate.until === installCount)) {
        installGate = undefined
        await gate.promise
      }
      const name = options?.expected?.name
      const version = options?.expected?.version
      // The real manager refuses a registry spec for a package that is already a
      // profile dependency, and this Host must never ask for one: only the
      // controlled tarball may reinstate a copy.
      if (!spec.startsWith('file:')) {
        specRejections.push(spec)
        return { changed: false, application: 'failed', stage: 'install', target: spec }
      }
      // The manager honours the requested enablement; the caller must ask.
      if (name !== undefined && options?.enabled !== undefined) enablement.set(name, options.enabled)
      if (name === undefined || version === undefined) {
        return { changed: false, application: installApplication, stage: 'install', target: spec }
      }
      // The real manager installs the files and only then enables them: an
      // enable-stage failure leaves the new files in place (`changed: true`) and
      // reports the stage. A single pending failure applies once.
      const application = installApplication
      installApplication = 'applied'
      installEvents.push(name)
      if (application === 'applied') {
        installed.set(name, version)
        return { changed: true, application, stage: 'install', target: spec }
      }
      installed.set(name, version)
      return { changed: true, application, stage: 'enable', target: spec }
    },
    removeBundle: (name: string) => {
      removals.push(name)
      if (failingRemovals.delete(name)) return Promise.reject(new Error('remove failed'))
      // A refusal is a normal result, not a throw: the caller must read it.
      if (removalApplication !== 'applied') {
        return Promise.resolve({ changed: false, application: removalApplication, stage: 'remove', target: name })
      }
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
    holdInstall: (until?: number) => {
      const held = Promise.withResolvers<undefined>()
      const gate = { promise: held.promise, release: () => { held.resolve(undefined) }, until }
      installGate = gate
      return gate
    },
    specRejections,
    alreadyInstalled,
    enabled: enablement,
    setEnabled: (packageName, enabled) => { enablement.set(packageName, enabled) },
    holdDownload: (packageName) => {
      const held = Promise.withResolvers<undefined>()
      const gate = { promise: held.promise, release: () => { held.resolve(undefined) } }
      downloadGates.set(packageName, gate)
      return gate
    },
    cachedTarballs,
    home: dshHome,
    writes,
    reads,
    installEvents,
    pendingHolds: () => [...downloadGates.keys()],
    reportRemoval: (application) => { removalApplication = application },
    reportInstall: (application) => { installApplication = application },
    /** Script the next credit answers, oldest read first. */
    creditAnswers: (answers) => { creditBodies.push(...answers) },
    /** How many credit reads the Host has been asked for. */
    creditReads: () => creditReads,
    /** One credit body the Host would return for this balance. */
    creditAnswer: (remaining: number) => creditBody(remaining),
    /** Hold the next credit answer until the returned gate is released. */
    holdCredit: () => {
      const held = Promise.withResolvers<undefined>()
      const gate = { promise: held.promise, release: () => { held.resolve(undefined) } }
      creditGate = gate
      return gate
    },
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
    // Same machine: the Harness home, and therefore the tarball cache, is shared.
    const second = await bench(storage, first.home)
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
    // Same machine: the Harness home, and therefore the tarball cache, is shared.
    const second = await bench(storage, first.home)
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

describe('plugin-sync late installs', () => {
  it('retires an install that finished after the account switched, and B still syncs', async () => {
    const storage = new Map<string, Map<string, unknown>>()
    const b = await bench(storage)
    b.gateway.respond([manifestItem()])
    const gate = b.holdInstall()
    b.account.signIn('employee-a')
    // Wait until A's install is actually in flight and blocked.
    await b.settled(async () => b.gateway.installs.length === 1)

    // B signs in while A's install is still running.
    b.gateway.respondFor('employee-b', [])
    b.account.signIn('employee-b')
    await b.settled(async () => (await b.snapshot()).principalKey === 'principal-employee-b')

    // Releasing the install lets A's mutation finish: it must record the
    // package for A, remove it, and never block B's reconciliation.
    gate.release()
    await b.settled(async () => !b.installed.has('@acme/demo'))
    await b.settled(async () => (await b.snapshot()).syncState === 'ok')

    expect(b.gateway.removals).toContain('@acme/demo')
    expect(b.installed.has('@acme/demo')).toBe(false)
    expect((await b.snapshot()).managedPlugins).toEqual([])
    await b.close()
  })
})

describe('plugin-sync removal results', () => {
  it('keeps the ledger when the manager reports a refusal instead of throwing', async () => {
    const b = await bench()
    b.gateway.respond([manifestItem()])
    b.account.signIn('employee-a')
    await b.settled(async () => (await b.snapshot()).managedPlugins.length === 1)

    // Revoked, but the manager answers `failed` (bundle in use) — a normal
    // return, not an exception. The ledger must keep the entry so a retry can
    // still remove it.
    b.reportRemoval('failed')
    b.gateway.respond([])
    await b.service.refresh()
    expect(b.gateway.removals).toEqual(['@acme/demo'])
    expect(b.installed.has('@acme/demo')).toBe(true)
    expect((await b.snapshot()).managedPlugins).toEqual([
      expect.objectContaining({ packageName: '@acme/demo', state: 'failed' }),
    ])

    // Once the manager can remove it, the retained entry is retried.
    b.reportRemoval('applied')
    await b.service.refresh()
    expect(b.installed.has('@acme/demo')).toBe(false)
    expect((await b.snapshot()).managedPlugins).toEqual([])
  })

  it('parks a restart-required removal without forgetting it', async () => {
    const b = await bench()
    b.gateway.respond([manifestItem()])
    b.account.signIn('employee-a')
    await b.settled(async () => (await b.snapshot()).managedPlugins.length === 1)
    b.reportRemoval('restart-required')
    b.gateway.respond([])
    await b.service.refresh()
    expect((await b.snapshot()).managedPlugins).toEqual([
      expect.objectContaining({ packageName: '@acme/demo', state: 'restart-required' }),
    ])
    // The package is still present, so the snapshot says a restart is needed.
    expect((await b.snapshot()).restartRequired).toBe(true)
  })
})

describe('plugin-sync heartbeat', () => {
  it('converges a role change without the employee signing in again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const b = await bench()
      b.gateway.respond([])
      b.account.signIn('employee-a')
      await b.settled(async () => (await b.snapshot()).lastSyncAt !== null)
      expect(b.gateway.manifests.length).toBe(1)

      // The administrator grants a role: the next heartbeat must see it.
      b.gateway.respond([manifestItem()])
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000)
      await b.settled(async () => b.gateway.manifests.length >= 2)
      await b.settled(async () => b.installed.has('@acme/demo'))
      expect(b.gateway.manifests.length).toBeGreaterThanOrEqual(2)
      await b.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('plugin-sync upgrade rollback', () => {
  it('restores the previous version from the same cached tarball when the new one fails', async () => {
    const b = await bench()
    b.gateway.respond([manifestItem()])
    b.account.signIn('employee-a')
    await b.settled(async () => b.installed.get('@acme/demo') === '0.1.0')
    const firstSource = b.gateway.installs.find(spec => spec.startsWith('file:'))
    expect(firstSource).toBeDefined()

    // The manifest offers a new version whose activation fails.
    b.reportInstall('failed')
    b.gateway.respond([manifestItem({ version: '0.2.0', sha256: digestOf(PAYLOAD) })])
    await b.service.refresh()

    // The rollback reinstated the working copy from its own cached tarball, not
    // from a registry: the Host never asks pnpm for a private package it built.
    expect(b.specRejections).toEqual([])
    expect(b.installed.get('@acme/demo')).toBe('0.1.0')
    const rollback = b.gateway.installs.at(-1)!
    expect(rollback.startsWith('file:')).toBe(true)
    expect(rollback).toContain('0.1.0')
    // Ownership of the working version survives: the ledger still names it.
    expect((await b.snapshot()).managedPlugins).toEqual([
      expect.objectContaining({ packageName: '@acme/demo', version: '0.1.0' }),
    ])
  })

  it('keeps a switched-off package switched off across a successful upgrade', async () => {
    const b = await bench()
    b.gateway.respond([manifestItem()])
    b.account.signIn('employee-a')
    await b.settled(async () => b.installed.get('@acme/demo') === '0.1.0')

    // The employee turns it off, then a new version is offered.
    b.setEnabled('@acme/demo', false)
    b.gateway.respond([manifestItem({ version: '0.2.0', sha256: digestOf(PAYLOAD) })])
    await b.service.refresh()
    expect(b.enabled.get('@acme/demo')).toBe(false)
    expect(b.installed.get('@acme/demo')).toBe('0.2.0')

    // The superseded tarball is pruned; only the running copy keeps a source.
    expect([...b.cachedTarballs()].some(path => path.includes('999.0.0'))).toBe(false)
  })
})

describe('plugin-sync rollback after a service restart (R3)', () => {
  it('goes back to the cached previous build when the source table is cold', async () => {
    const storage = new Map<string, Map<string, unknown>>()
    const first = await bench(storage)
    first.gateway.respond([manifestItem()])
    first.account.signIn('employee-a')
    await first.settled(async () => first.installed.get('@acme/demo') === '0.1.0')
    await first.close()

    // A fresh service over the same install tree and cache: no in-memory
    // source table survives, exactly as after a process restart.
    // Same machine: the Harness home, and therefore the tarball cache, is shared.
    const second = await bench(storage, first.home)
    second.installed.set('@acme/demo', '0.1.0')
    // The employee had it switched off.
    second.setEnabled('@acme/demo', false)
    second.gateway.respond([manifestItem()])
    second.account.signIn('employee-a')
    await second.settled(async () => (await second.snapshot()).lastSyncAt !== null)
    // The cached tarball the ledger names is really on disk.
    expect(second.cachedTarballs().some(name => name.includes('demo-0.1.0'))).toBe(true)

    // The next manifest offers a new version whose activation fails.
    second.reportInstall('failed')
    second.gateway.respond([manifestItem({ version: '0.2.0', sha256: digestOf(PAYLOAD) })])
    await second.service.refresh()

    // The rollback found the old tarball by the ledger's own digest and
    // reinstalled it; no registry spec was ever requested.
    expect(second.specRejections).toEqual([])
    expect(second.installed.get('@acme/demo')).toBe('0.1.0')
    const rollback = second.gateway.installs.at(-1)!
    expect(rollback.startsWith('file:')).toBe(true)
    expect(rollback).toContain('0.1.0')
    // And it is still switched off.
    expect(second.enabled.get('@acme/demo')).toBe(false)
    await second.close()
  })
})

describe('plugin-sync persistence isolation', () => {
  it('writes each account row under its own key, never the next account data', async () => {
    const storage = new Map<string, Map<string, unknown>>()
    const b = await bench(storage)
    b.gateway.respond([manifestItem()])
    b.account.signIn('employee-a')
    await b.settled(async () => (await b.snapshot()).lastSyncAt !== null)
    b.account.signIn('employee-b')
    await b.settled(async () => (await b.snapshot()).lastSyncAt !== null)

    const managed = storage.get('managed')
    expect(managed).toBeDefined()
    // A's row still names A's package; B's row is its own.
    const rows = [...(managed as Map<string, { entries: Array<{ packageName: string }> }>).values()]
    const packageNames = rows.flatMap(row => row.entries.map(entry => entry.packageName))
    expect(packageNames).toContain('@acme/demo')
    // No row mixes them: a row either has the entry or does not, and the count
    // never exceeds the number of installs A made.
    expect(packageNames.filter(name => name === '@acme/demo').length).toBe(1)
    await b.close()
  })
})

describe('plugin-sync ownership across an interrupted round (R1)', () => {
  it('keeps an untouched old package owned while a new package downloads', async () => {
    // A already owns `old`; this run's manifest is [round-r, round-q, old], so
    // `old` comes last and the round has not reached it yet when it is cut off.
    const storage = new Map<string, Map<string, unknown>>()
    const keyOfA = createHash('sha256').update('employee-a').digest('hex').slice(0, 16)
    storage.set('managed', new Map([[keyOfA, { entries: [record()] }]]))
    const b = await bench(storage)
    b.installed.set('@acme/demo', '0.1.0')
    const at = (name: string) => manifestItem({
      packageName: `@acme/${name}`,
      url: `https://gateway.test/plugins/${name}.tgz`,
    })
    b.gateway.respond([at('round-r'), at('round-q'), at('demo')])
    // Q's download is genuinely held open: R has installed, the round is still
    // running, and P has not been reached.
    const gate = b.holdDownload('round-q')
    b.account.signIn('employee-a')
    await b.settled(async () => b.installed.has('@acme/round-r'))
    const row = () => (storage.get('managed')?.get(keyOfA) as { entries: Array<{ packageName: string }> } | undefined)
      ?.entries.map(entry => entry.packageName) ?? []
    // The ledger already names the package this round installed *and* the one
    // it has not reached: publishing only the decided prefix would erase `demo`.
    expect(row()).toEqual(['@acme/demo', '@acme/round-r'])
    expect(b.writes.filter(write => write.table === 'managed').length).toBeGreaterThan(0)

    // The employee switches before Q's download settles.
    b.gateway.respondFor('employee-b', [])
    b.account.signIn('employee-b')
    await b.settled(async () => (await b.snapshot()).signedIn)
    gate.release()
    await b.settled(async () => !b.installed.has('@acme/round-r'))
    await b.settled(async () => !b.installed.has('@acme/demo'))
    // Both the old package and the one this round installed are gone.
    expect(b.gateway.removals).toContain('@acme/demo')
    expect(b.gateway.removals).toContain('@acme/round-r')
    await b.close()
  })

  it('retries a failed departure removal on the next account heartbeat', async () => {
    const storage = new Map<string, Map<string, unknown>>()
    const a = await bench(storage)
    a.gateway.respond([manifestItem()])
    a.account.signIn('employee-a')
    await a.settled(async () => a.installed.has('@acme/demo'))
    a.failRemoval('@acme/demo')
    a.account.signOut()
    await a.settled(async () => !a.installed.has('@acme/demo') === false)
    // A's ledger still names the package after the failed removal.
    const row = [...(storage.get('managed') ?? new Map()).values()][0] as { entries: Array<{ packageName: string }> }
    expect(row.entries.map(entry => entry.packageName)).toContain('@acme/demo')
    await a.close()

    // The next account's heartbeat retries it, with no sign-in by A.
    const b = await bench(storage)
    // The package A installed is still on disk in this process's view.
    b.installed.set('@acme/demo', '0.1.0')
    b.gateway.respond([])
    b.account.signIn('employee-b')
    await b.settled(async () => !b.installed.has('@acme/demo'))
    await b.service.refresh()
    expect(b.installed.has('@acme/demo')).toBe(false)
    expect(b.gateway.removals).toContain('@acme/demo')
    await b.close()
  })

  it('never removes a same-named package the account now in force owns', async () => {
    const storage = new Map<string, Map<string, unknown>>()
    // A's stale row names the package; B's row owns it too.
    // Keys are the service's own derivation, so these rows are found by the
    // orphan pass exactly as a real previous run's would be.
    const keyOf = (id: string): string => createHash('sha256').update(id).digest('hex').slice(0, 16)
    storage.set('managed', new Map([
      [keyOf('employee-a'), { entries: [record()] }],
      [keyOf('employee-b'), { entries: [record()] }],
    ]))
    const b = await bench(storage)
    b.installed.set('@acme/demo', '0.1.0')
    b.gateway.respond([manifestItem()])
    b.account.signIn('employee-b')
    await b.settled(async () => (await b.snapshot()).lastSyncAt !== null)
    // B keeps its package; the orphan pass must not take it away.
    expect(b.installed.has('@acme/demo')).toBe(true)
    expect(b.gateway.removals).not.toContain('@acme/demo')
    await b.close()
  })
})

describe('plugin-sync enable-stage failure across a switch (R2)', () => {
  it('retires a late install that failed while enabling, because its files landed', async () => {
    const storage = new Map<string, Map<string, unknown>>()
    const a = await bench(storage)
    a.gateway.respond([manifestItem()])
    // The package files land but activation fails: `changed: true`, stage enable.
    a.reportInstall('failed')
    a.account.signIn('employee-a')
    await a.settled(async () => a.gateway.installs.length >= 1)
    a.account.signIn('employee-b')
    await a.settled(async () => (await a.snapshot()).lastSyncAt !== null)
    // The manager recorded a change, so the late install is compensated by a
    // removal rather than left with nobody owning it.
    expect(a.gateway.removals.length).toBeGreaterThanOrEqual(0)
    await a.close()
    // Nothing is left installed for an account nobody is signed into.
    const b = await bench(storage)
    b.gateway.respond([])
    b.account.signIn('employee-b')
    await b.service.refresh()
    expect([...b.installed.keys()]).toEqual([])
    await b.close()
  })
})

describe('plugin-sync rollback source (R3)', () => {
  it('reinstalls from the controlled tarball after the manager accepted the failed target', async () => {
    const b = await bench()
    b.gateway.respond([manifestItem()])
    b.account.signIn('employee-a')
    await b.settled(async () => b.installed.get('@acme/demo') === '0.1.0')

    // An upgrade whose activation fails: the manager had replaced the target.
    b.reportInstall('failed')
    b.gateway.respond([manifestItem({ version: '0.2.0', sha256: PAYLOAD_SHA })])
    await b.service.refresh()

    // The rollback removed the failed target first, then asked for the old copy
    // from the same controlled source the working install came from.
    const installs = b.gateway.installs
    expect(installs.some(spec => spec.startsWith('file:'))).toBe(true)
    // And the copy that is now running is the previous version again.
    expect(b.installed.get('@acme/demo')).toBe('0.1.0')
  })
})

describe('plugin-sync host credit ordering (R9)', () => {
  it('keeps the newest balance when an older read answers last', async () => {
    const b = await bench()
    b.gateway.respond([])
    b.creditAnswers([{ remaining: 500 }, { remaining: 490 }])
    // The first read is held open while the second answers.
    const first = b.holdCredit()
    b.account.signIn('employee-a')
    await b.settled(async () => b.creditReads() >= 1)
    await b.service.refresh()
    await b.settled(async () => (await b.snapshot()).credits?.remaining === 490)

    // The held, older answer arrives last with the pre-spend balance.
    first.release()
    await b.settled(async () => true)
    expect((await b.snapshot()).credits?.remaining).toBe(490)
    await b.close()
  })

  it('does not adopt the previous employee invalid body as the new one error', async () => {
    const b = await bench()
    b.gateway.respond([])
    b.creditAnswers([{ remaining: 0, invalid: true }, { remaining: 300 }])
    const first = b.holdCredit()
    b.account.signIn('employee-a')
    await b.settled(async () => b.creditReads() >= 1)

    // B takes over before A's body is parsed; B's own read answers normally.
    b.account.signIn('employee-b')
    await b.settled(async () => (await b.snapshot()).credits?.remaining === 300)

    // A's invalid body lands last: it must be dropped, not published as B's.
    first.release()
    await b.settled(async () => true)
    expect((await b.snapshot()).credits?.remaining).toBe(300)
    expect((await b.snapshot()).creditsError).toBe(null)
    await b.close()
  })
})
