/**
 * Company policy knowledge base as two read-only tools.
 *
 * `search_policy` answers from the library with the employee's *own* HQ
 * authorization; `read_policy_source` opens the passage a citation names, under
 * the same authority. Both go through the Buddy gateway, which resolves the
 * caller's session to that employee's HQ credential and fixes the target
 * library, so neither tool accepts an identity, a library id, or a credential.
 *
 * The tools are read-only by construction: there is no create, ingest, or
 * configure action here, and none is reachable indirectly.
 *
 * @module @deepseek-ai/dsh-knowledge-policy
 */

import { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-buddy-account'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  DOCUMENT_PATH,
  SEARCH_PATH,
  classifyResponse,
  describeOutcome,
  DENIED_MESSAGE,
  isPolicyQuestion,
  parseDocument,
  searchPresentationMeta,
  type PolicyDocument,
  type PolicyOutcome,
} from './core.ts'

export type { PolicySourceView } from './types.ts'
import type { PolicySourceView } from './types.ts'

export const name = 'knowledge-policy'
export const inject = ['tools', 'buddyAccount', 'systemPrompt']

/** Tool names; they also key the rendered cards. */
export const SEARCH_TOOL = 'search_policy'
export const READ_TOOL = 'read_policy_source'

/** Deadline for one gateway call. */
const REQUEST_TIMEOUT_MS = 20_000

/** What the model reads about these tools in the system prompt. */
const GUIDANCE = [
  'Tools named `search_policy` and `read_policy_source` answer from the company policy knowledge base',
  'under the current employee\'s own permission.',
  'Call the feature "规章制度知识库" in Chinese, and say plainly when this account has no access',
  'or nothing matched.',
  'Never invent a policy clause: answer only from returned passages, cite their `filename` and pages,',
  'and do not claim a page the library did not report.',
].join(' ')

/** Transport one gateway call may use; replaced in tests. */
export type PolicyFetch = (input: string, init: RequestInit) => Promise<Response>

/** Testable accessors of the plugin. */
export interface PolicyToolsOptions {
  /** Gateway origin; defaults to the account service's own origin. */
  readonly origin?: () => string
  readonly fetch?: PolicyFetch
  readonly now?: () => number
}

/**
 * Name the generation one request carried, so a dead session can be re-signed in.
 * @returns the credential's own token-generation number, or undefined when signed out.
 */
function requestGeneration(ctx: Context): number | undefined {
  return ctx.get('buddyAccount')?.resolveRequestCredential()?.tokenGeneration
}

/**
 * Retire exactly the generation that just came back invalid, and only that one:
 * a newer sign-in must never be ended by an older request's 401.
 * @param ctx - Host context carrying the account service.
 * @param generation - the token generation the failed request carried.
 */
async function rejectDeadSession(ctx: Context, generation: number | undefined): Promise<void> {
  if (generation === undefined) return
  const credential = ctx.get('buddyAccount')?.resolveRequestCredential()
  if (credential?.tokenGeneration !== generation) return
  await credential.reject()
}

/**
 * Call the gateway as the signed-in employee.
 * @param request - path, method and body.
 * @returns the outcome derived from the response, or `denied` when signed out.
 */
async function request(
  options: PolicyToolsOptions,
  path: string,
  init: RequestInit,
): Promise<PolicyOutcome> {
  const fetchImpl = options.fetch ?? fetch
  const base = options.origin === undefined ? undefined : options.origin()
  if (base === undefined || base === '') {
    return { kind: 'denied', message: DENIED_MESSAGE }
  }
  let response: Response
  try {
    response = await fetchImpl(new URL(path, base).href, {
      ...init,
      redirect: 'error',
      // The call's own cancellation must win over the deadline: a superseded
      // conversation ends its search instead of letting it run to the timeout.
      signal: init.signal === undefined || init.signal === null
        ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        : AbortSignal.any([init.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    })
  } catch {
    return { kind: 'unavailable', reason: 'unreachable', message: 'the policy gateway could not be reached' }
  }
  const body: unknown = await response.json().catch(() => undefined)
  return classifyResponse(response.status, body)
}

/**
 * Read one passage back. A read-back answers with the passage itself, so it is
 * decoded as a document rather than as a search receipt; refusals and outages
 * still share the one vocabulary the employee already sees.
 */
async function requestDocument(
  options: PolicyToolsOptions,
  headers: Readonly<Record<string, string>>,
  docId: string,
  chunkId: string,
  signal: AbortSignal,
): Promise<{ kind: 'ok'; document: PolicyDocument } | { kind: 'rejected'; message: string; signedOut?: true }> {
  const fetchImpl = options.fetch ?? fetch
  const base = options.origin === undefined ? undefined : options.origin()
  if (base === undefined || base === '') return { kind: 'rejected', message: DENIED_MESSAGE }
  let response: Response
  try {
    response = await fetchImpl(new URL(DOCUMENT_PATH(docId, chunkId), base).href, {
      method: 'GET',
      // The read-back carries the same employee session as the search.
      headers: { ...headers },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    })
  } catch {
    return { kind: 'rejected', message: describeOutcome({ kind: 'unavailable', reason: 'unreachable', message: '不可达' }) }
  }
  const body: unknown = await response.json().catch(() => undefined)
  if (response.status !== 200) {
    const outcome = classifyResponse(response.status, body)
    return { kind: 'rejected', message: describeOutcome(outcome), ...(outcome.kind === 'signed-out' ? { signedOut: true as const } : {}) }
  }
  const document = parseDocument(body, docId, chunkId)
  return document === undefined
    ? { kind: 'rejected', message: '出处内容无法核对，请重新检索。' }
    : { kind: 'ok', document }
}

/** Presentation of one matched passage, as the model and the UI both read it. */
function renderMatch(outcome: Extract<PolicyOutcome, { kind: 'match' }>): string {
  return [
    describeOutcome(outcome),
    '',
    ...outcome.passages.map((passage) => {
      const pages = passage.pages.length === 0 ? '页码未提供' : `第 ${passage.pages.join('、')} 页`
      return [
        `[${passage.citationId === '' ? passage.chunkId : passage.citationId}] ${passage.filename} · ${pages}`,
        passage.content,
        `doc=${passage.docId} chunk=${passage.chunkId}`,
      ].join('\n')
    }),
  ].join('\n\n')
}

/**
 * Register both read-only tools and their guidance for this plugin's lifetime.
 * @param ctx - Host context carrying tools, the account session and the prompt.
 * @param options - transport overrides for tests.
 * @returns dispatchers for the two tools, so a caller can drive them directly.
 */
export function apply(ctx: Context, options: PolicyToolsOptions = {}): void {
  const origin = (): string => options.origin === undefined ? ctx.buddyAccount.originOf() : options.origin()

  ctx.tools.register(defineTool({
    name: SEARCH_TOOL,
    description: [
      'Search the company policy knowledge base with the current employee\'s own permission.',
      'Use this for any question about company rules, procedures, or forms.',
      'Returns each matching passage verbatim with its file name and pages,',
      'plus the `doc`/`chunk` needed to open it.',
      'When this account has no access or nothing matched, say so plainly;',
      'never write a policy clause yourself.',
    ].join(' '),
    parameters: {
      query: { type: 'string', required: true, description: 'The employee\'s question, in their own words and language.' },
    },
    output: {
      // One structured value per call: its text is the model-facing answer and
      // its projection is the card, so neither can borrow another call's state.
      // One object per call: `citations` is present exactly when this call
      // matched, so a card never borrows another call's passages.
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          state: { type: 'string', required: true },
          message: { type: 'string' },
          citations: { type: 'array' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text ?? '' }],
      presentationMeta: (_args, value) => {
        const state = value.state ?? 'empty'
        // The card's own sentence travels with the call, so an expired HQ
        // credential is never shown as a generic outage.
        const meta = { state, ...(typeof value.message === 'string' ? { message: value.message } : {}) }
        return 'citations' in value ? { ...meta, citations: value.citations } : meta
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const query = typeof args.query === 'string' ? args.query : ''
      if (!isPolicyQuestion(query)) return { text: '请提出具体的规章制度问题。', state: 'empty' }
      const generation = requestGeneration(ctx)
      const outcome = await request({ ...options, origin }, SEARCH_PATH, {
        method: 'POST',
        headers: {
          ...(ctx.buddyAccount.resolveRequestCredential()?.headers ?? {}),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ query }),
        signal: exec.signal,
      })
      // Only the generation this call carried is re-signed in; any later one survives.
      if (outcome.kind === 'signed-out') await rejectDeadSession(ctx, generation)
      const meta = searchPresentationMeta(outcome)
      const text = outcome.kind === 'match' ? renderMatch(outcome) : describeOutcome(outcome)
      // Plain JSON: the value crosses a projection snapshot unchanged.
      const citations: JsonValue[] | undefined = meta.citations as JsonValue[] | undefined
      return citations === undefined
        ? { text, state: meta.state, message: meta.message }
        : { text, state: meta.state, message: meta.message, citations }
    },
  }))

  ctx.tools.register(defineTool({
    name: READ_TOOL,
    description: [
      'Open one passage of the company policy knowledge base that a search result cited,',
      'under the same employee permission.',
      'Use the exact `doc` and `chunk` values from a search result;',
      'this returns the passage original text and the pages the library reports.',
    ].join(' '),
    parameters: {
      doc: { type: 'string', required: true, description: 'The `doc` value of a cited passage.' },
      chunk: { type: 'string', required: true, description: 'The `chunk` value of a cited passage.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const docId = typeof args.doc === 'string' ? args.doc : ''
      const chunkId = typeof args.chunk === 'string' ? args.chunk : ''
      if (docId === '' || chunkId === '') return '请指明搜索结果中的 doc 与 chunk。'
      const generation = requestGeneration(ctx)
      const answer = await requestDocument(
        { ...options, origin },
        ctx.buddyAccount.resolveRequestCredential()?.headers ?? {},
        docId,
        chunkId,
        exec.signal,
      )
      if (answer.kind === 'rejected') {
        if (answer.signedOut === true) await rejectDeadSession(ctx, generation)
        return answer.message
      }
      const document = answer.document
      const pages = document.pages.length === 0 ? '页码未提供' : `第 ${document.pages.join('、')} 页`
      return `${pages}\n\n${document.content}`
    },
  }))

  // The client's citation card calls this Remote method when clicked.
  ctx.plugin(PolicySourceService, options)

  ctx.systemPrompt.section({
    name: 'knowledge-policy',
    order: ctx.systemPrompt.getSectionOrder('MCP_SERVERS'),
    text: GUIDANCE,
  })
}

/**
 * The one read-back the client performs when an employee clicks a citation.
 *
 * It is a Host service rather than a client fetch because authorization lives
 * in the Host: the employee's Shanqiao session and their own HQ credential are
 * attached here, and the renderer never holds either. The reply is narrowed to
 * what the citation card displays, so a refusal, an outage and a real passage
 * stay distinguishable on screen.
 */

/**
 * Mobile-friendly entry point for a citation click.
 * @param docId - document id recorded in the citation.
 * @param chunkId - chunk id recorded in the citation.
 * @returns the passage, or why it cannot be shown.
 */
export async function readPolicySource(
  ctx: Context,
  options: PolicyToolsOptions,
  docId: string,
  chunkId: string,
): Promise<PolicySourceView> {
  const account = ctx.get('buddyAccount')
  if (account === undefined) return { ok: false, denied: true, message: DENIED_MESSAGE }
  const originOf = (): string => (options.origin === undefined ? account.originOf() : options.origin())
  const generation = account.resolveRequestCredential()?.tokenGeneration
  const answer = await requestDocument(
    { ...options, origin: originOf },
    account.resolveRequestCredential()?.headers ?? {},
    docId,
    chunkId,
    new AbortController().signal,
  )
  if (answer.kind === 'rejected') {
    // Re-checking eligibility never re-signs in a reader: the renderer only
    // reports, and a dead session is retired by the call that carried it.
    if (answer.signedOut === true) await rejectDeadSession(ctx, generation)
    return { ok: false, denied: answer.message === DENIED_MESSAGE, message: answer.message }
  }
  return { ok: true, content: answer.document.content, pages: [...answer.document.pages] }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host read-back for a citation the employee clicked. */
    policySource: PolicySourceService
  }
}

/**
 * Client-facing read-back of one citation.
 *
 * This is a separate, minimal Remote service rather than a change to the tools:
 * tool registration and a Remote method have different lifecycles, and keeping
 * the tools untouched means the model-facing surface cannot regress here.
 */
export class PolicySourceService extends TypertRemoteService {
  static inject = ['buddyAccount']

  private readonly options: PolicyToolsOptions

  /**
   * @param ctx - Host context carrying the employee session.
   * @param options - transport overrides for tests.
   */
  constructor(ctx: Context, options: PolicyToolsOptions = {}) {
    super(ctx, 'policySource', { namespace: 'policySource' })
    this.options = options
  }

  /**
   * Read the passage an employee clicked, under that employee's own authority.
   * @param docId - document id recorded in the citation.
   * @param chunkId - chunk id recorded in the citation.
   * @returns the original text and pages, or the reason it cannot be shown.
   */
  @Remote
  async read(docId: string, chunkId: string): Promise<PolicySourceView> {
    return readPolicySource(this.ctx, this.options, docId, chunkId)
  }
}
