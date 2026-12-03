// @vitest-environment jsdom
/**
 * The Skill Plaza page: search, category and "enabled" filters, the empty
 * state's reset, the detail modal, and that a switch reaches the Host face.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { inject } from '../src/client/index.ts'
import type {} from '../src/client/index.ts'
import { SkillPlazaPage } from '../src/client/SkillPlazaPage.tsx'
import { en, zh } from '../src/client/locales.ts'
import type { SkillPlazaCatalog, SkillPlazaItem } from '../src/types.ts'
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

function item(overrides: Partial<SkillPlazaItem> & Pick<SkillPlazaItem, 'id' | 'name'>): SkillPlazaItem {
  return {
    category: '办公效率',
    icon: 'queue',
    description: `${overrides.name} 的说明`,
    scenes: ['场景一', '场景二'],
    enabled: false,
    defaultEnabled: false,
    ...overrides,
  }
}

const CATALOG: SkillPlazaCatalog = {
  signedIn: true,
  categories: ['文档处理', '办公效率', '工程技术'],
  items: [
    item({ id: 'meeting-notes', name: '会议纪要', enabled: true }),
    item({ id: 'document-polish', name: '文档润色', category: '文档处理', enabled: true }),
    item({ id: 'welding-guide', name: '焊接助手', category: '工程技术' }),
    item({ id: 'quality-check', name: '质量检查', category: '工程技术' }),
  ],
}

function mount(catalog: SkillPlazaCatalog = CATALOG, toggleResult: 'ok' | 'stale' = 'ok') {
  const setSkillEnabled = vi.fn(async (id: string, enabled: boolean) => {
    if (toggleResult === 'stale') return { ok: true as const, value: { ok: false as const, code: 'STALE_ACCOUNT' as const } }
    const entry = catalog.items.find(candidate => candidate.id === id)!
    return { ok: true as const, value: { ok: true as const, item: { ...entry, enabled } } }
  })
  const accounts = fakeAccounts()
  const view = render(
    <SkillPlazaPage
      t={t}
      accounts={accounts}
      loadSkills={async () => ({ ok: true, value: catalog })}
      setSkillEnabled={setSkillEnabled}
    />,
  )
  return { view, setSkillEnabled, accounts }
}

describe('Skill Plaza page', () => {
  it('injects the remoteAccess service its apply() calls', () => {
    expect(inject).toContain('remoteAccess')
    expect(inject).toContain('remote.buddyAccount')
  })

  it('shows the summary and every shipped category as a filter', async () => {
    mount()
    await screen.findByText('4 项技能 · 已启用 2 项')
    expect(screen.getByRole('group', { name: '技能分类' })).toBeTruthy()
    for (const label of ['全部', '文档处理', '办公效率', '工程技术', '已启用']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy()
    }
  })

  it('filters by search, category, and enabled state', async () => {
    mount()
    await screen.findByText('会议纪要')

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '焊接' } })
    expect(screen.getByText('焊接助手')).toBeTruthy()
    expect(screen.queryByText('会议纪要')).toBeNull()

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '文档处理' }))
    expect(screen.getByText('文档润色')).toBeTruthy()
    expect(screen.queryByText('焊接助手')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '已启用' }))
    // The chips are one selection: choosing "enabled" replaces the category.
    expect(screen.getByText('会议纪要')).toBeTruthy()
    expect(screen.getByText('文档润色')).toBeTruthy()
    expect(screen.queryByText('焊接助手')).toBeNull()
  })

  it('clears search and filters from the empty state', async () => {
    mount()
    await screen.findByText('会议纪要')
    fireEvent.click(screen.getByRole('button', { name: '已启用' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '不存在的技能' } })

    expect(screen.getByText('没有符合条件的技能')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }))
    await waitFor(() => { expect(screen.getByText('会议纪要')).toBeTruthy() })
  })

  it('opens a detail modal and toggles the skill through the Host', async () => {
    const { setSkillEnabled } = mount()
    await screen.findByText('会议纪要')
    fireEvent.click(screen.getByRole('button', { name: /会议纪要/u }))

    expect(screen.getByRole('dialog', { name: '会议纪要' })).toBeTruthy()
    expect(screen.getByText('适用场景')).toBeTruthy()
    expect(screen.getByText('场景一')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '停用技能' }))
    await waitFor(() => { expect(setSkillEnabled).toHaveBeenCalledWith('meeting-notes', false) })
    await screen.findByText('已停用 会议纪要')
  })

  it('reloads and explains a stale account instead of showing the old row', async () => {
    const { setSkillEnabled } = mount(CATALOG, 'stale')
    await screen.findByText('会议纪要')
    fireEvent.click(screen.getByRole('button', { name: /会议纪要/u }))
    fireEvent.click(screen.getByRole('button', { name: '停用技能' }))
    await waitFor(() => { expect(setSkillEnabled).toHaveBeenCalled() })
    await screen.findByText('账号已切换，请重新查看列表。')
  })

  it('reports a load failure with a retry', async () => {
    const loadSkills = vi.fn(async () => ({ ok: false as const, error: { code: 'transport' } })) as never
    render(<SkillPlazaPage t={t} accounts={fakeAccounts()} loadSkills={loadSkills} setSkillEnabled={vi.fn() as never} />)
    await screen.findByText('暂时无法读取技能列表，请重试。')
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy()
  })
})

describe('review fixes (#F10)', () => {
  it('clears the page when the account changes and ignores the stale answer', async () => {
    const accounts = fakeAccounts('employee-a#1')
    let resolveStale: ((value: unknown) => void) | undefined
    let calls = 0
    const loadSkills = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        // The first answer arrives only after the account has already changed.
        return await new Promise((resolve) => { resolveStale = resolve as never })
      }
      return { ok: true as const, value: { ...CATALOG, items: [] } }
    })
    render(
      <SkillPlazaPage
        t={t}
        accounts={accounts}
        loadSkills={loadSkills as never}
        setSkillEnabled={vi.fn() as never}
      />,
    )
    await waitFor(() => { expect(loadSkills).toHaveBeenCalledTimes(1) })
    accounts.switchTo('employee-b#1')
    resolveStale?.({ ok: true, value: CATALOG })
    await waitFor(() => { expect(loadSkills).toHaveBeenCalledTimes(2) })
    // A's rows never render for B.
    expect(screen.queryByText('会议纪要')).toBeNull()
    await screen.findByText('0 项技能 · 已启用 0 项')
  })
})
