// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { SlotTestRuntime, makeTranslate, usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import { HeroShell } from '../../ui-conversation/src/client/skeleton/EmptyHero.tsx'
import type { HeroShellProps } from '../../ui-conversation/src/client/skeleton/EmptyHero.tsx'
import { zh as conversationZh } from '../../ui-conversation/src/client/locales.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { apply, inject } from '../src/client/index.ts'
import {
  ShanqiaoHeroHeadline, ShanqiaoHeroMark, ShanqiaoSidebarMark, ShanqiaoSidebarName,
} from '../src/client/Brand.tsx'
import { en, zh } from '../src/client/locales.ts'
import * as brandLocales from '../src/client/locales.ts'
import { apply as hostApply } from '../src/index.ts'

usePinnedBrowserLanguages('zh-CN')

afterEach(() => {
  cleanup()
})

const HOLES = [
  'sidebar.brand.mark',
  'sidebar.brand.name',
  'conversation.hero.brand.mark',
  'conversation.hero.headline',
  'conversation.hero.notice',
] as const

async function bench(declare = true) {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.provide('locale', new LocaleRuntime(ctx))
  const slots = ctx.get('slots') as SlotRegistry
  const declareHoles = () => slots.register({
    name: 'root',
    children: Object.fromEntries(HOLES.map(name => [name, { kind: 'single', scope: 'root' }])),
  } as never, () => null)
  const disposeHoles = declare ? declareHoles() : undefined
  return { ctx, slots, declareHoles, disposeHoles }
}

describe('Shanqiao brand plugin', () => {
  it('keeps the host Loader entry inert and declares only what it uses', () => {
    expect(hostApply).not.toThrow()
    expect(inject).toEqual(['slots', 'locale'])
  })

  it('fills the brand and notice holes and removes every occupant on teardown', async () => {
    const before = await bench()
    const fiber = before.ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    for (const hole of HOLES) expect(before.slots.entries(hole)).toHaveLength(1)

    await fiber.dispose()
    for (const hole of HOLES) expect(before.slots.entries(hole)).toHaveLength(0)

    // A declaration arriving after apply still receives its occupant.
    const after = await bench(false)
    await after.ctx.plugin({ inject: [...inject], apply }).await()
    for (const hole of HOLES) expect(after.slots.entries(hole)).toHaveLength(0)
    after.declareHoles()
    await Promise.resolve()
    for (const hole of HOLES) expect(after.slots.entries(hole)).toHaveLength(1)
  })

  it('renders the platform name without the local-build version stamp', () => {
    const t = ((key: keyof typeof zh) => zh[key]) as never
    const view = render(<ShanqiaoSidebarName t={t} />)
    expect(view.getByText('企业AI平台')).toBeTruthy()
    expect(view.queryByText('DSH 本地构建')).toBeNull()
    expect(view.container.textContent).toBe('企业AI平台')
  })

  it('renders the slogan and the mark with localized alt text', () => {
    const tZh = ((key: keyof typeof zh) => zh[key]) as never
    const headline = render(<ShanqiaoHeroHeadline t={tZh} />)
    expect(headline.getByText('创造 质量 品牌')).toBeTruthy()
    headline.unmount()

    const enT = ((key: keyof typeof en) => en[key]) as never
    const mark = render(<ShanqiaoHeroMark size={34} className={undefined} t={enT} />)
    const image = mark.getByRole('img')
    expect(image.getAttribute('alt')).toBe('Three Peaks Party emblem')
    expect(image.getAttribute('width')).toBe('34')
    expect(image.getAttribute('src')).toMatch(/sanfeng-party-logo|\.png|assets/u)
    mark.unmount()

    const sidebar = render(<ShanqiaoSidebarMark size={24} />)
    expect(sidebar.container.querySelector('img')?.getAttribute('width')).toBe('24')
  })

  it('places the security notice below the complete brand row in the real empty hero', async () => {
    const runtime = await SlotTestRuntime.create()
    const locale = new LocaleRuntime(runtime.ctx)
    runtime.ctx.provide('locale', locale)
    runtime.slots.installLocale(locale)
    try {
      await runtime.root.declare({
        'sidebar.brand.mark': { kind: 'single', scope: 'root' },
        'sidebar.brand.name': { kind: 'single', scope: 'root' },
        'conversation.hero.brand.mark': { kind: 'single', scope: 'root' },
        'conversation.hero.headline': { kind: 'single', scope: 'root' },
        'conversation.hero.notice': { kind: 'single', scope: 'root' },
      }, props => <HeroShell t={makeTranslate(conversationZh, commonZh)} renderSlot={props.renderSlot as HeroShellProps['renderSlot']} />)
      await runtime.mount({ inject: [...inject], apply })
      const view = runtime.renderRoot()
      expect(view.getByText('创造 质量 品牌')).toBeTruthy()
      const notice = view.getByText('温馨提示：当前办公网络处于非涉密网络，严禁传输处理涉密信息！')
      const row = notice.closest('[data-slot="conversation.hero.notice"]')?.previousElementSibling
      expect(row?.textContent).toContain('创造 质量 品牌')
      expect(row?.querySelector('img')).toBeTruthy()
    } finally { await runtime.dispose() }
  })

  it('keeps both dictionaries complete', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) expect(en[key]).not.toBe('')
  })

  it('uses the enterprise platform name in all shipped languages', () => {
    expect(en.platform).toBe('Enterprise AI Platform')
    for (const locale of Object.values(brandLocales)) expect(locale.platform).not.toMatch(/shanqiao|山桥|山橋/iu)
    expect(zh.slogan).toBe('创造 质量 品牌')
    expect(zh.securityNotice).toBe('温馨提示：当前办公网络处于非涉密网络，严禁传输处理涉密信息！')
  })
})
