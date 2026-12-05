/** The sidebar credit capsule: one line of balance, refreshed per account. */
import { useSyncExternalStore } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { CapsuleView } from './capsule-store.ts'
import type { PluginSyncKey } from './locales.ts'

/** What the capsule needs from its owner. */
export interface CreditCapsuleInjected {
  /** The current view; a subscribable store so a late answer still paints. */
  readonly view: () => CapsuleView
  /** Subscribe to view changes; the returned function unsubscribes. */
  readonly subscribe: (listener: () => void) => () => void
  /** Ask the Host for a fresh balance. */
  readonly refresh: () => void
}

/** Slot props the footer seat hands an occupant. */
export type CreditCapsuleProps = PropsRuntime<'sidebar.footer.action'> & {
  readonly t: (key: PluginSyncKey) => string
  readonly capsule: CreditCapsuleInjected
}

/**
 * Render the balance capsule. It stays a single line so it can never push the
 * sidebar footer around, and it renders nothing at all while signed out.
 * @param props - locale copy and the owner's live values.
 * @returns the capsule row, or null when hidden.
 */
export function CreditCapsule({ t, capsule }: CreditCapsuleProps) {
  // The store drives the render: the first paint has no balance, and the answer
  // that follows re-renders through this subscription.
  const view = useSyncExternalStore(capsule.subscribe, capsule.view, capsule.view)
  if (view.kind === 'hidden') return null
  const exhausted = view.kind === 'ready' && view.exhausted
  return (
    <button
      type="button"
      className={exhausted ? 'plugin-sync-capsule plugin-sync-capsule--spent' : 'plugin-sync-capsule'}
      title={t('capsuleLabel')}
      onClick={() => { capsule.refresh() }}
    >
      <span className="plugin-sync-capsule__dot" aria-hidden="true" />
      <span className="plugin-sync-capsule__text">{view.text}</span>
    </button>
  )
}
