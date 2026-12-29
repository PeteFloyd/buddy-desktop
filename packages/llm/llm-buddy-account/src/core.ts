/**
 * Pure decisions of the Buddy model route: OpenAI Chat Completions request
 * encoding, streamed delta decoding, usage mapping, and the `/v1/models`
 * listing. Every function here is synchronous and side-effect free, so the
 * whole wire protocol is unit-testable without a socket.
 *
 * @module @deepseek-ai/dsh-llm-buddy-account/core
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  ContentBlock, FinishReason, LlmResolvedModelInfo, RequestMessage, StreamChunk, ToolCallId, TokenUsage, ToolSchema,
} from '@deepseek-ai/dsh-llm/types'

/** One OpenAI-compatible chat message as this route writes it. */
export interface ChatWireMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_call_id?: string
  tool_calls?: ChatWireToolCall[]
}

/** One assistant tool call in the OpenAI wire form. */
export interface ChatWireToolCall {
  readonly id: string
  readonly type: 'function'
  readonly function: { readonly name: string; readonly arguments: string }
}

/** The request body this route posts to `/v1/chat/completions`. */
export interface ChatRequest {
  readonly model: string
  readonly messages: readonly ChatWireMessage[]
  readonly stream: true
  readonly stream_options: { readonly include_usage: true }
  readonly tools?: readonly {
    readonly type: 'function'
    readonly function: { readonly name: string; readonly description: string; readonly parameters: Record<string, unknown> }
  }[]
  readonly temperature?: number
  readonly max_tokens?: number
  readonly stop?: readonly string[]
}

/** Project the Harness tool declarations into the OpenAI wire form. */
function wireTools(tools: readonly ToolSchema[]): ChatRequest['tools'] {
  const declared = tools.filter(tool => tool.deferLoading !== true).map(tool => ({
    type: 'function' as const,
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }))
  return declared.length === 0 ? undefined : declared
}

/** Whether a block carries text this route can send. */
function blockText(block: ContentBlock): string {
  return block.type === 'text' ? block.text : ''
}

/**
 * Encode one conversation into the OpenAI wire form. Content this protocol
 * cannot represent is dropped rather than silently corrupting the request:
 * images become a named placeholder, and reasoning never leaves the client.
 * @param messages - provider-neutral history in conversation order.
 * @param options - model id, optional one-shot system prompt, sampling controls, and tool declarations.
 * @returns the request body, with empty turns removed.
 */
export function buildChatRequest(
  messages: readonly RequestMessage[],
  options: {
    readonly model: string
    readonly system?: string | undefined
    readonly temperature?: number | undefined
    readonly maxTokens?: number | undefined
    readonly stop?: readonly string[] | undefined
    readonly tools?: readonly ToolSchema[] | undefined
  },
): ChatRequest {
  const wire: ChatWireMessage[] = []
  if (options.system !== undefined && options.system !== '') wire.push({ role: 'system', content: options.system })
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = message.content.map(blockText).filter(part => part !== '').join('\n\n')
      if (text !== '') wire.push({ role: 'system', content: text })
      continue
    }
    if (message.role === 'user') {
      const text = message.content.map(block => block.type === 'image'
        ? `[image: ${block.attachment.name ?? block.attachment.attachmentId}${block.offloaded === true ? ' (offloaded)' : ''}]`
        : blockText(block)).filter(part => part !== '').join('\n')
      if (text !== '') wire.push({ role: 'user', content: text })
      continue
    }
    if (message.role === 'tool') {
      const text = message.content.map(blockText).filter(part => part !== '').join('\n')
      wire.push({ role: 'tool', content: text, tool_call_id: message.toolCallId })
      continue
    }
    const calls = message.content.flatMap((block): ChatWireToolCall[] => block.type === 'tool-call'
      ? [{ id: block.id, type: 'function', function: { name: block.name, arguments: block.arguments } }]
      : [])
    const text = message.content.map(blockText).filter(part => part !== '').join('')
    wire.push({
      role: 'assistant',
      content: text === '' ? null : text,
      ...calls.length === 0 ? {} : { tool_calls: calls },
    })
  }
  const tools = options.tools === undefined ? undefined : wireTools(options.tools)
  return {
    model: options.model,
    messages: wire,
    stream: true,
    stream_options: { include_usage: true },
    ...tools === undefined ? {} : { tools },
    ...options.temperature === undefined ? {} : { temperature: options.temperature },
    ...options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens },
    ...options.stop === undefined || options.stop.length === 0 ? {} : { stop: options.stop },
  }
}

/** One decoded SSE frame: a data payload, or the `[DONE]` sentinel. */
export type StreamEvent = { readonly kind: 'data'; readonly payload: unknown } | { readonly kind: 'done' }

/**
 * Decode one Server-Sent Events body into its `data:` payloads. Comment lines,
 * `event:` fields, and blank separators carry no payload; a frame whose JSON is
 * unreadable is reported so the caller fails loudly instead of truncating.
 * @param text - one or more already-decoded SSE lines.
 * @returns the frames this text completes, in order.
 */
export function readStreamText(text: string): StreamEvent[] {
  const events: StreamEvent[] = []
  for (const line of text.split(/\r\n|\r|\n/u)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (payload === '') continue
    if (payload === '[DONE]') { events.push({ kind: 'done' }); continue }
    if (!payload.startsWith('{')) continue // unquoted heartbeat
    events.push({ kind: 'data', payload: JSON.parse(payload) })
  }
  return events
}

/**
 * Narrow one decoded chunk body to the fields this route reads.
 * @param value - decoded JSON payload of one SSE frame.
 * @returns true when the payload is an object this route can interpret.
 */
export function isChunkBody(value: unknown): value is ChatChunkBody {
  return typeof value === 'object' && value !== null
}

/** One decoded streamed chunk: deltas, a terminal reason, and cumulative usage. */
interface ChatChunkBody {
  readonly choices?: readonly {
    readonly delta?: {
      readonly content?: string | null
      readonly reasoning_content?: string | null
      readonly tool_calls?: readonly {
        readonly index: number
        readonly id?: string
        readonly function?: { readonly name?: string; readonly arguments?: string }
      }[]
    }
    readonly finish_reason?: string | null
  }[]
  readonly usage?: {
    readonly prompt_tokens?: number
    readonly completion_tokens?: number
    readonly total_tokens?: number
    readonly prompt_tokens_details?: { readonly cached_tokens?: number }
    readonly completion_tokens_details?: { readonly reasoning_tokens?: number }
  }
}

/**
 * Map one OpenAI `finish_reason` onto the Harness vocabulary.
 * @param value - reason the provider reported, or a null/absent value while streaming.
 * @returns the mapped finish reason, or undefined when the provider has not finished.
 */
export function finishReason(value: string | null | undefined): FinishReason | undefined {
  switch (value) {
    case 'stop': return { kind: 'stop' }
    case 'tool_calls':
    case 'function_call': return { kind: 'tool-calls' }
    case 'length': return { kind: 'max-tokens' }
    case 'content_filter': return { kind: 'stop' }
    default: return undefined
  }
}

/**
 * Map OpenAI usage onto the Harness' disjoint counts. Cached prompt tokens are
 * already included in `prompt_tokens`, so they are subtracted out of the
 * uncached input.
 * @param usage - usage object from the terminal chunk.
 * @returns harness counts, or undefined when the provider reported none.
 */
export function mapUsage(usage: {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
  completion_tokens_details?: { reasoning_tokens?: number }
} | undefined): TokenUsage | undefined {
  if (usage === undefined) return undefined
  const prompt = usage.prompt_tokens ?? 0
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0
  const reasoning = usage.completion_tokens_details?.reasoning_tokens
  return {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: usage.completion_tokens ?? 0,
    ...(usage.total_tokens === undefined ? {} : { totalTokens: usage.total_tokens }),
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    ...(reasoning === undefined || reasoning === 0 ? {} : { reasoningTokens: reasoning }),
  }
}

/** Gateway output capacity is a ceiling, independent of request defaults. */
export interface BuddyModelInfo extends LlmResolvedModelInfo {
  readonly maxOutputTokens?: number
}

function capacity(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** One entry of the gateway's `/v1/models` response. */
interface ListedModel {
  readonly id?: unknown
  readonly name?: unknown
  readonly display_name?: unknown
  readonly context_window?: unknown
  readonly max_tokens?: unknown
}

/**
 * Decode `GET /v1/models` into advertised entries. An unusable body yields an
 * empty catalog rather than a failed request: the route still serves an
 * explicitly named model, and the selector simply offers nothing.
 * @param body - decoded response body.
 * @param provider - route these entries belong to.
 * @returns one entry per usable model, in server order.
 */
export function parseModelListing(body: unknown, provider: string): BuddyModelInfo[] {
  if (typeof body !== 'object' || body === null || !('data' in body)) return []
  const { data } = body
  if (!Array.isArray(data)) return []
  const models: BuddyModelInfo[] = []
  for (const entry of data as (ListedModel | null | undefined)[]) {
    if (typeof entry !== 'object' || entry === null) continue
    const { id } = entry
    if (typeof id !== 'string' || id === '') continue
    const name = typeof entry.display_name === 'string' && entry.display_name !== '' ? entry.display_name
      : typeof entry.name === 'string' && entry.name !== '' ? entry.name : id
    const contextWindow = capacity(entry.context_window)
    const maxOutputTokens = capacity(entry.max_tokens)
    models.push({
      provider, id, name,
      ...contextWindow === undefined ? {} : { context: { contextWindow } },
      ...maxOutputTokens === undefined ? {} : { maxOutputTokens },
    })
  }
  return models
}

/** Stream state carried between chunks of one response. */
export interface StreamCarry {
  /** Open blocks by their socket-visible index. */
  readonly open: Map<number, 'text' | 'reasoning'>
  /** Tool call slots by their OpenAI index, in first-seen order. */
  readonly calls: Map<number, { readonly id: string; readonly name: string; readonly index: number }>
  /** Next block index this route may open. */
  next: number
}

/**
 * Translate one decoded chunk into Harness stream chunks, reusing the blocks
 * this response already opened.
 * @param payload - decoded JSON payload of one SSE frame.
 * @param carry - blocks, tool-call slots, and the next index this response owns.
 * @returns the chunks this payload produces, in wire order.
 */
export function chunkDeltas(payload: unknown, carry: StreamCarry): StreamChunk[] {
  if (!isChunkBody(payload)) return []
  const chunks: StreamChunk[] = []
  for (const choice of payload.choices ?? []) {
    const delta = choice.delta
    if (delta?.reasoning_content != null && delta.reasoning_content !== '') {
      const index = openBlock(carry, 'reasoning', chunks)
      chunks.push({ type: 'reasoning-delta', index, text: delta.reasoning_content })
    }
    if (delta?.content != null && delta.content !== '') {
      const index = openBlock(carry, 'text', chunks)
      chunks.push({ type: 'text-delta', index, text: delta.content })
    }
    for (const call of delta?.tool_calls ?? []) {
      const known = carry.calls.get(call.index)
      const id = call.id ?? known?.id
      const name = call.function?.name ?? known?.name ?? ''
      if (id === undefined) continue
      if (known === undefined) {
        const index = carry.next++
        carry.calls.set(call.index, { id, name, index })
        chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
        chunks.push({ type: 'tool-call-delta', index, id: brandString<ToolCallId>(id), name, argumentsDelta: call.function?.arguments ?? '' })
      } else {
        chunks.push({
          type: 'tool-call-delta', index: known.index, id: brandString<ToolCallId>(known.id),
          argumentsDelta: call.function?.arguments ?? '',
        })
      }
    }
    const reason = finishReason(choice.finish_reason)
    if (reason !== undefined) chunks.push({ type: 'finish', reason })
  }
  const usage = mapUsage(payload.usage)
  if (usage !== undefined) chunks.push({ type: 'usage', usage })
  return chunks
}

/** Open the block for one delta kind, reusing the newest open one when it matches. */
function openBlock(carry: StreamCarry, kind: 'text' | 'reasoning', chunks: StreamChunk[]): number {
  const last = carry.next - 1
  if (carry.open.get(last) === kind) return last
  const index = carry.next++
  carry.open.set(index, kind)
  chunks.push({ type: 'block-start', index, blockType: kind })
  return index
}
