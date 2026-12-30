/** Authenticated, same-origin v2 reads and public content-addressed archive downloads. */
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { evaluatePluginCompatibility, getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { BuddyRequestCredential } from '@deepseek-ai/dsh-buddy-account'
import semver from 'semver'
import type { CreditBalance } from './types.ts'

export interface Login extends BuddyRequestCredential { origin: string; epoch: number; userId: string }
/** Stable identity available from the authenticated local grant before the gateway responds. */
export function accountId(login: Login) {
  return createHash('sha256').update(JSON.stringify([login.origin, login.userId])).digest('hex')
}
export interface Artifact { packageName: string; version: string; sha256: string; byteSize: number; hasClientUi: boolean }
export interface Release extends Artifact { displayName: string; url: string; releaseNote: string; installMode: 'optional' | 'required' }
const target = `${process.platform}-${process.arch}`
const maxBytes = 32 * 1024 * 1024

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('网关返回的数据格式有误')
  return value as Record<string, unknown>
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('网关缺少必填字段')
  return value
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('网关返回的数量无效')
  return value
}

function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('网关返回的标记无效')
  return value
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('清单缺少插件列表')
  return value
}

export function packageName(value: unknown): string {
  const name = text(value)
  if (name.length > 214 || !/^@shanqiao\/[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error('插件名称无效')
  return name
}

/** Parse the same artifact identity on disk and on the wire. */
export function artifact(value: unknown): Artifact {
  const row = object(value)
  const name = packageName(row.packageName)
  const version = text(row.version)
  const sha256 = text(row.sha256)
  const byteSize = count(row.byteSize)
  if (semver.valid(version) !== version || !/^[a-f0-9]{64}$/.test(sha256) || !byteSize || byteSize > maxBytes) {
    throw new Error(`${name} 的版本、摘要或大小无效`)
  }
  return { packageName: name, version, sha256, byteSize, hasClientUi: flag(row.hasClientUi) }
}

export function parseManifest(value: unknown, principal: string, origin: string) {
  const data = object(value)
  if (data.schemaVersion !== 2 || data.principalKey !== principal) throw new Error('插件清单与当前账号或桌面版本不匹配')
  const names = new Set<string>()
  function unique(value: unknown) {
    const name = packageName(value)
    if (names.has(name)) throw new Error(`清单中重复声明了 ${name}`)
    names.add(name)
    return name
  }
  const plugins = list(data.plugins).map((value): Release => {
    const row = object(value)
    const id = artifact(row)
    unique(id.packageName)
    const url = new URL(text(row.url))
    if (url.origin !== origin || url.username || url.password || !['https:', 'http:'].includes(url.protocol)) throw new Error('插件下载地址不属于当前网关')
    const dsh = text(object(row.engines).dsh)
    if (row.requiredBuddyApi !== '1' || !list(row.platforms).includes(target) ||
      evaluatePluginCompatibility({ name: id.packageName, version: id.version, engines: { dsh } })) throw new Error(`${id.packageName} 与桌面版本不兼容`)
    if (row.installMode !== 'required' && row.installMode !== 'optional') throw new Error('未知的插件安装方式')
    return { ...id, displayName: text(row.displayName), url: url.href, releaseNote: text(row.releaseNote), installMode: row.installMode }
  })
  const unavailable = list(data.unavailable).map((value) => {
    const row = object(value)
    if (row.reason !== 'unpublished') throw new Error('插件包暂不可用')
    const name = unique(row.packageName)
    if (row.installMode !== 'required' && row.installMode !== 'optional') throw new Error('未知的插件安装方式')
    return { packageName: name, required: row.installMode === 'required' }
  })
  if (flag(data.complete) !== (list(data.unavailable).length === 0)) throw new Error('清单完整性标记不一致')
  return { plugins, unavailable, revoked: list(data.revoked).map(unique), generation: count(data.generation) }
}

async function get(login: Login, path: string): Promise<unknown> {
  const response = await fetch(new URL(path, login.origin), { headers: login.headers, redirect: 'error',
    signal: AbortSignal.any([login.revoked, AbortSignal.timeout(15_000)]) })
  if (response.status === 401) await login.reject()
  if (response.status !== 200) throw new Error(`网关请求失败（HTTP ${response.status}）`)
  const value: unknown = await response.json()
  login.revoked.throwIfAborted()
  return value
}

export async function manifest(login: Login, principal: string) {
  const params = new URLSearchParams({ schemaVersion: '2', dsh: getDshRuntimeVersion(), buddyApi: '1', platform: process.platform, arch: process.arch })
  return parseManifest(await get(login, `/api/plugins/manifest?${params}`), principal, login.origin)
}

/** Read credits independently of all profile and trace operations. */
export async function credits(login: Login): Promise<CreditBalance> {
  const row = object(await get(login, '/api/credits/me'))
  return { principalKey: text(row.principalKey), enabled: flag(row.enabled), remaining: count(row.remaining),
    remainingRequests: count(row.remainingRequests), dailyLimit: count(row.dailyLimit), canRequest: flag(row.canRequest),
    resetAt: text(row.resetAt), exempt: flag(row.exempt) }
}

/** Bound reads even if the file grows after stat. */
export async function bounded(path: string, limit: number): Promise<Buffer> {
  await using file = await open(path, 'r')
  const info = await file.stat()
  if (!info.isFile() || info.size > limit) throw new Error('文件超过大小限制')
  const bytes = Buffer.alloc(info.size + 1)
  let offset = 0
  while (offset < bytes.length) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset)
    if (!bytesRead) break
    offset += bytesRead
  }
  if (offset !== info.size) throw new Error('读取期间文件发生了变化')
  return bytes.subarray(0, offset)
}

function verified(bytes: Buffer, item: Artifact) {
  return bytes.length === item.byteSize && createHash('sha256').update(bytes).digest('hex') === item.sha256
}

export async function cached(path: string, item: Artifact) {
  try { return verified(await bounded(path, item.byteSize), item) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function download(path: string, item: Release, login: Login, progress: (delta: number) => void, verifying: () => void) {
  verifying()
  if (await cached(path, item)) { progress(item.byteSize); return }
  const response = await fetch(item.url, { redirect: 'error', signal: AbortSignal.any([login.revoked, AbortSignal.timeout(90_000)]) })
  if (response.status !== 200 || !response.body) throw new Error(`下载失败（HTTP ${response.status}）`)
  const bytes = Buffer.alloc(item.byteSize)
  let size = 0
  for await (const chunk of response.body) {
    if (size + chunk.length > item.byteSize) throw new Error('下载超过声明大小')
    bytes.set(chunk, size)
    size += chunk.length
    progress(chunk.length)
  }
  verifying()
  if (size !== item.byteSize || !verified(bytes, item)) throw new Error('插件包校验失败')
  login.revoked.throwIfAborted()
  await writeFileAtomic(path, bytes, { mode: 0o600, dirMode: 0o700 })
}
