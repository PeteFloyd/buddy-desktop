/** Desktop-only Buddy session and settings contributions. */
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-modules/client'
import type { PluginSyncSnapshot } from '@deepseek-ai/dsh-plugin-sync/types'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import { BuddyAccountMenu, BuddyAccountSection, type BuddyAccountInjected } from './BuddyAccountMenu.tsx'
import { DeploymentBadge, DeploymentOverlay, type DeploymentFace } from './Deployment.tsx'
import { en, zh } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { 'settings.buddyAccount': keyof typeof zh }
}

const locale = 'settings.buddyAccount'
export const inject = ['slots', 'locale', 'remoteAccess', 'remote', 'remote:buddyAccount', 'remote:pluginSync', 'modules']

/** Share one owner-scoped subscription between the launcher and settings section. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(locale, { en, zh }), 'buddy-account: dictionaries')
  const t = ctx.locale.bind(locale)
  ctx.remoteAccess.whenAccess('buddyAccount/watchState', function* () {
    let state: BuddyAccountState = { status: 'signed_out', reason: 'initial' }
    const listeners = new Set<() => void>()
    const api = ctx.remote.buddyAccount
    const stream = ctx.remote.$stream<BuddyAccountState>({
      name: 'buddyAccount', open: signal => api.watchState(signal), ended: () => new Error('Buddy account stream ended'),
      carrierFailed: () => console.warn('[buddy-account] connection interrupted'),
    })
    let disposed = false
    yield () => { disposed = true; return stream.dispose() }
    void (async () => {
      for await (const frame of stream) {
        if (disposed) return
        state = frame.value
        for (const listener of listeners) listener()
      }
    })().catch(() => { if (!disposed) console.error('[buddy-account] subscription failed') })
    const sync = ctx.remote.pluginSync
    let latest: PluginSyncSnapshot | undefined
    const windowId = randomUUID()
    let visibility: 'auto' | 'hidden' | 'open' = 'auto'
    const frames = ctx.remote.$stream<PluginSyncSnapshot>({
      name: 'pluginSync', open: signal => sync.watchWindow(windowId, signal), ended: () => new Error('Plugin stream ended'),
      carrierFailed: () => { latest = undefined; for (const listener of listeners) listener() },
    })
    yield () => frames.dispose()
    const entries = ctx.modules.entries.state
    function acknowledge() {
      const request = latest?.awaitingClient
      const { syncing, failures } = entries.getSnapshot()
      const graph = ctx.modules.manifest
      if (!request || syncing || graph.rev !== request.graphRevision ||
        !graph.modules.some(row => row.id === request.packageName && row.rev === request.entryRevision)) return
      const failure = failures.find(f => f.id === request.packageName || f.id === 'graph')?.message ?? ''
      if (!failure && ctx.modules.entries.activeRevision(request.packageName) !== request.entryRevision) return
      void sync.acknowledgeClient({ ...request, windowId, failure }).catch(() => console.warn('[plugin-sync] receipt interrupted'))
    }
    yield entries.subscribe(acknowledge)
    void (async () => {
      for await (const { value } of frames) {
        if (disposed) return
        if (latest && (value.epoch < latest.epoch || value.sequence <= latest.sequence)) continue
        if (latest?.epoch !== value.epoch || latest.generation !== value.generation ||
          (value.dismissed && !latest.dismissed)) visibility = 'auto'
        latest = value
        acknowledge()
        for (const listener of listeners) listener()
      }
    })().catch(() => { if (!disposed) console.error('[plugin-sync] subscription failed') })
    const current = () => state.status === 'signed_in' && state.user.id === latest?.userId ? latest : undefined
    const operations: BuddyAccountInjected = {
      hooks: { credits: {
        getSnapshot: () => current()?.credits ?? null,
        subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
      }, account: {
        getSnapshot: () => state,
        subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
      } },
      async hasRunningAccountTasks() {
        const result = await api.hasRunningAccountTasks()
        if (!result.ok) throw new Error('Account task query failed')
        return result.value
      },
      async signOut() {
        const result = await api.signOut()
        if (!result.ok) throw new Error('Account sign-out failed')
      },
    }
    const deployment: DeploymentFace = {
      hooks: {
        deployment: {
          getSnapshot: current,
          subscribe: operations.hooks.account.subscribe,
        },
        visibility: { getSnapshot: () => visibility, subscribe: operations.hooks.account.subscribe },
      },
      show(next) {
        visibility = next
        for (const listener of listeners) listener()
      },
      async request(action, id) {
        if (action === 'logout') return operations.signOut()
        const result = await (action === 'cancel' ? sync.cancelUpdates(id) : action === 'apply' ? sync.applyUpdates()
          : action === 'later' ? sync.dismissUpdatePrompt() : sync.retryFailed())
        if (!result.ok) throw new Error('Deployment request failed')
      },
      busy: operations.hasRunningAccountTasks,
    }
    yield ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay', id: 'buddy-deployment', locale, inject: () => deployment,
    }, DeploymentOverlay))
    yield ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
      name: 'sidebar.footer.action', id: 'buddy-deployment', locale, inject: () => deployment,
    }, DeploymentBadge))
    yield ctx.slots.inject('settings.launcher', () => ctx.slots.register({
      name: 'settings.launcher', locale, inject: () => operations,
    }, BuddyAccountMenu))
    yield ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: 'account', order: -10, label: () => t('nav'), locale, inject: () => operations,
    }, BuddyAccountSection))
  })
}
