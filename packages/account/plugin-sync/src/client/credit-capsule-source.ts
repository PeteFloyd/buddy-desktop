/**
 * The live state behind the sidebar credit capsule: what the Host last said
 * about the signed-in employee's allowance, and when to read it again.
 *
 * Two independent guards decide whether an answer may paint:
 * - the account generation, bumped by every real sign-in transition, and
 * - the read sequence, so an older request that answers last loses.
 *
 * Attribution never compares the employee id with the Host's `principalKey`:
 * they are different dimensions (`user:<id>` vs `company:<login>`), and that
 * comparison discarded every real balance. The answer's own two statements of
 * the principal must agree instead, and freshness decides the rest.
 *
 * @module @deepseek-ai/dsh-plugin-sync/client/credit-capsule-source
 */
import type { PluginSyncSnapshot } from '../types.ts'

/** What the capsule renders. */
export type CapsulePhase =
  | { readonly kind: 'hidden' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'exempt' }
  | {
    readonly kind: 'balance'
    readonly remaining: number
    readonly limit: number
    readonly requestCost: number
  }

/** One capsule render state. */
export interface CapsuleSnapshot {
  readonly phase: CapsulePhase
  /** Whether the remaining allowance no longer covers one request. */
  readonly exhausted: boolean
  /** Instant the Host resets the daily allowance, when it reported one. */
  readonly resetAt: string | null
}

/** Observable capsule state: the slot subscribes, the owner publishes. */
export interface CapsuleStore {
  /** Current state; the same object until something changes. */
  getSnapshot(): CapsuleSnapshot
  /**
   * Subscribe to changes.
   * @param listener - called once per published change.
   * @returns the unsubscribe.
   */
  subscribe(listener: () => void): () => void
}

const HIDDEN: CapsuleSnapshot = { phase: { kind: 'hidden' }, exhausted: false, resetAt: null }
const UNAVAILABLE: CapsuleSnapshot = { phase: { kind: 'unavailable' }, exhausted: false, resetAt: null }
const EXEMPT: CapsuleSnapshot = { phase: { kind: 'exempt' }, exhausted: false, resetAt: null }

/**
 * How often a signed-in client re-reads the Host snapshot. The Host itself
 * refreshes the balance after each settled turn and on its heartbeat; this poll
 * is what carries those changes to the capsule without a push channel.
 */
export const CAPSULE_POLL_MS = 15_000
/** How far past the reported reset instant the midnight refresh lands. */
export const CAPSULE_ROLLOVER_GRACE_MS = 1_000

/** One signed-in employee, as the account stream reports them. */
export interface CapsuleAccount {
  readonly id: string
}

/** One Host answer, reduced to what the capsule may render. */
export type CapsuleAnswer =
  | { readonly ok: true; readonly value: PluginSyncSnapshot }
  | { readonly ok: false }

/** The Remote calls this source makes. */
export interface CapsuleRemoteFace {
  /** Read the current snapshot. */
  getSnapshot(): Promise<CapsuleAnswer>
  /** Ask the Host to reconcile the manifest and the balance, then read. */
  refresh(): Promise<CapsuleAnswer>
}

/** The capsule's owner face, handed to the registered slot. */
export interface CapsuleSource {
  readonly store: CapsuleStore
  /**
   * Follow one account observation: the signed-in employee, or `undefined` when
   * nobody is. A repeated frame for the same employee keeps the state and its
   * timers; any real transition retires the previous balance.
   * @param account - the employee in force now.
   */
  setAccount(account: CapsuleAccount | undefined): void
  /** Re-read the balance now; the capsule's own control. */
  reload(): void
  /** Stop every timer and drop in-flight answers. */
  dispose(): void
}

/**
 * Build the live capsule state over the Host Remote face.
 * @param remote - the `pluginSync` Remote namespace.
 * @returns the source the Client plugin owns.
 */
export function createCapsuleSource(remote: CapsuleRemoteFace): CapsuleSource {
  let snapshot: CapsuleSnapshot = HIDDEN
  const listeners = new Set<() => void>()
  const store: CapsuleStore = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const publish = (next: CapsuleSnapshot): void => {
    if (sameSnapshot(snapshot, next)) return
    snapshot = next
    for (const listener of [...listeners]) listener()
  }

  let poll: ReturnType<typeof setInterval> | undefined
  let rollover: ReturnType<typeof setTimeout> | undefined
  /** The account generation in force; bumped by every real transition. */
  let generation = 0
  /** Sequence of the newest read; an older answer may never publish. */
  let request = 0
  /** The employee in force, so a switch between two signed-in people is a transition too. */
  let account: CapsuleAccount | undefined
  let disposed = false

  /**
   * Read one Host snapshot into a render state.
   * @param value - the Host snapshot.
   */
  function interpret(value: PluginSyncSnapshot): CapsuleSnapshot {
    if (!value.signedIn) return HIDDEN
    const credits = value.credits
    const named = value.principalKey
    // The snapshot names the principal once the manifest is reconciled, and the
    // balance body names the principal its numbers belong to. They are the same
    // dimension, so a disagreement means this answer is not one employee's.
    if (named !== null && named !== '' && credits !== null && credits.principalKey !== named) return HIDDEN
    if (value.creditsError !== null) return UNAVAILABLE
    if (credits === null) return HIDDEN
    if (!credits.enabled) return HIDDEN
    if (credits.exempt) return EXEMPT
    return {
      phase: { kind: 'balance', remaining: credits.remaining, limit: credits.dailyLimit, requestCost: credits.requestCost },
      exhausted: credits.remaining < credits.requestCost,
      resetAt: credits.resetAt,
    }
  }

  /**
   * Re-read once the daily allowance rolls over, so an idle desktop never keeps
   * yesterday's balance on screen. An instant already past is not re-armed: the
   * Host reports the next one and the poll catches up.
   * @param resetAt - the instant the Host reported, or null when it reported none.
   */
  function armRollover(resetAt: string | null): void {
    clearTimeout(rollover)
    rollover = undefined
    const due = resetAt === null ? Number.NaN : Date.parse(resetAt)
    if (!Number.isFinite(due) || due <= Date.now()) return
    rollover = setTimeout(() => {
      rollover = undefined
      // `getSnapshot` only returns the Host's cache, which still holds
      // yesterday's balance: the rollover has to make the Host read the new day.
      ask(true)
    }, due - Date.now() + CAPSULE_ROLLOVER_GRACE_MS)
  }

  /**
   * Run one Host read and publish its answer only while both the generation and
   * the read are still the newest. The Host's own epoch protects its state; this
   * is the Client's half, and it also covers a transport failure.
   * @param reconcile - ask the Host to reconcile rather than just read.
   */
  function ask(reconcile: boolean): void {
    if (disposed || account === undefined) return
    const epoch = generation
    const ticket = ++request
    /** Whether this answer still speaks for the balance on screen. */
    const owned = (): boolean => !disposed && account !== undefined && epoch === generation && ticket === request
    const call = reconcile ? remote.refresh() : remote.getSnapshot()
    void call.then((answer) => {
      if (!owned()) return
      if (!answer.ok) {
        publish(UNAVAILABLE)
        return
      }
      const next = interpret(answer.value)
      publish(next)
      armRollover(next.resetAt)
    }).catch(() => {
      if (!owned()) return
      publish(UNAVAILABLE)
    })
  }

  function setAccount(next: CapsuleAccount | undefined): void {
    // A repeated status frame for the same employee is not a transition.
    if (next === undefined ? account === undefined : account?.id === next.id) return
    clearInterval(poll)
    clearTimeout(rollover)
    poll = undefined
    rollover = undefined
    // Every answer still in flight belongs to the employee who just left.
    generation += 1
    request += 1
    account = next
    publish(HIDDEN)
    if (next === undefined) return
    // A turn's spend, a refund and the midnight rollover all reach the capsule
    // through this poll, since the Host does not push balance changes.
    poll = setInterval(() => { ask(false) }, CAPSULE_POLL_MS)
    // The Host clears the previous employee's balance on the transition, so the
    // first read often finds nothing; reconciling is what makes the new
    // employee's balance appear without waiting for a poll.
    ask(true)
  }

  function dispose(): void {
    disposed = true
    clearInterval(poll)
    clearTimeout(rollover)
    poll = undefined
    rollover = undefined
    generation += 1
    request += 1
    account = undefined
    listeners.clear()
  }

  return { store, setAccount, reload: () => { ask(true) }, dispose }
}

/**
 * Whether two capsule states render identically.
 * @param left - current state.
 * @param right - candidate state.
 */
function sameSnapshot(left: CapsuleSnapshot, right: CapsuleSnapshot): boolean {
  if (left === right) return true
  if (left.exhausted !== right.exhausted || left.resetAt !== right.resetAt) return false
  const a = left.phase
  const b = right.phase
  if (a.kind !== b.kind) return false
  if (a.kind !== 'balance' || b.kind !== 'balance') return true
  return a.remaining === b.remaining && a.limit === b.limit && a.requestCost === b.requestCost
}
