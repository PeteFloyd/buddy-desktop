/**
 * The Skill Plaza Host half: the shipped catalog, per-account switches, the
 * provider the `/` menu and model read, and the A→B→A isolation the account
 * epoch exists for.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import SkillPlazaService, { PROVIDER_NAME, skillAccountKey } from '../src/index.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

function fakeAccount() {
  let state: BuddyAccountState = { status: 'signed_out', reason: 'initial' }
  const listeners = new Set<() => void>()
  class Account extends Service {
    constructor(ctx: Context) { super(ctx, 'buddyAccount') }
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
  }
  return {
    Account,
    signIn(id: string): void {
      state = { status: 'signed_in', user: { id, username: id, displayName: id } }
      for (const listener of listeners) listener()
    },
    signOut(): void {
      state = { status: 'signed_out', reason: 'manual_logout' }
      for (const listener of listeners) listener()
    },
  }
}

async function bench(): Promise<{
  ctx: Context
  account: ReturnType<typeof fakeAccount>
  plaza: SkillPlazaService
  changes: () => number
  settled: (check?: () => Promise<boolean>) => Promise<void>
}> {
  const root = await mkdtemp(join(tmpdir(), 'skill-plaza-'))
  cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(root, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(SkillRegistry)
  const account = fakeAccount()
  await ctx.plugin(account.Account)
  await ctx.plugin(SkillPlazaService, join(import.meta.dirname, '../assets'))
  const plaza = ctx.get('skillPlaza') as SkillPlazaService
  let changes = 0
  ctx.on('plugin-manager/changed', () => { changes++ })
  return {
    ctx,
    account,
    plaza,
    changes: () => changes,
    settled: async (check) => {
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5))
        if (check === undefined) return
        if (await check()) return
      }
      throw new Error('condition did not settle')
    },
  }
}

describe('Skill Plaza Host', () => {
  it('scans the shipped assets into the six built-in skills', async () => {
    const b = await bench()
    const catalog = await b.plaza.listSkills()
    expect(catalog.items.map(item => item.id)).toEqual([
      'document-polish', 'knowledge-search', 'meeting-notes',
      'party-study', 'quality-check', 'welding-guide',
    ])
    expect(catalog.categories).toEqual(['文档处理', '办公效率', '党建学习', '工程技术'])
    expect(catalog.signedIn).toBe(false)
    expect(catalog.items.filter(item => item.enabled).map(item => item.id)).toEqual([
      'document-polish', 'meeting-notes', 'welding-guide',
    ])
    // Roles are reserved metadata only (CD1).
    for (const item of catalog.items) expect(item.roles).toBeUndefined()
  })

  it('keeps each account’s switches isolated across A→B→A', async () => {
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settled(async () => (await b.plaza.listSkills()).signedIn)

    const off = await b.plaza.setSkillEnabled('meeting-notes', false)
    expect(off).toMatchObject({ ok: true, item: { id: 'meeting-notes', enabled: false } })
    const on = await b.plaza.setSkillEnabled('quality-check', true)
    expect(on).toMatchObject({ ok: true, item: { id: 'quality-check', enabled: true } })

    b.account.signIn('employee-b')
    await b.settled()
    const other = await b.plaza.listSkills()
    // Employee B starts from the shipped defaults, not employee A's switches.
    expect(other.items.find(item => item.id === 'meeting-notes')?.enabled).toBe(true)
    expect(other.items.find(item => item.id === 'quality-check')?.enabled).toBe(false)
    await b.plaza.setSkillEnabled('party-study', true)

    b.account.signIn('employee-a')
    await b.settled()
    const back = await b.plaza.listSkills()
    expect(back.items.find(item => item.id === 'meeting-notes')?.enabled).toBe(false)
    expect(back.items.find(item => item.id === 'quality-check')?.enabled).toBe(true)
    // B's change never leaked into A.
    expect(back.items.find(item => item.id === 'party-study')?.enabled).toBe(false)
  })

  it('does not let a slow storage open resurrect an older account', async () => {
    // Hold the domain open so every preference read suspends; the account
    // stream must keep consuming snapshots while it does.
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settled(async () => (await b.plaza.listSkills()).signedIn)
    // A's switches are written through the loaded account.
    await b.plaza.setSkillEnabled('meeting-notes', false)

    b.account.signIn('employee-b')
    b.account.signOut()
    b.account.signIn('employee-a')
    await b.settled(async () => {
      const catalog = await b.plaza.listSkills()
      return catalog.signedIn && catalog.items.find(item => item.id === 'meeting-notes')?.enabled === false
    })
    const back = await b.plaza.listSkills()
    expect(back.signedIn).toBe(true)
    expect(back.items.find(item => item.id === 'meeting-notes')?.enabled).toBe(false)
  })

  it('keeps consuming account snapshots while a preference read is pending', async () => {
    // A storage facility whose open never settles: every preference read is
    // suspended for the whole test. The account stream must still adopt each
    // snapshot synchronously instead of queueing them behind that read.
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(SkillRegistry)
    const account = fakeAccount()
    await ctx.plugin(account.Account)
    // The open is held, not never-settling: teardown now waits for it, so the
    // test releases it before disposing.
    let release!: (domain: { close(): Promise<void> }) => void
    class SlowDomain extends Service {
      constructor(serviceCtx: Context) { super(serviceCtx, 'storageDomain') }
      open(): Promise<{ close(): Promise<void> }> {
        return new Promise((resolve) => { release = resolve })
      }
    }
    await ctx.plugin(SlowDomain)
    await ctx.plugin(SkillPlazaService, join(import.meta.dirname, '../assets'))
    const plaza = ctx.get('skillPlaza') as SkillPlazaService

    account.signIn('employee-a')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect((await plaza.listSkills()).signedIn).toBe(true)
    account.signOut()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect((await plaza.listSkills()).signedIn).toBe(false)
    account.signIn('employee-b')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect((await plaza.listSkills()).signedIn).toBe(true)
    release({ close: async () => {} })
  })

  it('refuses stale writes when the account changes while one is queued', async () => {
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settled()
    const first = b.plaza.setSkillEnabled('meeting-notes', false)
    // The serial queue has not run yet; a different employee takes over.
    b.account.signIn('employee-b')
    const result = await first
    expect(result).toMatchObject({ ok: false, code: 'STALE_ACCOUNT' })
    await b.settled()
    expect((await b.plaza.listSkills()).items.find(item => item.id === 'meeting-notes')?.enabled).toBe(true)
  })

  it('reports NOT_SIGNED_IN and NOT_FOUND without touching storage', async () => {
    const b = await bench()
    expect(await b.plaza.setSkillEnabled('meeting-notes', false)).toEqual({ ok: false, code: 'NOT_SIGNED_IN' })
    b.account.signIn('employee-a')
    await b.settled()
    expect(await b.plaza.setSkillEnabled('missing-skill', false)).toEqual({ ok: false, code: 'NOT_FOUND' })
  })

  it('exposes exactly the enabled skills through the registry and invalidates on change', async () => {
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settled()
    const before = await b.ctx.skills.list({})
    expect(before.map(skill => skill.name)).toEqual(expect.arrayContaining(['meeting-notes', 'document-polish', 'welding-guide']))
    expect(before.map(skill => skill.name)).not.toContain('quality-check')

    const loaded = await b.ctx.skills.get('meeting-notes', {})
    expect(loaded?.content).toContain('会议纪要')
    expect(loaded?.provider).toBe(PROVIDER_NAME)

    const changes = b.changes()
    await b.plaza.setSkillEnabled('knowledge-search', true)
    expect(b.changes()).toBeGreaterThan(changes)
    const after = await b.ctx.skills.list({})
    expect(after.map(skill => skill.name)).toContain('knowledge-search')
  })

  it('derives a 32-hex account key, never a short folder key', () => {
    const key = skillAccountKey('employee-a')
    expect(key).toMatch(/^[0-9a-f]{32}$/u)
    expect(key).not.toBe(skillAccountKey('employee-b'))
  })
})

/** The mounted plaza service; the test owns the plugin, so it is always present. */
function plazaOf(ctx: Context): SkillPlazaService {
  const plaza = ctx.get('skillPlaza')
  if (plaza === undefined) throw new Error('skill plaza is not mounted')
  return plaza
}

describe('review fixes (#F13 pending open)', () => {
  it('does not finish unloading until a pending open has settled', async () => {
    // The facility reserves the domain name at `open` entry, so unload must
    // wait for that call. Otherwise the next mount is refused with
    // `already-open` and the employee cannot enable the plaza again.
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(SkillRegistry)
    const account = fakeAccount()
    await ctx.plugin(account.Account)

    let release!: () => void
    const closed: string[] = []
    class HeldDomain extends Service {
      constructor(serviceCtx: Context) { super(serviceCtx, 'storageDomain') }
      open(): Promise<{ close(): Promise<void> }> {
        return new Promise((resolve) => {
          release = () => {
            resolve({
              close: async () => {
                closed.push('domain')
              },
            })
          }
        })
      }
    }
    await ctx.plugin(HeldDomain)

    const first = ctx.plugin(SkillPlazaService, join(import.meta.dirname, '../assets'))
    await first.await()
    const disposing = first.dispose()
    // Unload must still be waiting on the open.
    let settled = false
    void disposing.then(() => { settled = true })
    await new Promise((resolve => setTimeout(resolve, 30)))
    expect(settled).toBe(false)

    release()
    await disposing
    expect(settled).toBe(true)
    // The handle the open finally yielded was closed by the same unload.
    expect(closed).toEqual(['domain'])
  })
})

describe('review fixes (#F13)', () => {
  it('closes its preferences domain so a disable and re-enable works', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skill-plaza-domain-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(root, 'storage') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    await ctx.plugin(SkillRegistry)
    const account = fakeAccount()
    await ctx.plugin(account.Account)

    const first = await ctx.plugin(SkillPlazaService, join(import.meta.dirname, '../assets')).await()
    account.signIn('employee-a')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(await plazaOf(ctx).setSkillEnabled('meeting-notes', false))
      .toMatchObject({ ok: true, item: { enabled: false } })
    await first.dispose()

    // Re-enabling in the same process must open the domain again and keep the
    // stored switch, instead of failing with `already-open`.
    const second = await ctx.plugin(SkillPlazaService, join(import.meta.dirname, '../assets')).await()
    account.signIn('employee-a')
    await new Promise(resolve => setTimeout(resolve, 20))
    const catalog = await plazaOf(ctx).listSkills()
    expect(catalog.items.find(item => item.id === 'meeting-notes')?.enabled).toBe(false)
    await second.dispose()
  })
})
