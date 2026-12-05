/**
 * The Client half of plugin sync: register the sidebar credit capsule and keep
 * it in step with the signed-in employee.
 *
 * The capsule is the only user-visible surface. Its state lives in a small
 * subscribable store, so an answer that arrives long after the first render
 * still paints, and every write is guarded by the account generation and the
 * read sequence — a response for the previous employee, or an older response
 * for this one, can never replace a newer balance.
 *
 * @module @deepseek-ai/dsh-plugin-sync/client
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import { CreditCapsule, type CreditCapsuleInjected } from './CreditCapsule.tsx'
import { createCapsuleSource, type CapsuleAccount } from './credit-capsule-source.ts'
import { de, en, es, fr, ja, pt, ru, zh, type PluginSyncKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { pluginSync: PluginSyncKey }
}

/** Locale namespace of the capsule copy. */
const NS = 'pluginSync'

/** Required services: slots, copy, the Remote assembly and the account probe. */
export const inject = ['slots', 'locale', 'remote', 'remote.pluginSync', 'remote.buddyAccount', 'remoteAccess']

/**
 * The employee one observation names, or undefined when nobody is signed in.
 * @param state - one account stream frame.
 */
function observedAccount(state: BuddyAccountState): CapsuleAccount | undefined {
  return state.status === 'signed_in' ? { id: state.user.id } : undefined
}

/**
 * Register the capsule while the Host exposes the namespace.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'plugin-sync: dictionaries')
  const t = ctx.locale.bind(NS)
  // One document lives across sign-in changes, so the capsule follows a store
  // instead of a value captured at registration; the store owns the poll, the
  // midnight timer and the rejection of answers for an account that already left.
  const source = createCapsuleSource({
    getSnapshot: () => ctx.remote.pluginSync.getSnapshot(),
    refresh: () => ctx.remote.pluginSync.refresh(),
  })
  ctx.effect(() => () => source.dispose(), 'plugin-sync: capsule lifetime')
  const capsule: CreditCapsuleInjected = { store: source.store, refresh: () => { source.reload() } }

  ctx.remoteAccess.whenAccess('pluginSync/getSnapshot', function* () {
    yield ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
      name: 'sidebar.footer.action',
      id: 'plugin-sync-credits',
      order: 10,
      locale: NS,
      inject: () => ({ t, capsule }),
    }, CreditCapsule))
    // A sign-out or a switch retires the employee at once: the store hides the
    // capsule and refuses every balance answer issued for them.
    yield ctx.effect(() => {
      const stop = ctx.remote.$stream<BuddyAccountState>({
        name: 'buddyAccount',
        open: signal => ctx.remote.buddyAccount.watchState(signal),
        ended: () => new Error('buddy account stream ended'),
        carrierFailed: () => undefined,
      })
      void (async () => {
        for await (const frame of stop) {
          source.setAccount(observedAccount(frame.value))
          frame.accept()
        }
      })().catch(() => undefined)
      return () => { void stop.dispose() }
    }, 'plugin-sync: capsule account stream')
  })
}
