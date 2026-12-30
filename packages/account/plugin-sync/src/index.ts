/** Desktop deployment and billing RPCs. Only the account service supplies credentials. */
import { type Context } from '@deepseek-ai/cordis'
import type { PluginSyncTurnLookup } from '@deepseek-ai/dsh-buddy-account'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import Schema from '@deepseek-ai/schemastery'
import { Coordinator } from './coordinator.ts'
import { Traces } from './traces.ts'
import type { ClientReceipt, PluginSyncSnapshot } from './types.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { pluginSync: PluginSyncService }
}

/** Owner-only commands and the Host-local task drain. */
export class PluginSyncService extends TypertRemoteService implements PluginSyncTurnLookup {
  static inject = ['buddyAccount', 'profileContext', 'pluginManager', 'sessions', 'sessionPersistence', 'agents', 'jobs', 'clientModules']
  static Config = Schema.object({
    checkIntervalMs: Schema.number().min(1000).max(86400000).default(300000),
    receiptTimeoutMs: Schema.number().min(1000).max(120000).default(30000),
  })
  private readonly sync: Coordinator
  private readonly traces: Traces
  private readonly lifetime = new AbortController()

  constructor(ctx: Context, config: { checkIntervalMs: number; receiptTimeoutMs: number }) {
    super(ctx, 'pluginSync', { namespace: 'pluginSync' })
    this.sync = new Coordinator(ctx, config.receiptTimeoutMs)
    this.traces = new Traces(ctx, this.sync)
    ctx.effect(() => {
      const update = () => { void this.refresh().catch(error => ctx.logger.warn('plugin refresh failed', error)) }
      const clear = () => { if (this.sync.login()) this.sync.switch() }
      ctx.on('buddy-account/signed-out', clear)
      const watch = async () => {
        for await (const account of ctx.buddyAccount.watch(this.lifetime.signal)) {
          const credential = ctx.buddyAccount.resolveRequestCredential()
          if (!credential || account.status !== 'signed_in') { clear(); continue }
          if (this.sync.login()?.tokenGeneration === credential.tokenGeneration) continue
          this.sync.switch({
            ...credential, origin: ctx.buddyAccount.originOf(), userId: account.user.id, epoch: this.sync.read().epoch + 1,
          })
          update()
        }
      }
      const task = watch().catch(error => ctx.logger.error('account stream failed', error))
      const timer = setInterval(update, config.checkIntervalMs)
      return async () => {
        clearInterval(timer)
        this.lifetime.abort()
        await this.pauseAndDrain()
        await task
      }
    }, 'plugin-sync: account lifetime')
  }
  resolveTurnId(id?: string): string | undefined { return this.traces.lookup(id) }
  whenTurnTrackingReady(): Promise<void> { return this.traces.ready }
  notifyCreditsMayHaveChanged(): void { void this.refreshCredits().catch(() => this.ctx.logger.warn('credits unavailable')) }
  async pauseAndDrain(): Promise<void> { await Promise.all([this.sync.pauseAndDrain(), this.traces.pauseAndDrain()]) }
  resume(): void { this.sync.resume(); this.traces.resume() }

  /** @returns Current full snapshot. */
  @Remote
  async getSnapshot(): Promise<PluginSyncSnapshot> { return this.sync.read() }
  /** @returns Current state and subsequent complete snapshots. */
  @Remote({ mode: 'stream' })
  async *watchState(signal: AbortSignal): AsyncIterable<PluginSyncSnapshot> {
    yield* this.sync.watch(AbortSignal.any([signal, this.lifetime.signal]))
  }
  /** Subscribe one desktop window to deployment receipts.
   * @param windowId Stable for the lifetime of the window.
   * @param signal Subscription lifetime.
   * @returns Complete state, including outstanding receipt requests.
   */
  @Remote({ mode: 'stream' })
  async *watchWindow(windowId: string, signal: AbortSignal): AsyncIterable<PluginSyncSnapshot> {
    yield* this.sync.watch(AbortSignal.any([signal, this.lifetime.signal]), windowId)
  }
  /** @param operationId Update whose remaining replacements should be skipped.
   * @returns Current state without interrupting a replacement in progress.
   */
  @Remote
  async cancelUpdates(operationId: string): Promise<PluginSyncSnapshot> { return this.sync.cancel(operationId) }
  /** @returns Latest balance without changing the profile or submitting traces. */
  @Remote
  refreshCredits(): Promise<PluginSyncSnapshot> { return this.sync.refreshCredits() }
  /** @returns Required installations and offered upgrades. */
  @Remote
  checkUpdates(): Promise<PluginSyncSnapshot> { return this.sync.run() }
  /** @returns Result of applying the offers in the last observed generation. */
  @Remote
  applyUpdates(): Promise<PluginSyncSnapshot> { return this.sync.run('apply') }
  /** @returns Result after retrying the failed operation. */
  @Remote
  retryFailed(): Promise<PluginSyncSnapshot> { return this.sync.run('retry') }
  /** @returns State after dismissing this generation. */
  @Remote
  async dismissUpdatePrompt(): Promise<PluginSyncSnapshot> { return this.sync.dismiss() }
  /** @returns Whether the window observed the expected graph. */
  @Remote
  async acknowledgeClient(receipt: ClientReceipt): Promise<boolean> { return this.sync.acknowledge(receipt) }
  /** @returns Check result after scheduling deferred uploads. */
  @Remote
  async refresh(): Promise<PluginSyncSnapshot> {
    const login = this.sync.login()
    if (login) void this.traces.retry(login).catch(error => this.ctx.logger.warn('deferred traces unavailable', error))
    return this.checkUpdates()
  }
}
export default PluginSyncService
