/**
 * The Client half of plugin sync: register the sidebar credit capsule and keep
 * it in step with the signed-in employee.
 *
 * The capsule is the only user-visible surface. Its state lives in a small
 * subscribable store so an answer that arrives after the first render still
 * paints, and every write is guarded by the account identity and the request
 * sequence — a response for the previous employee, or an older request for this
 * one, can never replace a newer balance.
 *
 * @module @deepseek-ai/dsh-plugin-sync/client
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { CreditStatusSnapshot, PluginSyncSnapshot } from '../contracts.ts'
import { CreditCapsule, type CreditCapsuleInjected } from './CreditCapsule.tsx'
import { createCapsuleStore, type CapsuleView } from './capsule-store.ts'
import { de, en, es, fr, ja, pt, ru, zh, type PluginSyncKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { pluginSync: PluginSyncKey }
}

/** Locale namespace of the capsule copy. */
const NS = 'pluginSync'

/** Required services: slots, copy, the Remote assembly and the account probe. */
export const inject = ['slots', 'locale', 'remote', 'remote.pluginSync', 'remote.buddyAccount', 'remoteAccess']

/** How often the capsule re-reads the Host, so a turn or a midnight rollover shows. */
const CAPSULE_REFRESH_MS = 60 * 1000

/**
 * Derive what the capsule shows for one snapshot.
 * @param snapshot - Host snapshot for the account in force.
 * @param t - bound dictionary.
 */
function viewOf(snapshot: PluginSyncSnapshot, t: (key: PluginSyncKey) => string): CapsuleView {
  if (!snapshot.signedIn) return { kind: 'hidden' }
  if (snapshot.credits === null) {
    // No balance yet: an error is worth showing, silence is not.
    return snapshot.creditsError === null ? { kind: 'hidden' } : { kind: 'error', text: t('capsuleUnavailable') }
  }
  const credits: CreditStatusSnapshot = snapshot.credits
  if (!credits.enabled) return { kind: 'hidden' }
  if (credits.exempt) return { kind: 'ready', text: t('capsuleExempt'), exhausted: false }
  return {
    kind: 'ready',
    text: t('capsuleBalance')
      .replace('{remaining}', String(credits.remaining))
      .replace('{limit}', String(credits.dailyLimit)),
    exhausted: credits.remaining < credits.requestCost,
  }
}

/**
 * Register the capsule while the Host exposes the namespace.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'plugin-sync: dictionaries')
  const t = ctx.locale.bind(NS)
  const store = createCapsuleStore()
  /** The account the store currently follows, as the Host names it. */
  let accountKey = ''
  let requestRevision = 0

  const refresh = (): void => {
    const requestedFor = accountKey
    const requestedAt = ++requestRevision
    void ctx.remote.pluginSync.getSnapshot().then((result) => {
      if (requestedFor !== accountKey) return
      if (!result.ok) {
        store.apply(requestedFor, requestedAt, { kind: 'error', text: t('capsuleUnavailable') })
        return
      }
      // The Host names the account with its principal key, which is the same
      // identity this store uses; comparing a raw user id here would silently
      // discard every real answer.
      const snapshot = result.value
      if (snapshot.signedIn && snapshot.principalKey !== null && snapshot.principalKey !== accountKey) {
        // The Host knows the principal before the client observed it: adopt it
        // so the next answer is accepted rather than dropped.
        accountKey = snapshot.principalKey
        store.reset(accountKey)
      }
      store.apply(accountKey, requestedAt, viewOf(snapshot, t))
    }).catch(() => {
      if (requestedFor !== accountKey) return
      store.apply(requestedFor, requestedAt, { kind: 'error', text: t('capsuleUnavailable') })
    })
  }

  const capsule: CreditCapsuleInjected = {
    view: () => store.get().view,
    subscribe: store.subscribe,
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
    // signs out or switches, and keep a slow poll so a turn's spend, a refund
    // and the Shanghai midnight rollover all reach the capsule.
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
          // The Host's own key is authoritative; until the manifest answers, a
          // sign-in has no principal yet, so the capsule stays hidden.
          accountKey = state.status === 'signed_in' ? accountKey : ''
          store.reset(accountKey)
          if (state.status === 'signed_in') refresh()
          frame.accept()
        }
      })().catch(() => undefined)
      const timer = setInterval(() => {
        if (accountKey !== '') refresh()
      }, CAPSULE_REFRESH_MS)
      return () => { stop.dispose(); clearInterval(timer) }
    }, 'plugin-sync: capsule account stream')
  })
}
