/**
 * The Client half of plugin sync: register the sidebar credit capsule and
 * follow the Host snapshot for the signed-in employee.
 *
 * The capsule is the only user-visible surface. It is replaced wholesale on
 * every account transition, so a balance read for the previous employee can
 * never paint over the current one.
 *
 * @module @deepseek-ai/dsh-plugin-sync/client
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import { CreditCapsule, type CreditCapsuleInjected } from './CreditCapsule.tsx'
import { de, en, es, fr, ja, pt, ru, zh, type PluginSyncKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { pluginSync: PluginSyncKey }
}

/** Locale namespace of the capsule copy. */
const NS = 'pluginSync'

/** Required services: slots, copy, the Remote assembly and the account probe. */
export const inject = ['slots', 'locale', 'remote', 'remote.pluginSync', 'remote.buddyAccount', 'remoteAccess']

/**
 * Register the capsule while the Host exposes the namespace.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'plugin-sync: dictionaries')
  const t = ctx.locale.bind(NS)
  // The client owns one document across sign-in changes, so the capsule reads
  // the Host snapshot instead of caching a balance of its own.
  let label: string | undefined
  let exhausted = false
  let currentKey: string | null = null

  const refresh = (): void => {
    void ctx.remote.pluginSync.getSnapshot().then((result) => {
      if (!result.ok) {
        label = t('capsuleUnavailable')
        exhausted = false
        return
      }
      const snapshot = result.value
      // A snapshot that answers after the account changed is the previous
      // employee's; it must not replace the current one.
      const key = snapshot.principalKey
      if (key !== currentKey) return
      if (!snapshot.signedIn) {
        label = undefined
        exhausted = false
        return
      }
      if (snapshot.credits === null) {
        label = snapshot.creditsError === null ? undefined : t('capsuleUnavailable')
        exhausted = false
        return
      }
      if (!snapshot.credits.enabled) {
        label = undefined
        exhausted = false
        return
      }
      if (snapshot.credits.exempt) {
        label = t('capsuleExempt')
        exhausted = false
        return
      }
      label = t('capsuleBalance')
        .replace('{remaining}', String(snapshot.credits.remaining))
        .replace('{limit}', String(snapshot.credits.dailyLimit))
      exhausted = snapshot.credits.remaining < snapshot.credits.requestCost
    }).catch(() => { label = t('capsuleUnavailable') })
  }

  const capsule: CreditCapsuleInjected = {
    label: () => label,
    exhausted: () => exhausted,
    refresh,
  }

  ctx.remoteAccess.whenAccess('pluginSync/getSnapshot', function* () {
    yield ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
      name: 'sidebar.footer.action',
      id: 'plugin-sync-credits',
      order: 10,
      locale: NS,
      inject: () => ({ t, capsule }),
    }, CreditCapsule))
    // Follow account changes so the capsule clears the moment the employee
    // signs out or switches.
    yield ctx.effect(() => {
      const stop = ctx.remote.$stream({
        name: 'buddyAccount',
        open: signal => ctx.remote.buddyAccount.watchState(signal),
        ended: () => new Error('buddy account stream ended'),
        carrierFailed: () => undefined,
      })
      void (async () => {
        for await (const frame of stop) {
          const state = frame.value
          currentKey = state.status === 'signed_in' ? `${state.user.id}` : null
          label = undefined
          exhausted = false
          if (currentKey !== null) refresh()
          frame.accept()
        }
      })().catch(() => undefined)
      return () => { stop.dispose() }
    }, 'plugin-sync: capsule account stream')
  })
}
