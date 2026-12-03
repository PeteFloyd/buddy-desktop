/** The Skill Plaza sidebar entry and its full-page catalog. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { SkillPlazaPage, type SkillPlazaPageInjected } from './SkillPlazaPage.tsx'
import { SkillPlazaIcon } from './PanelIcon.tsx'
import { accountKeySource } from './account-source.ts'
import { de, en, es, fr, ja, pt, ru, zh, type SkillPlazaKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { skillPlaza: SkillPlazaKey }
}

/** Shared id of the sidebar entry and the main panel it opens. */
export const PANEL_ID = 'skill-plaza' as MainPanelId

/** Locale namespace of the plaza copy. */
const NS = 'skillPlaza'

/** Required services: slots, copy, the Remote assembly, and panel navigation. */
export const inject = ['slots', 'locale', 'remote', 'remote.skillPlaza', 'layout', 'remoteAccess', 'remote.buddyAccount']


/**
 * Register the plaza entry and page while the Host exposes the namespace.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'skill-plaza: dictionaries')
  const t = ctx.locale.bind(NS)
  // The main window keeps one document across sign-out and the next sign-in, so
  // the page cannot rely on a remount to drop the previous employee's rows.
  const accounts = accountKeySource(ctx)
  ctx.effect(() => accounts.start(), 'skill-plaza: account stream')
  ctx.remoteAccess.whenAccess('skillPlaza/listSkills', function* () {
    const face: SkillPlazaPageInjected = {
      accounts,
      loadSkills: () => ctx.remote.skillPlaza.listSkills(),
      setSkillEnabled: (id, enabled) => ctx.remote.skillPlaza.setSkillEnabled(id, enabled),
    }
    yield ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      locale: NS,
      inject: (): SkillPlazaPageInjected => face,
    }, SkillPlazaPage))
    yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: -10,
      label: () => t('panel'),
      locale: NS,
    }, SkillPlazaIcon))
  })
}
