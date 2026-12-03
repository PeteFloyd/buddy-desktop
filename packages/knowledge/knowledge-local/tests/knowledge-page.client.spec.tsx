// @vitest-environment jsdom
/**
 * The Personal Knowledge Base page: libraries, real file upload, filters,
 * details and deletion, plus a stale account's reload.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { inject } from '../src/client/index.ts'
import type {} from '../src/client/index.ts'
import { KnowledgePage } from '../src/client/KnowledgePage.tsx'
import { en, zh } from '../src/client/locales.ts'
import type {
  KnowledgeDocumentRecord, KnowledgeLibraryRecord, KnowledgeWorkspaceSnapshot,
} from '../src/types.ts'
import type { AccountKeySource } from '../src/client/account-source.ts'

/** A source a test can move to simulate sign-out or an account switch. */
function fakeAccounts(initial = 'employee-a#1'): AccountKeySource & { switchTo(key: string): void } {
  let key = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => ({ key }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start: () => () => {},
    switchTo(next: string) {
      key = next
      for (const listener of listeners) listener()
    },
  }
}

afterEach(() => { cleanup() })

const t = makeTranslate(zh, en) as never

function library(overrides: Partial<KnowledgeLibraryRecord> & Pick<KnowledgeLibraryRecord, 'id' | 'name'>): KnowledgeLibraryRecord {
  const now = '2026-12-03T00:00:00.000Z'
  return { description: '', icon: 'knowledge', createdAt: now, updatedAt: now, documentCount: 0, ...overrides }
}

function document(overrides: Partial<KnowledgeDocumentRecord> & Pick<KnowledgeDocumentRecord, 'id' | 'libraryId' | 'name'>): KnowledgeDocumentRecord {
  const now = '2026-12-03T00:00:00.000Z'
  return {
    fileName: `${overrides.name}.pdf`, filePath: `/tmp/${overrides.name}.pdf`, type: 'PDF',
    sizeBytes: 2048, description: '', tags: [], indexStatus: 'ready', createdAt: now, updatedAt: now,
    ...overrides,
  }
}

const SNAPSHOT: KnowledgeWorkspaceSnapshot = {
  signedIn: true,
  runtimePrepared: true,
  libraries: [
    library({ id: 'l1', name: '技术工艺库', documentCount: 2 }),
    library({ id: 'l2', name: '党建资料' }),
  ],
  documents: [
    document({ id: 'd1', libraryId: 'l1', name: '工艺参数' }),
    document({ id: 'd2', libraryId: 'l1', name: '焊接手册' }),
    document({ id: 'd3', libraryId: 'l2', name: '党章学习', type: 'DOCX', fileName: '党章学习.docx' }),
  ],
}

function mount(snapshot: KnowledgeWorkspaceSnapshot = SNAPSHOT, addResult: 'ok' | 'stale' = 'ok') {
  const accounts = fakeAccounts()
  const createLibrary = vi.fn(async (name: string) => ({
    ok: true as const,
    value: { ok: true as const, library: library({ id: 'new', name }) },
  }))
  const addUpload = vi.fn(async (libraryId: string, fileName: string) => {
    if (addResult === 'stale') return { ok: true as const, value: { ok: false as const, code: 'STALE_ACCOUNT' as const, message: '' } }
    return {
      ok: true as const,
      value: { ok: true as const, document: document({ id: 'new', libraryId, name: fileName.replace(/\.[^.]+$/u, '') }) },
    }
  })
  const deleteDocument = vi.fn(async () => ({ ok: true as const, value: { ok: true as const } }))
  const deleteLibrary = vi.fn(async () => ({ ok: true as const, value: { ok: true as const } }))
  render(
    <KnowledgePage
      t={t}
      accounts={accounts}
      load={async () => ({ ok: true as const, value: snapshot })}
      createLibrary={createLibrary}
      deleteLibrary={deleteLibrary}
      addUpload={addUpload}
      deleteDocument={deleteDocument}
    />,
  )
  return { createLibrary, addUpload, deleteDocument, deleteLibrary, accounts }
}

describe('Personal Knowledge Base page', () => {
  it('injects the remoteAccess service its apply() calls', () => {
    expect(inject).toContain('remoteAccess')
    expect(inject).toContain('remote.buddyAccount')
  })

  it('shows the summary, libraries, and documents', async () => {
    mount()
    await screen.findByText('2 个知识库 · 3 份资料')
    expect(screen.getByRole('button', { name: '全部资料' })).toBeTruthy()
    // Each library is a card stating its name, description, count and update.
    expect(screen.getAllByRole('button', { name: /技术工艺库/u })[0]).toBeTruthy()
    expect(screen.getByText('2 份资料 · 更新于 2026-12-03')).toBeTruthy()
    expect(screen.getByText('工艺参数')).toBeTruthy()
    expect(screen.getByText('党章学习')).toBeTruthy()
  })

  it('filters by library, type and search', async () => {
    mount()
    await screen.findByText('工艺参数')
    fireEvent.click(screen.getAllByRole('button', { name: /技术工艺库/u })[0]!)
    expect(screen.queryByText('党章学习')).toBeNull()
    expect(screen.getByText('焊接手册')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '全部资料' }))
    fireEvent.click(screen.getByRole('button', { name: 'DOCX' }))
    expect(screen.getByText('党章学习')).toBeTruthy()
    expect(screen.queryByText('工艺参数')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '全部类型' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '焊接' } })
    expect(screen.getByText('焊接手册')).toBeTruthy()
    expect(screen.queryByText('党章学习')).toBeNull()
  })

  it('creates a library from the dialog', async () => {
    const { createLibrary } = mount()
    await screen.findByText('工艺参数')
    fireEvent.click(screen.getAllByRole('button', { name: '新建知识库' })[0]!)
    const dialog = await screen.findByRole('dialog', { name: '新建知识库' })
    fireEvent.change(dialog.querySelector('input')!, { target: { value: '新库' } })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))
    await waitFor(() => { expect(createLibrary).toHaveBeenCalledWith('新库', '') })
  })

  it('uploads a chosen local file as base64 into the selected library', async () => {
    const { addUpload } = mount()
    await screen.findByText('工艺参数')
    fireEvent.click(screen.getAllByRole('button', { name: /技术工艺库/u })[0]!)
    fireEvent.click(screen.getByRole('button', { name: '添加资料' }))
    const dialog = await screen.findByRole('dialog', { name: '添加本机资料' })
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['hello'], '说明.txt', { type: 'text/plain' })
    fireEvent.change(input, { target: { files: [file] } })
    fireEvent.click(screen.getByRole('button', { name: '添加到知识库' }))
    await waitFor(() => { expect(addUpload).toHaveBeenCalledWith('l1', '说明.txt', expect.any(String), '') })
    const base64 = (addUpload.mock.calls[0] as unknown[])[2] as string
    expect(Buffer.from(base64, 'base64').toString('utf8')).toBe('hello')
  })

  it('shows document details and deletes with confirmation', async () => {
    const { deleteDocument } = mount()
    await screen.findByText('工艺参数')
    fireEvent.click(screen.getByRole('button', { name: /工艺参数/u }))
    expect(screen.getByRole('dialog', { name: '资料详情' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    fireEvent.click(screen.getAllByRole('button', { name: '删除资料' })[0]!)
    expect(screen.getByRole('dialog', { name: '删除资料' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    await waitFor(() => { expect(deleteDocument).toHaveBeenCalledWith('d1') })
  })

  it('deletes a library only after the confirmation', async () => {
    const { deleteLibrary } = mount()
    await screen.findByText('工艺参数')
    fireEvent.click(screen.getAllByRole('button', { name: /技术工艺库/u })[0]!)
    fireEvent.click(screen.getByRole('button', { name: '删除知识库' }))
    expect(screen.getByRole('dialog', { name: '删除知识库' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    await waitFor(() => { expect(deleteLibrary).toHaveBeenCalledWith('l1') })
  })

  it('explains an unsigned-in page', async () => {
    mount({ ...SNAPSHOT, signedIn: false })
    await screen.findByText('登录后可管理自己账号的个人知识库。')
    expect(screen.queryByText('工艺参数')).toBeTruthy()
  })
})

describe('review fixes (#F10 #F15)', () => {
  it('drops the previous account’s rows and filters when the account changes', async () => {
    const accounts = fakeAccounts('employee-a#1')
    const empty = { signedIn: true, runtimePrepared: true, libraries: [], documents: [] }
    render(
      <KnowledgePage
        t={t}
        accounts={accounts}
        load={async () => ({
          ok: true as const,
          // Each account answers with its own libraries.
          value: accounts.getSnapshot().key.startsWith('employee-a') ? SNAPSHOT : empty,
        })}
        createLibrary={vi.fn() as never}
        deleteLibrary={vi.fn() as never}
        addUpload={vi.fn() as never}
        deleteDocument={vi.fn() as never}
      />,
    )
    await screen.findByText('工艺参数')
    fireEvent.click(screen.getAllByRole('button', { name: /技术工艺库/u })[0]!)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '焊接' } })
    accounts.switchTo('employee-b#1')
    // B's answer is empty, and A's selection and query are gone.
    await waitFor(() => {
      expect(screen.queryByText('工艺参数')).toBeNull()
      expect(screen.queryByText('焊接手册')).toBeNull()
    })
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('')
  })

  it('never uploads the previous account’s file to the new account', async () => {
    const accounts = fakeAccounts('employee-a#1')
    const bSnapshot: KnowledgeWorkspaceSnapshot = {
      signedIn: true, runtimePrepared: true,
      libraries: [library({ id: 'b-library', name: 'B库' })],
      documents: [],
    }
    const addUpload = vi.fn()
    render(
      <KnowledgePage
        t={t}
        accounts={accounts}
        load={async () => ({
          ok: true as const,
          value: accounts.getSnapshot().key.startsWith('employee-a') ? SNAPSHOT : bSnapshot,
        })}
        createLibrary={vi.fn() as never}
        deleteLibrary={vi.fn() as never}
        addUpload={addUpload as never}
        deleteDocument={vi.fn() as never}
      />,
    )
    await screen.findByText('工艺参数')
    fireEvent.click(screen.getAllByRole('button', { name: /技术工艺库/u })[0]!)
    fireEvent.click(screen.getByRole('button', { name: '添加资料' }))
    const firstDialog = await screen.findByRole('dialog', { name: '添加本机资料' })
    const firstInput = firstDialog.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(firstInput, {
      target: { files: [new File(['A-private-content'], 'A-private.txt', { type: 'text/plain' })] },
    })

    accounts.switchTo('employee-b#1')
    await screen.findByText('B库')
    // The dialog closed with the switch; reopen it and select nothing.
    fireEvent.click(screen.getAllByRole('button', { name: /B库/u })[0]!)
    fireEvent.click(screen.getByRole('button', { name: '添加资料' }))
    const secondDialog = await screen.findByRole('dialog', { name: '添加本机资料' })
    const secondInput = secondDialog.querySelector('input[type="file"]') as HTMLInputElement
    expect(secondInput.files?.length ?? 0).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: '添加到知识库' }))

    await new Promise(resolve => setTimeout(resolve, 20))
    expect(addUpload).not.toHaveBeenCalled()
  })

  it('does not submit when the account changes while the file is being read', async () => {
    const accounts = fakeAccounts('employee-a#1')
    const addUpload = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, document: document({ id: 'new', libraryId: 'l1', name: 'x' }) },
    }))
    render(
      <KnowledgePage
        t={t}
        accounts={accounts}
        load={async () => ({ ok: true as const, value: SNAPSHOT })}
        createLibrary={vi.fn() as never}
        deleteLibrary={vi.fn() as never}
        addUpload={addUpload as never}
        deleteDocument={vi.fn() as never}
      />,
    )
    await screen.findByText('工艺参数')
    fireEvent.click(screen.getAllByRole('button', { name: /技术工艺库/u })[0]!)
    fireEvent.click(screen.getByRole('button', { name: '添加资料' }))
    const dialog = await screen.findByRole('dialog', { name: '添加本机资料' })
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, {
      target: { files: [new File(['secret'], 'a.txt', { type: 'text/plain' })] },
    })
    fireEvent.click(screen.getByRole('button', { name: '添加到知识库' }))
    // The read is still in flight when the identity changes.
    accounts.switchTo('employee-b#1')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(addUpload).not.toHaveBeenCalled()
  })

  it('renders one card per library with its count and update time', async () => {
    mount()
    await screen.findByText('工艺参数')
    expect(screen.getByText('2 份资料 · 更新于 2026-12-03')).toBeTruthy()
    expect(screen.getByText('0 份资料 · 更新于 2026-12-03')).toBeTruthy()
  })
})
