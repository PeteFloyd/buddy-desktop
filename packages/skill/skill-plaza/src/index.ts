/**
 * Shanqiao's built-in skill plaza: a Host-owned catalog of the skills shipped
 * in this package's `assets/`, exposed both as plaza rows over Typert Remote and
 * as an `ctx.skills` provider so the `/` menu and the model's skill catalog
 * follow an employee's enable/disable switches without a restart.
 *
 * Enablement belongs to one signed-in employee: the storage key is the SHA-256
 * prefix of `user.id`, never a short path-style folder key, and every write
 * checks the account it was accepted under after each await.
 *
 * Phase 3 deliberately performs no role filtering (CD1); `roles` rides the
 * metadata for a later phase only.
 *
 * @module @deepseek-ai/dsh-skill-plaza
 */
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-buddy-account'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import type {} from '@deepseek-ai/dsh-plugin-manager'
import type {
  SkillCandidate, SkillDefinition, SkillLookupOptions, SkillProvider, SkillProviderControl,
} from '@deepseek-ai/dsh-skill'
import { BUNDLED_SKILL_RANK } from '@deepseek-ai/dsh-skill'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { scanBuiltInSkills, type BuiltInSkill } from './catalog.ts'
import { skillPlazaDomain, type SkillPlazaPreferences } from './domain.ts'
import type {
  SkillPlazaCatalog, SkillPlazaItem, SkillPlazaToggleResult,
} from './types.ts'

export type * from './types.ts'

/** Cordis plugin name, as the profile row reports it. */
export const name = 'skill-plaza'

/** Provider name registered on `ctx.skills`. */
export const PROVIDER_NAME = 'skill-plaza'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the built-in skill catalog and its per-account switches. */
    skillPlaza: SkillPlazaService
  }
}

/** One account's resolved enablement. */
interface ActiveAccount {
  readonly key: string
  /** Replaced only through this object's owner; never shared with a storage value. */
  overrides: Record<string, boolean>
  /**
   * Resolves once the stored overrides of this account are in `overrides`.
   * A write waits for it so it can never persist a partial map over the
   * account's real switches.
   */
  readonly loaded: Promise<void>
}

/**
 * Derive the account storage key. The digest prefix is stable across processes
 * and collision-safe at 128 bits; the raw employee id never becomes a key.
 * @param userId - signed-in employee id.
 * @returns the 32-hex-character storage key.
 */
export function skillAccountKey(userId: string): string {
  return createHash('sha256').update(userId).digest('hex').slice(0, 32)
}

/**
 * Host service for the built-in skill plaza.
 *
 * The catalog is read once from the shipped `assets/`; every plaza row resolves
 * its switch against the active account, so two employees never share state.
 */
export class SkillPlazaService extends TypertRemoteService {
  static inject = ['buddyAccount', 'skills', 'storageDomain']

  private readonly catalog: readonly BuiltInSkill[]
  private readonly ready: Promise<Domain<typeof skillPlazaDomain>>
  private active: ActiveAccount | undefined
  /** Monotonic; every account transition and disposal advances it. */
  private epoch = 0
  private control: SkillProviderControl | undefined
  private writeChain: Promise<unknown> = Promise.resolve()

  /**
   * @param ctx - Host context carrying the account stream, skill registry, and storage.
   * @param assetRoot - override for the shipped catalog root (tests).
   */
  constructor(ctx: Context, assetRoot?: string) {
    super(ctx, 'skillPlaza', { namespace: 'skillPlaza' })
    this.catalog = scanBuiltInSkills(assetRoot ?? fileURLToPath(new URL('../assets/', import.meta.url)))
    const opening = ctx.storageDomain.open(skillPlazaDomain)
    // Opening can lose a race with disposal; that rejection is the owner's to
    // observe through `ready`, never an unhandled one at teardown.
    void opening.catch(() => {})
    this.ready = opening
    // The facility never closes a handle it handed out. Left open, disabling
    // and re-enabling this plugin fails with `already-open` until a restart.
    let handle: Awaited<ReturnType<typeof ctx.storageDomain.open>> | undefined
    let disposedPlugin = false
    const closingError = (error: unknown): void => {
      ctx.logger.warn(`skill-plaza: closing the preferences domain failed: ${String(error)}`)
    }
    void opening.then((domain) => {
      handle = domain
      // An open that arrives after unload is closed here, not awaited there.
      if (disposedPlugin) void domain.close().catch(closingError)
    }, () => undefined)
    ctx.effect(() => async () => {
      disposedPlugin = true
      // A still-pending open is not awaited: it would block teardown.
      if (handle !== undefined) await handle.close().catch(closingError)
    }, 'skill-plaza: storage domain')
    ctx.effect(() => ctx.skills.registerProvider((control) => {
      this.control = control
      return this.provider()
    }), 'skill-plaza: skills provider')
    ctx.effect(() => {
      const controller = new AbortController()
      void this.track(controller.signal)
      return () => {
        controller.abort()
        // A disposal is a terminal account transition: a queued write from the
        // old generation must observe a changed epoch and refuse to publish.
        this.epoch++
        this.active = undefined
      }
    }, 'skill-plaza: account stream')
  }

  /**
   * Follow the signed-in employee. Consumption never awaits storage: the
   * identity of each observed snapshot is applied synchronously, so a slow
   * open cannot delay a newer logout or account switch behind it.
   * @param signal - subscription lifetime.
   */
  private async track(signal: AbortSignal): Promise<void> {
    try {
      for await (const state of this.ctx.buddyAccount.watch(signal)) {
        this.observe(state)
      }
    } catch (error) {
      if (!signal.aborted) this.ctx.logger.warn(`skill-plaza: account stream failed: ${String(error)}`)
    }
  }

  /**
   * Adopt one snapshot's identity immediately and load its overrides after.
   *
   * The epoch advances here, synchronously, so a read that is still waiting for
   * storage can never publish an account that a later snapshot already
   * replaced. Until that read lands the account starts from shipped defaults.
   * @param state - latest account snapshot.
   */
  private observe(state: BuddyAccountState): void {
    const epoch = ++this.epoch
    if (state.status !== 'signed_in') {
      this.active = undefined
      this.refresh()
      return
    }
    const key = skillAccountKey(state.user.id)
    const account: ActiveAccount = { key, overrides: {}, loaded: Promise.resolve() }
    const loading = this.ready.then((domain) => {
      if (this.epoch !== epoch || this.active !== account) return
      const stored = domain.table('preferences').get(key)
      if (this.epoch !== epoch || this.active !== account) return
      account.overrides = { ...(stored?.overrides ?? {}) }
      this.refresh()
    })
    // The record is mutable in one field only: `overrides` becomes the stored
    // map at the same instant the write queue may first see the account.
    ;(account as { loaded: Promise<void> }).loaded = loading.then(() => undefined, () => undefined)
    this.active = account
    this.refresh()
    void loading.catch((error: unknown) => {
      if (this.epoch === epoch) this.ctx.logger.warn(`skill-plaza: reading ${key} failed: ${String(error)}`)
    })
  }

  /** Invalidate the skills catalog and tell the plugin page something changed. */
  private refresh(): void {
    this.control?.invalidate()
    this.ctx.emit('plugin-manager/changed', { reason: 'plugin' })
  }

  /** Whether one skill is on for the active account. */
  private enabled(skill: BuiltInSkill): boolean {
    return this.active?.overrides[skill.id] ?? skill.defaultEnabled
  }

  /** Project one catalog entry for the plaza snapshot. */
  private item(skill: BuiltInSkill): SkillPlazaItem {
    return {
      id: skill.id,
      name: skill.title,
      category: skill.category,
      icon: skill.icon,
      description: skill.description,
      scenes: skill.scenes,
      enabled: this.enabled(skill),
      defaultEnabled: skill.defaultEnabled,
      ...(skill.roles === undefined ? {} : { roles: skill.roles }),
    }
  }

  /** The plaza snapshot for the active account. */
  @Remote
  listSkills(): Promise<SkillPlazaCatalog> {
    const categories = [...new Set(this.catalog.map(skill => skill.category))]
    return Promise.resolve({
      signedIn: this.active !== undefined,
      categories,
      items: this.catalog.map(skill => this.item(skill)),
    })
  }

  /**
   * Turn one built-in skill on or off for the active account.
   * @param id - built-in skill id.
   * @param enabled - requested state.
   * @returns the updated row, or why it could not be applied.
   */
  @Remote
  setSkillEnabled(id: string, enabled: boolean): Promise<SkillPlazaToggleResult> {
    const skill = this.catalog.find(entry => entry.id === id)
    if (skill === undefined) return Promise.resolve({ ok: false, code: 'NOT_FOUND' })
    const target = this.active
    if (target === undefined) return Promise.resolve({ ok: false, code: 'NOT_SIGNED_IN' })
    const work = async (): Promise<SkillPlazaToggleResult> => {
      if (!this.owns(target)) return { ok: false, code: 'STALE_ACCOUNT' }
      // A write must see the account's real switches, not the empty map that
      // exists between observing the identity and reading its storage.
      await target.loaded
      if (!this.owns(target)) return { ok: false, code: 'STALE_ACCOUNT' }
      const domain = await this.ready
      if (!this.owns(target)) return { ok: false, code: 'STALE_ACCOUNT' }
      const next = { ...target.overrides, [id]: enabled }
      const record: SkillPlazaPreferences = { overrides: next }
      await domain.table('preferences').put(target.key, record)
      // The write went to the account it was accepted under. If the employee
      // changed meanwhile, the caller must re-read instead of showing this row.
      if (!this.owns(target)) return { ok: false, code: 'STALE_ACCOUNT' }
      target.overrides[id] = enabled
      this.refresh()
      return { ok: true, item: this.item(skill) }
    }
    const result = this.writeChain.then(work, work)
    this.writeChain = result.catch(() => undefined)
    return result
  }

  /** Whether `account` is still the one writes may publish to. */
  private owns(account: ActiveAccount): boolean {
    return this.active === account
  }

  /** The `ctx.skills` provider exposing only the active account's enabled skills. */
  private provider(): SkillProvider {
    return {
      name: PROVIDER_NAME,
      list: (options: SkillLookupOptions): Promise<readonly SkillCandidate[]> => {
        options.signal?.throwIfAborted()
        return Promise.resolve(this.catalog
          .filter(skill => this.enabled(skill))
          .map(skill => ({
            name: skill.id,
            description: skill.description,
            path: skill.path,
            invocation: { modelInvocable: true, userInvocable: true },
            source: 'bundled',
            provider: PROVIDER_NAME,
            rank: BUNDLED_SKILL_RANK,
            locator: skill.id,
            metadata: {
              title: skill.title,
              category: skill.category,
              icon: skill.icon,
              scenes: skill.scenes,
            },
          })))
      },
      get: (candidate: SkillCandidate, options: SkillLookupOptions): Promise<SkillDefinition | undefined> => {
        options.signal?.throwIfAborted()
        const skill = this.catalog.find(entry => entry.id === candidate.locator)
        if (skill === undefined || !this.enabled(skill)) return Promise.resolve(undefined)
        return Promise.resolve({
          name: skill.id,
          description: skill.description,
          path: skill.path,
          invocation: { modelInvocable: true, userInvocable: true },
          source: 'bundled',
          provider: PROVIDER_NAME,
          resourceBase: { kind: 'directory', path: fileURLToPath(new URL('../assets/', import.meta.url)) },
          content: skill.content,
          metadata: {
            title: skill.title,
            category: skill.category,
            icon: skill.icon,
            scenes: skill.scenes,
          },
        })
      },
    }
  }
}

export default SkillPlazaService
