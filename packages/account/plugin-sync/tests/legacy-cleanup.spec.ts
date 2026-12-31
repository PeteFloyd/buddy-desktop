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

function archive(home: string, name: string) {
  const directory = join(home, 'archives', name, 'package')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0', engines: { dsh: '^0.4.0-rc.1' }, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(directory, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: name, name: './plugin.mjs' }] }]))
  writeFileSync(join(directory, 'plugin.mjs'), 'export function apply() {}')
  const file = join(directory, '..', 'fixture.tgz')
  create({ file, gzip: true, sync: true, cwd: join(directory, '..') }, ['package'])
  const bytes = readFileSync(file)
  const release: Release = { packageName: name, displayName: name, version: '1.0.0', sha256: createHash('sha256').update(bytes).digest('hex'),
    byteSize: bytes.length, hasClientUi: false, installMode: 'required', releaseNote: 'Upgrade fixture', url: `https://buddy.example/${name.split('/')[1]}.tgz` }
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
