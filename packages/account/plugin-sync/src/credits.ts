/**
 * Credit-status presentation rules: how one `/api/credits/me` body becomes the
 * capsule text, and what a 402 means to the user. Kept pure so the wording and
 * the "never show a stale balance" rule are testable without a DOM.
 */

import type { CreditStatusSnapshot } from './contracts.ts'
import type { CreditsView } from './types.ts'

/** The user-facing state of the sidebar capsule. */
export type CapsuleState =
  | { readonly kind: 'hidden' }
  | { readonly kind: 'ready'; readonly text: string; readonly exhausted: boolean }
  | { readonly kind: 'error'; readonly text: string }

/**
 * Whether a parsed body is a usable credit snapshot. A 200 whose shape is wrong
 * is treated as unavailable: showing a guessed balance is worse than showing
 * none.
 * @param value - parsed JSON body.
 */
export function isCreditSnapshot(value: unknown): value is CreditStatusSnapshot {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.enabled === 'boolean'
    && typeof record.dailyLimit === 'number'
    && typeof record.requestCost === 'number'
    && typeof record.remaining === 'number'
    && typeof record.principalKey === 'string'
    && typeof record.usageDate === 'string'
    && typeof record.exempt === 'boolean'
}

/**
 * The capsule for one account. An exempt administrator sees a distinct label
 * instead of a number; an empty balance is marked exhausted so the client can
 * disable input rather than let the user discover it on send.
 * @param view - fetched credits, or why they were unavailable.
 */
export function capsuleFor(view: CreditsView): CapsuleState {
  if (view.kind === 'unavailable') {
    return view.message === '' ? { kind: 'hidden' } : { kind: 'error', text: view.message }
  }
  const { credits } = view
  if (!credits.enabled) return { kind: 'hidden' }
  if (credits.exempt) return { kind: 'ready', text: '管理账号 · 不扣积分', exhausted: false }
  const exhausted = credits.remaining < credits.requestCost
  return { kind: 'ready', text: `积分 ${String(credits.remaining)} / ${String(credits.dailyLimit)}`, exhausted }
}

/**
 * The message a 402 shows. The server's body carries the reason and reset
 * instant; a client that cannot read it still gets a stable sentence.
 * @param body - parsed 402 body, when it was readable.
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

/**
 * Whether a balance request may be applied. A response that arrives after the
 * account changed belongs to the previous employee and must be discarded.
 * @param requestedFor - account key the request was issued for.
 * @param currentKey - account key in force now.
 */
export function creditsStillOwned(requestedFor: string | null, currentKey: string | null): boolean {
  return requestedFor !== null && requestedFor === currentKey
}
