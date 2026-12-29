/**
 * The policy citation card: what one `search_policy` call found, and the way to
 * open any of it. Every citation row carries the `doc`/`chunk` the Host
 * read-back needs; clicking one asks the Host for that passage under the same
 * employee permission and shows what it returned.
 *
 * The card never reconstructs a passage client-side: authorization lives in the
 * Host, and the renderer holds no credential.
 *
 * @module
 */
import { useCallback, useState, type MouseEvent } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'

/** One citation as the search projection recorded it. */
interface Citation {
  readonly citationId: string
  readonly filename: string
  readonly pages: readonly number[]
  readonly doc: string
  readonly chunk: string
  readonly content: string
  readonly truncated: boolean
}

/** What one `search_policy` call ended as. */
type SearchState = 'match' | 'empty' | 'denied' | 'signed-out' | 'unavailable'

/** The projection `search_policy` records, decoded defensively. */
interface SearchMeta {
  readonly state: SearchState
  readonly message?: string
  readonly citations?: readonly Citation[]
}

function decodeCitation(value: unknown): Citation | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const { citationId, filename, doc, chunk, content } = record
  if (typeof citationId !== 'string' || typeof filename !== 'string') return undefined
  if (typeof doc !== 'string' || typeof chunk !== 'string' || typeof content !== 'string') return undefined
  const pages = Array.isArray(record.pages) ? record.pages.filter((n): n is number => Number.isInteger(n)) : []
  return { citationId, filename, pages, doc, chunk, content, truncated: record.truncated === true }
}

/**
 * Decode the persisted projection.
 * @param block - the running or settled tool block.
 * @returns the projection, or undefined for another tool or an unusable one.
 */
export function searchMetaOf(block: ToolCallViewProps['block']): SearchMeta | undefined {
  // A preparation-stage call has no recorded result yet, so it carries no meta.
  if (!('meta' in block)) return undefined
  if (typeof block.meta !== 'object' || block.meta === null || Array.isArray(block.meta)) return undefined
  const meta = block.meta as Record<string, unknown>
  const state = meta.state
  if (state !== 'match' && state !== 'empty' && state !== 'denied' && state !== 'signed-out' && state !== 'unavailable') return undefined
  if (state !== 'match') return { state, ...(typeof meta.message === 'string' ? { message: meta.message } : {}) }
  if (!Array.isArray(meta.citations)) return undefined
  const citations = meta.citations.map(decodeCitation).filter((c): c is Citation => c !== undefined)
  return { state, citations }
}

/**
 * Key of one citation row. A search can return two documents that share a chunk
 * id, so the chunk alone does not identify a row: the pair does.
 * @param citation - citation as the projection recorded it.
 * @returns a key unique within one call.
 */
export function citationKey(citation: Citation): string {
  return `${citation.doc}::${citation.chunk}`
}

/** What one click produced, so the row can show it without losing the others. */
type Opened =
  | { readonly phase: 'loading' }
  | { readonly phase: 'shown'; readonly content: string; readonly pages: readonly number[] }
  | { readonly phase: 'refused'; readonly message: string }

interface PolicySourceRemote {
  read(docId: string, chunkId: string): Promise<RemoteResult<{
    readonly ok: boolean
    readonly content?: string
    readonly pages?: readonly number[]
    readonly message?: string
  }>>
}

/** Props the conversation slot hands this card; exported for its test. */
export type PolicyCitationRowProps = ToolCallViewProps & {
  /** Host read-back for a clicked citation; absent when the composition has no such service. */
  readonly policySource?: PolicySourceRemote
}

/**
 * Render the citations of one policy search, each openable.
 * @param props - the tool block, locale seat, and the Host read-back service.
 * @returns the citation card, or nothing when this call recorded no projection.
 */
export function PolicyCitationRow({ toolName, block, policySource }: PolicyCitationRowProps) {
  const meta = toolName === 'search_policy' ? searchMetaOf(block) : undefined
  const [opened, setOpened] = useState<Record<string, Opened>>({})
  const citations = meta?.citations
  const showSource = useCallback(async (event: MouseEvent<HTMLButtonElement>) => {
    const citation = citations?.[Number(event.currentTarget.dataset.citation)]
    if (!policySource || !citation) return
    const key = citationKey(citation)
    setOpened(current => ({ ...current, [key]: { phase: 'loading' } }))
    try {
      const result = await policySource.read(citation.doc, citation.chunk)
      if (!result.ok) {
        setOpened(current => ({ ...current, [key]: { phase: 'refused', message: '无法打开出处，请重试。' } }))
        return
      }
      const { ok, content, pages, message } = result.value
      // A refusal keeps the ticket's sentence; never substitute the searched text.
      setOpened(current => ({
        ...current,
        [key]: ok && content !== undefined
          ? { phase: 'shown', content, pages: pages ?? [] }
          : { phase: 'refused', message: message ?? '无法打开出处，请重试。' },
      }))
    } catch {
      setOpened(current => ({ ...current, [key]: { phase: 'refused', message: '无法打开出处，请重试。' } }))
    }
  }, [citations, policySource])
  if (!meta) return null
  if (meta.state !== 'match') {
    // The call's own message distinguishes an empty library, a refusal, a dead
    // session and an outage; the fallbacks only cover a projection without one.
    const fallback = meta.state === 'denied'
      ? '当前账号无权查看规章制度知识库'
      : meta.state === 'unavailable' ? '规章制度知识库暂时不可用，请稍后重试。'
        : meta.state === 'signed-out' ? '山桥登录状态已过期，请重新登录。' : '未找到相关制度条文。'
    return <div className="policy-citation-empty">{meta.message ?? fallback}</div>
  }
  return (
    <div className="policy-citations">
      {citations?.map((citation, index) => {
        const state = opened[citationKey(citation)]
        const pages = citation.pages.length === 0 ? '页码未提供' : `第 ${citation.pages.join('、')} 页`
        // The chip is the affordance; it only becomes a control when a service exists.
        return (
          <div key={`${citation.doc}-${citation.chunk}`} className="policy-citation">
            <Button
              variant="outline"
              disabled={policySource === undefined || state?.phase === 'loading'}
              data-citation={index}
              onClick={showSource}
            >
              {citation.citationId === '' ? citation.filename : `[${citation.citationId}] ${citation.filename}`}
              {' · '}
              {pages}
            </Button>
            {state?.phase === 'refused' && <p className="policy-citation-feedback">{state.message}</p>}
            {state?.phase === 'shown' && (
              <p className="policy-citation-content">
                {state.pages.length === 0 ? '页码未提供' : `第 ${state.pages.join('、')} 页`}
                {' · '}
                {state.content}
              </p>
            )}
          </div>
        )
      })}
    </div>
  )
}
