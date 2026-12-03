/** The sidebar's Personal Knowledge Base glyph: an open book. */
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

/**
 * Render the knowledge glyph at the sidebar's requested edge.
 * @param props - requested edge in pixels.
 * @returns the book icon.
 */
export function KnowledgeIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.1" aria-hidden="true">
      <path d="M3 3h4a2 2 0 0 1 2 2v8a2 2 0 0 0-2-2H3zM13 3H9a2 2 0 0 0-2 2v8a2 2 0 0 1 2-2h4z" strokeLinejoin="round" />
    </svg>
  )
}
