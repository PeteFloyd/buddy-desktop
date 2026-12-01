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
import { attributionHeaders, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { BuddyAccount, BuddyRequestCredential } from '@deepseek-ai/dsh-buddy-account'
import Schema from '@deepseek-ai/schemastery'
import {
  buildChatRequest, chunkDeltas, isChunkBody, parseModelListing, readStreamText, type StreamCarry,
} from './core.ts'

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
}

const Config = Schema.object({
  baseURL: Schema.string().default(''),
  displayName: Schema.string().default('山桥AI平台'),
  modelsMaxAgeMs: Schema.number().min(0).default(300_000),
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
  /** The route target for this operation. */
  readonly target: () => RouteTarget
  /** Provider label for selectors. */
  readonly displayName: string
  /** Catalog cache lifetime. */
  readonly modelsMaxAgeMs: number
  /** Deadline for one catalog request. */
  readonly modelsTimeoutMs: number
}

/**
 * Chat Completions adapter over the Buddy gateway. Each `stream()` call
 * captures one credential before its first await and ends with it: a sign-out
 * mid-response aborts the body read instead of letting the route keep talking.
 */
export class BuddyAdapter extends LlmAdapter {
  private listing: { readonly at: number; readonly generation: number; readonly models: readonly LlmModelInfo[] } | undefined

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
  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const { origin } = this.options.target()
    const credential = this.options.account()?.resolveRequestCredential()
    if (credential === undefined) {
      this.listing = undefined
      return []
    }
    const cached = this.listing
    if (cached !== undefined && cached.generation === credential.tokenGeneration
      && Date.now() - cached.at < this.options.modelsMaxAgeMs) return cached.models
    try {
      const response = await fetch(new URL('/v1/models', origin), {
        headers: { ...credential.headers, ...attributionHeaders() },
        signal: AbortSignal.any([credential.revoked, AbortSignal.timeout(this.options.modelsTimeoutMs)]),
      })
      if (response.status === 401) { this.listing = undefined; await credential.reject(); return [] }
      if (!response.ok) return cached?.generation === credential.tokenGeneration ? cached.models : []
      const models = parseModelListing(await response.json().catch(() => undefined), provider)
      this.listing = { at: Date.now(), generation: credential.tokenGeneration, models }
      return models
    } catch {
      return cached?.generation === credential.tokenGeneration ? cached.models : []
    }
  }

  override stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
    return this.generate(options)
  }

  private async * generate(options: GenerateOptions<string>): AsyncGenerator<StreamChunk> {
    const { origin, baseURL } = this.options.target()
    const credential = this.options.account()?.resolveRequestCredential()
    if (credential === undefined) throw signInRequired('Sign in to the Buddy account to use this model route.')
    const live = options.signal === undefined
      ? credential.revoked
      : AbortSignal.any([options.signal, credential.revoked])
    const response = await this.open(origin, baseURL, credential, options, live)

    const carry: StreamCarry = { open: new Map(), calls: new Map(), next: 0 }
    const decoder = new TextDecoder()
    let buffer = ''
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
            for (const chunk of chunkDeltas(event.payload, carry)) {
              if (chunk.type === 'finish') finished = true
              yield chunk
            }
          }
          if (finished) break
        }
        if (finished) break
      }
    } catch (error) {
      if (live.aborted) throw signInRequired('The Buddy account signed out before this response finished.', error)
      throw new LlmError('The Buddy gateway stream failed.', 'TRANSPORT', { cause: error })
    } finally {
      // Release the socket even when the consumer stopped before the terminal event.
      await response.body.cancel().catch(() => undefined)
    }
    if (!finished) throw new LlmError('The Buddy gateway stream ended without a terminal event.', 'TRANSPORT')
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
    let response: Response
    try {
      response = await fetch(new URL('/v1/chat/completions', new URL(baseURL, origin)), {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json', accept: 'text/event-stream',
          ...credential.headers, ...attributionHeaders(),
        },
        body: JSON.stringify(body),
        signal: live,
      })
    } catch (error) {
      if (live.aborted) throw signInRequired('The Buddy account signed out before this request finished.', error)
      throw new LlmError('The Buddy gateway could not be reached.', 'TRANSPORT', { cause: error })
    }
    if (response.status === 401) {
      await credential.reject()
      throw signInRequired('The Buddy session expired. Sign in again.')
    }
    if (!response.ok) {
      throw new LlmError(`The Buddy gateway rejected this request with HTTP ${String(response.status)}.`, 'INVALID_REQUEST')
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
    target,
    displayName: resolved.displayName,
    modelsMaxAgeMs: resolved.modelsMaxAgeMs,
    modelsTimeoutMs: resolved.modelsTimeoutMs,
  }, () => { active++ }, () => { active-- })
  ctx.llm.registerAdapter([PROVIDER], adapter)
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

export { isChunkBody, parseModelListing } from './core.ts'
