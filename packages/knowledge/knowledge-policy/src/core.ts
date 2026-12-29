/**
 * Pure kernel of the policy-answer tools: the gateway request shapes, the
 * receipt decoding and the one classification the model and the UI both read.
 * Nothing here does I/O, so every outcome the employee can see is unit-testable.
 *
 * The gateway owns authorization: it resolves the caller's Shanqiao session to
 * that employee's own HQ credential and fixes the target library. This plugin
 * therefore never sends an identity, a base id, or a credential — a client
 * cannot widen its own access, and an unbound account is refused upstream.
 *
 * @module @deepseek-ai/dsh-knowledge-policy
 */

/** Paths the gateway exposes for the fixed policy library. */
export const SEARCH_PATH = '/api/knowledge/policy/search'
export const DOCUMENT_PATH = (docId: string, chunkId: string): string =>
  `/api/knowledge/policy/documents/${encodeURIComponent(docId)}/chunks/${encodeURIComponent(chunkId)}`

/** One cited passage: what the answer rests on, and what opens the original. */
export interface PolicyPassage {
  /** Stable citation label, e.g. `K1`. */
  readonly citationId: string
  readonly docId: string
  readonly chunkId: string
  readonly filename: string
  /** The exact original text HQ returned. */
  readonly content: string
  /** Physical pages HQ reported; empty when it reported none. */
  readonly pages: readonly number[]
  /** Parsed relevance, when HQ supplied one. */
  readonly rankScore: number | null
  readonly contentTruncated: boolean
}

/**
 * Every distinguishable outcome of one lookup. `denied` and `empty` are not
 * failures: an employee without the library and a question with no match each
 * get their own truthful answer.
 */
export type PolicyOutcome =
  | { readonly kind: 'match'; readonly query: string; readonly passages: readonly PolicyPassage[] }
  | { readonly kind: 'empty'; readonly query: string }
  | { readonly kind: 'denied'; readonly message: typeof DENIED_MESSAGE }
  | { readonly kind: 'signed-out'; readonly message: string }
  | {
    readonly kind: 'unavailable'
    readonly reason: 'unreachable' | 'not-configured' | 'upstream' | 'credential' | 'identity-unbound'
    readonly message: string
  }

/** The one sentence an employee without the library must see (ticket AC-08). */
export const DENIED_MESSAGE = '当前账号无权查看规章制度知识库'

/** The sentence a citation card shows when the lookup itself failed. */
export const UNAVAILABLE_MESSAGE = '规章制度知识库暂时不可用，请稍后重试。'

/**
 * Gateway codes for an account state that is not a library decision: the frozen
 * "no permission" sentence would misdescribe each of them.
 */
const ACCOUNT_STATE_CODES: Record<string, 'credential' | 'identity-unbound'> = {
  POLICY_CREDENTIAL_INVALID: 'credential',
  POLICY_IDENTITY_DISABLED: 'credential',
  POLICY_IDENTITY_UNBOUND: 'identity-unbound',
}

/** Gateway code meaning the desktop's own session is gone, which needs a new sign-in. */
export const SESSION_INVALID_CODE = 'POLICY_SESSION_INVALID'

/**
 * Whether a response means the desktop's own Shanqiao session is gone rather than
 * that this employee lacks the library. Only that generation may be re-signed in.
 * @param status - HTTP status.
 * @param body - decoded response body, when the body was JSON.
 */
export function isDeadSession(status: number, body: unknown): boolean {
  const code = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).code : undefined
  return code === SESSION_INVALID_CODE || (status === 401 && code !== 'POLICY_CREDENTIAL_INVALID')
}

/**
 * Map one gateway response onto an outcome. Authorization decisions are HQ's,
 * so a refusal is reported as a refusal rather than retried or rewritten.
 * @param status - HTTP status.
 * @param body - decoded response body, when the body was JSON.
 * @returns the outcome this call must present.
 */
export function classifyResponse(status: number, body: unknown): PolicyOutcome {
  const code = typeof body === 'object' && body !== null && typeof (body as Record<string, unknown>).code === 'string'
    ? (body as Record<string, unknown>).code as string
    : undefined
  const message = typeof body === 'object' && body !== null && typeof (body as Record<string, unknown>).message === 'string'
    ? (body as Record<string, unknown>).message as string
    : ''
  if (status === 200) {
    const receipt = parseReceipt(body)
    if (receipt === undefined) {
      return { kind: 'unavailable', reason: 'upstream', message: 'the policy gateway returned an unusable receipt' }
    }
    if (receipt.status === 'empty' || receipt.passages.length === 0) return { kind: 'empty', query: receipt.query }
    return { kind: 'match', query: receipt.query, passages: receipt.passages }
  }
  if (status === 503) {
    return {
      kind: 'unavailable',
      reason: 'not-configured',
      message: message === '' ? 'the policy library is not configured' : message,
    }
  }
  // Only a refusal about the library reaches the frozen sentence. A dead Shanqiao
  // session, an expired HQ credential, an unbound account and an outage are
  // named for what they are.
  if (isDeadSession(status, body)) {
    return { kind: 'signed-out', message: '山桥登录状态已过期，请重新登录。' }
  }
  const accountState = code === undefined ? undefined : ACCOUNT_STATE_CODES[code]
  if (accountState !== undefined) {
    const reason = accountState
    return {
      kind: 'unavailable',
      reason,
      message: message === '' ? (reason === 'identity-unbound' ? '当前账号尚未绑定规章制度访问凭据，请联系管理员' : '规章制度访问凭据已失效，请重新绑定') : message,
    }
  }
  if (status === 403) {
    // The ticket fixes this sentence, so it is not paraphrased.
    return { kind: 'denied', message: DENIED_MESSAGE }
  }
  return {
    kind: 'unavailable',
    reason: 'upstream',
    message: message === '' ? `the policy library failed (HTTP ${String(status)})` : message,
  }
}

/** Decoded search receipt. */
export interface SearchReceipt {
  readonly status: 'success' | 'empty'
  readonly query: string
  readonly passages: readonly PolicyPassage[]
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function pagesOf(value: unknown): readonly number[] {
  return Array.isArray(value) ? value.filter((n): n is number => Number.isInteger(n)) : []
}

/**
 * Decode one search receipt as the gateway renders it (camelCase; HQ's own
 * snake_case is normalized by the gateway). A passage missing the identity
 * needed to read it back is dropped, so an answer can never cite a source it
 * cannot open.
 * @param payload - decoded `search-preview` receipt.
 * @returns the receipt, or undefined for a body this client cannot use.
 */
export function parseReceipt(payload: unknown): SearchReceipt | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
  const record = payload as Record<string, unknown>
  const status = record.status
  const query = text(record.query)
  if ((status !== 'success' && status !== 'empty') || query === null || !Array.isArray(record.passages)) return undefined
  const passages: PolicyPassage[] = []
  for (const entry of record.passages) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const passage = entry as Record<string, unknown>
    const docId = text(passage.docId)
    const chunkId = text(passage.chunkId)
    const filename = text(passage.filename)
    const content = text(passage.content)
    if (docId === null || chunkId === null || filename === null || content === null || content.trim() === '') continue
    const score = passage.rankScore
    passages.push({
      citationId: text(passage.citationId) ?? '',
      docId,
      chunkId,
      filename,
      content,
      pages: pagesOf(passage.pages),
      rankScore: typeof score === 'number' && Number.isFinite(score) ? score : null,
      contentTruncated: passage.contentTruncated === true,
    })
  }
  return { status, query, passages }
}

/** One passage read back from the library. */
export interface PolicyDocument {
  readonly docId: string
  readonly chunkId: string
  readonly content: string
  readonly pages: readonly number[]
}

/**
 * Decode one read-back. HQ must answer for exactly the passage that was asked
 * for; a different identity is refused rather than shown as the cited text.
 */
export function parseDocument(payload: unknown, docId: string, chunkId: string): PolicyDocument | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
  const record = payload as Record<string, unknown>
  const content = text(record.content)
  if (content === null || content.trim() === '' || record.docId !== docId || record.chunkId !== chunkId) return undefined
  return { docId, chunkId, content: content.trim(), pages: pagesOf(record.pages) }
}

/** Whether a question is long enough to be worth a library lookup. */
export function isPolicyQuestion(query: string): boolean {
  return query.trim().length >= 2
}

/** One citation as the client's card renders it: text to show, keys to read back. */
export interface CitationMeta {
  readonly citationId: string
  readonly filename: string
  readonly pages: readonly number[]
  /** Gateway document id, kept only so a click can request that passage. */
  readonly doc: string
  readonly chunk: string
  readonly content: string
  readonly truncated: boolean
}

/** Persisted projection of one search, from which the client renders its card. */
export interface SearchPresentationMeta {
  readonly state: PolicyState
  readonly message: string
  readonly citations?: CitationMeta[]
}

/** What one search tool call ended as; the card renders exactly one of these. */
export type PolicyState = 'match' | 'empty' | 'denied' | 'signed-out' | 'unavailable'

/** One call's structured result. Plain JSON so it crosses the projection snapshot unchanged. */
export interface SearchToolValue {
  readonly text: string
  readonly state: PolicyState
  /** The sentence the card shows; carries an account state's own wording. */
  readonly message?: string
  readonly citations?: {
    citationId: string
    filename: string
    pages: number[]
    doc: string
    chunk: string
    content: string
    truncated: boolean
  }[]
}

/**
 * UI-facing metadata derived from one search outcome. The client renders the
 * citation card from this persisted projection alone (it cannot recompute the
 * receipt), and each citation carries the `doc`/`chunk` needed to read it back.
 * @param outcome - the search outcome this call produced.
 */
export function searchPresentationMeta(outcome: PolicyOutcome): SearchPresentationMeta {
  if (outcome.kind !== 'match') {
    return { state: outcome.kind, message: cardMessage(outcome) }
  }
  return {
    state: 'match',
    // Every citation this call returned, and only those, so a card can never
    // show another call's (or another account's) passage.
    message: describeOutcome(outcome),
    citations: outcome.passages.map((passage): CitationMeta => ({
      citationId: passage.citationId,
      filename: passage.filename,
      pages: [...passage.pages],
      doc: passage.docId,
      chunk: passage.chunkId,
      content: passage.content,
      truncated: passage.contentTruncated,
    })),
  }
}

/**
 * The sentence a citation card shows for one non-match. A card must never say
 * "nothing matched" when the lookup actually failed, and must never say the
 * account lacks the library when only the session expired.
 * @param outcome - a non-match outcome.
 */
export function cardMessage(outcome: Extract<PolicyOutcome, { kind: 'empty' | 'denied' | 'signed-out' | 'unavailable' }>): string {
  switch (outcome.kind) {
    case 'empty':
      return '未找到相关制度条文。'
    case 'denied':
      return DENIED_MESSAGE
    case 'signed-out':
      return outcome.message
    case 'unavailable':
      // An outage gets the generic fault sentence; an account-state answer has
      // its own truthful sentence and must not be replaced.
      return outcome.reason === 'upstream' || outcome.reason === 'unreachable' ? UNAVAILABLE_MESSAGE : outcome.message
  }
}

/** Outcome the model must report, when it cannot answer from a real match. */
export function describeOutcome(outcome: PolicyOutcome): string {
  switch (outcome.kind) {
    case 'match':
      return `${String(outcome.passages.length)} passages from the company policy library`
    case 'empty':
      return 'no passage in the company policy library matched this question'
    case 'denied':
      return outcome.message
    case 'signed-out':
      return outcome.message
    case 'unavailable':
      return `the policy library is unavailable (${outcome.reason}): ${outcome.message}`
  }
}
