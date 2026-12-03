/** One built-in skill glyph. Inline paths keep the plaza independent of the icon sprite. */
import type { SkillPlazaIcon } from '../types.ts'

const PATHS: Readonly<Record<SkillPlazaIcon, string>> = {
  queue: 'M3 4h10M3 8h10M3 12h6',
  file: 'M4 2h5l3 3v9H4zM9 2v3h3',
  search: 'M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM10.5 10.5 13.5 13.5',
  agent: 'M8 2.5 13 5.5v5L8 13.5 3 10.5v-5zM8 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z',
  check: 'M3 8.5 6.5 12 13 4.5',
  knowledge: 'M3 3h4a2 2 0 0 1 2 2v8a2 2 0 0 0-2-2H3zM13 3H9a2 2 0 0 0-2 2v8a2 2 0 0 1 2-2h4z',
  skills: 'M2.5 2.5h4v4h-4zM9.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM9.5 9.5h4v4h-4z',
}

/**
 * Render one skill glyph.
 * @param props.icon - catalog icon key.
 * @param props.size - rendered edge in pixels.
 * @returns the glyph element.
 */
export function SkillGlyph({ icon, size }: { icon: SkillPlazaIcon; size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
      <path d={PATHS[icon]} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
