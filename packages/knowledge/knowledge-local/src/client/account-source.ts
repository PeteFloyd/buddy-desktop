/**
 * The signed-in account as the plaza page reads it.
 *
 * The desktop main window keeps one document across sign-out and the next
 * sign-in, so a page that fetched once would keep showing the previous
 * employee's skills. This source publishes an identity key and a counter that
 * a page can depend on: any change clears and reloads, and a request that
 * answers after its key changed is discarded.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'

/** What a page observes about the current account. */
export interface AccountKeySnapshot {
  /**
   * Identity of the account the page may show. Empty when signed out; the
   * generation suffix makes an A→B→A round trip a new value, so a page never
   * reuses a stale snapshot of the same employee.
   */
  readonly key: string
}

/** Live account identity for one client plugin. */
export interface AccountKeySource {
  readonly getSnapshot: () => AccountKeySnapshot
  readonly subscribe: (listener: () => void) => () => void
  /** Begin following the Host stream; returns its disposer. */
  readonly start: () => () => void
}

/**
 * Build the source over the Buddy account stream.
 * @param ctx - client context carrying the Remote assembly.
 * @returns the observable identity source.
 */
export function accountKeySource(ctx: Context): AccountKeySource {
  let snapshot: AccountKeySnapshot = { key: '' }
  const listeners = new Set<() => void>()
  const publish = (next: AccountKeySnapshot): void => {
    if (next.key === snapshot.key) return
    snapshot = next
    for (const listener of listeners) listener()
  }
  const start = (): (() => void) => {
    const stop = ctx.remote.$stream<BuddyAccountState>({
      name: 'buddyAccount',
      open: signal => ctx.remote.buddyAccount.watchState(signal),
      ended: () => new Error('buddy account stream ended'),
      carrierFailed: () => undefined,
    })
    let generation = 0
    void (async () => {
      for await (const frame of stop) {
        const state = frame.value
        if (state.status === 'signed_in') {
          generation += 1
          publish({ key: `${state.user.id}#${String(generation)}` })
        } else {
          publish({ key: '' })
        }
        frame.accept()
      }
    })().catch(() => undefined)
    return () => { stop.dispose() }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start,
  }
}
