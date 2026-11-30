// @vitest-environment jsdom
/**
 * The policy citation card: what an employee sees for a search, and what a click
 * actually asks the Host for. The read-back is a real injected service here, so
 * a citation that opens the wrong passage, or opens one it may not, fails.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ToolResultNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { PolicyCitationRow, searchMetaOf } from '../src/client/tool/toolviews/policy-citation-row.tsx'

afterEach(cleanup)

const SID = 's1' as SessionId

const CITATION = {
  citationId: 'K1',
  filename: '差旅报销办法.docx',
  pages: [3],
  doc: 'doc-1',
  chunk: 'chunk-8',
  content: '第八条 员工申请差旅报销时，应提交经审批的出差审批单。',
  truncated: false,
}

/** One settled `search_policy` call as the transcript records it. */
function settled(meta: unknown, name = 'search_policy'): ToolResultNode {
  const argsRaw = '{"query":"差旅报销需要哪些材料？"}'
  return {
    kind: 'tool-result', seq: 10, time: 2_000, callId: 'c1',
    name, args: PartialArguments.fromText(argsRaw), call: { name, argsRaw },
    callTime: 1_000,
    content: [{ type: 'text', text: 'matched' }], isError: false,
    meta, subCalls: [],
  }
}

/** A Host read-back stand-in that records what was asked. */
function remote(answer: (doc: string, chunk: string) => { ok: boolean; content?: string; pages?: number[]; message?: string }) {
  const calls: Array<{ doc: string; chunk: string }> = []
  return {
    calls,
    service: {
      read: async (doc: string, chunk: string) => {
        calls.push({ doc, chunk })
        return { ok: true, value: answer(doc, chunk) }
      },
    },
  }
}

const props = (block: ToolResultNode, source?: never) => ({
  toolName: 'search_policy', block: block as never, sessionId: SID, policySource: source,
}) as never

describe('policy citation card', () => {
  it('lists each match with its file name and pages', () => {
    render(<PolicyCitationRow {...props(settled({ state: 'match', citations: [CITATION] }))} />)
    const button = screen.getByRole('button')
    expect(button.textContent).toContain('差旅报销办法.docx')
    expect(button.textContent).toContain('第 3 页')
  })

  it('opens exactly the cited passage on click and shows what the library returned', async () => {
    const remoteCalls = remote(() => ({ ok: true, content: CITATION.content, pages: [3] }))
    render(<PolicyCitationRow {...props(settled({ state: 'match', citations: [CITATION] }), remoteCalls.service as never)} />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => { expect(screen.getByText(/第八条 员工申请差旅报销时/)).toBeTruthy() })
    // The click carried the citation's own identity, not a neighbour's.
    expect(remoteCalls.calls).toEqual([{ doc: 'doc-1', chunk: 'chunk-8' }])
  })

  it('keeps the ticket sentence for an account without access', async () => {
    render(<PolicyCitationRow {...props(settled({ state: 'denied', message: '当前账号无权查看规章制度知识库' }))} />)
    expect(screen.getByText('当前账号无权查看规章制度知识库')).toBeTruthy()
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })

  it('shows a refusal from the read-back rather than the searched text', async () => {
    const remoteCalls = remote(() => ({ ok: false, message: '当前账号无权查看规章制度知识库' }))
    render(<PolicyCitationRow {...props(settled({ state: 'match', citations: [CITATION] }), remoteCalls.service as never)} />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => { expect(screen.getByText('当前账号无权查看规章制度知识库')).toBeTruthy() })
    expect(screen.queryByText(/第八条/)).toBeNull()
  })

  it('lets the employee retry after a transport failure', async () => {
    let attempts = 0
    const flaky = {
      read: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('offline')
        return { ok: true, value: { ok: true, content: CITATION.content, pages: [3] } }
      },
    }
    render(<PolicyCitationRow {...props(settled({ state: 'match', citations: [CITATION] }), flaky as never)} />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => { expect(screen.getByText('无法打开出处，请重试。')).toBeTruthy() })
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => { expect(screen.getByText(/第八条/)).toBeTruthy() })
    expect(attempts).toBe(2)
  })

  it('renders nothing for another tool that happens to carry the same projection', () => {
    // The projection is the tool's own; a different tool's row must not claim it.
    render(<PolicyCitationRow {...({ ...props(settled({ state: 'match', citations: [CITATION] })), toolName: 'read_policy_source' })} />)
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })

  it('decodes the recorded projection', () => {
    expect(searchMetaOf(settled({ state: 'match', citations: [CITATION] }) as never))
      .toEqual({ state: 'match', citations: [CITATION] })
  })
})
