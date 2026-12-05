/**
 * Turn identity for one session. A turn id is minted on `turn/start` and
 * reused by every step and retry inside that turn, so the gateway charges one
 * turn once; the next turn, and any parallel session, gets its own.
 *
 * Rebuilding from committed events is what keeps HMR and a recovered session
 * honest: the tracker never invents an id it did not see start.
 */

/** One observed turn boundary. */
export interface TurnBoundary {
  readonly sessionId: string
  readonly turn: number
  readonly kind: 'start' | 'end'
}

/** A deterministic, header-safe id derived from the session and turn number. */
export function turnIdOf(sessionId: string, turn: number): string {
  // The server accepts `[A-Za-z0-9._:-]{1,128}`. A session id already meets the
  // character rule, and the turn number keeps ids distinct across turns.
  return `${sessionId}:${String(turn)}`
}

/**
 * Track `sessionId -> current turn id`. Only a started turn resolves; between
 * turns and for unknown sessions the lookup yields nothing, so a request with
 * no open turn is charged on its own rather than merged into the last one.
 */
export class TurnTracker {
  readonly #open = new Map<string, number>()
  /** Highest turn number each session has started, which is its turn count. */
  readonly #count = new Map<string, number>()

  /**
   * Apply one boundary.
   * @param boundary - the turn event to record.
   */
  observe(boundary: TurnBoundary): void {
    if (boundary.kind === 'start') {
      this.#open.set(boundary.sessionId, boundary.turn)
      this.#count.set(boundary.sessionId, Math.max(this.#count.get(boundary.sessionId) ?? 0, boundary.turn))
      return
    }
    // Only the turn that is actually open can close; a late end for an older
    // turn must not clear the newer one.
    if (this.#open.get(boundary.sessionId) === boundary.turn) this.#open.delete(boundary.sessionId)
  }

  /**
   * The id one request belongs to.
   * @param sessionId - session the request runs in.
   * @returns the current turn id, or undefined between turns.
   */
  resolve(sessionId: string | undefined): string | undefined {
    if (sessionId === undefined) return undefined
    const turn = this.#open.get(sessionId)
    return turn === undefined ? undefined : turnIdOf(sessionId, turn)
  }

  /**
   * How many turns this session has started, which is the turn count the server
   * indexes. A session that never reported a boundary counts as zero.
   * @param sessionId - session being read.
   */
  turnCount(sessionId: string | undefined): number {
    return sessionId === undefined ? 0 : this.#count.get(sessionId) ?? 0
  }

  /** Whether a session currently has an open turn. */
  isOpen(sessionId: string): boolean {
    return this.#open.has(sessionId)
  }

  /**
   * Rebuild state from the committed log of one session, so a restart or HMR
   * lands on the same turn semantics as the live run.
   * @param sessionId - session being restored.
   * @param events - its committed events, in order.
   */
  replay(sessionId: string, events: readonly { readonly type: string; readonly data?: unknown }[]): void {
    for (const event of events) {
      if (event.type !== 'turn/start' && event.type !== 'turn/end') continue
      const data = event.data as { readonly turn?: unknown } | undefined
      const turn = typeof data?.turn === 'number' ? data.turn : undefined
      if (turn === undefined) continue
      const kind = event.type === 'turn/start' ? 'start' : 'end'
      // History is only ever older than what live already applied. A persisted
      // log can lag the live run (its write is buffered), so replaying a start
      // for a turn at or below the newest one seen would regress the boundary
      // and clear a turn that is actually open.
      if (kind === 'start' && turn <= (this.#count.get(sessionId) ?? 0)) continue
      if (kind === 'end' && turn < (this.#open.get(sessionId) ?? Number.POSITIVE_INFINITY)) continue
      this.observe({ sessionId, turn, kind })
    }
  }

  /** Drop everything for a disposed session. */
  forget(sessionId: string): void {
    this.#open.delete(sessionId)
    this.#count.delete(sessionId)
  }
}
