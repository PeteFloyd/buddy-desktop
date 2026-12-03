// @vitest-environment jsdom
/**
 * The personal-knowledge citation card. Its one job: each hit the third-party
 * server returned opens exactly that file, at the page it reported.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ToolResultNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { citationTarget, localHits, LocalCitationRow, type LocalCitationRowProps } from '../src/client/tool/toolviews/local-citation-row.tsx'

afterEach(cleanup)

const t = makeTranslate(commonZh, commonZh)
const SID = 's1' as SessionId

/**
 * Verbatim hits from the real server (mcp-local-rag@0.23.3, Linux run
 * 2026-11-30): a DOCX hit carries only heading paths, a PDF hit carries
 * `startPage`/`endPage`. A hand-written `pages[]` fixture would hide a decoder
 * that reads the wrong fields.
 */
const HITS = [
  {
    filePath: '/tmp/mlr-docs/项目约定.docx',
    chunkIndex: 0,
    text: '三、项目沟通与周报 项目成员应在周报中记录本周完成事项、下周计划和需要协调的问题。',
    fileTitle: '三、项目沟通与周报',
    score: 0.27958303689956665,
    sourceContext: { headingPaths: [['三、项目沟通与周报'], ['四、差旅报销']] },
  },
  {
    filePath: '/tmp/mlr-docs/差旅报销办法.pdf',
    chunkIndex: 0,
    text: '员工申请差旅报销时，应提交经审批的出差审批单、填写完整的差旅费报销单， 以及与实际行 程相符的交通、住宿等票据。',
    fileTitle: '差旅报销办法（测试样本）',
    score: 0.2787430211901665,
    sourceContext: { headingPaths: [['差旅报销办法（测试样本）']], startPage: 1, endPage: 1 },
  },
]

/**
 * A settled result whose hit array is followed by an extra block, as the pinned
 * server appends a configuration warning or an image description.
 */
function settledWith(blocks: Array<{ type: 'text'; text: string }>): ToolResultNode {
  const argsRaw = '{"query":"项目周报每周哪天提交？"}'
  return {
    kind: 'tool-result', seq: 10, time: 2_000, callId: 'c1', name: 'mcp__local-knowledge__query_documents',
    args: PartialArguments.fromText(argsRaw), call: { name: 'mcp__local-knowledge__query_documents', argsRaw },
    callTime: 1_000, content: blocks as never, isError: false, subCalls: [],
  }
}

function settled(name = 'mcp__local-knowledge__query_documents', body: unknown = HITS): ToolResultNode {
  const argsRaw = '{"query":"项目周报每周哪天提交？"}'
  return {
    kind: 'tool-result', seq: 10, time: 2_000, callId: 'c1', name, args: PartialArguments.fromText(argsRaw),
    call: { name, argsRaw }, callTime: 1_000,
    content: [{ type: 'text', text: JSON.stringify(body) }], isError: false, subCalls: [],
  }
}

const props = (block: ToolResultNode, openFile = vi.fn()) => ({
  toolName: block.name, block, sessionId: SID, openFile, t,
}) as LocalCitationRowProps

describe('local document citations', () => {
  it('lists every hit with its file name and the page the server reported', () => {
    render(<LocalCitationRow {...props(settled())} />)
    expect(screen.getByText('项目约定.docx')).toBeTruthy()
    expect(screen.getByText('差旅报销办法.pdf')).toBeTruthy()
    // The PDF's physical page, from `startPage` — not from a `pages[]` array.
    expect(screen.getByText('第 1 页')).toBeTruthy()
    expect(screen.getByText(/项目成员应在周报中记录/)).toBeTruthy()
  })

  it('opens exactly the clicked hit at its own file, and never treats a PDF page as a line', () => {
    const openFile = vi.fn()
    render(<LocalCitationRow {...props(settled(), openFile)} />)
    // A PDF page is not a text line: the link carries no `line` for either hit.
    fireEvent.click(screen.getByText('差旅报销办法.pdf'))
    expect(openFile).toHaveBeenCalledWith('/tmp/mlr-docs/差旅报销办法.pdf', undefined)
    fireEvent.click(screen.getByText('项目约定.docx'))
    expect(openFile).toHaveBeenLastCalledWith('/tmp/mlr-docs/项目约定.docx', undefined)
  })

  it('uses a reported text line as the link target', () => {
    const openFile = vi.fn()
    const withLine = [{ ...HITS[0], sourceContext: { headingPaths: [['三、项目沟通与周报']], startLine: 12, endLine: 14 } }]
    render(<LocalCitationRow {...props(settled('mcp__local-knowledge__query_documents', withLine), openFile)} />)
    fireEvent.click(screen.getByText('项目约定.docx'))
    expect(openFile).toHaveBeenCalledWith('/tmp/mlr-docs/项目约定.docx', { line: 12 })
  })

  it('opens the original workbook, not the derived Markdown, for an .xlsx hit', () => {
    const openFile = vi.fn()
    const xlsx = [{
      filePath: '/home/u/home/data/knowledge-local/libraries/3f2a/library-1/.extracted/9c1e__工艺参数.xlsx.md',
      chunkIndex: 0,
      text: '# 参数表\n牌号\t电流\t电压',
    }]
    render(<LocalCitationRow {...props(settled('mcp__local-knowledge__query_documents', xlsx), openFile)} />)
    expect(screen.getByText('工艺参数.xlsx')).toBeTruthy()
    fireEvent.click(screen.getByText('工艺参数.xlsx'))
    expect(openFile).toHaveBeenCalledWith(
      '/home/u/home/data/knowledge-local/libraries/3f2a/library-1/工艺参数.xlsx',
      undefined,
    )
  })

  it('maps only real derived paths, leaving every other hit alone', () => {
    expect(citationTarget('/a/b/.extracted/9c1e__工艺参数.xlsx.md')).toEqual({
      path: '/a/b/工艺参数.xlsx',
      title: '工艺参数.xlsx',
    })
    expect(citationTarget('/a/b/报告.pdf')).toEqual({ path: '/a/b/报告.pdf', title: '报告.pdf' })
    // `.extracted` as the first segment names no library: keep the path.
    expect(citationTarget('.extracted/x.md')).toEqual({ path: '.extracted/x.md', title: 'x.md' })
  })

  it('decodes only readable hits', () => {
    expect(localHits(settled() as never)).toHaveLength(2)
    // A hit with no readable file is dropped rather than shown as an openable row.
    expect(localHits(settled('mcp__local-knowledge__query_documents', [{ filePath: '', text: 'x' }]) as never))
      .toBeUndefined()
  })

  it('renders nothing for another tool that happens to return the same shape', () => {
    render(<LocalCitationRow {...({ ...props(settled('read_policy_source')), toolName: 'read_policy_source' })} />)
    expect(screen.queryByText('项目约定.docx')).toBeNull()
  })

  it('renders nothing for a failed search', () => {
    const node = { ...settled(), isError: true } as ToolResultNode
    render(<LocalCitationRow {...props(node)} />)
    expect(screen.queryByText('项目约定.docx')).toBeNull()
  })

  it('still opens files when the server appends a warning block after the hits', () => {
    // 0.23.3 can return the hit array followed by a configuration warning; the
    // citations must not disappear because the concatenated text is not JSON.
    const node = settledWith([
      { type: 'text', text: JSON.stringify(HITS) },
      { type: 'text', text: 'Configuration warning: MODEL_NAME uses the bundled default.' },
    ])
    expect(localHits(node as never)).toHaveLength(2)
  })
})
