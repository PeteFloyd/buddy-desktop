/**
 * Pure trace-upload policy: which session ids may be uploaded, what one
 * snapshot carries, and how a failed attempt is classified. The queue, the
 * flush, and the HTTP call live in the service; everything decidable without
 * I/O lives here so it can be tested in microseconds.
 */

import {
  MAX_TRACE_BYTES,
  SAFE_SESSION_ID_PATTERN,
  TRACE_HEADER_APP_VERSION,
  TRACE_HEADER_ERROR_CODE,
  TRACE_HEADER_HAS_ERROR,
  TRACE_HEADER_PLUGINS,
  TRACE_HEADER_TURN_COUNT,
} from './contracts.ts'
import type { TraceSnapshot, UploadOutcome } from './types.ts'

/**
 * Debounce between the last `turn/end` of a session and its trace read, in
 * milliseconds. A burst of turn ends must read the file once.
 */
export const TRACE_DEBOUNCE_MS = 1500

/** Whether a session id can be one path segment and meet the server's pattern. */
export function isUploadableSessionId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_SESSION_ID_PATTERN.test(value)
}

/** Whether a payload starts with the zstd frame magic `28 b5 2f fd`. */
export function hasZstdMagic(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4
    && bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd
}

/**
 * Whether a read snapshot may be sent at all. A payload that is oversized or
 * not a zstd frame can never be accepted, so sending it would only churn.
 * @param bytes - the file contents read from storage.
 */
export function isSettleablePayload(bytes: Uint8Array): boolean {
  return bytes.byteLength > 0 && bytes.byteLength <= MAX_TRACE_BYTES && hasZstdMagic(bytes)
}

/**
 * The request headers the server indexes a trace under. An error code is never
 * JSON; every field is a bounded scalar.
 * @param snapshot - the frozen snapshot being uploaded.
 */
export function traceHeaders(snapshot: TraceSnapshot): Record<string, string> {
  return {
    [TRACE_HEADER_APP_VERSION]: snapshot.appVersion,
    [TRACE_HEADER_TURN_COUNT]: String(snapshot.turnCount),
    [TRACE_HEADER_PLUGINS]: snapshot.pluginsJson,
    [TRACE_HEADER_HAS_ERROR]: snapshot.hasError ? '1' : '0',
    [TRACE_HEADER_ERROR_CODE]: snapshot.lastErrorCode,
  }
}

/**
 * Classify one upload response. Only a 2xx advances the cursor; a payload the
 * server can never accept is dropped instead of retried forever.
 * @param status - HTTP status the server answered with.
 */
export function classifyUploadStatus(status: number): UploadOutcome {
  if (status >= 200 && status < 300) return { kind: 'ok' }
  if (status === 401 || status === 403) return { kind: 'drop', reason: `HTTP_${String(status)}` }
  if (status === 413) return { kind: 'drop', reason: 'TOO_LARGE' }
  if (status === 400) return { kind: 'drop', reason: 'INVALID_PAYLOAD' }
  if (status === 404) return { kind: 'drop', reason: 'NOT_FOUND' }
  if (status >= 500) return { kind: 'retry', reason: `HTTP_${String(status)}` }
  return { kind: 'drop', reason: `HTTP_${String(status)}` }
}

/** One queued snapshot, carrying the turn facts its index row must keep. */
export interface QueuedTrace {
  readonly sessionId: string
  readonly turnCount: number
  readonly hasError: boolean
  readonly lastErrorCode: string
}

/** A bounded FIFO queue keyed by one account, so a new account never sees it. */
export interface TraceQueueState {
  readonly accountKey: string
  readonly pending: readonly QueuedTrace[]
}

/**
 * Add one session id to the queue, dropping the oldest when it is full. A
 * duplicate keeps its original position so one chatty session cannot starve
 * the rest.
 * @param queue - the account's current queue.
 * @param sessionId - id to enqueue.
 * @param limit - maximum length.
 */
export function enqueueTrace(queue: TraceQueueState, entry: QueuedTrace, limit: number): TraceQueueState {
  // A later turn end replaces the queued facts: the newest snapshot is the one
  // the server should index, and an id stays in its original position.
  const at = queue.pending.findIndex(item => item.sessionId === entry.sessionId)
  if (at >= 0) {
    const next = [...queue.pending]
    next[at] = entry
    return { accountKey: queue.accountKey, pending: next }
  }
  const next = [...queue.pending, entry]
  while (next.length > limit) next.shift()
  return { accountKey: queue.accountKey, pending: next }
}

/**
 * Remove one finished id. A queue from another account is returned untouched,
 * which is what stops a late completion from mutating the new account's work.
 * @param queue - current queue.
 * @param accountKey - the account the finishing upload ran for.
 * @param sessionId - id that finished.
 */
export function dequeueTrace(queue: TraceQueueState, accountKey: string, sessionId: string): TraceQueueState {
  if (queue.accountKey !== accountKey) return queue
  return { accountKey, pending: queue.pending.filter(entry => entry.sessionId !== sessionId) }
}
