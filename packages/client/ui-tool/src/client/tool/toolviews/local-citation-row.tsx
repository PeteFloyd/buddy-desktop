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
import { ToolDetails } from '../components/ToolDetails.tsx'
import type { ToolDetailsModel } from '../components/ToolDetails.tsx'
import { CONVERSATION_NS as NS } from '../../locale.ts'

/** One hit as `query_documents` returned it, decoded to what the card shows. */
interface LocalHit {
  readonly filePath: string
  /** Path the row opens: a derived workbook maps back to its original `.xlsx`. */
  readonly openPath: string
  /** Display name, also restored for a derived workbook. */
  readonly title: string
  readonly text: string
  /** One-based inclusive lines in the original text file, when the server reported them. */
  readonly line?: number
  /** One-based physical PDF pages, when the server reported them (one or two). */
  readonly pages?: readonly [number] | readonly [number, number]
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
  // The server's own contract: `startPage`/`endPage` for physical PDF pages and
  // `startLine`/`endLine` for original text lines. Never a `pages[]` array, and a
  // PDF page is not a text line — so each is carried separately.
  const page = typeof context?.startPage === 'number' ? context.startPage : undefined
  const endPage = typeof context?.endPage === 'number' ? context.endPage : undefined
  const line = typeof context?.startLine === 'number' ? context.startLine : undefined
  const headings = Array.isArray(context?.headingPaths) ? context.headingPaths : []
  const heading = headings
    .map(path => (Array.isArray(path) ? path.filter((s): s is string => typeof s === 'string').join(' › ') : undefined))
    .filter((s): s is string => s !== undefined && s !== '')
    .at(-1)
  const target = citationTarget(filePath)
  return {
    filePath,
    openPath: target.path,
    title: target.title,
    text: text.trim(),
    ...(page === undefined
      ? {}
      : { pages: endPage === undefined || endPage === page ? [page] as const : [page, endPage] as const }),
    ...(line === undefined ? {} : { line }),
    ...(heading === undefined ? {} : { heading }),
  }
}

/**
 * Map one hit path to the file the employee should open.
 *
 * A `.xlsx` is indexed through its derived Markdown
 * (`<library>/.extracted/<docId>__<original>.md`), so a hit on the derivation
 * opens the original workbook, which the document preview renders as a table.
 * Any other path opens itself.
 * @param filePath - path exactly as the index reported it.
 * @returns the openable path and its display name.
 */
export function citationTarget(filePath: string): { path: string; title: string } {
  const segments = filePath.split(/[\\/]/u)
  const derived = segments.lastIndexOf('.extracted')
  if (derived > 0) {
    const name = segments[derived + 1] ?? ''
    const marker = name.indexOf('__')
    if (marker >= 0) {
      // `<docId>__<original>.md` — drop the derivation's own extension.
      const original = name.slice(marker + 2).replace(/\.md$/u, '')
      if (original !== '') {
        return {
          path: [...segments.slice(0, derived), original].join('/'),
          title: original,
        }
      }
    }
  }
  return { path: filePath, title: segments.filter(Boolean).at(-1) ?? filePath }
}

/**
 * Decode a settled `mcp__<server>__query_documents` result.
 * @param node - the settled result node.
 * @returns the hits, or undefined for another tool or an unreadable result.
 */
export function localHits(node: ToolCallViewProps['block']): readonly LocalHit[] | undefined {
  if (!('kind' in node) || node.kind !== 'tool-result') return undefined
  if (node.isError) return undefined
  // Each text block is parsed on its own: the pinned server appends a
  // configuration warning or an image description after the hit array, and
  // concatenating them would hide every citation.
  for (const block of node.content) {
    if (block.type !== 'text') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(block.text)
    } catch {
      continue
    }
    if (!Array.isArray(parsed)) continue
    const hits = parsed.map(decodeHit).filter((hit): hit is LocalHit => hit !== undefined)
    if (hits.length > 0) return hits
  }
  return undefined
}

/** One page, or an inclusive range, as the card names it. */
function pageLabel(pages: readonly [number] | readonly [number, number]): string {
  return pages.length === 1 ? `第 ${pages[0]} 页` : `第 ${pages[0]}–${pages[1]} 页`
}

/** Props the conversation slot hands this card; exported for its test. */
export type LocalCitationRowProps = ToolCallViewProps & PropsLocale<'conversation'>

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
      title: hit.title,
      // The existing local-file link opens the original. Only a text line is a
      // line here; a PDF page is shown as copy, never as line navigation.
      location: { path: hit.openPath, ...(hit.line === undefined ? {} : { line: hit.line }) },
      fields: [
        ...(hit.pages === undefined ? [] : [{ label: '', value: pageLabel(hit.pages) }]),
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
