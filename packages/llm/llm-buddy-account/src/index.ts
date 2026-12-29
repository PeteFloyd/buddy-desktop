/**
 * Buddy account model route: an OpenAI Chat Completions adapter that carries
 * the session token released by `buddyAccount`. The route never reads an
 * upstream API key — the gateway owns it — and it ends an in-flight stream as
 * soon as the account signs out.
 *
 * @module @deepseek-ai/dsh-llm-buddy-account
 */

import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { Context } from '@deepseek-ai/cordis'
import { attributionHeaders, BlockAssembler, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import type { BuddyAccount, BuddyRequestCredential } from '@deepseek-ai/dsh-buddy-account'
import Schema from '@deepseek-ai/schemastery'
import {
  buildChatRequest, chunkDeltas, isChunkBody, parseModelListing, readStreamText, type BuddyModelInfo, type StreamCarry,
} from './core.ts'

/**
 * Structural view of the optional `plugin-sync` seam. The model route reads it
 * through `ctx.get()` instead of importing the desktop package: an import would
 * be a cycle, and augmenting `Context` here would collide with the required
 * `pluginSync` member that package already declares.
 */
interface PluginSyncTurnLookup {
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

export const name = 'llm-buddy-account'
export const inject = ['llm', 'buddyAccount']

/** Provider route this plugin owns. */
export const PROVIDER = 'buddy-account'

/** Deployment choices for the route. */
export interface Config {
  /** Absolute API root, such as `https://gateway.example.com/v1`; empty derives it from the account origin. */
  baseURL?: string
  /** Display name the model selector shows for this route. */
  displayName?: string
  /** Catalog cache lifetime in milliseconds. */
  modelsMaxAgeMs?: number
  /** Deadline for one `/v1/models` request in milliseconds. */
  modelsTimeoutMs?: number
  firstChunkTimeoutMs?: number
}

const Config = Schema.object({
  baseURL: Schema.string().default(''),
  displayName: Schema.string().default('山桥AI平台'),
  modelsMaxAgeMs: Schema.number().min(0).default(300_000),
  firstChunkTimeoutMs: Schema.number().min(1).max(600_000).default(60_000),
  modelsTimeoutMs: Schema.number().min(1).default(15_000),
})

/** Where this route posts and which origin it authenticates against. */
interface RouteTarget {
  /** Account origin whose credential the gateway accepts. */
  readonly origin: string
  /** Chat Completions API root. */
  readonly baseURL: string
}

/** Constructor dependencies of {@link BuddyAdapter}. */
export interface BuddyAdapterOptions {
  /** The mounted account service, read per operation so a remount is observed. */
  readonly account: () => BuddyAccount | undefined
  /** The optional desktop seam, read per operation; absent routes charge per request. */
  readonly pluginSync?: () => PluginSyncTurnLookup | undefined
  /** The route target for this operation. */
  readonly target: () => RouteTarget
  /** Provider label for selectors. */
  readonly displayName: string
  /** Catalog cache lifetime. */
  readonly modelsMaxAgeMs: number
  /** Deadline for one catalog request. */
  readonly modelsTimeoutMs: number
  readonly firstChunkTimeoutMs?: number
}

/**
 * Chat Completions adapter over the Buddy gateway. Each `stream()` call
 * captures one credential before its first await and ends with it: a sign-out
 * mid-response aborts the body read instead of letting the route keep talking.
 */
export class BuddyAdapter extends LlmAdapter {
  private loading?: { revoked: AbortSignal; result: Promise<readonly BuddyModelInfo[]> }
  private listing: {
    readonly at: number
    readonly revoked: AbortSignal
    readonly models: readonly BuddyModelInfo[]
  } | undefined

  /** @param options - credential release, route target, and catalog settings. */
  constructor(private readonly options: BuddyAdapterOptions) {
    super()
  }

  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: this.options.displayName }
  }

  /**
   * Advertise the gateway's catalog, re-reading it once the cached copy ages
   * out. Without a credential the route offers nothing, because no model can
   * be called until the user signs in.
   */
  override async listModels(provider: string, signal?: AbortSignal): Promise<readonly BuddyModelInfo[]> {
    signal?.throwIfAborted()
    const { origin } = this.options.target()
    const credential = this.options.account()?.resolveRequestCredential()
    if (credential === undefined) {
      this.listing = undefined
      return []
    }
    const cached = this.listing?.revoked === credential.revoked ? this.listing : undefined
    if (cached && Date.now() - cached.at < this.options.modelsMaxAgeMs) return cached.models
    if (this.loading?.revoked !== credential.revoked) {
      const result = this.load(provider, origin, credential, cached?.models).finally(() => {
        if (this.loading?.result === result) delete this.loading
      })
      this.loading = { revoked: credential.revoked, result }
    }
    const { result } = this.loading
    if (!signal) return result
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try { return await Promise.race([result, cancelled.promise]) }
    finally { signal.removeEventListener('abort', abort) }
  }

  private async load(provider: string, origin: string, credential: BuddyRequestCredential, cached?: readonly BuddyModelInfo[]) {
    try {
      const response = await fetch(new URL('/v1/models', origin), {
        redirect: 'error',
        headers: { ...credential.headers, ...attributionHeaders() },
        signal: AbortSignal.any([
          credential.revoked, AbortSignal.timeout(this.options.modelsTimeoutMs),
        ]),
      })
      if (response.status === 401) {
        if (this.listing?.revoked === credential.revoked) this.listing = undefined
        await credential.reject()
        return []
      }
      if (!response.ok) throw new Error(`Catalog request returned HTTP ${response.status}`)
      const models = parseModelListing(await response.json(), provider)
      if (credential.revoked.aborted) return []
      this.listing = { at: Date.now(), revoked: credential.revoked, models }
      return models
    } catch {
      return credential.revoked.aborted ? [] : cached ?? []
    }
  }

  /** Exact lookups also run before the selector opens, including on a restored session. */
  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<BuddyModelInfo> {
    const models = await this.listModels(provider, signal)
    return models.find(entry => entry.id === model) ?? super.resolveModel(provider, model, signal)
  }

  override stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
    return this.generate(options)
  }

  private async * generate(options: GenerateOptions<string>): AsyncGenerator<StreamChunk> {
    const { origin, baseURL } = this.options.target()
    const credential = this.options.account()?.resolveRequestCredential()
    if (credential === undefined) throw signInRequired('Sign in to the Buddy account to use this model route.')
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), this.options.firstChunkTimeoutMs ?? 60_000)
    const live = AbortSignal.any([credential.revoked, deadline.signal, ...options.signal ? [options.signal] : []])
    try {
      // The selector lists new routes. Only the gateway knows whether a
      // hidden route from an earlier answer may still summarize its history.
      live.throwIfAborted()
      const response = await this.open(origin, baseURL, credential, options, live)

      const carry: StreamCarry = { open: new Map(), calls: new Map(), next: 0 }
      const decoder = new TextDecoder()
      let buffer = ''
      const assembly = new BlockAssembler()
      let hasReason = false
      let finished = false
      try {
        for await (const bytes of response.body) {
          buffer += decoder.decode(bytes, { stream: true })
          for (;;) {
            const end = frameEnd(buffer)
            if (end === undefined) break
            const frame = buffer.slice(0, end.at)
            buffer = buffer.slice(end.after)
            for (const event of readStreamText(frame)) {
              if (event.kind === 'done') { finished = true; break }
              if (!isChunkBody(event.payload)) continue
              clearTimeout(timer)
              for (const chunk of chunkDeltas(event.payload, carry)) {
                // Gateways may send cumulative usage in a separate frame after finish_reason.
                if (chunk.type === 'finish') hasReason = true
                assembly.push(chunk)
                if (chunk.type !== 'finish' && chunk.type !== 'usage') yield chunk
              }
            }
            if (finished) break
          }
          if (finished) break
        }
      } catch (error) {
        throw new LlmError('The Buddy gateway stream failed.', 'TRANSPORT', { cause: error })
      } finally {
        // Release the socket even when the consumer stopped before the terminal event.
        await response.body.cancel().catch(() => undefined)
      }
      live.throwIfAborted()
      if (!finished && !hasReason) throw new LlmError('The Buddy gateway stream ended without a terminal event.', 'TRANSPORT')
      for (const [index, block] of assembly.blocks().entries()) yield { type: 'block-end', index, block }
      if (assembly.usage) yield { type: 'usage', usage: assembly.usage }
      yield { type: 'finish', reason: assembly.finish }
    } catch (error) {
      options.signal?.throwIfAborted()
      if (error instanceof LlmError && error.code === 'ACCOUNT_SIGN_IN_REQUIRED') throw error
      if (credential.revoked.aborted) throw signInRequired('The Buddy account signed out before this response finished.', error)
      if (deadline.signal.aborted) throw new LlmError('The Buddy gateway timed out before the first response.', 'TIMEOUT', { cause: error })
      throw error
    } finally {
      clearTimeout(timer)
      // The gateway settles the turn once the response ends, including the
      // refund of a failed one; the capsule must follow that new balance.
      this.options.pluginSync?.()?.notifyCreditsMayHaveChanged()
    }
  }

  /** Post one streamed request, mapping every refusal to a typed failure. */
  private async open(
    origin: string, baseURL: string, credential: BuddyRequestCredential,
    options: GenerateOptions<string>, live: AbortSignal,
  ): Promise<Response & { readonly body: ReadableStream<Uint8Array> }> {
    const body = buildChatRequest(options.messages, {
      model: options.model,
      system: options.system,
      temperature: options.temperature,
      maxTokens: options.maxTokens,
      stop: options.stop,
      tools: options.tools,
    })
    // A just-reloaded host plugin is still replaying; wait for a definite
    // boundary rather than charging this request without its turn.
    const lookup = this.options.pluginSync?.()
    await lookup?.whenTurnTrackingReady?.()
    // Without an open turn the lookup yields nothing, so the gateway charges
    // this request on its own; a title request is free under its own header.
    const turnId = lookup?.resolveTurnId(options.sessionId)
    let response: Response
    try {
      response = await fetch(new URL('/v1/chat/completions', new URL(baseURL, origin)), {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json', accept: 'text/event-stream',
          ...credential.headers, ...attributionHeaders(),
          ...turnId === undefined ? {} : { [TURN_ID_HEADER]: turnId },
          ...options.purpose === 'session-title' ? { [REQUEST_KIND_HEADER]: REQUEST_KIND_TITLE } : {},
        },
        body: JSON.stringify(body),
        signal: live,
      })
    } catch (error) {
      throw new LlmError('The Buddy gateway could not be reached.', 'TRANSPORT', { cause: error })
    }
    if (response.status === 401) {
      await credential.reject()
      throw signInRequired('The Buddy session expired. Sign in again.')
    }
    if (response.status === 402) {
      // The gateway refuses to serve the turn rather than to retry it; the
      // body names the reset instant and the balance left.
      const refusal = await response.json().catch(() => undefined)
      throw new LlmError(quotaExhaustedMessage(refusal), 'ACCOUNT_QUOTA', { status: 402 })
    }
    if (!response.ok) {
      const status = response.status
      await response.body?.cancel()
      const code = status === 429 ? 'RATE_LIMIT' : status >= 500 ? 'SERVER' : 'INVALID_REQUEST'
      throw new LlmError(`The Buddy gateway rejected this request with HTTP ${status}.`, code, { status })
    }
    if (response.body === null) throw new LlmError('The Buddy gateway returned no response body.', 'TRANSPORT')
    // `Response.body` is created by this adapter's own fetch, and a 2xx with a
    // body always exposes it as a byte stream.
    return response as Response & { readonly body: ReadableStream<Uint8Array> }
  }
}

/** The failure a request reports when the account holds no usable session. */
function signInRequired(message: string, cause?: unknown): LlmError {
  return new LlmError(message, 'ACCOUNT_SIGN_IN_REQUIRED', cause === undefined ? undefined : { cause })
}

/**
 * Wire names this route stamps on a request. They mirror the frozen
 * `@deepseek-ai/dsh-plugin-sync` contracts; duplicating the two strings here is
 * what keeps the model route free of a dependency on the desktop package.
 */
const TURN_ID_HEADER = 'x-buddy-turn-id'
const REQUEST_KIND_HEADER = 'x-buddy-request-kind'
const REQUEST_KIND_TITLE = 'title'

/**
 * The Chinese copy a 402 shows. Mirrors `quotaExhaustedMessage` from
 * `@deepseek-ai/dsh-plugin-sync` for the same reason as the header names: the
 * gateway body carries the reset instant and the remaining balance, and the
 * model route must not import the desktop package to read them.
 * @param body - parsed 402 body, when it was readable.
 */
function quotaExhaustedMessage(body: unknown): string {
  const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}
  const resetAt = typeof record.resetAt === 'string' ? record.resetAt : ''
  const remaining = typeof record.remaining === 'number' ? record.remaining : undefined
  const base = '今日积分已用完，请明日再试或联系管理员调整额度。'
  const parts = [base]
  if (remaining !== undefined) parts.push(`剩余积分 ${String(remaining)}。`)
  if (resetAt !== '') parts.push(`额度将于 ${resetAt} 重置。`)
  return parts.join('')
}

/** Locate the first blank line ending one SSE frame. */
function frameEnd(buffer: string): { at: number; after: number } | undefined {
  const lf = buffer.indexOf('\n\n')
  const crlf = buffer.indexOf('\r\n\r\n')
  const cr = buffer.indexOf('\r\r')
  const candidates = [lf === -1 ? undefined : { at: lf, after: lf + 2 }, crlf === -1 ? undefined : { at: crlf, after: crlf + 4 },
    cr === -1 ? undefined : { at: cr, after: cr + 2 }].filter(item => item !== undefined)
  return candidates.sort((left, right) => left.at - right.at)[0]
}

/**
 * Register the Buddy model route with the Harness LLM registry, including the
 * configurable-provider directory entry and the running-task report the
 * sign-out confirmation reads.
 * @param ctx - plugin context providing the LLM registry and the account service.
 * @param config - deployment route settings.
 */
export function apply(ctx: Context, config: Config): void {
  const settingsNs = ctx.fiber.entry?.options.id ?? name
  const resolved = Config(config)
  const target = (): RouteTarget => {
    const origin = ctx.buddyAccount.originOf()
    return { origin, baseURL: resolved.baseURL === '' ? `${origin}/v1` : resolved.baseURL }
  }
  target()
  let active = 0
  const adapter = new TrackingAdapter({
    account: () => ctx.get('buddyAccount'),
    // Not part of this package's declared surface: the desktop bundle provides
    // it, and a non-desktop composition resolves nothing here.
    pluginSync: () => ctx.get('pluginSync') as PluginSyncTurnLookup | undefined,
    target,
    displayName: resolved.displayName,
    modelsMaxAgeMs: resolved.modelsMaxAgeMs,
    modelsTimeoutMs: resolved.modelsTimeoutMs,
    firstChunkTimeoutMs: resolved.firstChunkTimeoutMs,
  }, () => { active++ }, () => { active-- })
  ctx.llm.registerAdapter([PROVIDER], adapter)
  // Agent creation is an awaited boundary before the first step freezes a
  // selection. Login prefetch and a simultaneous new session share discovery.
  const catalog = async (signal?: AbortSignal) => {
    const credential = ctx.buddyAccount.resolveRequestCredential()
    if (!credential) return []
    let models = await adapter.listModels(PROVIDER, signal)
    if (!models.length && !credential.revoked.aborted) models = await adapter.listModels(PROVIDER, signal)
    return credential.revoked.aborted ? [] : models
  }
  ctx.on('agent/created', async ({ agent, signal }) => {
    const initial = agent.model.current()
    if (initial?.provider !== PROVIDER) return
    const models = await catalog(signal)
    const first = models[0]
    const selected = agent.model.current()
    if (first && selected?.provider === PROVIDER && !models.some(model => model.id === selected.model)) {
      agent.model.select({ provider: PROVIDER, model: first.id })
    }
  })
  ctx.inject(['agentDefaultModel'], child => child.effect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const follow = async () => {
      for await (const state of child.buddyAccount.watch(signal)) {
        if (state.status !== 'signed_in') continue
        const models = await catalog(signal)
        const saved = child.agentDefaultModel.currentSelection()
        const first = models[0]
        if (!first || (saved.provider === PROVIDER && models.some(model => model.id === saved.model))) continue
        await child.agentDefaultModel.saveSelection({ provider: PROVIDER, model: first.id })
      }
    }
    void follow().catch((error) => { if (!signal.aborted) console.error('[buddy-account] model selection failed', error) })
    return () => controller.abort()
  }))
  ctx.llm.registerConfigurableProviders([{
    provider: PROVIDER, displayName: resolved.displayName, settingsNs, settingsPath: [],
  }])
  ctx.effect(() => ctx.buddyAccount.registerRunningTaskReport(() => active > 0),
    'llm-buddy-account: running task report')
}

/** {@link BuddyAdapter} that reports how many model requests are in flight. */
class TrackingAdapter extends BuddyAdapter {
  constructor(options: BuddyAdapterOptions, private readonly began: () => void, private readonly ended: () => void) {
    super(options)
  }

  override stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
    const inner = super.stream(options)
    return track(inner, this.began, this.ended)
  }
}

/** Count one in-flight request for exactly as long as its stream is consumed. */
async function* track(
  inner: AsyncIterable<StreamChunk>, began: () => void, ended: () => void,
): AsyncGenerator<StreamChunk> {
  began()
  try {
    yield* inner
  } finally {
    ended()
  }
}

export { isChunkBody, parseModelListing, type BuddyModelInfo } from './core.ts'
