/** Fixed, credential-free SSO diagnostic file shared by main's existing and local flows. */
import { appendFile, mkdir, rename, rm, stat, truncate } from 'node:fs/promises'
import { join } from 'node:path'

const STAGES = ['start', 'entry', 'gateway_start', 'backend_complete', 'browser_open', 'callback_received', 'callback_validated', 'token_exchange', 'userinfo', 'account_session', 'workspace', 'attempt'] as const
const STATUSES = ['started', 'response_received', 'succeeded', 'failed', 'cancelled', 'expired', 'server_delegated', 'not_attempted'] as const
const ERRORS = ['not_configured', 'entry_rejected', 'callback_invalid', 'authorization_denied', 'attempt_used', 'cancelled', 'expired', 'timeout', 'unavailable', 'http_error', 'response_invalid', 'SSO_FAILED', 'SSO_UNAVAILABLE', 'SSO_CALLBACK_UNAVAILABLE', 'SSO_CANCELLED', 'SSO_ATTEMPT_EXPIRED', 'SSO_IDENTITY_UNBOUND', 'SSO_ACCOUNT_DISABLED'] as const
const CAUSES = ['ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EAI_AGAIN', 'EADDRINUSE', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID'] as const
/** Fixed diagnostic stages; payload fields are never accepted. */
export type CompanySsoStage = typeof STAGES[number]
/** Safe failure vocabulary shared by the transport and file writer. */
export type CompanySsoReason = typeof ERRORS[number]
/** Credential-free main-process diagnostic event; the writer projects these fields only. */
export interface CompanySsoStageEvent {
  traceId: string
  stage: CompanySsoStage
  status: typeof STATUSES[number]
  errorCode?: CompanySsoReason
  causeCode?: string
  httpStatus?: number
  durationMs?: number
}

/**
 * Extract a diagnostic code without serializing exception messages, URLs or arbitrary fields.
 * @param error - Unknown network or filesystem failure.
 * @returns A recognized code from the exception or its immediate cause.
 */
export function companySsoCause(error: unknown): string | undefined {
  const codeOf = (value: unknown): string | undefined => {
    if (typeof value !== 'object' || value === null || !('code' in value) || typeof value.code !== 'string') return undefined
    return CAUSES.find(code => code === value.code)
  }
  return codeOf(error) ?? (typeof error === 'object' && error !== null && 'cause' in error ? codeOf(error.cause) : undefined)
}

/** One main-process owner writes two bounded segments; the entry is always sso.log. */
export class CompanySsoLog {
  readonly path: string
  private writing = Promise.resolve()
  private queued = 0
  private failed = 0
  private dropped = 0
  private closed = false
  private disabled = false
  private readonly directory: string
  private readonly maxBytes: number
  constructor(directory: string, maxBytes = 64 * 1024) {
    this.directory = directory; this.maxBytes = maxBytes
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 512) throw new RangeError('Invalid SSO log limit')
    this.path = join(directory, 'sso.log')
  }
  /**
   * Queue a safe diagnostic event without changing the authentication outcome.
   * @param event - Fields admitted to the fixed JSONL file.
   * @returns Accepted for writing; inspect flush/status to detect persistence failure.
   */
  write(event: CompanySsoStageEvent): boolean {
    if (this.closed || this.disabled || !/^[A-Za-z0-9_-]{8,64}$/u.test(event.traceId)
      || !STAGES.includes(event.stage) || !STATUSES.includes(event.status)
      || (event.errorCode !== undefined && !ERRORS.includes(event.errorCode))
      || (event.causeCode !== undefined && !CAUSES.some(code => code === event.causeCode))
      || (event.httpStatus !== undefined && (!Number.isInteger(event.httpStatus) || event.httpStatus < 100 || event.httpStatus > 599))
      || (event.durationMs !== undefined && (!Number.isSafeInteger(event.durationMs) || event.durationMs < 0))) {
      this.dropped++; return false
    }
    const line = JSON.stringify({ time: new Date().toISOString(), traceId: event.traceId, stage: event.stage, status: event.status,
      ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
      ...(event.causeCode === undefined ? {} : { causeCode: event.causeCode }),
      ...(event.httpStatus === undefined ? {} : { httpStatus: event.httpStatus }), ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }) }) + '\n'
    const bytes = Buffer.byteLength(line)
    if (bytes > 512 || this.queued + bytes > 16384) { this.dropped++; return false }
    this.queued += bytes
    this.writing = this.writing.then(async () => {
      if (this.disabled) return
      try {
        await mkdir(this.directory, { recursive: true, mode: 0o700 })
        const previous = this.path + '.1'
        const size = await stat(this.path).then(value => value.size, () => 0)
        if (size + bytes > this.maxBytes) {
          await rm(previous, { force: true })
          await rename(this.path, previous)
        }
        await appendFile(this.path, line, { mode: 0o600 })
        const oldSize = await stat(previous).then(value => value.size, () => 0)
        if (oldSize > this.maxBytes) await truncate(previous, 0)
      } catch (_writeFailure) { this.failed++; this.disabled = true }
    }).finally(() => { this.queued -= bytes })
    return true
  }
  /** @returns Bounded writer state without credential-bearing filesystem exceptions. */
  status() { return { failed: this.failed, dropped: this.dropped, queuedBytes: this.queued, disabled: this.disabled } }
  /** @returns Whether all admitted writes finished without a persistence failure. */
  async flush(): Promise<boolean> { await this.writing; return !this.disabled }
  /** Stop admission and finish pending writes. */
  async close(): Promise<void> { this.closed = true; await this.writing }
}
