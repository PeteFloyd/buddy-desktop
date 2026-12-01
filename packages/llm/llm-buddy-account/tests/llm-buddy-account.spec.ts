/**
 * Buddy model route behavior over a local mock gateway: refusal without a
 * session, catalog load after sign-in, streamed deltas, 401 fallback, and the
 * sign-out abort that ends an in-flight stream with the task count back at zero.
 */
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { BuddyAccount } from '@deepseek-ai/dsh-buddy-account'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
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
  readonly chatAuth: Array<string | undefined>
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
    chatBodies: [], modelsCalls: [], chatAuth: [],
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
        send(res, 200, { data: [{ id: 'deepseek-v4', display_name: 'DeepSeek V4' }] })
        return
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        state.chatAuth.push(req.headers.authorization)
        state.chatBodies.push(JSON.parse(body) as Record<string, unknown>)
        const status = state.chatStatus
        if (status !== undefined) { send(res, status, { code: 'SESSION_INVALID' }); return }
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
async function fixture(script: Gateway, modelsMaxAgeMs = 0) {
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
    target: () => ({ origin: script.origin, baseURL: `${script.origin}/v1` }),
    displayName: '山桥AI平台',
    modelsMaxAgeMs,
    modelsTimeoutMs: 2_000,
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
      'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n',
    ]
    const f = await fixture(script)
    await f.account.signIn('demo', 'secret')

    expect(await f.adapter.listModels('buddy-account')).toEqual([
      { provider: 'buddy-account', id: 'deepseek-v4', name: 'DeepSeek V4' },
    ])
    expect(script.modelsCalls).toEqual(['Bearer tok-1'])

    const chunks = await collect(f.adapter.stream(options()))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: '你' },
      { type: 'text-delta', index: 0, text: '好' },
      { type: 'finish', reason: { kind: 'stop' } },
      { type: 'usage', usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 } },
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
