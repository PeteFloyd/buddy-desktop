/** The sidebar's Skill Plaza glyph: four tiles, matching the prototype. */
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

/**
 * Render the plaza glyph at the sidebar's requested edge.
 * @param props - requested edge in pixels.
 * @returns the four-tile icon.
 */
export function SkillPlazaIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.1" aria-hidden="true">
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
    </svg>
  )
}
