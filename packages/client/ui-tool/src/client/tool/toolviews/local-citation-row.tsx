/**
 * The personal-knowledge citation card: what one local-document search found,
 * each row openable at its own file and page.
 *
 * The third-party server (`mcp-local-rag`) owns parsing, indexing and ranking;
 * this view only turns each returned hit into the existing local file link, so
 * clicking a citation opens the original the employee selected — no copy of the
 * document, and no second index.
 *
 * @module
 */
import { useMemo } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ToolCallViewProps } from '../../contract/slots.ts'
import { resultText } from '../models/tool-call-model.ts'
import { ToolDetails } from '../components/ToolDetails.tsx'
import type { ToolDetailsModel } from '../components/ToolDetails.tsx'
import { CONVERSATION_NS as NS } from '../../locale.ts'

/** One hit as `query_documents` returned it. */
interface LocalHit {
  readonly filePath: string
  readonly text: string
  /** Physical page range the server reported, when it reported one. */
  readonly page?: number
  readonly heading?: string
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Decode one returned hit.
 * @param value - candidate entry of the server's result array.
 * @returns the hit, or undefined when it names no readable file.
 */
function decodeHit(value: unknown): LocalHit | undefined {
  const hit = record(value)
  if (hit === undefined) return undefined
  const filePath = typeof hit.filePath === 'string' ? hit.filePath : undefined
  const text = typeof hit.text === 'string' ? hit.text : undefined
  if (filePath === undefined || filePath === '' || text === undefined || text.trim() === '') return undefined
  const context = record(hit.sourceContext)
  // The server reports physical pages for PDFs; a heading path is what it has otherwise.
  const pages = Array.isArray(context?.pages) ? context.pages.filter((n): n is number => Number.isInteger(n)) : []
  const headings = Array.isArray(context?.headingPaths) ? context.headingPaths : []
  const heading = headings
    .map(path => (Array.isArray(path) ? path.filter((s): s is string => typeof s === 'string').join(' › ') : undefined))
    .filter((s): s is string => s !== undefined && s !== '')
    .at(-1)
  return {
    filePath,
    text: text.trim(),
    ...(pages.length === 0 ? {} : { page: pages[0] }),
    ...(heading === undefined ? {} : { heading }),
  }
}

/**
 * Decode a settled `mcp__<server>__query_documents` result.
 * @param node - the settled result node.
 * @returns the hits, or undefined for another tool or an unreadable result.
 */
export function localHits(node: ToolCallViewProps['block']): readonly LocalHit[] | undefined {
  if (!('kind' in node) || node.kind !== 'tool-result') return undefined
  if (node.isError) return undefined
  const text = resultText(node)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed)) return undefined
  const hits = parsed.map(decodeHit).filter((hit): hit is LocalHit => hit !== undefined)
  return hits.length === 0 ? undefined : hits
}

type LocalCitationRowProps = ToolCallViewProps & PropsLocale<'conversation'>

/**
 * Render the employee's own document hits, each openable at its file and page.
 * @param props - the tool block and the locale seat.
 * @returns the citation rows, or nothing when this call found no readable hit.
 */
export function LocalCitationRow({ toolName, block, openFile, t }: LocalCitationRowProps) {
  const hits = useMemo(
    () => (/^mcp__[A-Za-z0-9_-]{1,32}__query_documents$/u.test(toolName) ? localHits(block) : undefined),
    [toolName, block],
  )
  if (hits === undefined || hits.length === 0) return null
  const model: ToolDetailsModel = {
    items: hits.map(hit => ({
      title: hit.filePath.split(/[\\/]/u).filter(Boolean).at(-1) ?? hit.filePath,
      // The existing local-file link: opening it shows the original in the sidebar.
      location: { path: hit.filePath, ...(hit.page === undefined ? {} : { line: hit.page }) },
      fields: [
        ...(hit.page === undefined ? [] : [{ label: '', value: `第 ${hit.page} 页` }]),
        ...(hit.heading === undefined ? [] : [{ label: '', value: hit.heading }]),
      ],
      lines: [hit.text],
    })),
  }
  return <ToolDetails model={model} t={t} onOpenFile={openFile} />
}

/** Registers the local-document citation view for every mounted server's search tool. */
export const localCitationToolview = {
  name: 'local-citation-toolview',
  inject: ['slots'],
  apply(ctx: Context): void {
    ctx.slots.inject('tool.call.toolview', function* () {
      // One registration per namespace cannot be enumerated here, so the view
      // claims the wildcard the slot keying supports for MCP namespaces.
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'mcp__local-knowledge__query_documents', locale: NS }, LocalCitationRow)
    })
  },
}
