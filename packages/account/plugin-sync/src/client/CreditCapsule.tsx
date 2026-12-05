/** The sidebar credit capsule: one line of balance, refreshed per account. */
import { useSyncExternalStore } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { CapsuleSnapshot, CapsuleStore } from './credit-capsule-source.ts'
import type { PluginSyncKey } from './locales.ts'

/** What the capsule needs from its owner. */
export interface CreditCapsuleInjected {
  /** Live balance state; every Host answer publishes to it. */
  readonly store: CapsuleStore
  /** Ask the Host for a fresh balance. */
  readonly refresh: () => void
}

/** Slot props the footer seat hands an occupant. */
export type CreditCapsuleProps = PropsRuntime<'sidebar.footer.action'> & {
  readonly t: (key: PluginSyncKey, params?: Record<string, unknown>) => string
  readonly capsule: CreditCapsuleInjected
}

/**
 * The one-line copy for a capsule state, or undefined while it stays hidden.
 * @param snapshot - live balance state.
 * @param t - locale copy of the capsule's namespace.
 */
function labelOf(snapshot: CapsuleSnapshot, t: CreditCapsuleProps['t']): string | undefined {
  const phase = snapshot.phase
  switch (phase.kind) {
    case 'hidden': return undefined
    case 'unavailable': return t('capsuleUnavailable')
    case 'exempt': return t('capsuleExempt')
    case 'balance':
      return t('capsuleBalance', { remaining: String(phase.remaining), limit: String(phase.limit) })
  }
}

/**
 * Render the balance capsule. It stays a single line so it can never push the
 * sidebar footer around, and it renders nothing at all while signed out. The
 * first paint has no balance yet, so the row follows the store instead of a
 * value captured at registration.
 * @param props - locale copy and the owner's live values.
 * @returns the capsule row, or null when hidden.
 */
export function CreditCapsule({ t, capsule }: CreditCapsuleProps) {
  const snapshot = useSyncExternalStore(capsule.store.subscribe, capsule.store.getSnapshot)
  const label = labelOf(snapshot, t)
  if (label === undefined) return null
  return (
    <button
      type="button"
      className={snapshot.exhausted ? 'plugin-sync-capsule plugin-sync-capsule--spent' : 'plugin-sync-capsule'}
      title={t('capsuleLabel')}
      onClick={() => { capsule.refresh() }}
    >
      <span className="plugin-sync-capsule__dot" aria-hidden="true" />
      <span className="plugin-sync-capsule__text">{label}</span>
    </button>
  )
}
