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
import { localHits, LocalCitationRow } from '../src/client/tool/toolviews/local-citation-row.tsx'

afterEach(cleanup)

const t = makeTranslate(commonZh, commonZh)
const SID = 's1' as SessionId

const HITS = [
  {
    filePath: 'D:\\项目资料\\项目约定.docx',
    chunkIndex: 0,
    text: '项目周报应在每周五 17:00 前提交。',
    fileTitle: '三、项目沟通与周报',
    score: 0.21,
    sourceContext: { headingPaths: [['三、项目沟通与周报']] },
  },
  {
    filePath: 'D:\\项目资料\\差旅报销办法.pdf',
    chunkIndex: 0,
    text: '第八条 员工申请差旅报销时，应提交经审批的出差审批单。',
    fileTitle: '差旅报销办法（测试样本）',
    score: 0.27,
    sourceContext: { pages: [3], headingPaths: [['差旅报销办法（测试样本）']] },
  },
]

function settled(name = 'mcp__local-knowledge__query_documents', body: unknown = HITS): ToolResultNode {
  const argsRaw = '{"query":"项目周报每周哪天提交？"}'
  return {
    kind: 'tool-result', seq: 10, time: 2_000, callId: 'c1', name, args: PartialArguments.fromText(argsRaw),
    call: { name, argsRaw }, callTime: 1_000,
    content: [{ type: 'text', text: JSON.stringify(body) }], isError: false, subCalls: [],
  }
}

const props = (block: ToolResultNode, openFile = vi.fn()) => ({
  toolName: block.name, block: block as never, sessionId: SID, openFile, t,
}) as never

describe('local document citations', () => {
  it('lists every hit with its file name and the page it reported', () => {
    render(<LocalCitationRow {...props(settled())} />)
    expect(screen.getByText('项目约定.docx')).toBeTruthy()
    expect(screen.getByText('差旅报销办法.pdf')).toBeTruthy()
    expect(screen.getByText('第 3 页')).toBeTruthy()
    expect(screen.getByText(/项目周报应在每周五/)).toBeTruthy()
  })

  it('opens exactly the clicked hit at its own file and page', () => {
    const openFile = vi.fn()
    render(<LocalCitationRow {...props(settled(), openFile)} />)
    fireEvent.click(screen.getByText('差旅报销办法.pdf'))
    expect(openFile).toHaveBeenCalledWith('D:\\项目资料\\差旅报销办法.pdf', { line: 3 })
    fireEvent.click(screen.getByText('项目约定.docx'))
    expect(openFile).toHaveBeenLastCalledWith('D:\\项目资料\\项目约定.docx', undefined)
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
})
