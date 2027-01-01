/** Upgrade recovery uses isolated profiles and the real package manager's public mutation API. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { create, extract } from 'tar'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import Hmr from '@deepseek-ai/dsh-hmr'
import { Coordinator } from '../src/coordinator.ts'
import { Transactions } from '../src/transactions.ts'
import type { Release } from '../src/gateway.ts'
import * as appBoot from '@deepseek-ai/dsh-app-boot'
import { boot, initProfile, loadProfileDirectory, readProfileManifest, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import PluginManager from '@deepseek-ai/dsh-plugin-manager'
import * as operations from '../../../boot/plugin-manager/src/operations.ts'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

interface LegacyPackage { name: string; kind?: 'loaded' | 'incompatible' | 'missing' | 'hidden'; source?: string }

async function fixture(packages: LegacyPackage[], live = false) {
  const home = await realpath(mkdtempSync(join(tmpdir(), 'plugin-sync-legacy-')))
  let owner: Context | undefined
  onTestFinished(async () => { await owner?.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const dir = join(home, 'profiles', 'desktop')
  const installAnchor = join(home, 'package.json')
  writeFileSync(installAnchor, '{"name":"installation","dependencies":{}}')
  const selected = ['core', ...packages.filter(item => item.kind !== 'hidden').map(item => item.name)]
  initProfile(dir, selected)
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const bundle = (name: string, kind: LegacyPackage['kind'] = 'loaded') => {
    if (kind === 'missing') return
    const path = join(dir, 'node_modules', name)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version: '0.2.3',
      ...(kind === 'incompatible' ? { engines: { dsh: '^0.2.3' } } : {}),
      ...(kind === 'hidden' ? {} : { dsh: { bundle: { patch: './cordis.patch.yml' } } }),
    }))
    writeFileSync(join(path, 'cordis.patch.yml'), JSON.stringify([{ insert: name === 'core'
      ? [{ id: 'manager', name: 'cordis:manager' }]
      : [{ id: name, name: './plugin.mjs' }] }]))
    writeFileSync(join(path, 'plugin.mjs'), 'export function apply(ctx) { ctx.get("legacyTrace").push("start"); ctx.effect(() => () => ctx.get("legacyTrace").push("stop")) }')
  }
  bundle('core')
  const sources = packages.map(item => ({ name: item.name, source: item.source ?? `file:${join(home, 'cache', 'plugin-sync', 'packages', `${item.name.replace('/', '_')}-0.2.3-old.tgz`)}` }))
  for (const item of packages) bundle(item.name, item.kind)
  const manifest = readProfileManifest('desktop', dir)
  manifest.dependencies = Object.fromEntries(sources.map(item => [item.name, item.source]))
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  const profile: ProfileContext = {
    name: 'desktop', dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor, cwd: home, home,
    startedBundles: loadProfileDirectory('desktop', dir, installAnchor).layers.map(layer => layer.packageName),
    overlayPaths: [], telemetryDisabledEnv: undefined,
  }
  const trace: string[] = []
  const ctx = await boot('desktop', join(dir, 'cordis.yml'), readProfilePatches('desktop', profile), (root) => {
    owner = root
    root.provide('profileContext', profile)
    root.provide('appReady', { onReady(listener) { listener(); return () => {} } })
    root.provide('legacyTrace', trace)
    root.loader.builtins.manager = PluginManager
  })
  if (live) {
    await ctx.plugin(Timer)
    await ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
    await ctx.hmr.runExclusive(async () => {})
  }
  const registry = vi.spyOn(operations, 'readProfileRegistry').mockResolvedValue('https://registry.invalid/')
  const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async (_context, args) => {
    const manifest = readProfileManifest('desktop', dir)
    for (const value of args.slice(1).filter(arg => !arg.startsWith('--'))) {
      if (args[0] === 'remove') {
        delete manifest.dependencies?.[value]
        rmSync(join(dir, 'node_modules', value), { recursive: true, force: true })
      } else {
        expect(args[0]).toBe('add')
        const staging = join(home, 'unpack')
        mkdirSync(staging, { recursive: true })
        await extract({ file: value.slice(5), cwd: staging, strip: 1 })
        const metadata = JSON.parse(readFileSync(join(staging, 'package.json'), 'utf8')) as { name: string }
        const target = join(dir, 'node_modules', metadata.name)
        rmSync(target, { recursive: true, force: true })
        mkdirSync(target, { recursive: true })
        await extract({ file: value.slice(5), cwd: target, strip: 1 })
        manifest.dependencies = { ...manifest.dependencies, [metadata.name]: value }
      }
    }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    return { exitCode: 0, output: '', truncated: false, logPath: join(dir, 'pnpm.log') }
  })
  onTestFinished(() => { registry.mockRestore(); pnpm.mockRestore() })
  return { ctx, home, dir, sources, trace, pnpm, manager: ctx.pluginManager }
}

describe('legacy profile cleanup', () => {
  it('removes loaded, incompatible, missing and hidden dependencies without requiring HMR', async () => {
    const { manager, dir, sources, trace } = await fixture([
      { name: '@shanqiao/loaded' }, { name: '@shanqiao/incompatible', kind: 'incompatible' },
      { name: '@shanqiao/missing', kind: 'missing' }, { name: '@shanqiao/hidden', kind: 'hidden' },
    ])
    const before = await manager.listBundles()
    expect(before.find(item => item.name === '@shanqiao/incompatible')?.error?.code).toBe('incompatible-version')
    expect(before.find(item => item.name === '@shanqiao/missing')?.error?.code).toBe('operation-error')
    expect(before.some(item => item.name === '@shanqiao/hidden')).toBe(false)
    expect(trace).toContain('start')
    const results = await manager.cleanupLegacyBundles(sources)
    expect(results).toHaveLength(sources.length)
    expect(results.every(result => result.application === 'applied')).toBe(true)
    expect(readProfileManifest('desktop', dir)).toMatchObject({ dependencies: {}, dsh: { profile: { bundles: ['core'] } } })
    expect((await manager.listBundles()).some(item => sources.some(source => source.name === item.name))).toBe(false)
    expect(trace).toContain('stop')
  })

  it('compares the saved source again and leaves unrelated profile entries intact', async () => {
    const { manager, dir, sources, pnpm } = await fixture([{ name: '@shanqiao/changed' }, { name: '@third-party/custom' }])
    const manifest = readProfileManifest('desktop', dir)
    manifest.dependencies!['@shanqiao/changed'] = 'file:/custom/developer-plugin.tgz'
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    const before = readFileSync(join(dir, 'package.json'), 'utf8')
    const result = await manager.cleanupLegacyBundles([sources[0]!])
    expect(result).toMatchObject([{ application: 'failed', error: { code: 'not-removable' } }])
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
    expect(pnpm).not.toHaveBeenCalled()
  })

  it('is a no-op on a second cleanup and preserves sessions and workspaces', async () => {
    const { ctx, home, dir, pnpm } = await fixture([{ name: '@shanqiao/obsolete' }])
    const transactions = new Transactions(ctx)
    const session = join(home, 'session.v4.jsonl')
    const workspace = join(home, 'workspace.json')
    writeFileSync(session, '{"type":"session/create","data":{"title":"Existing conversation"}}\n')
    writeFileSync(workspace, '{"cwd":"/existing/project"}\n')
    const untouched = [session, workspace].map(path => readFileSync(path, 'utf8'))
    await transactions.cleanupLegacy(() => {})
    expect(readProfileManifest('desktop', dir).dependencies).toEqual({})
    const after = readFileSync(join(dir, 'package.json'), 'utf8')
    pnpm.mockClear()
    await transactions.cleanupLegacy(() => {})
    expect(pnpm).not.toHaveBeenCalled()
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(after)
    expect([session, workspace].map(path => readFileSync(path, 'utf8'))).toEqual(untouched)
  })
})

it('keeps third-party and manually replaced sources despite a stale 0.2.3 ledger', async () => {
  const packages: LegacyPackage[] = [
    { name: '@third-party/custom' },
    { name: '@shanqiao/local', source: 'file:/developer/custom.tgz' },
    { name: '@shanqiao/npm', source: '^1.0.0' },
    { name: '@shanqiao/git', source: 'git+https://example.invalid/team/custom.git' },
  ]
  const { ctx, home, dir, pnpm } = await fixture(packages)
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'plugin_sync.json'), JSON.stringify({ managed: packages.map(item => item.name) }))
  const before = readFileSync(join(dir, 'package.json'), 'utf8')
  const transactions = new Transactions(ctx)
  await transactions.cleanupLegacy(() => {})
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
  expect(pnpm).not.toHaveBeenCalled()
  for (const { name } of packages) expect((await transactions.inspect(name, 'new-owner')).conflict).toBe(true)
})

it('preserves every 0.4 managed name and an unmanaged .plugin-sync source', async () => {
  const { ctx, dir } = await fixture([{ name: '@shanqiao/another-owner' }, { name: '@shanqiao/current-source' }])
  const item = { packageName: '@shanqiao/another-owner', version: '1.0.0', sha256: 'a'.repeat(64), byteSize: 1, hasClientUi: false }
  const syncDir = join(dir, '.plugin-sync')
  mkdirSync(syncDir, { recursive: true })
  writeFileSync(join(syncDir, 'managed.json'), JSON.stringify({ owned: [
    { owner: 'another-owner', item, generation: 1, restart: '', host: 'previous-host', previous: null },
  ], intent: null }))
  const manifest = readProfileManifest('desktop', dir)
  manifest.dependencies!['@shanqiao/current-source'] = `file:${join(syncDir, `${'b'.repeat(64)}.tgz`)}`
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  const before = readFileSync(join(dir, 'package.json'), 'utf8')
  const transactions = new Transactions(ctx)
  await transactions.cleanupLegacy(() => {})
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
  expect((await transactions.inspect(item.packageName, 'new-owner')).conflict).toBe(true)
  expect((await transactions.inspect('@shanqiao/current-source', 'new-owner')).conflict).toBe(true)
})

it('rejects cache directory traversal and sibling prefixes', async () => {
  const { ctx, dir, home } = await fixture([{ name: '@shanqiao/traversal' }, { name: '@shanqiao/sibling' }])
  const manifest = readProfileManifest('desktop', dir)
  manifest.dependencies = {
    '@shanqiao/traversal': `file:${join(home, 'cache/plugin-sync/packages')}/../../../developer.tgz`,
    '@shanqiao/sibling': `file:${join(home, 'cache/plugin-sync/packages-copy/developer.tgz')}`,
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  const before = readFileSync(join(dir, 'package.json'), 'utf8')
  await new Transactions(ctx).cleanupLegacy(() => {})
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
})

it('reports a refused admission check before modifying the profile', async () => {
  const { ctx, dir } = await fixture([{ name: '@shanqiao/active-work' }])
  const before = readFileSync(join(dir, 'package.json'), 'utf8')
  await expect(new Transactions(ctx).cleanupLegacy(() => { throw new Error('active session') })).rejects.toThrow('active session')
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
})

function archive(home: string, name: string, version = '1.0.0', origin = 'https://buddy.example') {
  const directory = join(home, 'archives', `${name}-${version}`, 'package')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version, engines: { dsh: '^0.4.0-rc.1' }, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(directory, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: name, name: './plugin.mjs' }] }]))
  writeFileSync(join(directory, 'plugin.mjs'), `export function apply() {} // ${version}`)
  const file = join(directory, '..', 'fixture.tgz')
  create({ file, gzip: true, sync: true, cwd: join(directory, '..') }, ['package'])
  const bytes = readFileSync(file)
  const release: Release = { packageName: name, displayName: name, version, sha256: createHash('sha256').update(bytes).digest('hex'),
    byteSize: bytes.length, hasClientUi: false, installMode: 'required', releaseNote: 'Upgrade fixture', url: `${origin}/${name.split('/')[1]}-${version}.tgz` }
  return { bytes, release }
}

it('cleans every old grant before installing required 1.0 releases in one batch', async () => {
  const names = ['@shanqiao/loaded', '@shanqiao/incompatible', '@shanqiao/missing', '@shanqiao/hidden']
  const { ctx, home, dir, pnpm } = await fixture([
    { name: names[0]! }, { name: names[1]!, kind: 'incompatible' }, { name: names[2]!, kind: 'missing' }, { name: names[3]!, kind: 'hidden' },
    { name: '@shanqiao/no-longer-granted' }, { name: '@shanqiao/now-optional' },
  ], true)
  const archives = names.map(name => archive(home, name))
  const optional = archive(home, '@shanqiao/now-optional')
  optional.release.installMode = 'optional'
  const releases = [...archives.map(item => item.release), optional.release]
  const principalKey = 'local:upgrade'
  const balance = { principalKey, enabled: true, remaining: 100, remainingRequests: 10, dailyLimit: 100,
    canRequest: true, resetAt: '2027-01-01T00:00:00Z', exempt: false }
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/api/credits/me')) return Response.json(balance)
    if (url.includes('/api/plugins/manifest?')) return Response.json({ schemaVersion: 2, principalKey, generation: 1, complete: true,
      unavailable: [], revoked: [], plugins: releases.map(item => ({ ...item, engines: { dsh: '^0.4.0-rc.1' }, requiredBuddyApi: '1', platforms: [`${process.platform}-${process.arch}`] })) })
    const item = archives.find(item => item.release.url === url)
    if (item) return new Response(item.bytes)
    throw new Error(`Unexpected fixture request ${url}`)
  })
  vi.stubGlobal('fetch', fetch)
  onTestFinished(() => { vi.unstubAllGlobals() })
  ctx.provide('agents', { list: () => [] } as never)
  ctx.provide('jobs', { list: () => [] } as never)
  const sync = new Coordinator(ctx, 100)
  sync.switch({ origin: 'https://buddy.example', epoch: 1, userId: 'upgrade-user', tokenGeneration: 1,
    headers: {}, revoked: new AbortController().signal, reject: async () => {} })
  const snapshot = await sync.run()
  expect(snapshot.error).toBe('')
  expect(snapshot).toMatchObject({ phase: 'ready', canEnterApp: true, progress: { ready: 4, required: 4 } })
  expect(snapshot.capabilities.map(item => [item.packageName, item.version, item.status])).toEqual(names.map(name => [name, '1.0.0', 'applied']))
  expect(pnpm).toHaveBeenCalledOnce()
  expect(pnpm.mock.calls[0]?.[1]).toHaveLength(names.length + 1)
  const manifest = readProfileManifest('desktop', dir)
  expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual([...names].sort())
  expect(manifest.dsh?.profile?.bundles).not.toContain('@shanqiao/no-longer-granted')
  expect(manifest.dsh?.profile?.bundles).not.toContain('@shanqiao/now-optional')
  pnpm.mockClear()
  expect((await sync.run()).capabilities.every(item => item.status === 'applied')).toBe(true)
  expect(pnpm).not.toHaveBeenCalled()
})

it.each([
  'file:C:\\Users\\Fixture\\Shanqiao\\cache\\plugin-sync\\packages\\official.tgz',
  'file:c:/users/FIXTURE/shanqiao/CACHE/plugin-sync/PACKAGES/official.tgz',
  'file:///C:/Users/Fixture/Shanqiao/cache/plugin-sync/packages/official.tgz',
  'file:../../cache/plugin-sync/packages/official.tgz',
])('identifies a Windows legacy dependency and preserves its exact saved source %s', async (source) => {
  const profileDir = 'C:\\Users\\Fixture\\Shanqiao\\profiles\\desktop'
  const read = vi.spyOn(appBoot, 'readProfileManifest').mockReturnValue({ dependencies: { '@shanqiao/windows': source } })
  onTestFinished(() => { read.mockRestore() })
  const cleanupLegacyBundles = vi.fn(async () => [])
  const ctx = { profileContext: { dir: profileDir }, pluginManager: { cleanupLegacyBundles } } as unknown as Context
  await new Transactions(ctx).cleanupLegacy(() => {})
  expect(cleanupLegacyBundles).toHaveBeenCalledExactlyOnceWith([{ name: '@shanqiao/windows', source }], expect.any(Function))
})

it('handles a trailing slash on Windows profileContext.dir in legacySource', async () => {
  const source = 'file:C:\\Users\\Fixture\\Shanqiao\\cache\\plugin-sync\\packages\\official.tgz'
  const profileDir = 'C:\\Users\\Fixture\\Shanqiao\\profiles\\desktop\\'
  const read = vi.spyOn(appBoot, 'readProfileManifest').mockReturnValue({ dependencies: { '@shanqiao/windows': source } })
  onTestFinished(() => { read.mockRestore() })
  const cleanupLegacyBundles = vi.fn(async () => [])
  const ctx = { profileContext: { dir: profileDir }, pluginManager: { cleanupLegacyBundles } } as unknown as Context
  await new Transactions(ctx).cleanupLegacy(() => {})
  expect(cleanupLegacyBundles).toHaveBeenCalledExactlyOnceWith([{ name: '@shanqiao/windows', source }], expect.any(Function))
})

describe('cross-origin and cross-account handover', () => {
  function artifactOf(pkg: ReturnType<typeof archive>) {
    return {
      packageName: pkg.release.packageName,
      version: pkg.release.version,
      sha256: pkg.release.sha256,
      byteSize: pkg.release.byteSize,
      hasClientUi: false,
    }
  }

  function stubGateway(
    getConfig: (origin: string) => { principalKey: string; generation: number; archives: ReturnType<typeof archive>[] },
  ) {
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      const { principalKey, generation, archives } = getConfig(url.origin)
      if (url.pathname === '/api/credits/me') {
        return Response.json({ principalKey, enabled: true, remaining: 100, remainingRequests: 10, dailyLimit: 100,
          canRequest: true, resetAt: '2027-01-01T00:00:00Z', exempt: false })
      }
      if (url.pathname === '/api/plugins/manifest') {
        return Response.json({ schemaVersion: 2, principalKey, generation, complete: true, unavailable: [], revoked: [],
          plugins: archives.map(item => ({ ...item.release, engines: { dsh: '^0.4.0-rc.1' }, requiredBuddyApi: '1', platforms: [`${process.platform}-${process.arch}`] })) })
      }
      const match = archives.find(item => item.release.url === url.href)
      if (match) return new Response(match.bytes)
      throw new Error(`Unexpected fixture request ${url.href}`)
    })
    vi.stubGlobal('fetch', fetch)
    onTestFinished(() => { vi.unstubAllGlobals() })
    return fetch
  }

  function makeSync(ctx: Context) {
    ctx.provide('agents', { list: () => [] } as never)
    ctx.provide('jobs', { list: () => [] } as never)
    return new Coordinator(ctx, 100)
  }

  function readJournal(dir: string) {
    return JSON.parse(readFileSync(join(dir, '.plugin-sync', 'managed.json'), 'utf8')) as {
      owned: { owner: string; item: { packageName: string; version: string; sha256: string } }[]
      intent: unknown
    }
  }

  it('adopts identical bundles instantaneously across origin switch (:8787 -> :8789)', async () => {
    const { ctx, home, dir, pnpm } = await fixture([], true)
    const oldOrigin = 'http://10.43.5.1:8787'
    const newOrigin = 'https://10.43.5.1:8789'
    const oldPkg = archive(home, '@shanqiao/kb-cloud', '1.0.0', oldOrigin)
    const newPkg = { ...oldPkg, release: { ...oldPkg.release, url: `${newOrigin}/kb-cloud-1.0.0.tgz` } }
    let activeOrigin = oldOrigin
    stubGateway(origin => ({ principalKey: 'company:zhangzishen', generation: 1, archives: origin === activeOrigin ? [origin === oldOrigin ? oldPkg : newPkg] : [] }))

    const sync = makeSync(ctx)
    sync.switch({ origin: oldOrigin, epoch: 1, userId: 'zhangzishen', tokenGeneration: 1, headers: {}, revoked: new AbortController().signal, reject: async () => {} })
    const first = await sync.run()
    expect(first).toMatchObject({ phase: 'ready', canEnterApp: true, error: '', progress: { ready: 1, required: 1 } })
    expect(readJournal(dir).owned[0]?.owner).toBe(`${oldOrigin}/company:zhangzishen`)

    pnpm.mockClear()
    activeOrigin = newOrigin
    sync.switch({ origin: newOrigin, epoch: 2, userId: 'zhangzishen', tokenGeneration: 2, headers: {}, revoked: new AbortController().signal, reject: async () => {} })
    const second = await sync.run()
    expect(second).toMatchObject({ phase: 'ready', canEnterApp: true, error: '', progress: { ready: 1, required: 1 } })
    expect(second.capabilities.map(item => [item.packageName, item.version, item.status])).toEqual([['@shanqiao/kb-cloud', '1.0.0', 'applied']])
    expect(pnpm).not.toHaveBeenCalled()
    expect(readJournal(dir).owned[0]?.owner).toBe(`${newOrigin}/company:zhangzishen`)
  })

  it('replaces bundles cleanly when origin switch delivers a newer sha256', async () => {
    const { ctx, home, dir } = await fixture([], true)
    const oldOrigin = 'http://10.43.5.1:8787'
    const newOrigin = 'https://10.43.5.1:8789'
    const v1 = archive(home, '@shanqiao/kb-cloud', '1.0.0', oldOrigin)
    const v2 = archive(home, '@shanqiao/kb-cloud', '1.0.1', newOrigin)
    expect(v2.release.sha256).not.toBe(v1.release.sha256)
    stubGateway(origin => origin === oldOrigin
      ? { principalKey: 'company:zhangzishen', generation: 1, archives: [v1] }
      : { principalKey: 'company:zhangzishen', generation: 2, archives: [v2] })

    const sync = makeSync(ctx)
    sync.switch({ origin: oldOrigin, epoch: 1, userId: 'zhangzishen', tokenGeneration: 1, headers: {}, revoked: new AbortController().signal, reject: async () => {} })
    expect((await sync.run()).phase).toBe('ready')

    sync.switch({ origin: newOrigin, epoch: 2, userId: 'zhangzishen', tokenGeneration: 2, headers: {}, revoked: new AbortController().signal, reject: async () => {} })
    const second = await sync.run()
    expect(second).toMatchObject({ phase: 'ready', canEnterApp: true, error: '', progress: { ready: 1, required: 1 } })
    expect(second.capabilities.map(item => [item.packageName, item.version, item.status])).toEqual([['@shanqiao/kb-cloud', '1.0.1', 'applied']])
    expect(readJournal(dir).owned).toMatchObject([{ owner: `${newOrigin}/company:zhangzishen`, item: { packageName: '@shanqiao/kb-cloud', version: '1.0.1', sha256: v2.release.sha256 } }])
  })

  it('adopts shared plugins and uninstalls unauthorized plugins on account switch', async () => {
    const { ctx, home, dir } = await fixture([], true)
    const origin = 'https://10.43.5.1:8789'
    const finance = archive(home, '@shanqiao/finance', '1.0.0', origin)
    const kb = archive(home, '@shanqiao/kb-cloud', '1.0.0', origin)
    let user = 'alice'
    stubGateway(() => user === 'alice'
      ? { principalKey: 'company:alice', generation: 1, archives: [finance, kb] }
      : { principalKey: 'company:bob', generation: 1, archives: [kb] })

    const sync = makeSync(ctx)
    sync.switch({ origin, epoch: 1, userId: 'alice', tokenGeneration: 1, headers: {}, revoked: new AbortController().signal, reject: async () => {} })
    expect((await sync.run()).progress).toEqual({ stage: 'settled', packageName: '', received: finance.release.byteSize + kb.release.byteSize, total: finance.release.byteSize + kb.release.byteSize, ready: 2, required: 2 })

    user = 'bob'
    sync.switch({ origin, epoch: 2, userId: 'bob', tokenGeneration: 2, headers: {}, revoked: new AbortController().signal, reject: async () => {} })
    const second = await sync.run()
    expect(second).toMatchObject({ phase: 'ready', canEnterApp: true, error: '', progress: { ready: 1, required: 1 } })
    expect(second.capabilities.map(item => [item.packageName, item.status])).toEqual([['@shanqiao/kb-cloud', 'applied']])
    expect(Object.keys(readProfileManifest('desktop', dir).dependencies ?? {})).toEqual(['@shanqiao/kb-cloud'])
    expect(readJournal(dir).owned.map(row => [row.owner, row.item.packageName])).toEqual([[`${origin}/company:bob`, '@shanqiao/kb-cloud']])
  })

  it('preserves conflict when a foreign managed row was externally tampered or an unowned plugin exists', async () => {
    const { ctx, home, dir } = await fixture([{ name: '@shanqiao/tampered', source: 'file:/external/tampered.tgz' }, { name: '@shanqiao/custom', source: 'file:/external/custom.tgz' }], true)
    const origin = 'https://10.43.5.1:8789'
    const tampered = archive(home, '@shanqiao/tampered', '1.0.0', origin)
    const custom = archive(home, '@shanqiao/custom', '1.0.0', origin)
    const syncDir = join(dir, '.plugin-sync')
    mkdirSync(syncDir, { recursive: true })
    writeFileSync(join(syncDir, `${tampered.release.sha256}.tgz`), tampered.bytes)
    writeFileSync(join(syncDir, 'managed.json'), JSON.stringify({
      owned: [{
        owner: 'http://10.43.5.1:8787/company:alice',
        item: artifactOf(tampered),
        generation: 1, restart: '', host: 'previous-host', previous: null,
      }],
      intent: null,
    }))
    stubGateway(() => ({ principalKey: 'company:bob', generation: 1, archives: [tampered, custom] }))

    const sync = makeSync(ctx)
    sync.switch({ origin, epoch: 1, userId: 'bob', tokenGeneration: 1, headers: {}, revoked: new AbortController().signal, reject: async () => {} })
    const snapshot = await sync.run()
    expect(snapshot.phase).toBe('error')
    expect(snapshot.canEnterApp).toBe(false)
    expect(snapshot.capabilities.map(item => [item.packageName, item.status, item.detail])).toEqual([
      ['@shanqiao/tampered', 'conflict', '已有其他来源的同名插件'],
      ['@shanqiao/custom', 'conflict', '已有其他来源的同名插件'],
    ])
    const deps = readProfileManifest('desktop', dir).dependencies ?? {}
    expect(deps['@shanqiao/tampered']).toBe('file:/external/tampered.tgz')
    expect(deps['@shanqiao/custom']).toBe('file:/external/custom.tgz')
  })

  it('recovers an interrupted batch intent from another origin/account safely', async () => {
    const { ctx, home, dir } = await fixture([], true)
    const syncDir = join(dir, '.plugin-sync')
    const added = archive(home, '@shanqiao/interrupted', '1.0.0', 'http://10.43.5.1:8787')
    const externalSource = 'file:/external/replaced.tgz'
    const external = archive(home, '@shanqiao/external-kept', '1.0.0', 'http://10.43.5.1:8787')
    const addedPath = join(syncDir, `${added.release.sha256}.tgz`)
    mkdirSync(syncDir, { recursive: true })
    writeFileSync(addedPath, added.bytes)
    await ctx.pluginManager.installBundle(`file:${addedPath}`, { expected: { name: added.release.packageName, version: added.release.version }, enabled: true })
    const manifest = readProfileManifest('desktop', dir)
    const externalDir = join(dir, 'node_modules', external.release.packageName)
    mkdirSync(externalDir, { recursive: true })
    writeFileSync(join(externalDir, 'package.json'), JSON.stringify({ name: external.release.packageName, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    writeFileSync(join(externalDir, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: external.release.packageName, name: './plugin.mjs' }] }]))
    writeFileSync(join(externalDir, 'plugin.mjs'), 'export function apply() {}')
    manifest.dependencies = { ...manifest.dependencies, [external.release.packageName]: externalSource }
    manifest.dsh = {
      ...manifest.dsh,
      profile: { ...manifest.dsh?.profile, bundles: [...(manifest.dsh?.profile?.bundles ?? []), external.release.packageName] },
    }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    const oldItem = artifactOf(added)
    const extItem = artifactOf(external)
    writeFileSync(join(syncDir, 'managed.json'), JSON.stringify({
      owned: [],
      intent: {
        account: 'a'.repeat(64),
        additions: [
          { owner: 'http://10.43.5.1:8787/company:alice', item: oldItem, generation: 1, restart: '', host: 'old-host', previous: null },
          { owner: 'http://10.43.5.1:8787/company:alice', item: extItem, generation: 1, restart: '', host: 'old-host', previous: null },
        ],
      },
    }))

    await new Transactions(ctx).recover('b'.repeat(64), () => {})
    expect(readJournal(dir).intent).toBeNull()
    const afterDeps = readProfileManifest('desktop', dir).dependencies ?? {}
    expect(afterDeps[added.release.packageName]).toBeUndefined()
    expect(afterDeps[external.release.packageName]).toBe(externalSource)
  })

  it('recovers an interrupted single intent from another origin/account and protects replaced bundles', async () => {
    const { ctx, home, dir } = await fixture([], true)
    const syncDir = join(dir, '.plugin-sync')
    const before = archive(home, '@shanqiao/single', '1.0.0', 'http://10.43.5.1:8787')
    const after = archive(home, '@shanqiao/single', '1.0.1', 'http://10.43.5.1:8787')
    mkdirSync(syncDir, { recursive: true })
    const beforePath = join(syncDir, `${before.release.sha256}.tgz`)
    const afterPath = join(syncDir, `${after.release.sha256}.tgz`)
    writeFileSync(beforePath, before.bytes)
    writeFileSync(afterPath, after.bytes)
    await ctx.pluginManager.installBundle(`file:${afterPath}`, { expected: { name: after.release.packageName, version: after.release.version }, enabled: true })
    const beforeRow = {
      owner: 'http://10.43.5.1:8787/company:alice',
      item: artifactOf(before),
      generation: 1, restart: '', host: 'old-host', previous: null,
    }
    const afterRow = {
      owner: 'http://10.43.5.1:8787/company:alice',
      item: artifactOf(after),
      generation: 2, restart: '', host: 'old-host', previous: beforeRow.item,
    }
    writeFileSync(join(syncDir, 'managed.json'), JSON.stringify({
      owned: [beforeRow],
      intent: { account: 'a'.repeat(64), enabled: true, before: beforeRow, after: afterRow },
    }))

    await new Transactions(ctx).recover('b'.repeat(64), () => {})
    expect(readJournal(dir)).toMatchObject({ intent: null, owned: [{ item: { version: '1.0.0', sha256: before.release.sha256 } }] })
    expect(readProfileManifest('desktop', dir).dependencies?.['@shanqiao/single']).toBe(`file:${beforePath}`)

    // External replacement during an interrupted cross-account intent must never be touched.
    const manifest = readProfileManifest('desktop', dir)
    manifest.dependencies!['@shanqiao/single'] = 'file:/external/override.tgz'
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    writeFileSync(join(syncDir, 'managed.json'), JSON.stringify({
      owned: [beforeRow],
      intent: { account: 'a'.repeat(64), enabled: true, before: beforeRow, after: afterRow },
    }))
    await expect(new Transactions(ctx).recover('b'.repeat(64), () => {})).rejects.toThrow('插件来源已变化，已停止自动恢复')
    expect(readProfileManifest('desktop', dir).dependencies?.['@shanqiao/single']).toBe('file:/external/override.tgz')
  })
})
