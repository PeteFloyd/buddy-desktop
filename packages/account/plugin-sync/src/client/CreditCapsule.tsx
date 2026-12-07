/** The sidebar credit capsule: one line of balance, refreshed per account. */
import { useState, useSyncExternalStore } from 'react'
import { IconRefreshOutlineRegular, IconSparkleRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './CreditCapsule.module.css'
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
 * Render the account's balance card in the sidebar footer.
 * @param props - locale copy, sidebar width and the owner's live values.
 * @returns the card, or null while signed out or awaiting the first balance.
 */
export function CreditCapsule({ t, capsule, wide }: CreditCapsuleProps) {
  const [refreshing, setRefreshing] = useState(false)
  const snapshot = useSyncExternalStore(capsule.store.subscribe, capsule.store.getSnapshot)
  const label = labelOf(snapshot, t)
  if (label === undefined) return null
  const phase = snapshot.phase
  const low = phase.kind === 'balance' && phase.remaining > 0
    && phase.remaining <= Math.max(phase.requestCost * 4, Math.floor(phase.limit * 0.2))
  const state = phase.kind === 'balance' ? (snapshot.exhausted ? 'exhausted' : low ? 'low' : 'normal') : phase.kind
  const remaining = phase.kind === 'balance' ? phase.remaining : 0
  const limit = phase.kind === 'balance' ? phase.limit : 0
  const ratio = phase.kind === 'exempt' ? 1 : limit > 0 ? Math.max(0, Math.min(1, remaining / limit)) : 0
  const status = phase.kind === 'exempt' ? t('capsuleFree')
    : phase.kind === 'unavailable' ? t('capsuleUnavailableState')
      : snapshot.exhausted ? t('capsuleExhausted') : low ? t('capsuleLow') : undefined
  return (
    <button
      type="button"
      className={wide ? css.card : `${css.card} ${css.collapsed}`}
      data-refreshing={refreshing}
      data-state={state}
      aria-label={`${label} · ${t('refresh')}`}
      title={t('refresh')}
      onClick={() => { setRefreshing(true); capsule.refresh() }}
    >
      {wide ? <span className={css.expanded}>
        <span className={css.heading}>
          <IconSparkleRegular size={14} />
          <span className={css.label}>{t('capsuleLabel')}</span>
          {status !== undefined && <span className={css.status}>{status}</span>}
          <span className={css.refresh} data-refresh-icon onAnimationEnd={() => { setRefreshing(false) }}>
            <IconRefreshOutlineRegular size={14} />
          </span>
        </span>
        <span className={css.metric}>
          <span className={css.value}>{phase.kind === 'balance' ? remaining : phase.kind === 'exempt' ? '∞' : '—'}</span>
          {phase.kind === 'balance' && <span className={css.total}>{` / ${limit}`}</span>}
        </span>
        <span className={css.progress} role="progressbar" aria-label={t('capsuleLabel')}
          aria-valuemin={0} aria-valuemax={Math.max(1, limit, remaining)}
          aria-valuenow={phase.kind === 'balance' ? remaining : undefined} aria-valuetext={status}>
          <span className={css.fill} style={{ transform: `scaleX(${ratio})` }} />
        </span>
      </span> : <span className={css.rail}>
        <span className={css.ringFace}>
          <svg className={css.ring} viewBox="0 0 28 28" role="progressbar" aria-label={t('capsuleLabel')}
            aria-valuemin={0} aria-valuemax={Math.max(1, limit, remaining)}
            aria-valuenow={phase.kind === 'balance' ? remaining : undefined} aria-valuetext={status}>
            <circle className={css.ringTrack} cx={14} cy={14} r={12} />
            <circle className={css.ringValue} cx={14} cy={14} r={12} pathLength={100}
              strokeDasharray={100} strokeDashoffset={100 * (1 - ratio)} />
          </svg>
          <span className={css.refresh} data-refresh-icon onAnimationEnd={() => { setRefreshing(false) }}>
            <IconRefreshOutlineRegular size={12} />
          </span>
        </span>
        <span className={css.railValue}>{phase.kind === 'balance' ? remaining : phase.kind === 'exempt' ? '∞' : '—'}</span>
      </span>}
    </button>
  )
}
