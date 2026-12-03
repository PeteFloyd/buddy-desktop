/**
 * The built-in skill catalog: one directory per skill under the package's
 * `assets/`, each holding a `SKILL.md` whose YAML frontmatter carries the plaza
 * metadata and whose body is the instruction the model receives.
 *
 * Adding a built-in skill is adding one directory: nothing in this module names
 * a skill, so the plaza and the skill registry pick it up on the next start.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { SkillPlazaIcon } from './types.ts'

/** Icon keys the client can render; anything else falls back to the generic glyph. */
const ICONS: Readonly<Record<SkillPlazaIcon, true>> = {
  queue: true, file: true, search: true, agent: true, check: true, knowledge: true, skills: true,
}

/** One parsed built-in skill. */
export interface BuiltInSkill {
  readonly id: string
  readonly title: string
  readonly category: string
  readonly icon: SkillPlazaIcon
  readonly description: string
  readonly scenes: readonly string[]
  readonly defaultEnabled: boolean
  readonly roles?: readonly string[]
  /** Markdown instruction body after the frontmatter. */
  readonly content: string
  /** Absolute instruction file path, handed to the skill registry. */
  readonly path: string
}

interface Frontmatter {
  readonly name?: unknown
  readonly description?: unknown
  readonly metadata?: unknown
}

/**
 * Split one `SKILL.md` into its YAML frontmatter and body.
 * @param source - raw file contents.
 * @returns parsed frontmatter (empty when absent) and the trimmed body.
 */
export function parseSkillDocument(source: string): { frontmatter: Frontmatter; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(source)
  if (match === null) return { frontmatter: {}, body: source.trim() }
  let frontmatter: Frontmatter = {}
  try {
    const parsed: unknown = parseYaml(match[1] ?? '')
    if (typeof parsed === 'object' && parsed !== null) frontmatter = parsed as Frontmatter
  } catch {
    // A malformed frontmatter block must not hide the skill from the plaza:
    // the directory still names it, and the body stays usable.
  }
  return { frontmatter, body: source.slice(match[0].length).trim() }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '') : []
}

/**
 * Read every `assets/<id>/SKILL.md` below one root.
 * @param assetsRoot - the package's own `assets` directory.
 * @returns built-in skills in directory-name order.
 */
export function scanBuiltInSkills(assetsRoot: string): BuiltInSkill[] {
  let entries: string[]
  try {
    entries = readdirSync(assetsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
  } catch {
    return []
  }
  const skills: BuiltInSkill[] = []
  for (const id of entries) {
    const path = join(assetsRoot, id, 'SKILL.md')
    let source: string
    try {
      source = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    const { frontmatter, body } = parseSkillDocument(source)
    const metadata = typeof frontmatter.metadata === 'object' && frontmatter.metadata !== null
      ? frontmatter.metadata as Record<string, unknown>
      : {}
    const description = typeof frontmatter.description === 'string' ? frontmatter.description : ''
    const roles = strings(metadata.roles)
    skills.push({
      id,
      title: typeof metadata.title === 'string' && metadata.title !== '' ? metadata.title : id,
      category: typeof metadata.category === 'string' && metadata.category !== '' ? metadata.category : '通用',
      icon: typeof metadata.icon === 'string' && metadata.icon in ICONS ? metadata.icon as SkillPlazaIcon : 'skills',
      description,
      scenes: strings(metadata.scenes),
      defaultEnabled: metadata.defaultEnabled === true,
      ...(roles.length === 0 ? {} : { roles }),
      content: body,
      path,
    })
  }
  return skills
}

/**
 * The stable list of categories present in a catalog, in first-seen order.
 * @param skills - built-in catalog.
 * @returns distinct category names.
 */
export function catalogCategories(skills: readonly BuiltInSkill[]): string[] {
  return [...new Set(skills.map(skill => skill.category))]
}
