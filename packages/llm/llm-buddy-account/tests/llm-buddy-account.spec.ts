/**
 * Buddy model route behavior over a local mock gateway: refusal without a
 * session, catalog load after sign-in, streamed deltas, 401 fallback, and the
 * sign-out abort that ends an in-flight stream with the task count back at zero.
 */
import { createServer } from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { BuddyAccount } from '@deepseek-ai/dsh-buddy-account'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import LlmRuntime, { createMessage, createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { createDetachedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { BuddyAdapter } from '../src/index.ts'
import { buildChatRequest, chunkDeltas, mapUsage, parseModelListing } from '../src/core.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

/** One scripted gateway whose responses the test owns. */
interface Gateway {
  origin: string
  /** Reject chat requests with this status. */
  chatStatus: number | undefined
  /** Values the SSE body emits after the fixed prefix. */
  frames: string[]
  /** Hold the chat body open after its frames until released. */
  release: Promise<void> | undefined
  readonly chatBodies: Array<Record<string, unknown>>
  readonly modelsCalls: string[]
  failCatalogOnce?: boolean
  holdCatalog?: Promise<undefined>
  readonly chatAuth: Array<string | undefined>
  /** Every header set the chat route received, for the Turn-Id/title assertions. */
  readonly chatHeaders: Array<IncomingHttpHeaders>
  /** Chat refusal body, when `chatStatus` is set. */
  chatRefusal: Record<string, unknown>
  /** Verbatim chat refusal body sent instead of `chatRefusal`, for an unreadable payload. */
  chatRefusalRaw: string | undefined
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/** Start a gateway the returned record scripts. */
async function gateway(): Promise<Gateway> {
  const state: Gateway = {
    origin: '', chatStatus: undefined, frames: [], release: undefined,
    chatBodies: [], modelsCalls: [], chatAuth: [], chatHeaders: [], chatRefusal: { code: 'SESSION_INVALID' },
    chatRefusalRaw: undefined,
  }
  const server: Server = createServer((req, res) => {
    void (async () => {
      const body = await readBody(req)
      if (req.url === '/api/auth/login' && req.method === 'POST') {
        send(res, 200, { token: 'tok-1', user: { id: 'u1', username: 'demo', displayName: '演示用户' } })
        return
      }
      if (req.url === '/v1/models' && req.method === 'GET') {
        state.modelsCalls.push(req.headers.authorization ?? '')
        if (state.failCatalogOnce) { state.failCatalogOnce = false; send(res, 503, {}); return }
        await state.holdCatalog
        send(res, 200, { data: [{ id: 'deepseek-v4', display_name: 'DeepSeek V4', context_window: 131072, max_tokens: 8192 }] })
        return
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        state.chatAuth.push(req.headers.authorization)
        state.chatHeaders.push(req.headers)
        state.chatBodies.push(JSON.parse(body) as Record<string, unknown>)
        const status = state.chatStatus
        if (status !== undefined) {
          if (state.chatRefusalRaw === undefined) { send(res, status, state.chatRefusal); return }
          res.writeHead(status, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(state.chatRefusalRaw) })
          res.end(state.chatRefusalRaw)
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        for (const frame of state.frames) res.write(frame)
        if (state.release !== undefined) await state.release
        res.end('data: [DONE]\n\n')
        return
      }
      send(res, 404, { code: 'NOT_FOUND' })
    })()
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing listener')
  state.origin = `http://127.0.0.1:${address.port}`
  cleanups.push(async () => {
    state.release = undefined
    await new Promise<void>((resolve) => { server.close(() => { resolve() }); server.closeAllConnections() })
  })
  return state
}

/** Mount the account service and one adapter over it. */
async function fixture(
  script: Gateway,
  modelsMaxAgeMs = 0,
  pluginSync?: () => { resolveTurnId(sessionId: string | undefined): string | undefined; notifyCreditsMayHaveChanged(): void } | undefined,
  firstChunkTimeoutMs = 2_000,
) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-llm-buddy-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const ctx = new Context()
  const credentials = ctx.plugin(LocalCredentialProvider, { path: join(home, 'credentials.yaml'), watch: false })
  await credentials
  const accountPlugin = ctx.plugin(BuddyAccount, { authOrigin: script.origin, requestTimeoutMs: 2_000 })
  await accountPlugin
  cleanups.push(async () => { await accountPlugin.dispose(); await credentials.dispose() })
  let inFlight = 0
  const adapter = new (class extends BuddyAdapter {
    override stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
      return count(super.stream(options), () => { inFlight++ }, () => { inFlight-- })
    }
  })({
    account: () => ctx.buddyAccount,
    ...pluginSync === undefined ? {} : { pluginSync },
    target: () => ({ origin: script.origin, baseURL: `${script.origin}/v1` }),
    displayName: '山桥AI平台',
    modelsMaxAgeMs,
    modelsTimeoutMs: 2_000, firstChunkTimeoutMs,
  })
  return { ctx, account: ctx.buddyAccount, adapter, inFlight: () => inFlight }
}

/** Count one stream as in flight for exactly as long as it is consumed. */
async function* count(inner: AsyncIterable<StreamChunk>, began: () => void, ended: () => void): AsyncGenerator<StreamChunk> {
  began()
  try {
    yield* inner
  } finally {
    ended()
  }
}

/** Collect every chunk of one stream. */
async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const options = (model = 'deepseek-v4'): GenerateOptions<string> => ({
  provider: 'buddy-account',
  model,
  messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
})

describe('buddy model route', () => {
  it('refuses a request while signed out and offers no catalog', async () => {
    const script = await gateway()
    const f = await fixture(script)
    expect(await f.adapter.listModels('buddy-account')).toEqual([])
    await expect(collect(f.adapter.stream(options()))).rejects.toThrow('Sign in')
    expect(script.chatBodies).toEqual([])
  })

  it('loads the catalog after sign-in and streams assistant deltas', async () => {
    const script = await gateway()
    script.frames = [
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n',
    ]
    const f = await fixture(script)
    await f.account.signIn('demo', 'secret')

    expect(await f.adapter.listModels('buddy-account')).toEqual([
      { provider: 'buddy-account', id: 'deepseek-v4', name: 'DeepSeek V4', context: { contextWindow: 131072 }, maxOutputTokens: 8192 },
    ])
    expect(script.modelsCalls).toEqual(['Bearer tok-1'])

    const chunks = await collect(f.adapter.stream(options()))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: '你' },
      { type: 'text-delta', index: 0, text: '好' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '你好' } },
      { type: 'usage', usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    expect(script.chatAuth).toEqual(['Bearer tok-1'])
    expect(f.inFlight()).toBe(0)
  })

  it('sends one-shot system instructions before the original messages', async () => {
    const script = await gateway()
    const f = await fixture(script)
    await f.account.signIn('demo', 'secret')
    const user = { role: 'user' as const, content: [{ type: 'text' as const, text: 'Generate a title for this message.' }] }
    await collect(f.adapter.stream({ ...options(), messages: [user], system: 'Return only a concise title.', purpose: 'session-title' }))
    expect(script.chatBodies[0]?.messages).toEqual([
      { role: 'system', content: 'Return only a concise title.' },
      { role: 'user', content: 'Generate a title for this message.' },
    ])
    expect(user.content).toEqual([{ type: 'text', text: 'Generate a title for this message.' }])
    expect(script.chatHeaders[0]?.['x-buddy-request-kind']).toBe('title')
  })

  it('stamps every request of one turn with that turn id and notifies the capsule after it settles', async () => {
    const script = await gateway()
    script.frames = ['data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n']
    let current: string | undefined = 'sess-1:3'
    const notified: number[] = []
    const f = await fixture(script, 0, () => ({
      resolveTurnId: () => current,
      notifyCreditsMayHaveChanged: () => { notified.push(notified.length) },
    }))
    await f.account.signIn('demo', 'secret')
    const turn = { ...options(), sessionId: 'sess-1' as NonNullable<GenerateOptions<string>['sessionId']> }

    // Two steps and one retry of the same turn share the id the tracker reports.
    await collect(f.adapter.stream(turn))
    await collect(f.adapter.stream(turn))
    await collect(f.adapter.stream(turn))
    expect(script.chatHeaders.map(headers => headers['x-buddy-turn-id'])).toEqual(['sess-1:3', 'sess-1:3', 'sess-1:3'])
    expect(notified).toHaveLength(3)

    // The next turn resolves to a different id without the adapter inventing one.
    current = 'sess-1:4'
    await collect(f.adapter.stream(turn))
    expect(script.chatHeaders.at(-1)?.['x-buddy-turn-id']).toBe('sess-1:4')

    // A second session running in parallel keeps its own turn.
    current = 'sess-2:1'
    await collect(f.adapter.stream({ ...turn, sessionId: 'sess-2' as NonNullable<GenerateOptions<string>['sessionId']> }))
    expect(script.chatHeaders.at(-1)?.['x-buddy-turn-id']).toBe('sess-2:1')

    // Between turns the tracker resolves nothing, so no id is sent rather than
    // reusing the previous one or minting a fresh one per request.
    current = undefined
    await collect(f.adapter.stream(turn))
    expect(script.chatHeaders.at(-1)?.['x-buddy-turn-id']).toBeUndefined()
    expect(new Set(script.chatHeaders.map(headers => headers['x-buddy-turn-id'])).size).toBe(4)
  })

  it('notifies the capsule after a failed request too', async () => {
    const script = await gateway()
    script.chatStatus = 500
    let notified = 0
    const f = await fixture(script, 0, () => ({
      resolveTurnId: () => undefined,
      notifyCreditsMayHaveChanged: () => { notified++ },
    }))
    await f.account.signIn('demo', 'secret')
    await expect(collect(f.adapter.stream(options()))).rejects.toThrow('HTTP 500')
    expect(notified).toBe(1)
  })

  it.each([[429, 'RATE_LIMIT'], [503, 'SERVER'], [400, 'INVALID_REQUEST']] as const)('classifies HTTP %i for retry', async (status, code) => {
    const script = await gateway()
    script.chatStatus = status
    const f = await fixture(script)
    await f.account.signIn('demo', 'secret')
    await expect(collect(f.adapter.stream(options()))).rejects.toMatchObject({ code, failure: { status } })
  })

  it('shares a catalog request and stops generation without signing out', async () => {
    const script = await gateway()
    const f = await fixture(script)
    await f.account.signIn('demo', 'secret')
    await Promise.all([f.adapter.listModels('buddy-account'), f.adapter.listModels('buddy-account')])
    expect(script.modelsCalls).toHaveLength(1)
    const signal = AbortSignal.abort()
    await expect(collect(f.adapter.stream({ ...options(), signal }))).rejects.toBe(signal.reason)
    expect((await f.account.getState()).status).toBe('signed_in')
  })

  it('shares delayed discovery after a failed first lookup', async () => {
    const script = await gateway()
    const f = await fixture(script, 300_000)
    await f.account.signIn('demo', 'secret')
    script.failCatalogOnce = true
    await expect(f.adapter.listModels('buddy-account')).resolves.toEqual([])
    const held = Promise.withResolvers<undefined>()
    script.holdCatalog = held.promise
    const listing = f.adapter.listModels('buddy-account')
    const first = f.adapter.resolveModel('buddy-account', 'deepseek-v4')
    try {
      await vi.waitFor(() => expect(script.modelsCalls).toHaveLength(2))
      expect(script.chatBodies).toHaveLength(0)
    } finally { held.resolve(undefined) }
    const [models, resolved] = await Promise.all([listing, first])
    expect(script.modelsCalls).toHaveLength(2)
    expect(resolved).toEqual(models[0])
  })

  it('times out a stream that sends only heartbeat frames', async () => {
    const script = await gateway()
    const held = Promise.withResolvers<undefined>()
    script.release = held.promise
    script.frames = ['data: ping\n\n']
    const f = await fixture(script, 0, undefined, 150)
    await f.account.signIn('demo', 'secret')
    try { await expect(collect(f.adapter.stream(options()))).rejects.toMatchObject({ code: 'TIMEOUT' }) }
    finally { held.resolve(undefined) }
    expect((await f.account.getState()).status).toBe('signed_in')
  })

  it('maps 402 onto the Chinese account-quota failure without retrying', async () => {
    const script = await gateway()
    script.chatStatus = 402
    script.chatRefusal = {
      code: 'CREDITS_EXHAUSTED', error: 'CREDITS_EXHAUSTED',
      message: '今日积分已用完，请明日再试或联系管理员调整额度。',
      resetAt: '2026-12-06T00:00:00.000+08:00', remaining: 0,
    }
    const f = await fixture(script)
    await f.account.signIn('demo', 'secret')
    const failure = await collect(f.adapter.stream(options())).catch((error: unknown) => error as LlmError)
    expect(failure).toBeInstanceOf(LlmError)
    expect((failure as LlmError).code).toBe('ACCOUNT_QUOTA')
    expect((failure as LlmError).message).toBe(
      '今日积分已用完，请明日再试或联系管理员调整额度。剩余积分 0。额度将于 2026-12-06T00:00:00.000+08:00 重置。',
    )
    // One attempt: a quota refusal is terminal for the turn, not retried.
    expect(script.chatBodies).toHaveLength(1)
  })

  it('still states the quota sentence when the 402 body cannot be read', async () => {
    const script = await gateway()
    script.chatStatus = 402
    script.chatRefusalRaw = '<html>402</html>'
    const f = await fixture(script)
    await f.account.signIn('demo', 'secret')
    const failure = await collect(f.adapter.stream(options())).catch((error: unknown) => error as LlmError)
    expect((failure as LlmError).code).toBe('ACCOUNT_QUOTA')
    expect((failure as LlmError).message).toBe('今日积分已用完，请明日再试或联系管理员调整额度。')
  })

  it('returns to the sign-in window when the gateway rejects the credential', async () => {
    const script = await gateway()
    script.chatStatus = 401
    const f = await fixture(script)
    await f.account.signIn('demo', 'secret')
    await expect(collect(f.adapter.stream(options()))).rejects.toThrow('expired')
    expect(await f.account.getState()).toEqual({ status: 'signed_out', reason: 'session_expired' })
    expect(await f.adapter.listModels('buddy-account')).toEqual([])
  })

  it('switches from a retired model through compaction-basic before the selector loads', async () => {
    const script = await gateway()
    const { ctx, account, adapter } = await fixture(script, 300_000)
    await account.signIn('demo', 'secret')
    cleanups.push(() => ctx.fiber.dispose())
    new LlmRuntime(ctx)
    new PersistedSessionDataService(ctx)
    new SessionStore(ctx)
    new SessionProjectionRegistry(ctx)
    new TokenMeter(ctx)
    const engine = new BasicCompactionEngine(ctx, {})
    const provider = 'buddy-account'
    ctx.llm.registerAdapter([provider], adapter)
    const session = await createDetachedSession(ctx, { id: brandString<SessionId>('switch') })
    const previous = { provider, model: 'deepseek-v41-flash-1017' }
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '历史问题'.repeat(200) }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('request/header', { header: { config: previous }, reason: 'initial' })
    session.append('assistant/message', {
      stream: [], turn: 1, step: 1,
      message: createMessage({ role: 'assistant', content: [{ type: 'text', text: '原回答' }], source: { kind: 'model', ...previous } }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    const target = { provider, model: 'deepseek-v4' }
    session.append('request/header', { header: { config: target }, reason: 'change' })
    const active: Session = session
    const agent = { session: active, options: target, model: { current: () => target } } as Agent
    await expect(engine.compactIfNeeded(agent, 'pressure', new AbortController().signal)).resolves.toBeNull()
    expect(script.modelsCalls).toHaveLength(1)
    expect(await adapter.resolveModel(provider, target.model)).toMatchObject({
      context: { contextWindow: 131072 }, maxOutputTokens: 8192,
    })
    expect(await adapter.resolveModel(provider, 'unknown')).toEqual({ provider, id: 'unknown', name: 'unknown' })
    expect(await adapter.listModels(provider)).toHaveLength(1)
    expect(script.modelsCalls).toHaveLength(1)
    // A hidden route can still summarize an old conversation. On outage,
    // compaction-basic retries on the selected model without rewriting history.
    script.chatStatus = 503
    const nodes = active.surface.nodes
    await expect(engine.compactRegion(nodes[0]!, nodes.at(-1)!, agent)).rejects.toThrow()
    expect(script.chatBodies.map(body => body.model)).toEqual([previous.model, target.model])
    const cancelled = AbortSignal.abort()
    await expect(adapter.resolveModel(provider, target.model, cancelled)).rejects.toBe(cancelled.reason)
    await account.signOut()
    expect(await adapter.resolveModel(provider, target.model)).not.toHaveProperty('context')
  })

  it('omits invalid limits without inventing a window from the output cap', () => {
    expect(parseModelListing({ data: [
      { id: 'a', context_window: -1, max_tokens: 0.5 },
      { id: 'b', context_window: '1024', max_tokens: 512 },
    ] }, 'buddy-account')).toEqual([
      { provider: 'buddy-account', id: 'a', name: 'a' },
      { provider: 'buddy-account', id: 'b', name: 'b', maxOutputTokens: 512 },
    ])
  })

  it('does not reuse a cached catalog across sign-out or a newer login', async () => {
    const script = await gateway()
    const f = await fixture(script, 300_000)
    await f.account.signIn('demo', 'secret')
    expect(await f.adapter.listModels('buddy-account')).toHaveLength(1)

    await f.account.signOut()
    expect(await f.adapter.listModels('buddy-account')).toEqual([])

    await f.account.signIn('demo', 'secret')
    expect(await f.adapter.listModels('buddy-account')).toHaveLength(1)
    expect(script.modelsCalls).toEqual(['Bearer tok-1', 'Bearer tok-1'])
  })

  it('preserves a user stop after the first delta without revoking the account', async () => {
    const script = await gateway()
    const held = Promise.withResolvers<undefined>()
    script.release = held.promise
    script.frames = ['data: {"choices":[{"delta":{"content":"部分"}}]}\n\n']
    const f = await fixture(script)
    await f.account.signIn('demo', 'secret')
    const controller = new AbortController()
    const stream = f.adapter.stream({ ...options(), signal: controller.signal })[Symbol.asyncIterator]()
    try {
      await stream.next()
      await stream.next()
      controller.abort()
      await expect(stream.next()).rejects.toBe(controller.signal.reason)
      expect(f.account.resolveRequestCredential()).toBeDefined()
      expect(f.inFlight()).toBe(0)
    } finally { held.resolve(undefined) }
  })

  it('ends an in-flight stream on sign-out and returns the task count to zero', async () => {
    const script = await gateway()
    const held = Promise.withResolvers<undefined>()
    script.release = held.promise
    script.frames = ['data: {"choices":[{"delta":{"content":"部分"}}]}\n\n']
    const f = await fixture(script)
    await f.account.signIn('demo', 'secret')

    const chunks: StreamChunk[] = []
    const consuming = (async () => {
      for await (const chunk of f.adapter.stream(options())) chunks.push(chunk)
    })()
    await vi.waitFor(() => { expect(chunks).toHaveLength(2) })
    expect(f.inFlight()).toBe(1)

    // Sign-out aborts the live response while the gateway is still holding it open.
    const signedOut = f.account.signOut()
    await expect(consuming).rejects.toThrow('signed out')
    await signedOut
    held.resolve(undefined)
    expect(f.inFlight()).toBe(0)
  })
})

describe('buddy model route wire protocol', () => {
  it('declares a streaming request with the session token withheld from the body', () => {
    const body = buildChatRequest(options().messages, { model: 'deepseek-v4', maxTokens: 64 })
    expect(body).toMatchObject({
      model: 'deepseek-v4', stream: true, stream_options: { include_usage: true }, max_tokens: 64,
    })
    expect(JSON.stringify(body)).not.toContain('tok-1')
  })

  it('maps reasoning, text, and tool-call deltas onto distinct blocks', () => {
    const carry = { open: new Map<number, 'text' | 'reasoning'>(), calls: new Map(), next: 0 }
    const chunks = chunkDeltas({
      choices: [{
        delta: {
          reasoning_content: '想',
          content: '答',
          tool_calls: [{ index: 0, id: 'call-1', function: { name: 'read', arguments: '{"a"' } }],
        },
        finish_reason: 'tool_calls',
      }],
    }, carry)
    expect(chunks.map(chunk => chunk.type)).toEqual([
      'block-start', 'reasoning-delta', 'block-start', 'text-delta',
      'block-start', 'tool-call-delta', 'finish',
    ])
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('subtracts cached prompt tokens out of the uncached input count', () => {
    expect(mapUsage({
      prompt_tokens: 100, completion_tokens: 5, total_tokens: 105,
      prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 2 },
    })).toEqual({ inputTokens: 60, outputTokens: 5, totalTokens: 105, cacheReadTokens: 40, reasoningTokens: 2 })
  })

  it('drops catalog entries the gateway did not name', () => {
    expect(parseModelListing({ data: [{ id: 'a' }, { name: 'no id' }, null] }, 'buddy-account'))
      .toEqual([{ provider: 'buddy-account', id: 'a', name: 'a' }])
    expect(parseModelListing(null, 'buddy-account')).toEqual([])
  })
})
