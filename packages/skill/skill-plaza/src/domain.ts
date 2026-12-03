/** Durable per-account enablement overrides for built-in skills. */
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'

/** One account's stored overrides; a skill absent here keeps its shipped default. */
export interface SkillPlazaPreferences {
  readonly overrides: Readonly<Record<string, boolean>>
}

const preferencesSchema = z.object({
  overrides: z.record(z.string(), z.boolean()),
})

/** Account-keyed enablement; the storage key is `sha256(user.id).slice(0, 32)`. */
export const skillPlazaDomain = defineDomain({
  name: 'skill_plaza',
  version: 1,
  tables: {
    preferences: domainTable<string, SkillPlazaPreferences>(preferencesSchema),
  },
})
