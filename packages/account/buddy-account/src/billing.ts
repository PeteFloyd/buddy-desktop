/** Gateway billing and live turn identity. */
export interface PluginSyncTurnLookup {
  /** The turn one request belongs to, or nothing between turns. */
  resolveTurnId(sessionId: string | undefined): string | undefined
  /**
   * Resolve once turn lookups are answerable. A host plugin that just reloaded
   * is still replaying committed history; asking before that charges a request
   * without the turn it belongs to.
   */
  whenTurnTrackingReady?(): Promise<void>
  /** Tell the capsule the balance may have moved. */
  notifyCreditsMayHaveChanged(): void
}

/** Gateway billing headers. */
export const TURN_ID_HEADER = 'x-buddy-turn-id'
export const REQUEST_KIND_HEADER = 'x-buddy-request-kind'
export const REQUEST_KIND_TITLE = 'title'

/** Explain a gateway refusal in the account UI.
 * @param body - Parsed refusal.
 * @returns The balance and reset time when available.
 */
export function quotaExhaustedMessage(body: unknown): string {
  const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}
  const resetAt = typeof record.resetAt === 'string' ? record.resetAt : ''
  const remaining = typeof record.remaining === 'number' ? record.remaining : undefined
  const base = '今日积分已用完，请明日再试或联系管理员调整额度。'
  const parts = [base]
  if (remaining !== undefined) parts.push(`剩余积分 ${String(remaining)}。`)
  if (resetAt !== '') parts.push(`额度将于 ${resetAt} 重置。`)
  return parts.join('')
}
