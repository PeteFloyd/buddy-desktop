/**
 * A tiny subscribable store for the capsule's visible state.
 *
 * The sidebar slot renders once; a Remote answer that arrives later must make it
 * render again, so the state lives here rather than in a closure the component
 * cannot observe. A generation guards every write: a response for the previous
 * account, or an older request for this one, can never replace a newer value.
 */
import type { SyncHealthState } from '../contracts.ts'

/** What the capsule shows. `hidden` renders nothing at all. */
export type CapsuleView =
  | { readonly kind: 'hidden' }
  | { readonly kind: 'ready'; readonly text: string; readonly exhausted: boolean }
  | { readonly kind: 'error'; readonly text: string }

/** One published snapshot plus the generation it was accepted under. */
export interface CapsuleSnapshot {
  readonly view: CapsuleView
  /** Account identity this view belongs to; empty while signed out. */
  readonly accountKey: string
  /** Monotonic write counter, so an older response can be rejected. */
  readonly revision: number
  readonly syncState: SyncHealthState
}

/** A store a slot component can subscribe to. */
export interface CapsuleStore {
  readonly get: () => CapsuleSnapshot
  readonly subscribe: (listener: () => void) => () => void
  /**
   * Apply one candidate view.
   * @param accountKey - identity the value was produced for.
   * @param revision - request sequence the value was produced under.
   * @param view - the value to publish.
   */
  readonly apply: (accountKey: string, revision: number, view: CapsuleView) => void
  /** Drop everything for an account transition. */
  readonly reset: (accountKey: string) => void
}

/**
 * Build one store.
 * @returns the store, starting hidden for no account.
 */
export function createCapsuleStore(): CapsuleStore {
  let snapshot: CapsuleSnapshot = { view: { kind: 'hidden' }, accountKey: '', revision: 0, syncState: 'idle' }
  let revision = 0
  const listeners = new Set<() => void>()
  const publish = (next: CapsuleSnapshot): void => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  return {
    get: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    apply(accountKey, requestRevision, view) {
      // A stale account or a stale request loses: the newest answer for the
      // account in force is the only one allowed to paint.
      if (accountKey !== snapshot.accountKey) return
      if (requestRevision < snapshot.revision) return
      publish({ ...snapshot, view, revision: requestRevision })
    },
    reset(accountKey) {
      revision += 1
      publish({ view: { kind: 'hidden' }, accountKey, revision, syncState: 'idle' })
    },
  }
}

/** The next request sequence for one store, so every call is ordered. */
export function nextRevision(store: CapsuleStore): number {
  return store.get().revision + 1
}
