/**
 * Frozen cross-module contract for the Shanqiao Skill Plaza plugin (`@deepseek-ai/dsh-skill-plaza`).
 *
 * Phase 3 scope note (CD1): role-based authorization is deferred to the next phase.
 * `roles` is reserved as optional frontmatter metadata only; no runtime role filtering
 * is enforced in this phase.
 */

/** Built-in icon keys rendered by the Skill Plaza cards and detail modal. */
export type SkillPlazaIcon =
  | 'queue'
  | 'file'
  | 'search'
  | 'agent'
  | 'check'
  | 'knowledge'
  | 'skills'

/** One built-in skill entry exposed to the Skill Plaza UI over Typert Remote. */
export interface SkillPlazaItem {
  readonly id: string
  readonly name: string
  readonly category: string
  readonly icon: SkillPlazaIcon
  readonly description: string
  readonly scenes: readonly string[]
  readonly enabled: boolean
  readonly defaultEnabled: boolean
  /** Reserved optional metadata for future role-based visibility (deferred per CD1). */
  readonly roles?: readonly string[]
}

/** Full Skill Plaza snapshot for the current account. */
export interface SkillPlazaCatalog {
  readonly signedIn: boolean
  readonly categories: readonly string[]
  readonly items: readonly SkillPlazaItem[]
}

/** Structured error codes returned by Skill Plaza mutations. */
export type SkillPlazaErrorCode = 'NOT_SIGNED_IN' | 'NOT_FOUND' | 'STALE_ACCOUNT'

/** Result of toggling one built-in skill on or off for the active account. */
export type SkillPlazaToggleResult =
  | { readonly ok: true; readonly item: SkillPlazaItem }
  | { readonly ok: false; readonly code: SkillPlazaErrorCode }
