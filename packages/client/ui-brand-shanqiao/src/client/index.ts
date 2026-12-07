/** Shanqiao brand occupants: the sidebar identity and the blank-home hero artwork. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ShanqiaoHeroHeadline, ShanqiaoHeroMark, ShanqiaoHeroNotice, ShanqiaoSidebarMark, ShanqiaoSidebarName } from './Brand.tsx'
import { de, en, es, fr, ja, pt, ru, zh, type BrandShanqiaoKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { brandShanqiao: BrandShanqiaoKey }
}

/** Locale namespace of the brand copy. */
const NS = 'brandShanqiao'

/** Required service: the UI slot registry. */
export const inject = ['slots', 'locale']

/**
 * Replace the official sidebar identity and the blank-home hero with Shanqiao's
 * mark and copy. The profile decides whether this plugin is loaded at all, so
 * every occupant here belongs to the desktop shell.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-brand-shanqiao: dictionaries')
  // The headline and both marks register together: a half-branded home would
  // show the platform slogan above the official whale.
  ctx.slots.inject('conversation.hero.headline', () =>
    ctx.slots.inject('conversation.hero.notice', () =>
      ctx.slots.inject('sidebar.brand.mark', () =>
        ctx.slots.inject('sidebar.brand.name', function* () {
          yield ctx.slots.register({ name: 'sidebar.brand.mark' }, ShanqiaoSidebarMark)
          yield ctx.slots.register({ name: 'sidebar.brand.name', locale: NS }, ShanqiaoSidebarName)
          yield ctx.slots.register({ name: 'conversation.hero.brand.mark', locale: NS }, ShanqiaoHeroMark)
          yield ctx.slots.register({ name: 'conversation.hero.headline', locale: NS }, ShanqiaoHeroHeadline)
          yield ctx.slots.register({ name: 'conversation.hero.notice', locale: NS }, ShanqiaoHeroNotice)
        }))))
}
