/** The sidebar credit capsule: one line of balance, refreshed per account. */
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { PluginSyncKey } from './locales.ts'

/** What the capsule needs from its owner. */
export interface CreditCapsuleInjected {
  /** Current one-line label, or undefined while it must stay hidden. */
  readonly label: () => string | undefined
  /** Whether the balance is spent, so the row can be dimmed. */
  readonly exhausted: () => boolean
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
  const label = capsule.label()
  if (label === undefined) return null
  return (
    <button
      type="button"
      className={capsule.exhausted() ? 'plugin-sync-capsule plugin-sync-capsule--spent' : 'plugin-sync-capsule'}
      title={t('capsuleLabel')}
      onClick={() => { capsule.refresh() }}
    >
      <span className="plugin-sync-capsule__dot" aria-hidden="true" />
      <span className="plugin-sync-capsule__text">{label}</span>
    </button>
  )
}
