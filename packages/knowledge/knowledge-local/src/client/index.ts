/** The Personal Knowledge Base sidebar entry and its full-page manager. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { KnowledgePage, type KnowledgePageInjected } from './KnowledgePage.tsx'
import { KnowledgeIcon } from './PanelIcon.tsx'
import { accountKeySource } from './account-source.ts'
import { de, en, es, fr, ja, pt, ru, zh, type KnowledgeLocalKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { knowledgeLocal: KnowledgeLocalKey }
}

/** Shared id of the sidebar entry and the main panel it opens. */
export const PANEL_ID = 'knowledge-local' as MainPanelId

/** Locale namespace of the knowledge page copy. */
const NS = 'knowledgeLocal'

/** Required services: slots, copy, the Remote assembly, and panel navigation. */
export const inject = ['slots', 'locale', 'remote', 'remote.knowledgeLocal', 'layout', 'remoteAccess', 'remote.buddyAccount']

/**
 * Register the knowledge entry and page while the Host exposes the namespace.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'knowledge-local: dictionaries')
  const t = ctx.locale.bind(NS)
  // The main window keeps one document across sign-out and the next sign-in, so
  // the page cannot rely on a remount to drop the previous employee's rows.
  const accounts = accountKeySource(ctx)
  ctx.effect(() => accounts.start(), 'knowledge-local: account stream')
  ctx.remoteAccess.whenAccess('knowledgeLocal/getSnapshot', function* () {
    const face: KnowledgePageInjected = {
      accounts,
      load: () => ctx.remote.knowledgeLocal.getSnapshot(),
      createLibrary: (name, description) => ctx.remote.knowledgeLocal.createLibrary({ name, description }),
      deleteLibrary: id => ctx.remote.knowledgeLocal.deleteLibrary(id),
      addUpload: (libraryId, fileName, contentBase64, description) =>
        ctx.remote.knowledgeLocal.addDocumentUpload({ libraryId, fileName, contentBase64, description }),
      deleteDocument: id => ctx.remote.knowledgeLocal.deleteDocument(id),
    }
    yield ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      locale: NS,
      inject: (): KnowledgePageInjected => face,
    }, KnowledgePage))
    yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: -20,
      label: () => t('panel'),
      locale: NS,
    }, KnowledgeIcon))
  })
}
