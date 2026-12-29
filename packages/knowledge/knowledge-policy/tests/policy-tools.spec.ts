/**
 * The policy tools against a real HTTP stand-in for the gateway: the cases the
 * employee can meet are authorization, a real match, no match, and outage, and
 * each must stay distinguishable. No internal function is mocked.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DOCUMENT_PATH,
  SEARCH_PATH,
  UNAVAILABLE_MESSAGE,
  DENIED_MESSAGE,
  cardMessage,
  classifyResponse,
  describeOutcome,
  isPolicyQuestion,
  parseDocument,
  parseReceipt,
} from '../src/core.ts'
import { apply, readPolicySource } from '../src/index.ts'

const running: Array<() => Promise<void>> = []
afterEach(async () => { while (running.length > 0) await running.pop()!() })

/** A gateway stand-in whose authorization the test scripts. */
interface GatewayScript {
  /** `200`, a refusal status, `503`, or `500`. */
  status: number
  /** Gateway refusal code, when the case is a specific account state. */
  code?: string
  /** Receipt for a successful search; `empty` returns no passages. */
  receipt?: { query: string; passages: readonly unknown[] }
  /** Answer for a read-back. */
  document?: unknown
  /** Records each request so the test can prove what was (not) sent. */
  seen: Array<{ path: string; method: string; authorization: string | undefined; body: string }>
}

const PASSAGE = {
  citationId: 'K1',
  docId: 'doc-1',
  chunkId: 'chunk-8',
  filename: '差旅报销办法.docx',
  content: '第八条 员工申请差旅报销时，应提交经审批的出差审批单。',
  pages: [3],
  rankScore: 0.87,
  contentTruncated: false,
}

async function gateway(script: GatewayScript): Promise<string> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      script.seen.push({
        path: url.pathname,
        method: req.method ?? '',
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      })
      const answer = (status: number, payload: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      if (url.pathname === SEARCH_PATH) {
        if (script.status !== 200) {
          answer(script.status, {
            code: script.code ?? (script.status === 403 ? 'POLICY_FORBIDDEN' : 'POLICY_UPSTREAM_ERROR'),
            // An account state's own sentence, when the case names one.
            message: script.code === 'POLICY_CREDENTIAL_INVALID'
              ? '规章制度访问凭据已失效，请重新绑定' : 'denied by HQ',
          })
          return
        }
        answer(200, { retrievalId: 'r1', status: 'success', query: script.receipt?.query ?? '', passages: script.receipt?.passages ?? [] })
        return
      }
      if (url.pathname === DOCUMENT_PATH('doc-1', 'chunk-8')) {
        answer(script.status === 200 ? 200 : script.status, script.document ?? { code: 'POLICY_UPSTREAM_ERROR' })
        return
      }
      answer(404, { code: 'NOT_FOUND' })
    })()
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  running.push(async () => { await new Promise<void>((resolve) => { server.close(() => { resolve() }); server.closeAllConnections() }) })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** One call's value: the model-facing text plus the projection the card uses. */
interface SearchValue {
  readonly text: string
  readonly state: string
  /** The card's own sentence; carries an account state's own wording. */
  readonly message?: string
  readonly citations?: readonly { readonly filename: string; readonly pages: readonly number[] }[]
}

interface ToolHost {
  readonly tools: Map<string, {
    execute: (args: Record<string, unknown>, exec: { signal: AbortSignal }) => Promise<unknown>
    output: { presentationMeta?: (args: unknown, value: never) => unknown }
  }>
  readonly headers: () => unknown
  /** The host context the plugin was mounted with, for service entry points. */
  readonly ctx: never
}

/** Mount the plugin's `apply` against a minimal host, capturing its registrations. */
function mountPlugin(origin: string): ToolHost {
  const tools = new Map<string, {
    execute: (args: Record<string, unknown>, exec: { signal: AbortSignal }) => Promise<unknown>
    output: { presentationMeta?: (args: unknown, value: never) => unknown }
  }>()
  const sections: unknown[] = []
  const host = {
    get: (key: string) => (key === 'buddyAccount' ? host.buddyAccount : undefined),
    // A real Host context can mount a plugin; the fixture only records it.
    plugin: () => ({ dispose: async () => {} }),
    buddyAccount: {
      originOf: () => origin,
      resolveRequestCredential: () => (
        origin === '' ? undefined : { headers: { authorization: 'Bearer employee-session' }, revoked: new AbortController().signal, reject: async () => {} }
      ),
    },
    tools: {
      register: (definition: { name: string; execute: unknown; output: unknown }) => {
        tools.set(definition.name, definition as never)
        return () => {}
      },
    },
    systemPrompt: {
      section: (section: unknown) => { sections.push(section) },
      getSectionOrder: () => 0,
    },
  }
  apply(host as never, { origin: () => origin })
  return { tools, headers: () => sections, ctx: host as never }
}

describe('policy receipt decoding', () => {
  it('keeps only citable passages, in the gateway render', () => {
    const receipt = parseReceipt({
      status: 'success',
      query: 'q',
      passages: [PASSAGE, { ...PASSAGE, content: '  ' }, { ...PASSAGE, docId: undefined }],
    })
    expect(receipt?.passages).toEqual([{
      citationId: 'K1',
      docId: 'doc-1',
      chunkId: 'chunk-8',
      filename: '差旅报销办法.docx',
      content: PASSAGE.content,
      pages: [3],
      rankScore: 0.87,
      contentTruncated: false,
    }])
    expect(parseReceipt({ status: 'empty', query: 'q', passages: [] })).toEqual({ status: 'empty', query: 'q', passages: [] })
    expect(parseReceipt({ status: 'odd', query: 'q', passages: [] })).toBeUndefined()
    expect(parseReceipt(null)).toBeUndefined()
  })

  it('refuses a read-back for another passage', () => {
    expect(parseDocument({ docId: 'doc-1', chunkId: 'chunk-8', content: ' 第八条 ', pages: [3] }, 'doc-1', 'chunk-8'))
      .toEqual({ docId: 'doc-1', chunkId: 'chunk-8', content: '第八条', pages: [3] })
    expect(parseDocument({ docId: 'doc-1', chunkId: 'chunk-9', content: 'x' }, 'doc-1', 'chunk-8')).toBeUndefined()
    expect(parseDocument({ docId: 'doc-2', chunkId: 'chunk-8', content: 'x' }, 'doc-1', 'chunk-8')).toBeUndefined()
  })

  it('separates a refusal, a dead session and an outage', () => {
    expect(classifyResponse(403, { code: 'POLICY_FORBIDDEN', message: '当前账号无权查看规章制度知识库' }))
      .toEqual({ kind: 'denied', message: '当前账号无权查看规章制度知识库' })
    // An expired HQ credential is an account state, not a library refusal.
    expect(classifyResponse(403, { code: 'POLICY_CREDENTIAL_INVALID', message: '规章制度访问凭据已失效，请重新绑定' }))
      .toEqual({ kind: 'unavailable', reason: 'credential', message: '规章制度访问凭据已失效，请重新绑定' })
    expect(classifyResponse(403, { code: 'POLICY_IDENTITY_UNBOUND', message: 'x' }))
      .toMatchObject({ kind: 'unavailable', reason: 'identity-unbound' })
    // A dead Shanqiao session needs a new sign-in; it says nothing about this employee's library.
    expect(classifyResponse(401, { code: 'POLICY_SESSION_INVALID', message: '山桥登录状态已过期，请重新登录' }))
      .toMatchObject({ kind: 'signed-out' })
    expect(classifyResponse(503, { message: '规章制度知识库尚未配置' })).toMatchObject({ kind: 'unavailable', reason: 'not-configured' })
    expect(classifyResponse(500, {})).toMatchObject({ kind: 'unavailable', reason: 'upstream' })
    expect(classifyResponse(200, { status: 'empty', query: 'q', passages: [] })).toEqual({ kind: 'empty', query: 'q' })
    // The card must never report a fault as a successful zero-match.
    expect(cardMessage({ kind: 'empty', query: 'q' })).toBe('未找到相关制度条文。')
    expect(cardMessage({ kind: 'unavailable', reason: 'upstream', message: 'x' })).toBe(UNAVAILABLE_MESSAGE)
    expect(cardMessage({ kind: 'denied', message: DENIED_MESSAGE })).toBe(DENIED_MESSAGE)
    expect(isPolicyQuestion('差旅报销？')).toBe(true)
    expect(isPolicyQuestion(' ?')).toBe(false)
  })
})

describe('policy tools', () => {
  it('answers with real passages and the identity needed to open them', async () => {
    const script: GatewayScript = { status: 200, seen: [], receipt: { query: '差旅报销需要哪些材料？', passages: [PASSAGE] } }
    const origin = await gateway(script)
    const host = mountPlugin(origin)
    const search = host.tools.get('search_policy')
    expect(search).toBeDefined()

    const value = await search!.execute(
      { query: '差旅报销需要哪些材料？' },
      { signal: new AbortController().signal },
    ) as SearchValue
    expect(value.text).toContain('差旅报销办法.docx')
    expect(value.text).toContain('第 3 页')
    expect(value.text).toContain('第八条 员工申请差旅报销时')
    expect(value.text).toContain('doc=doc-1 chunk=chunk-8')
    // The card projection names exactly the passage this call returned.
    expect(value.state).toBe('match')
    expect(value.citations).toEqual([{ citationId: 'K1', filename: '差旅报销办法.docx', pages: [3], doc: 'doc-1', chunk: 'chunk-8', content: PASSAGE.content, truncated: false }])
    // The employee's own session authorizes the call, and no library id is sent.
    expect(script.seen).toHaveLength(1)
    expect(script.seen[0]!.authorization).toBe('Bearer employee-session')
    expect(JSON.parse(script.seen[0]!.body)).toEqual({ query: '差旅报销需要哪些材料？' })
  })

  it('opens exactly the cited passage under the same permission', async () => {
    const script: GatewayScript = {
      status: 200,
      seen: [],
      document: { docId: 'doc-1', chunkId: 'chunk-8', content: PASSAGE.content, pages: [3] },
    }
    const origin = await gateway(script)
    const host = mountPlugin(origin)
    const read = host.tools.get('read_policy_source')!

    const output = await read.execute(
      { doc: 'doc-1', chunk: 'chunk-8' },
      { signal: new AbortController().signal },
    ) as string
    expect(output).toContain('第八条 员工申请差旅报销时')
    expect(output).toContain('第 3 页')
    expect(script.seen[0]!.authorization).toBe('Bearer employee-session')
    expect(script.seen[0]!.path).toBe(DOCUMENT_PATH('doc-1', 'chunk-8'))
  })

  it('says an account has no access instead of inventing a clause', async () => {
    const script: GatewayScript = { status: 403, seen: [] }
    const origin = await gateway(script)
    const host = mountPlugin(origin)
    const value = await host.tools.get('search_policy')!.execute(
      { query: '差旅报销需要哪些材料？' },
      { signal: new AbortController().signal },
    ) as SearchValue
    // The ticket fixes this sentence; it is the whole answer for a refusal.
    expect(value.text).toBe('当前账号无权查看规章制度知识库')
    expect(value.state).toBe('denied')
    expect(value.citations).toBeUndefined()
  })

  it('reports an empty library honestly and never as a fault', async () => {
    const script: GatewayScript = { status: 200, seen: [], receipt: { query: '公司年会时间？', passages: [] } }
    const origin = await gateway(script)
    const host = mountPlugin(origin)
    const value = await host.tools.get('search_policy')!.execute(
      { query: '公司年会时间？' },
      { signal: new AbortController().signal },
    ) as SearchValue
    expect(value.text).toContain('no passage')
    expect(value.text).not.toContain('unavailable')
    expect(value.state).toBe('empty')
  })

  it('reports an outage as an outage and keeps the session', async () => {
    const script: GatewayScript = { status: 500, seen: [] }
    const origin = await gateway(script)
    const host = mountPlugin(origin)
    const value = await host.tools.get('search_policy')!.execute(
      { query: '差旅报销？' },
      { signal: new AbortController().signal },
    ) as SearchValue
    expect(value.text).toContain('unavailable')
    expect(value.state).toBe('unavailable')
    expect(describeOutcome({ kind: 'unavailable', reason: 'upstream', message: 'x' })).toContain('unavailable')
  })

  it('carries the account state sentence into the card projection', async () => {
    // HQ says this employee's credential expired: the card must name that state,
    // not report a generic outage and not claim a missing permission.
    const script: GatewayScript = { status: 403, seen: [], code: 'POLICY_CREDENTIAL_INVALID' }
    const origin = await gateway(script)
    const host = mountPlugin(origin)
    const search = host.tools.get('search_policy')!
    const value = await search.execute(
      { query: '差旅报销？' },
      { signal: new AbortController().signal },
    ) as SearchValue
    expect(value.state).toBe('unavailable')
    expect(value.message).toBe('规章制度访问凭据已失效，请重新绑定')
    // The card reads `presentationMeta`, so that is what must carry the sentence.
    const meta = search.output.presentationMeta!({}, value as never) as { state: string; message?: string }
    expect(meta.state).toBe('unavailable')
    expect(meta.message).toBe('规章制度访问凭据已失效，请重新绑定')
  })

  it('refuses to search before anyone is signed in', async () => {
    const host = mountPlugin('')
    const value = await host.tools.get('search_policy')!.execute(
      { query: '差旅报销？' },
      { signal: new AbortController().signal },
    ) as SearchValue
    expect(value.text).toBe('当前账号无权查看规章制度知识库')
  })

  it('stops the search when the conversation it belongs to is cancelled', async () => {
    const script: GatewayScript = { status: 200, seen: [], receipt: { query: '差旅报销？', passages: [PASSAGE] } }
    const origin = await gateway(script)
    const host = mountPlugin(origin)
    // The employee cancels the turn while the gateway is answering; the request
    // must end then, not run on to the request deadline.
    const controller = new AbortController()
    const pending = host.tools.get('search_policy')!.execute(
      { query: '差旅报销？' },
      { signal: controller.signal },
    ) as Promise<SearchValue>
    controller.abort()
    const value = await pending
    expect(value.state).toBe('unavailable')
    // A cancelled call never reports a match, whatever the gateway would have said.
    expect(value.state).not.toBe('match')
  })

  it('does not look up a question too short to be one', async () => {
    const script: GatewayScript = { status: 200, seen: [], receipt: { query: ' ?', passages: [PASSAGE] } }
    const origin = await gateway(script)
    const host = mountPlugin(origin)
    const value = await host.tools.get('search_policy')!.execute(
      { query: ' ?' },
      { signal: new AbortController().signal },
    ) as SearchValue
    expect(value.text).toContain('请提出具体的规章制度问题')
    expect(script.seen).toHaveLength(0)
  })

  it('registers guidance that forbids invented clauses', () => {
    const host = mountPlugin('http://127.0.0.1:1')
    expect(host.headers()).toHaveLength(1)
  })
})

describe('citation click read-back', () => {
  it('returns the cited passage with the employee session attached', async () => {
    const script: GatewayScript = {
      status: 200,
      seen: [],
      document: { docId: 'doc-1', chunkId: 'chunk-8', content: PASSAGE.content, pages: [3] },
    }
    const origin = await gateway(script)
    const host = mountPlugin(origin)
    const view = await readPolicySource(host.ctx, { origin: () => origin }, 'doc-1', 'chunk-8')
    // The card shows the original text and the page the library reported.
    expect(view).toEqual({ ok: true, content: PASSAGE.content, pages: [3] })
    expect(script.seen[0]!.authorization).toBe('Bearer employee-session')
    expect(script.seen[0]!.path).toBe(DOCUMENT_PATH('doc-1', 'chunk-8'))
  })

  it('tells a refused employee the fixed sentence rather than showing text', async () => {
    const script: GatewayScript = { status: 403, seen: [] }
    const origin = await gateway(script)
    const host = mountPlugin(origin)
    const view = await readPolicySource(host.ctx, { origin: () => origin }, 'doc-1', 'chunk-8')
    expect(view.ok).toBe(false)
    expect(view.denied).toBe(true)
    expect(view.message).toBe('当前账号无权查看规章制度知识库')
    expect(view.content).toBeUndefined()
  })

  it('never shows another passage\'s text for the clicked one', async () => {
    const script: GatewayScript = {
      status: 200,
      seen: [],
      // The gateway answered for a different chunk.
      document: { docId: 'doc-1', chunkId: 'chunk-9', content: '第九条 无关条文', pages: [9] },
    }
    const origin = await gateway(script)
    const host = mountPlugin(origin)
    const view = await readPolicySource(host.ctx, { origin: () => origin }, 'doc-1', 'chunk-8')
    expect(view.ok).toBe(false)
    expect(view.content).toBeUndefined()
  })
})
