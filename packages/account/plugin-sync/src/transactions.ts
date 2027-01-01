/** The profile lock belongs to PluginManager. The journal lock serializes managed transactions across Hosts. */
import { performance } from 'node:perf_hooks'
import { readProfileManifest } from '@deepseek-ai/dsh-app-boot'
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { join, posix, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { BundleInfo, ChangeResult } from '@deepseek-ai/dsh-plugin-manager'
import { artifact, cached, type Artifact } from './gateway.ts'

interface Owned {
  owner: string
  item: Artifact
  generation: number
  restart: string
  host: string
  previous: Artifact | null
}
interface Intent { account: string; enabled: boolean; before: Owned | null; after: Owned | null }
interface Batch { account: string; additions: Owned[] }
interface Journal { owned: Owned[]; intent: Intent | Batch | null }

/** Only raised after the old version has actually resumed on both sides. */
export class Restored extends Error {
  constructor(readonly version: string, cause: unknown) { super(String(cause), { cause }) }
}
const host = `${process.pid}/${performance.timeOrigin}`

function readOwned(row: Owned): Owned {
  if (typeof row.owner !== 'string' || !row.owner || typeof row.host !== 'string' || typeof row.restart !== 'string'
    || !Number.isSafeInteger(row.generation)) throw new Error('插件所有权记录损坏')
  return { ...row, item: artifact(row.item), previous: row.previous === null ? null : artifact(row.previous) }
}

async function load(path: string): Promise<Journal> {
  let raw: string
  try { raw = await readFile(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { owned: [], intent: null }
    throw error
  }
  const { owned, intent } = JSON.parse(raw) as Journal
  const rows = owned.map(readOwned)
  if (new Set(rows.map(row => row.item.packageName)).size !== rows.length) throw new Error('重复的插件所有权记录')
  if (intent && 'additions' in intent) {
    const additions = intent.additions.map(readOwned)
    if (!/^[a-f0-9]{64}$/.test(intent.account) || !additions.length ||
      additions.some(row => row.owner !== additions[0]?.owner || row.previous) ||
      new Set(additions.map(row => row.item.packageName)).size !== additions.length) throw new Error('批量安装记录损坏')
    return { owned: rows, intent: { account: intent.account, additions } }
  }
  const before = intent?.before ? readOwned(intent.before) : null
  const after = intent?.after ? readOwned(intent.after) : null
  if (intent && (typeof intent.enabled !== 'boolean' || !/^[a-f0-9]{64}$/.test(intent.account) || (!before && !after) || (before && after && (before.owner !== after.owner || before.item.packageName !== after.item.packageName)))) {
    throw new Error('插件事务记录损坏')
  }
  return { owned: rows, intent: intent ? { account: intent.account, enabled: intent.enabled, before, after } : null }
}

function applied(result: ChangeResult): string {
  if (result.application === 'failed' || result.application === 'cancelled') {
    const action = result.stage === 'enable' ? '激活插件失败' : '更改插件失败'
    throw new Error(`${action}（${result.stage}）：${result.error?.diagnostic ?? result.error?.code ?? result.application}`)
  }
  return result.application === 'restart-required' ? result.restartReason ?? 'no-hmr' : ''
}

/** Source identity, recovery and activation checks for the current profile. */
export class Transactions {
  private readonly dir: string
  private readonly file: string
  constructor(private readonly ctx: Context) {
    this.dir = join(ctx.profileContext.dir, '.plugin-sync')
    this.file = join(this.dir, 'managed.json')
  }

  path(item: Artifact) { return join(this.dir, `${item.sha256}.tgz`) }
  private source(item: Artifact) { return `file:${this.path(item)}` }
  private save(journal: Journal) { return writeFileAtomic(this.file, JSON.stringify(journal), { mode: 0o600 }) }
  private async locked<T>(fn: (state: Journal) => Promise<T>) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    return withFileLock(this.file, async () => fn(await load(this.file)), { waitMs: 120_000 })
  }
  private async bundle(name: string) {
    const [bundle] = await this.ctx.pluginManager.listBundles({ names: [name] })
    return bundle
  }

  /** Convert a legacy dependency value to a comparable absolute file source. */
  private legacySource(value: string): string | undefined {
    const match = /^file:(.*)$/is.exec(value.trim())
    if (!match) return undefined
    let path = match[1] as string
    if (/^\/\//.test(path)) {
      try {
        const url = new URL(value)
        path = `${url.hostname ? `/${url.hostname}` : ''}${url.pathname}`
      } catch (_error) { return undefined }
    }
    try { path = decodeURIComponent(path) } catch (_error) { return undefined }
    path = path.replaceAll('\\', '/')
    if (/^\/[a-z]:\//i.test(path)) path = path.slice(1)
    const profile = this.ctx.profileContext.dir.replaceAll('\\', '/')
    const windows = /^[a-z]:\//i.test(path) || /^[a-z]:\//i.test(profile)
    const absolute = windows ? win32.resolve(profile, path).replaceAll('\\', '/') : posix.resolve(profile, path)
    const rootBase = windows ? win32.normalize(profile).replaceAll('\\', '/') : posix.resolve(profile)
    const rootParts = rootBase.replace(/\/+$/, '').split('/')
    rootParts.pop(); rootParts.pop()
    const root = `${rootParts.join('/')}/cache/plugin-sync/packages`.replace(/\/$/, '')
    const comparableAbsolute = windows ? absolute.toLowerCase() : absolute
    const comparableRoot = windows ? root.toLowerCase() : root
    if (!comparableAbsolute.startsWith(`${comparableRoot}/`) || !comparableAbsolute.endsWith('.tgz')) return undefined
    return `file:${absolute}`
  }

  /** Remove only 0.2.3 managed dependencies before the account manifest is consumed. */
  async cleanupLegacy(admit: () => void) {
    const journal = await load(this.file)
    const dependencies = readProfileManifest('dsh', this.ctx.profileContext.dir).dependencies ?? {}
    const items: { name: string; source: string }[] = []
    for (const [name, value] of Object.entries(dependencies)) {
      if (!/^@shanqiao\//.test(name) || journal.owned.some(row => row.item.packageName === name) || typeof value !== 'string') continue
      if (this.legacySource(value)) items.push({ name, source: value })
    }
    if (items.length) for (const result of await this.ctx.pluginManager.cleanupLegacyBundles(items, admit)) applied(result)
  }

  /** Hand over or cleanly remove bundles owned by a previous origin or account. */
  async reclaimOtherOwner(owner: string, authorized: readonly Artifact[], generation: number, admit: () => void): Promise<string> {
    return this.locked(async (state) => {
      if (state.intent) throw new Error('存在未恢复的插件操作')
      const foreign = state.owned.filter(row => row.owner !== owner)
      if (!foreign.length) return ''
      const deps = readProfileManifest('dsh', this.ctx.profileContext.dir).dependencies ?? {}
      const owned = [...state.owned]
      let restart = ''
      for (const row of foreign) {
        const name = row.item.packageName
        const bundle = await this.bundle(name)
        const expectedSource = this.source(row.item)
        // Never touch or adopt a bundle whose installed source was replaced outside plugin-sync.
        if (bundle !== undefined && bundle.source !== expectedSource) continue
        const index = owned.findIndex(r => r.item.packageName === name)
        if (index === -1) continue
        const match = authorized.find(item => item.packageName === name && item.sha256 === row.item.sha256)
        if (match && bundle?.installed && bundle.enabled && !bundle.error && bundle.version === row.item.version
          && await cached(this.path(row.item), row.item)) {
          owned[index] = { ...row, owner, generation, host, restart: '' }
          await this.save({ owned, intent: null })
          continue
        }
        if (bundle === undefined && Object.hasOwn(deps, name)) continue
        admit()
        if (bundle !== undefined) restart ||= await this.remove(row.item, admit)
        owned.splice(index, 1)
        await this.save({ owned, intent: null })
      }
      return restart
    })
  }

  async inspect(name: string, owner: string) {
    const journal = await load(this.file)
    const row = journal.owned.find(row => row.item.packageName === name)
    const bundle = await this.bundle(name)
    const hidden = !bundle && Object.hasOwn(readProfileManifest('dsh', this.ctx.profileContext.dir).dependencies ?? {}, name)
    const conflict = hidden || (row !== undefined && row.owner !== owner)
      || (bundle !== undefined && (!row || bundle.source !== this.source(row.item)))
    return { row, bundle, conflict }
  }

  private async checkHost(row: Owned, bundle?: BundleInfo) {
    if (!bundle?.installed || bundle.source !== this.source(row.item) || bundle.version !== row.item.version || !bundle.enabled
      || bundle.error || !bundle.rows.length) throw new Error('已安装的插件与预期版本或启用状态不一致')
    const plugins = await this.ctx.pluginManager.listPlugins()
    for (const entry of bundle.rows) {
      const live = plugins.find(p => p.entryId === entry.entryId && p.moduleName === entry.moduleName)
      if (!live?.enabled || live.diagnostic || live.fiberPhase !== 'active') throw new Error(live?.diagnostic ?? `${entry.rowId} 尚未激活`)
    }
  }

  private async install(row: Owned, enabled = true) {
    const { packageName: name, version } = row.item
    const result = await this.ctx.pluginManager.installBundle(this.source(row.item), { expected: { name, version }, enabled })
    row.restart = applied(result)
    row.host = host
    if (enabled && !row.restart) await this.checkHost(row, await this.bundle(name))
  }

  private async remove(item: Artifact, admit?: () => void) {
    return applied(await this.ctx.pluginManager.removeMatchingBundle(item.packageName, this.source(item), admit))
  }

  private async commit(state: Journal, name: string, row: Owned | null) {
    const owned = state.owned.filter(r => r.item.packageName !== name)
    if (row) owned.push(row)
    await this.save({ owned, intent: null })
  }

  private async restore(state: Journal, { before, after, enabled }: Intent) {
    const target = before ?? after
    if (!target) throw new Error('插件事务缺少恢复目标')
    const name = target.item.packageName
    let actual = await this.bundle(name)
    if (actual && after && actual.source === this.source(after.item)) {
      await this.remove(after.item)
      actual = await this.bundle(name)
    }
    if (actual && (!before || actual.source !== this.source(before.item))) throw new Error('插件来源已变化，已停止自动恢复')
    if (before) {
      if (!actual) {
        if (!await cached(this.path(before.item), before.item)) throw new Error('缺少经过校验的回滚包')
        await this.install(before, enabled)
      } else {
        if (actual.enabled !== enabled) before.restart = applied(await this.ctx.pluginManager.setBundleEnabled(name, enabled))
        if (enabled && !before.restart) await this.checkHost(before, await this.bundle(name))
      }
    }
    await this.commit(state, name, before)
  }

  async recover(_account: string, admit: () => void) {
    await this.locked(async (state) => {
      const change = state.intent
      if (!change) return
      admit()
      // Roll back interrupted .plugin-sync intents even across origin/account switches so upgrades never deadlock.
      // Both undoBatch and restore verify bundle.source before touching any package.
      if ('additions' in change) return this.undoBatch(state, change)
      if (!change.after && change.before && !await this.bundle(change.before.item.packageName)) {
        await this.commit(state, change.before.item.packageName, null)
      } else await this.restore(state, change)
    })
  }

  private async undoBatch(state: Journal, batch: Batch) {
    // Leave the entire intent durable until every removal is complete. Recovery can repeat any prefix.
    for (const { item } of [...batch.additions].reverse()) {
      const actual = await this.bundle(item.packageName)
      if (actual?.source === this.source(item)) await this.remove(item)
    }
    await this.save({ owned: state.owned, intent: null })
  }

  async installMissing(account: string, owner: string, items: Artifact[], generation: number, admit: () => void,
    confirm: (item: Artifact) => Promise<string>) {
    return this.locked(async (state) => {
      if (state.intent) throw new Error('存在未恢复的插件操作')
      const additions: Owned[] = []
      for (const item of items) {
        const { bundle, conflict } = await this.inspect(item.packageName, owner)
        if (bundle || conflict) throw new Error('插件来源已变化，请重新检查')
        if (!await cached(this.path(item), item)) throw new Error('待安装包缺失或已损坏')
        additions.push({ owner, generation, host, item: artifact(item), restart: '', previous: null })
      }
      admit()
      const intent = { account, additions }
      await this.save({ ...state, intent })
      try {
        admit()
        const reason = applied(await this.ctx.pluginManager.installMissingBundles(additions.map(({ item }) => ({
          spec: this.source(item), name: item.packageName, version: item.version,
        }))))
        for (const row of additions) {
          admit()
          if (!reason) await this.checkHost(row, await this.bundle(row.item.packageName))
          row.restart = reason || await confirm(row.item)
        }
        admit()
        const names = new Set(items.map(item => item.packageName))
        await this.save({ owned: [...state.owned.filter(row => !names.has(row.item.packageName)), ...additions], intent: null })
        return additions
      } catch (error) {
        await this.undoBatch(state, intent)
        throw error
      }
    })
  }

  /** Journal the last known good bytes before taking a layer out of service. */
  async replace(account: string, owner: string, name: string, target: Artifact | null, generation: number, admit: () => void,
    confirm: (item: Artifact) => Promise<string>) {
    return this.locked(async (state) => {
      if (state.intent) throw new Error('存在未恢复的插件操作')
      const { row, bundle, conflict } = await this.inspect(name, owner)
      if (conflict) throw new Error('插件由用户或其他账号管理')
      const before = bundle ? row ?? null : null
      if (!target && !before) {
        if (row) await this.commit(state, name, null)
        return ''
      }
      if (target && bundle && !bundle.enabled) throw new Error('插件已停用')
      const after: Owned | null = target && { owner, generation, host, item: artifact(target), restart: '', previous: before?.item ?? null }
      if (after && !await cached(this.path(after.item), after.item)) throw new Error('待安装包缺失或已损坏')
      if (before && target && !await cached(this.path(before.item), before.item)) throw new Error('旧版本无法回滚，保留当前安装')
      admit()
      const change = { account, enabled: bundle?.enabled ?? false, before, after }
      await this.save({ ...state, intent: change })
      try {
        admit()
        const restart = before ? await this.remove(before.item, admit) : ''
        if (after) {
          admit()
          await this.install(after)
          after.restart ||= restart || await confirm(after.item)
          admit()
          if (!after.restart) after.previous = null
        }
        await this.commit(state, name, after)
        return after?.restart ?? restart
      } catch (error) {
        await this.restore(state, change)
        if (change.enabled && before && !before.restart && !await confirm(before.item)) throw new Restored(before.item.version, error)
        throw error
      }
    })
  }

  async settle(row: Owned, confirm: (item: Artifact) => Promise<string>) {
    if (row.restart && row.host === host && row.restart !== 'client-timeout') return row.restart
    await this.checkHost(row, await this.bundle(row.item.packageName))
    const reason = await confirm(row.item)
    if (!reason && row.restart) await this.locked(async (state) => {
      const current = state.owned.find(r => r.item.packageName === row.item.packageName)
      if (!state.intent && current?.owner === row.owner && current.item.sha256 === row.item.sha256
        && current.generation === row.generation) {
        await this.commit(state, row.item.packageName, { ...row, previous: null, restart: '', host })
      }
    })
    return reason
  }

  /** Keep recent verified packages for warm reinstalls, plus every pinned generation. */
  async prune() {
    await this.locked(async (state) => {
      const protectedFiles = JSON.stringify(state) + await readFile(join(this.ctx.profileContext.dir, 'package.json'), 'utf8')
      let lock = ''
      try { lock = await readFile(join(this.ctx.profileContext.dir, 'pnpm-lock.yaml'), 'utf8') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      const entries = await readdir(this.dir)
      for (const name of entries.filter(name => /^(?:[a-f0-9]{64}\.tgz|managed\.json)\.[a-f0-9]{12}\.tmp$/.test(name))) {
        const path = join(this.dir, name)
        if (Date.now() - (await stat(path)).mtimeMs > 86400_000) await rm(path, { force: true })
      }
      const files = await Promise.all(entries.filter(name => /^[a-f0-9]{64}\.tgz$/.test(name))
        .map(async name => ({ name, info: await stat(join(this.dir, name)) })))
      let bytes = 0
      for (const { name, info } of files.sort((a,b) => b.info.mtimeMs - a.info.mtimeMs)) {
        const hash = name.slice(0, 64)
        if (protectedFiles.includes(hash) || lock.includes(hash)) continue
        bytes += info.size
        if (bytes > 64 * 1024 * 1024) await rm(join(this.dir, name))
      }
    })
  }
}
