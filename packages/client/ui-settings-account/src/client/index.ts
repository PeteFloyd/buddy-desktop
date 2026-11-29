/** Account settings registration and reconnecting Remote subscription. */
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { AccountUpdate, AccountDetails } from '@deepseek-ai/dsh-deepseek-account/types'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import type { AccountView } from '@deepseek-ai/dsh-deepseek-account/types'
import { ContactConfig, CONTACT_CONFIG_GLOBAL } from '../contact-config.ts'
import { contactUrl } from './contact-url.ts'
import { authorizeUrlWithTheme } from './authorize-url.ts'
import { BrowserLogin } from './browser-login.ts'
import { AccountOnboarding } from './AccountOnboarding.tsx'
import { AccountMenu } from './AccountMenu.tsx'
import { BuddyAccountMenu, type BuddyAccountInjected } from './BuddyAccountMenu.tsx'
import { AccountNotices } from './AccountNotices.tsx'
import { createPlatformPages, type PlatformPages } from './platform-pages.ts'
import { AccountSection, type AccountSnapshot, type AccountSectionInjected } from './AccountSection.tsx'
import { accountClientMetadata } from './client-metadata.ts'
import { en, ja, es, fr, de, ru, pt, zh, type AccountKey } from './locales.ts'
import { AccountQuotaNotice, type AccountQuotaNoticeInjected } from './AccountQuotaNotice.tsx'
import { refreshAfterReturn } from './account-refresh.ts'
import { AccountAvatarLoader } from './account-avatar.ts'
export type { AccountSectionInjected, AccountSectionProps } from './AccountSection.tsx'
export type { AccountMenuProps } from './AccountMenu.tsx'
export type { AccountSnapshot } from './AccountSection.tsx'
export type { AccountKey } from './locales.ts'
export type { AccountUi, AccountUiState, AccountNotificationsOwnerProps } from './account-ui.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'settings.account': AccountKey }
}

/**
 * Project one Buddy state onto the Platform account projection the shared
 * account UI seam already speaks, so extensions that only ask "is an account
 * signed in" keep working without knowing which gateway issued it.
 * @param state - latest Buddy account state.
 * @returns the equivalent Platform view.
 */
function buddyView(state: BuddyAccountState): AccountView {
  return state.status === 'signed_in'
    ? { status: 'credential-stored', attempt: null, links: { usageUrl: '', topUpUrl: '' } }
    : { status: 'signed-out', attempt: null, links: { usageUrl: '', topUpUrl: '' } }
}

/**
 * Desktop product branch: the workspace account bar reads the Buddy session,
 * whose Remote namespaces are mounted by the Client Remote assembly. The
 * DeepSeek Platform surfaces above (onboarding, platform pages, quota notices,
 * the settings section, and the Platform launcher) do not exist here.
 * @param ctx - Desktop client context with slots, locale, and the Buddy Remote namespace.
 */
function applyBuddyDesktop(ctx: Context): void {
  const client = (locale: string) => accountClientMetadata(locale, process.env.DSH_CLIENT_VERSION)
  const stop = ctx.remote.$stream<BuddyAccountState>({
    name: 'buddyAccount', open: signal => ctx.remote.buddyAccount.watchState(signal),
    ended: () => new Error('buddy account stream ended'),
    carrierFailed: () => undefined,
  })
  ctx.effect(() => () => stop.dispose(), 'buddy-account: state stream')
  let snapshot: BuddyAccountState = { status: 'signed_out', reason: 'initial' }
  const listeners = new Set<() => void>()
  const publish = (state: BuddyAccountState): void => {
    snapshot = state
    for (const listener of listeners) listener()
  }
  void (async () => {
    for await (const frame of stop) {
      publish(frame.value)
      frame.accept()
    }
  })().catch(() => undefined)
  // The notification extension composes against this seam in every product, so a
  // Buddy session publishes the same two facts: presence and this client's identity.
  ctx.provide('accountUi', {
    getSnapshot: () => ({ view: buddyView(snapshot), failed: false }),
    clientMetadata: client,
  })
  const injected = (): BuddyAccountInjected => ({
    hooks: {
      account: {
        getSnapshot: () => snapshot,
        subscribe: (listener: () => void) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
    },
    async hasRunningAccountTasks() {
      const result = await ctx.remote.buddyAccount.hasRunningAccountTasks()
      if (!result.ok) throw new Error('buddy account task query failed')
      return result.value
    },
    async signOut() {
      const result = await ctx.remote.buddyAccount.signOut()
      if (!result.ok) throw new Error('buddy account sign-out failed')
    },
    showSignIn() { /* the Desktop main process reopens its welcome window from the account stream */ },
  })
  ctx.remoteAccess.whenAccess('buddyAccount/watchState',
    () => ctx.slots.inject('settings.launcher', () => ctx.slots.register({
      name: 'settings.launcher', locale: 'settings.account', inject: injected,
    }, BuddyAccountMenu)))
}

/**
 * Services required by account settings. `remote.buddyAccount` is the Buddy
 * session namespace the Desktop product authenticates with; the DeepSeek
 * Platform namespaces stay because the Web product still signs in there.
 */
export const inject = ['slots', 'locale', 'remote', 'remote.account', 'remote.buddyAccount', 'remote.session', 'theme', 'configForms', 'remoteAccess']
/** Register account UI in Desktop and plain Web clients. @param ctx - client plugin context. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('settings.account', { en, zh, ja, es, fr, de, ru, pt }), 'account: dictionaries')
  // The Desktop product authenticates through its own Buddy gateway, so its client
  // contribution is the workspace account bar below; everything after it is the
  // Web product's DeepSeek Platform sign-in.
  if ('dshDesktop' in globalThis) {
    applyBuddyDesktop(ctx)
    return
  }
  const t = ctx.locale.bind('settings.account')
  const page = globalThis as Partial<Record<typeof CONTACT_CONFIG_GLOBAL, unknown>>
  const config = ContactConfig(page[CONTACT_CONFIG_GLOBAL] ?? {})
  let snapshot: AccountSnapshot = {
    view: undefined, details: undefined, avatar: undefined, failed: false, loginVisible: false,
  }
  // Desktop main opens the authorization page natively; a plain browser opens it in a tab it owns.
  const browser = new BrowserLogin(url => authorizeUrlWithTheme(url, ctx.theme.getTheme().active.colorScheme))
  ctx.effect(() => () => { browser.dispose() }, 'account: pending browser window')
  const listeners = new Set<() => void>()
  const publish = (value: AccountSnapshot) => { snapshot = value; for (const listener of listeners) listener() }
  const avatar = new AccountAvatarLoader((value) => { publish({ ...snapshot, avatar: value }) })
  ctx.effect(() => () => { avatar.dispose() }, 'account: profile picture lifetime')
  /** @param locale - requested language. @returns client metadata with the current timezone. */
  const client = (locale: string) => accountClientMetadata(locale, process.env.DSH_CLIENT_VERSION)
  ctx.provide('accountUi', { getSnapshot: () => snapshot, clientMetadata: client })
  let revision = 0
  let refreshing: Promise<void> | undefined
  const refresh = (): Promise<void> => {
    if (snapshot.view?.status !== 'credential-stored') return Promise.resolve()
    if (refreshing !== undefined) return refreshing
    const generation = revision
    const read = async <K extends keyof AccountDetails>(field: K,
      query: () => Promise<AccountDetails[K] | null>) => {
      let value: AccountDetails[K] | null
      try { value = await query() }
      catch { value = { status: 'failed' } }
      if (value?.status === 'failed') console.error('[deepseek-account] account read failed', { field })
      if (generation === revision && value !== null) publish({ ...snapshot, details: { ...snapshot.details, [field]: value } })
    }
    const request = Promise.all([
      read('profile', async () => {
        const result = await ctx.remote.account.getProfile(client(ctx.locale.getSnapshot().active))
        if (!result.ok) throw new Error('account profile failed')
        if (generation === revision && result.value?.status === 'ready') avatar.setUrl(result.value.value.avatarUrl)
        return result.value
      }),
      read('balance', async () => {
        const result = await ctx.remote.account.getBalance(client(ctx.locale.getSnapshot().active))
        if (!result.ok) throw new Error('account balance failed')
        return result.value
      }),
    ]).then(() => undefined)
    refreshing = request
    void request.finally(() => { if (refreshing === request) refreshing = undefined })
    return request
  }
  ctx.effect(() => () => { revision++ }, 'account: details request lifetime')
  // The account stream, and the reads it starts, follow access to this host's account state.
  ctx.remoteAccess.whenAccess('account/watch', function* () {
    const stream = ctx.remote.$stream<AccountUpdate>({
      name: 'account', open: signal => ctx.remote.account.watch(signal), ended: () => new Error('account stream ended'),
      carrierFailed: () => {
        publish({ ...snapshot, failed: true })
        ctx.emit('account-ui/change', snapshot, true)
      },
    })
    let accountGeneration = 0
    // Read across closures: the disposer ends this grant while the frame loop awaits.
    const grant = { ended: false }
    // Revocation clears shared account state before another access grant can start.
    yield () => {
      grant.ended = true
      revision++
      refreshing = undefined
      avatar.reset()
      browser.dispose()
      const { loginFailed: _loginFailed, ...current } = snapshot
      publish({ ...current, view: undefined, details: undefined, avatar: undefined, failed: false, loginVisible: false })
      ctx.emit('account-ui/change', snapshot, true)
      return stream.dispose()
    }
    void (async () => {
      for await (const frame of stream) {
        // A frame the stream delivered before the revocation is not this grant's to apply.
        if (grant.ended) return
        const credentialsChanged = frame.value.type === 'credentials-changed'
        const view = frame.value.state
        const generationChanged = frame.generation !== accountGeneration
        const reset = credentialsChanged || generationChanged || snapshot.view?.status !== view.status || snapshot.failed
        accountGeneration = frame.generation
        revision++
        refreshing = undefined
        avatar.reset()
        const initialize = view.status === 'credential-stored' && view.attempt?.phase === 'succeeded'
          && snapshot.view?.attempt?.phase !== 'succeeded'
        publish({ ...snapshot, view, details: undefined, avatar: undefined, failed: false })
        browser.update(view)
        frame.accept()
        ctx.emit('account-ui/change', snapshot, reset)
        if (initialize) void (async () => {
          try {
            const initialized = await ctx.remote.session.initializeDefaultModel()
            if (!initialized.ok) console.error('[deepseek-account] default model initialization failed', { reason: 'refused' })
          } catch (_error) {
            console.error('[deepseek-account] default model initialization failed', { reason: 'disconnected' })
          }
        })()
        void refresh()
      }
    })().catch(() => {
      if (!grant.ended) {
        publish({ ...snapshot, failed: true })
        ctx.emit('account-ui/change', snapshot, true)
      }
    })
  })
  // One request channel for the single native Platform view.
  const platformPages = createPlatformPages()
  ctx.effect(() => () => { platformPages.dispose() }, 'account: platform page request')
  // Extensions share explicit refreshes; profile and wallet reads remain coalesced.
  const refreshAccount = async (): Promise<void> => {
    avatar.retry()
    await Promise.all([refresh(), ctx.parallel('account-ui/refresh')])
  }
  /**
   * Narrow the shared channel to one surface's post-return read: only a viewer
   * returning from top-up re-reads, so a superseded page or a plugin teardown
   * never triggers account work.
   * @param reRead - that surface's read after a returned top-up page.
   * @returns the opener that surface injects.
   */
  const platformPageOpener = (reRead: () => Promise<void>): PlatformPages['open'] =>
    (page, onClose) => platformPages.open(page, (reason) => {
      onClose(reason)
      if (reason === 'returned' && page === 'top-up') void refreshAfterReturn(refreshing, reRead)
    })
  const operations: AccountSectionInjected = {
    avatarFailed: (value) => { avatar.failed(value) },
    subscribeSessionExpired: listener => ctx.remote.$on('deepseek-account/session-expired', listener),
    subscribeModelSignInRequired: listener => ctx.remote.$on('deepseek-account/model-sign-in-required', listener),
    openPlatformPage: platformPageOpener(refreshAccount),
    refreshAccount,
    contactUs() {
      // Sample the account, build and environment before awaiting native information, so
      // a profile the read outlasts cannot replace the UID this click reported.
      const profile = snapshot.details?.profile
      const context = {
        uid: profile?.status === 'ready' ? profile.value.id : null,
        version: process.env.DSH_CLIENT_VERSION,
        width: window.screen.width, height: window.screen.height, pixelRatio: window.devicePixelRatio,
      }
      const openForm = (deviceInfo: string): void => {
        window.open(contactUrl(config, { ...context, deviceInfo }), '_blank', 'noopener,noreferrer')
      }
      const readDeviceInfo = (globalThis as typeof globalThis & {
        dshDesktop?: { deviceInfo?: () => Promise<string> }
      }).dshDesktop?.deviceInfo
      if (readDeviceInfo === undefined) {
        // A plain browser, or a Desktop bridge without the optional reader, reports the renderer user agent.
        openForm(navigator.userAgent)
        return
      }
      void (async () => {
        let deviceInfo = ''
        try { deviceInfo = await readDeviceInfo() }
        catch (_error) {
          // Native information is optional; the questionnaire opens without it.
        }
        openForm(deviceInfo)
      })()
    },
    showLogin(visible) { publish({ ...snapshot, loginVisible: visible }) },
    setOnboarding(active) { publish({ ...snapshot, onboarding: active }) },
    hooks: {
      account: {
        getSnapshot: () => snapshot,
        subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
      theme: {
        getSnapshot: () => ctx.theme.getTheme(),
        subscribe: listener => ctx.on('theme/change', listener),
      },
    },
    async start() {
      publish({ ...snapshot, loginVisible: true, loginFailed: false })
      const request = async () => {
        const result = await ctx.remote.account.startSignIn(client(ctx.locale.getSnapshot().active),
          window.location.origin, 'web')
        if (!result.ok) throw new Error('account start failed')
        return result.value
      }
      try {
        await browser.start(request, () => snapshot.view)
      } catch (error) {
        publish({ ...snapshot, loginFailed: true })
        throw error
      }
    },
    async cancel(id) { const result = await ctx.remote.account.cancelSignIn(id); if (!result.ok) throw new Error('account cancel failed') },
    async hasRunningAccountTasks() {
      const result = await ctx.remote.account.hasRunningAccountTasks()
      if (!result.ok) throw new Error('account task query failed')
      return result.value
    },
    async signOut() {
      const result = await ctx.remote.account.signOut(client(ctx.locale.getSnapshot().active))
      if (result.ok) return
      throw result.error
    },
  }
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.models.sign-in', () => ctx.slots.register({
    name: 'settings.models.sign-in', locale: 'settings.account', inject: () => operations,
  }, AccountOnboarding)))
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('shell.quota-notice', () => ctx.slots.register({
    name: 'shell.quota-notice', locale: 'settings.account',
    select: owner => owner.code === 'ACCOUNT_QUOTA' ? owner : null,
    inject: (): AccountQuotaNoticeInjected => ({
      hooks: { account: operations.hooks.account, platformPage: platformPages },
      openPlatformPage: platformPageOpener(refreshAccount),
    }),
  }, AccountQuotaNotice)))
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.launcher', () => ctx.slots.register({
    name: 'settings.launcher', locale: 'settings.account', inject: () => operations,
  }, AccountMenu)))
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.notice', () => ctx.slots.register({
    name: 'settings.notice', inject: () => operations,
    children: { 'settings.launcher.notifications': { kind: 'single', scope: 'root' } },
  }, AccountNotices)))
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.section', () => {
    let unregister: (() => void) | undefined
    const update = () => {
      if (snapshot.view?.status === 'credential-stored') {
        unregister ??= ctx.slots.register({
          name: 'settings.section', id: 'account', order: -10, label: () => t('nav'),
          locale: 'settings.account', inject: () => operations,
        }, AccountSection)
      } else {
        unregister?.()
        unregister = undefined
      }
    }
    listeners.add(update)
    update()
    return () => { listeners.delete(update); unregister?.() }
  }))
}
