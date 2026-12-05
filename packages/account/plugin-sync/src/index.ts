/**
 * Shanqiao's desktop platform foundation (`@deepseek-ai/dsh-plugin-sync`).
 *
 * Three duties, all scoped to the signed-in employee and all silent:
 * 1. keep this account's role-granted plugins current from
 *    `GET /api/plugins/manifest`, downloading and verifying each tarball before
 *    a controlled local install;
 * 2. upload each session's `.zstd` trace after a turn ends, once the file is
 *    actually on disk;
 * 3. answer the Turn-Id and credit questions `llm-buddy-account` and the
 *    sidebar capsule ask.
 *
 * Everything crossing an `await` re-checks the account it started under, so a
 * late response for the previous employee can never touch the new one's state.
 *
 * @module @deepseek-ai/dsh-plugin-sync
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dshCachePath } from '@deepseek-ai/dsh-home-paths'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-buddy-account'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import type {} from '@deepseek-ai/dsh-plugin-manager'
import type {} from '@deepseek-ai/dsh-session'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { pluginSyncDomain } from './domain.ts'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  MAX_TITLE_OUTPUT_TOKENS,
  MAX_TRACE_BYTES,
  MAX_TRACE_QUEUE_SIZE,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
} from './contracts.ts'
import type {
  CreditStatusSnapshot,
  ManagedPluginEntry,
  PluginManifestItem,
  PluginManifestResponse,
  PluginSyncSnapshot,
  PluginSyncTurnLookup,
  SyncHealthState,
} from './contracts.ts'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { capsuleFor, isCreditSnapshot, type CapsuleState } from './credits.ts'
import { reconcileManifest, verifyDigest, type ManagedRecord } from './manifest-sync.ts'
import {
  classifyUploadStatus,
  dequeueTrace,
  enqueueTrace,
  isSettleablePayload,
  isUploadableSessionId,
  TRACE_DEBOUNCE_MS,
  traceHeaders,
  type QueuedTrace,
  type TraceQueueState,
} from './trace-uploader.ts'
import { TurnTracker } from './turn-tracker.ts'
import type { AppliedPlugin, InstalledPluginView, TraceSnapshot } from './types.ts'

export type * from './types.ts'
export {
  capsuleFor, creditsStillOwned, isCreditSnapshot, quotaExhaustedMessage,
} from './credits.ts'
export { compareVersions, reconcileManifest, satisfiesMinimum, verifyDigest } from './manifest-sync.ts'
export { classifyUploadStatus, isUploadableSessionId, traceHeaders } from './trace-uploader.ts'
export { TurnTracker, turnIdOf } from './turn-tracker.ts'

/** Cordis plugin name, as the profile row reports it. */
export const name = 'plugin-sync'

/** How long one manifest read may take before it counts as a degraded sync. */
const MANIFEST_TIMEOUT_MS = 15_000
/** How often a signed-in account re-reads its manifest and retries its queue. */
const SYNC_HEARTBEAT_MS = 15 * 60 * 1000
/** Bound on one managed download; the server caps a tarball well below this. */
const MAX_PLUGIN_BYTES = 32 * 1024 * 1024

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of plugin sync, trace upload, and credit presentation. */
    pluginSync: PluginSyncService
  }
}

/** One account's live state. Replaced wholesale on every transition. */
interface AccountScope {
  readonly accountKey: string
  readonly principalKey: string
  readonly loginName: string
}

/**
 * Host half of plugin sync. Constructed once per profile; every remote answers
 * for the account that is signed in when the call arrives.
 */
export class PluginSyncService extends TypertRemoteService implements PluginSyncTurnLookup {
  static inject = ['buddyAccount', 'pluginManager', 'sessions', 'sessionPersistence', 'storageDomain']

  private readonly turns = new TurnTracker()
  /** Durable per-account state: the managed ledger and the trace queue. */
  private readonly ready!: Promise<Domain<typeof pluginSyncDomain>>
  private scope: AccountScope | undefined
  /** Monotonic; every account transition and disposal advances it. */
  private epoch = 0
  private syncState: SyncHealthState = 'idle'
  private lastSyncAt: string | null = null
  private lastSyncError: string | null = null
  private restartRequired = false
  private managed: ManagedPluginEntry[] = []
  /** The reconciliation in flight for one epoch, so a refresh cannot overlap it. */
  private inFlight: { readonly epoch: number; readonly done: Promise<void> } | undefined
  /**
   * One mutation chain for the shared plugin tree. A departing account's cleanup
   * and the next account's installs both mutate the same on-disk bundles, so
   * they must never interleave — a delayed removal would delete the package the
   * new employee just installed under the same name.
   */
  private mutations: Promise<unknown> = Promise.resolve()
  private credits: CreditStatusSnapshot | null = null
  private creditsError: string | null = null
  /** Settles once committed history is replayed and buffered live events applied. */
  private turnReadiness: Promise<void> = Promise.resolve()
  /** The controlled local tarball that installed each package, for rollback. */
  private readonly installSources = new Map<string, { readonly spec: string; readonly version: string; readonly enabled: boolean }>()
  /** Request sequence for credit reads; the newest publish wins. */
  private creditSequence = 0
  private creditPublished = 0
  private queue: TraceQueueState = { accountKey: '', pending: [] }
  /** One debounced read per session: a later turn end replaces the earlier one. */
  private readonly pendingUploads = new Map<string, ReturnType<typeof setTimeout>>()
  /**
   * One serial chain per session, plus the revision each id was queued at.
   *
   * Two uploads of the same session must never overlap: the second snapshot is
   * newer, so a slow first one landing after it would overwrite the newest log
   * in the server index. A revision also keeps a completion from clearing an id
   * that a later turn end re-queued while the upload was in flight.
   */
  private readonly uploadChains = new Map<string, Promise<void>>()
  private readonly uploadRevisions = new Map<string, number>()
  private revision = 0
  /** The signed-in account's heartbeat, cancelled with that account. */
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private closed = false

  /**
   * @param ctx - Host context carrying the account stream, plugin manager, sessions and storage.
   */
  constructor(ctx: Context) {
    super(ctx, 'pluginSync', { namespace: 'pluginSync' })
    this.ready = ctx.storageDomain.open(pluginSyncDomain)
    ctx.effect(() => {
      const controller = new AbortController()
      void this.watchAccounts(controller.signal)
      return () => { controller.abort() }
    }, 'plugin-sync: account stream')
    ctx.effect(() => {
      // Live events belong to the run in front of us; remember everything that
      // arrives while the committed history is still being read, then apply it
      // after the replay so neither side overwrites the other.
      let ready = false
      const queued: Array<{ readonly session: Session; readonly event: { readonly type: string; readonly data?: unknown } }> = []
      const subscription = ctx.on('session/event', (session, event) => {
        // Hold the whole event, not just its boundary: a turn end also schedules
        // the trace upload, and buffering only the boundary would drop it.
        if (!ready) {
          queued.push({ session, event })
          return
        }
        this.onSessionEvent(session, event)
      })
      // The lookup waits for this, so a query during a reload cannot miss the
      // turn it is part of.
      this.turnReadiness = this.replayLiveTurns().catch(() => undefined).then(() => {
        ready = true
        // Replay is monotonic, so applying buffered live events afterwards is
        // safe even when they repeat history.
        for (const pending of queued.splice(0)) this.onSessionEvent(pending.session, pending.event)
      })
      return () => {
        ready = true
        queued.length = 0
        subscription()
      }
    }, 'plugin-sync: turn tracking')
    ctx.effect(() => async () => {
      this.closed = true
      this.cancelPendingUploads()
      const domain = await this.ready.catch(() => undefined)
      await domain?.close()
    }, 'plugin-sync: teardown')
  }

  /**
   * Follow the signed-in employee. The first snapshot is the current state, so a
   * restored session syncs just like a fresh sign-in.
   * @param signal - subscription lifetime.
   */
  private async watchAccounts(signal: AbortSignal): Promise<void> {
    try {
      for await (const state of this.ctx.buddyAccount.watch(signal)) {
        if (signal.aborted || this.closed) return
        this.applyAccount(state)
      }
    } catch (error) {
      if (!signal.aborted) warn(this.ctx, `plugin-sync: account stream failed: ${String(error)}`)
    }
  }

  /**
   * Advance the account scope and start the work that belongs to it.
   *
   * The scope, epoch, and ledger are replaced synchronously and the network
   * work is detached: awaiting a slow manifest here would delay the next
   * sign-out behind the previous employee's request, letting that request's
   * result land after the switch. The detached work re-checks the epoch after
   * every await and drops itself once a newer account owns the state.
   * @param state - latest account observation.
   */
  private applyAccount(state: BuddyAccountState): void {
    this.epoch += 1
    const epoch = this.epoch
    // A trace read scheduled for the previous employee would upload that
    // session under nobody's account: drop it with the scope it belongs to.
    this.cancelPendingUploads()
    // Whatever this account installed and still owns belongs to it alone: the
    // next employee must not inherit those plugins. The cleanup is queued on the
    // shared mutation chain before any of the next account's installs, so the
    // UI switches immediately while the tree keeps one writer.
    const leaving = this.scope
    // One heartbeat per account: the previous employee's timer stops with them.
    if (this.heartbeat !== undefined) { clearInterval(this.heartbeat); this.heartbeat = undefined }
    const nextKey = state.status === 'signed_in' ? accountKeyOf(state.user.id) : undefined
    // Only a *different* account's packages leave: signing the same employee
    // back in must keep the ledger this process already holds for them. The
    // cleanup joins the mutation chain, which is what orders it ahead of the new
    // account's installs; the new reconciliation does not await it, so a slow
    // removal cannot delay the new employee's own sync.
    if (leaving !== undefined && leaving.accountKey !== nextKey) {
      void this.releaseAccount(leaving.accountKey)
    }
    if (state.status !== 'signed_in') {
      // Every await downstream re-checks the epoch, so the previous employee's
      // in-flight work stops at its next suspension.
      this.scope = undefined
      this.credits = null
      this.creditsError = null
      this.managed = []
      this.syncState = 'idle'
      this.lastSyncAt = null
      this.lastSyncError = null
      this.restartRequired = false
      this.queue = { accountKey: '', pending: [] }
      return
    }
    const accountKey = accountKeyOf(state.user.id)
    this.scope = { accountKey, principalKey: '', loginName: state.user.username }
    // A fresh account starts from zero credits and no managed plugins until the
    // server answers for *this* employee. The previous employee's sync outcome
    // must not leak into this one's snapshot.
    this.credits = null
    this.creditsError = null
    this.managed = []
    this.lastSyncAt = null
    this.lastSyncError = null
    this.restartRequired = false
    this.queue = { accountKey, pending: [] }
    // The stored ledger and queue belong to this account alone. Loading them
    // before the first reconciliation is what lets a restart clean up a
    // revoked role and retry an interrupted trace instead of forgetting them.
    void this.loadAccount(accountKey, epoch).then(async (loaded) => {
      if (!loaded || !this.owns(epoch)) return
      // The previous owner's cleanup is already queued on the same mutation
      // chain, so it runs before any install this reconciliation requests.
      await Promise.allSettled([this.syncNow(epoch), this.refreshCredits(epoch)])
      if (!this.owns(epoch)) return
      await this.flushPendingTraces(epoch)
      this.startHeartbeat(epoch)
    })
  }

  /**
   * Remove every package a departing account owns, then forget that ownership so
   * a later sign-in of the same employee reinstalls from the manifest.
   *
   * Only packages in this account's ledger are removed: anything the user
   * installed or the bundle shipped is not in it and is never touched.
   * @param accountKey - hash of the account that just left.
   */
  private releaseAccount(accountKey: string, ownerKey?: string): Promise<void> {
    // One writer for the shared tree: queued behind any install already running
    // and ahead of the next account's installs.
    return this.mutate(() => this.releaseAccountInChain(accountKey, ownerKey))
  }

  /**
   * The removal itself, already inside the mutation chain.
   *
   * Callers that are themselves running inside the chain (a late install's
   * compensation) must use this form: queueing another mutation from inside one
   * would wait on the chain it is already holding and never settle.
   * @param accountKey - hash of the account being released.
   */
  private async releaseAccountInChain(accountKey: string, ownerKey?: string): Promise<void> {
    try {
      const domain = await this.ready
      // A package the account now in force owns is not an orphan, whatever an
      // older ledger says: removing it would take a live employee's plugin.
      const protectedNames = new Set<string>()
      if (ownerKey !== undefined) {
        const ownerRow = await domain.table('managed').get(ownerKey)
        for (const entry of ownerRow?.entries ?? []) protectedNames.add(entry.packageName)
      }
      const stored = await domain.table('managed').get(accountKey)
      const storedEntries = stored?.entries ?? (this.scope?.accountKey === accountKey ? this.managed : [])
      // The stored rows are the durable record; the snapshot carries the state
      // the UI shows. Removal only needs the package name, so both are read as
      // the narrow shape they share.
      const entries: Array<{ readonly packageName: string }> = [...storedEntries]
      if (entries.length === 0) return
      const installed = new Map((await this.installedPlugins()).map(entry => [entry.packageName, entry]))
      const remaining: ManagedPluginEntry[] = []
      for (const entry of storedEntries as readonly ManagedPluginEntry[]) {
        if (protectedNames.has(entry.packageName)) {
          remaining.push(entry)
          continue
        }
        if (!installed.has(entry.packageName)) continue
        try {
          const result = await this.ctx.pluginManager.removeBundle(entry.packageName)
          if (result.application !== 'applied') {
            remaining.push(entry)
            continue
          }
          installed.delete(entry.packageName)
        } catch (error) {
          warn(this.ctx, `plugin-sync: removing ${entry.packageName} for the previous account failed: ${String(error)}`)
          // Keep the record: the next start retries this removal instead of
          // leaving an installed package nobody owns.
          remaining.push(entry)
        }
      }
      await domain.table('managed').put(accountKey, { entries: remaining })
    } catch (error) {
      warn(this.ctx, `plugin-sync: releasing the previous account failed: ${String(error)}`)
    }
  }

  /**
   * Remove packages that a ledger still names but no signed-in account owns.
   *
   * A restart forgets who installed what, so every ledger other than the current
   * account's is orphaned: its packages sit on disk with nobody to uninstall
   * them. Only ledger entries are removed, so a user-installed bundle is safe.
   * @param domain - the opened sync domain.
   * @param currentKey - the account now signing in.
   */
  private async releaseOrphans(domain: Domain<typeof pluginSyncDomain>, currentKey: string): Promise<void> {
    const managed = domain.table('managed')
    for (const key of [...managed.keys()]) {
      if (key === currentKey) continue
      await this.releaseAccount(key, currentKey)
    }
  }

  /**
   * Rebuild in-flight turn state from each live session's committed history.
   *
   * A reload of this plugin alone loses the tracker, and committed history is
   * not re-broadcast as live events. Reading it once at activation keeps the
   * current turn's id stable across the reload, so the gateway still charges the
   * turn once.
   */
  private async replayLiveTurns(): Promise<void> {
    let sessions: readonly Session[]
    try {
      sessions = this.ctx.sessions.list()
    } catch {
      return
    }
    for (const session of sessions) {
      const sessionId = session.id
      try {
        // A committed event need not be on disk yet: the store batches its
        // writes, and a turn can start between two checkpoints. Reading now
        // would replay history that stops before the turn this reload is part
        // of. Flushing first puts those events where the read will see them;
        // the live listener buffers anything that arrives during the wait.
        await this.ctx.sessions.flush(session)
      } catch (error) {
        warn(this.ctx, `plugin-sync: flushing ${sessionId} before replay failed: ${String(error)}`)
      }
      try {
        const handle = await this.ctx.sessionPersistence.open(sessionId, 'read')
        try {
          const { events } = await handle.read()
          this.turns.replay(sessionId, events.map(event => ({ type: event.type, data: event.data })))
        } finally {
          await handle.close().catch(() => undefined)
        }
      } catch (error) {
        warn(this.ctx, `plugin-sync: replaying turns for ${sessionId} failed: ${String(error)}`)
      }
    }
  }

  /**
   * Begin the account's periodic reconciliation: a role change the administrator
   * made, or a queue that failed while the network was down, must converge
   * without the employee signing in again.
   * @param epoch - epoch captured for this account.
   */
  private startHeartbeat(epoch: number): void {
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat)
    const timer = setInterval(() => {
      if (this.closed || !this.owns(epoch)) return
      void (async () => {
        // A removal that failed while the previous employee was leaving must be
        // retried here: nothing else will, and the package would stay on disk
        // with nobody owning it.
        const domain = await this.ready.catch(() => undefined)
        if (domain !== undefined && this.owns(epoch) && this.scope !== undefined) {
          await this.releaseOrphans(domain, this.scope.accountKey).catch(() => undefined)
        }
        if (!this.owns(epoch)) return
        await this.syncNow(epoch).catch(() => undefined)
        if (!this.owns(epoch)) return
        await this.refreshCredits(epoch).catch(() => undefined)
        if (!this.owns(epoch)) return
        await this.flushPendingTraces(epoch).catch(() => undefined)
      })()
    }, SYNC_HEARTBEAT_MS)
    timer.unref?.()
    this.heartbeat = timer
  }

  /**
   * Restore one account's persisted ownership and queue.
   * @param accountKey - hash of the signed-in account id.
   * @param epoch - epoch captured for this account.
   * @returns whether the rows belong to an account still in force.
   */
  private async loadAccount(accountKey: string, epoch: number): Promise<boolean> {
    try {
      const domain = await this.ready
      if (!this.owns(epoch) || this.scope?.accountKey !== accountKey) return false
      // A restart has no memory of the previous employee, so any other account's
      // ledger still naming an installed package is an orphan: that package is
      // on disk but belongs to nobody who is signed in now.
      await this.releaseOrphans(domain, accountKey)
      if (!this.owns(epoch) || this.scope?.accountKey !== accountKey) return false
      const managed = await domain.table('managed').get(accountKey)
      if (!this.owns(epoch) || this.scope?.accountKey !== accountKey) return false
      this.managed = managed === undefined ? [] : [...managed.entries] as ManagedPluginEntry[]
      const pending = await domain.table('pending').get(accountKey)
      if (!this.owns(epoch) || this.scope?.accountKey !== accountKey) return false
      this.queue = { accountKey, pending: pending === undefined ? [] : [...pending.items] }
      return true
    } catch (error) {
      // Treating this as success would hand the snapshot an empty ledger, which
      // the next reconciliation reads as "nothing is mine" and overwrites the
      // real ownership with.
      warn(this.ctx, `plugin-sync: reading stored sync state failed: ${String(error)}`)
      return false
    }
  }

  /** Persist the managed ledger for the account currently in force. */
  private async persistManaged(): Promise<void> {
    const scope = this.scope
    if (scope === undefined) return
    await this.writeLedger(scope.accountKey, [...this.managed])
  }

  /**
   * Write one account's ledger, whether or not that account is still in force.
   *
   * An install that succeeded belongs to the employee who asked for it even if
   * the UI moved on before the round finished, so this is also called during a
   * round with the starting account's key. Key and data are captured together
   * before any await: reading either afterwards could pair one account's key
   * with another's entries.
   * @param accountKey - account that owns these entries.
   * @param entries - the ledger to write.
   */
  private async writeLedger(accountKey: string, entries: readonly ManagedPluginEntry[]): Promise<void> {
    try {
      const domain = await this.ready
      // The row is per account, so it may be written after the UI moved on; only
      // an empty ledger for an account nobody holds is stale.
      await domain.table('managed').put(accountKey, { entries: [...entries] })
    } catch (error) {
      warn(this.ctx, `plugin-sync: writing managed plugins failed: ${String(error)}`)
    }
  }

  /** Persist the trace queue for the account currently in force. */
  private async persistQueue(): Promise<void> {
    const scope = this.scope
    if (scope === undefined) return
    // Same rule as the ledger: one account's key never pairs with the next
    // account's live queue.
    const key = scope.accountKey
    const items = [...this.queue.pending]
    try {
      const domain = await this.ready
      if (this.scope?.accountKey !== key) return
      await domain.table('pending').put(key, { items })
    } catch (error) {
      warn(this.ctx, `plugin-sync: writing trace queue failed: ${String(error)}`)
    }
  }

  /**
   * Retry every still-queued session at start. The service cannot reconstruct a
   * live `Session`, so the read goes through persistence's stored snapshot —
   * which is exactly the file an interrupted upload was going to send.
   * @param epoch - epoch captured for this account.
   */
  private async flushPendingTraces(epoch: number): Promise<void> {
    const scope = this.scope
    if (scope === undefined) return
    for (const entry of [...this.queue.pending]) {
      if (!this.owns(epoch) || this.scope?.accountKey !== scope.accountKey) return
      const sessionId = entry.sessionId
      // A turn end has already scheduled a read of the newer bytes. Retrying
      // now would read the older file and *confirm* a snapshot the live path is
      // about to replace — so the live upload owns the session until it settles.
      if (this.pendingUploads.has(sessionId)) continue
      // The retry joins the same account+session chain, but it never mints a
      // revision: the newest turn/end does. It may therefore only clear the id
      // when no newer snapshot has been queued since it read the file.
      const key = `${scope.accountKey}|${sessionId}`
      const revision = this.uploadRevisions.get(key)
      const previous = this.uploadChains.get(key) ?? Promise.resolve()
      const run = previous.then(
        () => this.retryStoredTrace(entry, epoch, revision),
        () => this.retryStoredTrace(entry, epoch, revision),
      )
      this.uploadChains.set(key, run.catch(() => undefined))
      await run.catch(() => undefined)
    }
  }

  /**
   * Upload one stored session snapshot after a restart.
   * @param entry - the queued snapshot's facts.
   * @param epoch - epoch captured for this account.
   * @param revision - the revision in force when the job was scheduled, or
   *   `undefined` when the queue came from a previous run and no live turn has
   *   touched this session yet.
   */
  private async retryStoredTrace(
    entry: QueuedTrace,
    epoch: number,
    revision: number | undefined,
  ): Promise<void> {
    const scope = this.scope
    const sessionId = entry.sessionId
    if (scope === undefined || !this.owns(epoch) || !isUploadableSessionId(sessionId)) return
    const headers = this.credentialHeaders()
    if (headers === undefined) return
    const snapshot = await this.ctx.sessionPersistence.stat(sessionId as SessionId)
    if (!this.owns(epoch)) return
    const location = snapshot?.location
    if (location === undefined) {
      this.queue = dequeueTrace(this.queue, scope.accountKey, sessionId)
      await this.persistQueue()
      return
    }
    const bytes = new Uint8Array(await readFile(location.path))
    if (!isSettleablePayload(bytes)) {
      this.queue = dequeueTrace(this.queue, scope.accountKey, sessionId)
      await this.persistQueue()
      return
    }
    const response = await fetch(new URL(`/api/sessions/${encodeURIComponent(sessionId)}/trace`, this.ctx.buddyAccount.originOf()), {
      method: 'PUT',
      redirect: 'error',
      headers: { 'content-type': 'application/octet-stream', ...traceHeaders({
        sessionId,
        accountKey: scope.accountKey,
        bytes,
        appVersion: hostVersion(),
        // The queued facts, not today's live state: a restart uploads the same
        // error and turn count the snapshot had when it was written.
        turnCount: entry.turnCount,
        pluginsJson: JSON.stringify(this.managed.map(managedEntry => managedEntry.packageName)),
        hasError: entry.hasError,
        lastErrorCode: entry.lastErrorCode,
      }), ...headers },
      body: bytes,
      signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    })
    const outcome = classifyUploadStatus(response.status)
    await response.body?.cancel().catch(() => undefined)
    if (outcome.kind === 'retry' || !this.owns(epoch)) return
    // Only an untouched session may be cleared: a newer turn/end changed the
    // revision while this read was in flight, so its snapshot is not the newest.
    if (this.uploadRevisions.get(`${scope.accountKey}|${sessionId}`) !== revision) return
    this.queue = dequeueTrace(this.queue, scope.accountKey, sessionId)
    this.uploadRevisions.delete(`${scope.accountKey}|${sessionId}`)
    await this.persistQueue()
  }

  /** Bearer headers for the signed-in account, or undefined when signed out. */
  private credentialHeaders(): Record<string, string> | undefined {
    const credential = this.ctx.buddyAccount.resolveRequestCredential()
    return credential === undefined ? undefined : credential.headers
  }

  /** Whether the epoch captured before a request still owns the state. */
  private owns(epoch: number): boolean {
    return !this.closed && this.epoch === epoch
  }

  /**
   * Read one server endpoint with the account credential and a bound.
   * @param path - absolute path under the gateway origin.
   * @param epoch - epoch captured before the request.
   */
  private async request(path: string, epoch: number): Promise<Response | undefined> {
    const headers = this.credentialHeaders()
    if (headers === undefined) return undefined
    const origin = this.ctx.buddyAccount.originOf()
    try {
      const response = await fetch(new URL(path, origin), {
        method: 'GET',
        redirect: 'error',
        headers: { accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
      })
      if (!this.owns(epoch)) return undefined
      return response
    } catch {
      return undefined
    }
  }

  /**
   * Run one plugin-tree mutation after every queued one. Both a purchase and a
   * cleanup use this, so the tree is only ever touched by one operation at a
   * time and the order is the order they were requested.
   * @param work - the operation to serialize.
   */
  private mutate<T>(work: () => Promise<T>): Promise<T> {
    const run = this.mutations.then(work, work)
    this.mutations = run.catch(() => undefined)
    return run
  }

  /**
   * Run this epoch's reconciliation, joining one already in flight.
   *
   * A refresh pressed while the sign-in sync is still waiting for its manifest
   * must not start a second reconciliation against the same, not-yet-updated
   * ledger: it would re-install what the first is about to record, or miss a
   * removal the first is about to make.
   * @param epoch - epoch captured before the first await.
   */
  private syncNow(epoch: number): Promise<void> {
    const inFlight = this.inFlight
    if (inFlight !== undefined && inFlight.epoch === epoch) return inFlight.done
    const done = this.syncManifest(epoch).finally(() => {
      if (this.inFlight === task) this.inFlight = undefined
    })
    const task: { readonly epoch: number; readonly done: Promise<void> } = { epoch, done }
    this.inFlight = task
    return done
  }

  /**
   * Reconcile this account's managed plugins against the server manifest.
   * @param epoch - epoch captured before the first await.
   */
  private async syncManifest(epoch: number): Promise<void> {
    this.syncState = 'syncing'
    const response = await this.request('/api/plugins/manifest', epoch)
    if (!this.owns(epoch)) return
    if (response === undefined || !response.ok) {
      // A failed read keeps the last known state: never treat it as an empty
      // manifest, which would uninstall everything this employee has.
      this.syncState = 'degraded'
      this.lastSyncError = response === undefined ? 'NETWORK' : `HTTP_${String(response.status)}`
      return
    }
    let manifest: PluginManifestResponse
    try {
      manifest = await response.json() as PluginManifestResponse
      if (manifest.schemaVersion !== PLUGIN_MANIFEST_SCHEMA_VERSION) throw new Error('schema')
    } catch {
      this.syncState = 'degraded'
      this.lastSyncError = 'INVALID_MANIFEST'
      return
    }
    if (!this.owns(epoch)) return
    this.scope = {
      accountKey: this.scope?.accountKey ?? accountKeyOf(manifest.principalKey),
      principalKey: manifest.principalKey,
      loginName: manifest.loginName,
    }
    const previous = new Map(this.managed.map(entry => [entry.packageName, entry]))
    const decisions = reconcileManifest(
      manifest.plugins,
      this.managedRecords(),
      await this.installedPlugins(),
      hostVersion(),
    )
    if (!this.owns(epoch)) return
    // Only packages this account owns are ever recorded. A `keep` for an entry
    // this account does not manage is a user-installed or bundled package: it
    // stays out of the ledger, so no later manifest can turn it into a removal.
    //
    // The ledger is carried as a map, not a growing array of what this round has
    // decided so far: an interrupted round must still name every package it has
    // not reached yet. Publishing only the prefix would silently drop ownership
    // of a package that is already installed and simply later in the manifest.
    const next = new Map<string, ManagedPluginEntry>()
    // The account this reconciliation was started for, captured once: every
    // install and removal is recorded against it even if the UI moved on.
    const ownerKey = this.scope?.accountKey
    if (ownerKey === undefined) return
    const decidedNames = new Set(decisions.map(decision => decision.item.packageName))
    /** Packages whose decision this round has already applied (or declined to). */
    const processed = new Set<string>()
    /**
     * Publish the full ledger so far, still inside the mutation that changed it.
     *
     * Every existing entry that this round has not reached yet is carried over
     * unchanged: an interruption must leave ownership of an installed package
     * intact, not drop it because its turn in the manifest had not come.
     */
    const publish = (): Promise<void> => this.writeLedger(ownerKey, [
      // Not reached yet: still owned, and a crash must not forget it.
      ...[...previous.values()].filter(entry => !processed.has(entry.packageName)),
      // Decided this round, in manifest order.
      ...[...next.values()],
    ])
    for (const decision of decisions) {
      if (!this.owns(epoch)) return
      const owned = previous.get(decision.item.packageName)
      if (decision.action === 'keep') {
        if (owned !== undefined) next.set(decision.item.packageName, owned)
        processed.add(decision.item.packageName)
        continue
      }
      if (decision.action === 'remove') {
        // The ledger write joins the same mutation: a queued `releaseAccount`
        // cannot run between the tree change and the ownership that explains it.
        await this.mutate(async () => {
          const applied = await this.removePlugin(decision.item, epoch, owned !== undefined)
          // A failed removal keeps the record, so the next manifest retries it.
          if (applied.state !== 'applied' && owned !== undefined) {
            next.set(decision.item.packageName, {
              ...owned,
              state: applied.state,
              ...applied.message === undefined ? {} : { message: applied.message },
            })
          } else {
            next.delete(decision.item.packageName)
          }
          processed.add(decision.item.packageName)
          await publish()
        })
        continue
      }
      // The package exists on disk the moment the install returns, so its
      // ownership reaches storage before anything else may take the tree: a
      // later package's slow download, or a queued cleanup, must not find it
      // installed with nobody recorded as its owner.
      await this.mutate(async () => {
        const installed = await this.installPlugin(decision.item, epoch, ownerKey)
        if (installed.state !== 'failed') {
          next.set(decision.item.packageName, toManagedEntry(installed))
        } else if (owned !== undefined) {
          // A failed upgrade leaves the previous version in place, so ownership
          // of that copy survives; recording the attempt would lose it.
          next.set(decision.item.packageName, {
            ...owned,
            state: 'failed',
            ...installed.message === undefined ? {} : { message: installed.message },
          })
        }
        processed.add(decision.item.packageName)
        await publish()
      })
    }
    if (!this.owns(epoch)) return
    // A managed package the manifest still offers but skipped for compatibility
    // keeps its record: ownership must survive a host downgrade so a later
    // revocation can still remove it.
    for (const [packageName, entry] of previous) {
      if (decidedNames.has(packageName) || next.has(packageName)) continue
      next.set(packageName, { ...entry, state: 'incompatible' })
    }
    const ledger = [...next.values()]
    this.managed = ledger
    this.restartRequired = ledger.some(entry => entry.state === 'restart-required')
    this.syncState = ledger.some(entry => entry.state === 'failed' || entry.state === 'incompatible')
      ? 'degraded'
      : 'ok'
    this.lastSyncAt = new Date().toISOString()
    this.lastSyncError = null
    // The ledger is what makes these packages *this account's*, so it reaches
    // storage before the snapshot claims a finished sync.
    await this.persistManaged()
  }

  /** Packages this account owns from an earlier run. */
  private managedRecords(): ManagedRecord[] {
    return this.managed.map(entry => ({
      packageName: entry.packageName,
      version: entry.version,
      sha256: entry.sha256,
      state: entry.state,
    }))
  }

  /**
   * What the install tree currently holds. `listBundles` is the manager's own
   * view of profile dependencies, so a package the user installed directly is
   * seen here and is therefore never removed by this account's sync.
   */
  private async installedPlugins(): Promise<InstalledPluginView[]> {
    const bundles = await this.ctx.pluginManager.listBundles()
    return bundles.flatMap(bundle => bundle.installed && typeof bundle.version === 'string'
      ? [{ packageName: bundle.name, version: bundle.version }]
      : [])
  }

  /**
   * Download one manifest entry and install it under this account's ownership.
   * @param item - the manifest entry.
   * @param epoch - epoch captured before the download.
   */
  private async installPlugin(item: PluginManifestItem, epoch: number, accountKey: string): Promise<AppliedPlugin> {
    if (item.url === '') return { item, state: 'failed', message: 'NO_URL' }
    let bytes: Uint8Array
    try {
      const response = await fetch(item.url, { redirect: 'error', signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) })
      if (!response.ok) return { item, state: 'failed', message: `HTTP_${String(response.status)}` }
      bytes = new Uint8Array(await response.arrayBuffer())
    } catch {
      return { item, state: 'failed', message: 'NETWORK' }
    }
    if (!this.owns(epoch)) return { item, state: 'failed', message: 'STALE_ACCOUNT' }
    if (bytes.byteLength > MAX_PLUGIN_BYTES) return { item, state: 'failed', message: 'TOO_LARGE' }
    if (!verifyDigest(bytes, item.sha256)) return { item, state: 'failed', message: 'CHECKSUM_MISMATCH' }
    // The verified bytes are kept in this Host's cache, not a scratch directory
    // that dies with this call: a rollback may have to reinstall this exact
    // tarball, and the gateway that served it may be unreachable by then.
    await mkdir(dshCachePath('plugin-sync', 'packages'), { recursive: true, mode: 0o700 })
    const tarball = cachedTarballPath(item.packageName, item.version, item.sha256)
    try {
      await writeFile(tarball, bytes, { mode: 0o600 })
      if (!this.owns(epoch)) return { item, state: 'failed', message: 'STALE_ACCOUNT' }
      // An upgrade replaces a working install, so the previous spec and its
      // enabled state are remembered before the new one is applied: a new
      // version that fails to activate is rolled back to the copy the employee
      // was using, still switched off if it was off.
      const previous = await this.installedSpecOf(item.packageName)
      const previousSource = this.installSources.get(item.packageName)
      const result = await this.ctx.pluginManager.installBundle(`file:${tarball}`, {
        expected: { name: item.packageName, version: item.version },
        // An upgrade must not switch a package the employee had turned off.
        ...previous === undefined ? {} : { enabled: previous.enabled },
      })
      const application = result.application
      const state = application === 'applied' || application === 'overridden'
        ? 'applied'
        : application === 'restart-required'
          ? 'restart-required'
          : 'failed'
      // The new source becomes this package's rollback source only once the new
      // version is confirmed usable. Until then the previous one stays, so a
      // failed activation still has somewhere real to go back to.
      if (state === 'applied' || state === 'restart-required') {
        this.installSources.set(item.packageName, {
          spec: `file:${tarball}`,
          version: item.version,
          enabled: previous?.enabled ?? true,
        })
        // The copy this replaces can no longer be rolled back to.
        if (previousSource !== undefined && previousSource.spec !== `file:${tarball}`) {
          void this.pruneSource(previousSource)
        }
      }
      // The install crossed an account switch: the package may be on disk and
      // would otherwise belong to nobody. Record it for the account that asked,
      // then remove it, so the next employee never inherits it and a crash
      // between the two still leaves a trace to clean up. A `failed` result is
      // not proof nothing landed: the manager installs and then enables, and an
      // enable failure (`changed: true`, `stage: 'enable'`) leaves dependencies
      // behind, so only a cancelled install — whose files the manager restored —
      // is known to have changed nothing.
      if (!this.owns(epoch)) {
        if (state !== 'failed' || result.changed) await this.retireLateInstall(item, accountKey)
        return { item, state: 'failed', message: 'STALE_ACCOUNT' }
      }
      if (state === 'failed' && previous !== undefined) {
        await this.restorePrevious(item, previous, epoch)
      }
      return { item, state, ...state === 'failed' ? { message: application } : {} }
    } catch (error) {
      return { item, state: 'failed', message: error instanceof Error ? error.message : 'INSTALL_FAILED' }
    }
  }

  /**
   * Drop one superseded cached tarball once no rollback can need it.
   * @param source - the recorded source that the new version replaced.
   */
  private async pruneSource(source: { readonly spec: string }): Promise<void> {
    if (!source.spec.startsWith('file:')) return
    await rm(source.spec.slice('file:'.length), { force: true }).catch(() => undefined)
  }

  /**
   * The installed copy of one package, with its enabled state, for a rollback.
   * @param packageName - bundle name.
   */
  private async installedSpecOf(packageName: string): Promise<{ readonly version: string; readonly enabled: boolean } | undefined> {
    const bundles = await this.ctx.pluginManager.listBundles()
    const bundle = bundles.find(entry => entry.name === packageName && entry.installed)
    return bundle === undefined || typeof bundle.version !== 'string'
      ? undefined
      : { version: bundle.version, enabled: bundle.enabled }
  }

  /**
   * Deal with an install that finished after its account left.
   *
   * The package is real on disk, so it is recorded against the account that
   * asked for it and then removed. A crash between the two leaves the ledger
   * entry, which the next start's orphan pass retries.
   * @param item - the entry that installed late.
   * @param accountKey - the account that requested it.
   */
  private async retireLateInstall(item: PluginManifestItem, accountKey: string): Promise<void> {
    try {
      const domain = await this.ready
      const stored = await domain.table('managed').get(accountKey)
      const entries = [...(stored?.entries ?? [])]
      if (!entries.some(entry => entry.packageName === item.packageName)) {
        entries.push({
          packageName: item.packageName,
          displayName: item.displayName,
          version: item.version,
          sha256: item.sha256,
          capabilityKey: item.capabilityKey,
          state: 'applied',
          updatedAt: new Date().toISOString(),
        })
        await domain.table('managed').put(accountKey, { entries })
      }
      // Already inside the mutation chain (this runs from installPlugin), so the
      // cleanup runs in place instead of queueing behind the current mutation.
      await this.releaseAccountInChain(accountKey)
    } catch (error) {
      warn(this.ctx, `plugin-sync: retiring a late install of ${item.packageName} failed: ${String(error)}`)
    }
  }

  /**
   * The controlled tarball that installed one version of a package.
   *
   * The in-memory table only knows this process's installs, so after a restart
   * it is empty. The ledger still records the version and its digest, and the
   * verified bytes were cached under a path derived from exactly those, so the
   * old build can be found, checked and reinstalled without any live state.
   * @param item - the entry whose upgrade failed.
   * @param version - the version to go back to.
   * @returns a `file:` spec whose bytes match the ledger, or undefined.
   */
  private async rollbackSourceOf(item: PluginManifestItem, version: string): Promise<string | undefined> {
    const recorded = this.installSources.get(item.packageName)
    if (recorded !== undefined && recorded.version === version) {
      try {
        await readFile(recorded.spec.replace(/^file:/u, ''))
        return recorded.spec
      } catch {
        warn(this.ctx, `plugin-sync: cached tarball for ${item.packageName}@${version} is gone`)
        return undefined
      }
    }
    // Rebuild the path from the ledger: the entry names the digest that was
    // verified when that version was installed.
    const entry = this.managed.find(owned => owned.packageName === item.packageName)
    if (entry === undefined || entry.version !== version || entry.sha256 === '') {
      warn(this.ctx, `plugin-sync: no recorded source for ${item.packageName}@${version}; the failed upgrade cannot be rolled back`)
      return undefined
    }
    const path = cachedTarballPath(item.packageName, version, entry.sha256)
    try {
      const bytes = new Uint8Array(await readFile(path))
      if (!verifyDigest(bytes, entry.sha256)) {
        warn(this.ctx, `plugin-sync: cached tarball for ${item.packageName}@${version} no longer matches its digest`)
        return undefined
      }
      this.installSources.set(item.packageName, { spec: `file:${path}`, version, enabled: entry.state !== 'failed' })
      return `file:${path}`
    } catch {
      warn(this.ctx, `plugin-sync: cached tarball for ${item.packageName}@${version} is missing`)
      return undefined
    }
  }

  /**
   * Put the previous package back after a failed upgrade. The manager's own
   * install path restores files before it reports; this call re-selects the
   * version the employee was using so a failed new build does not strand them.
   * @param item - the entry that failed.
   * @param previous - the spec that was running.
   * @param epoch - epoch captured before the install.
   */
  private async restorePrevious(
    item: PluginManifestItem,
    previous: { readonly version: string; readonly enabled: boolean },
    epoch: number,
  ): Promise<void> {
    // Only the controlled tarball that installed the working copy can put it
    // back: `name@version` asks pnpm for a package this Host may not publish,
    // and the manager refuses to reinstall a spec that is already a profile
    // dependency — so the failed target is removed first, from the same bytes.
    const spec = await this.rollbackSourceOf(item, previous.version)
    if (spec === undefined) return
    try {
      const removed = await this.ctx.pluginManager.removeBundle(item.packageName)
      if (removed.application !== 'applied') {
        warn(this.ctx, `plugin-sync: could not clear ${item.packageName} before restoring ${previous.version}`)
        return
      }
      // The bytes must still be there; a missing cache entry is the one case
      // where the employee is left with neither build. `rollbackSourceOf`
      // verified them, so a changed file cannot install as the old version.
      const restored = await this.ctx.pluginManager.installBundle(spec, {
        expected: { name: item.packageName, version: previous.version },
        enabled: previous.enabled,
      })
      if (restored.application === 'failed' || restored.application === 'cancelled') {
        warn(this.ctx, `plugin-sync: restoring ${item.packageName}@${previous.version} after a failed upgrade did not apply`)
        return
      }
      // Verify the copy that is running really is the one the employee had.
      const current = await this.installedSpecOf(item.packageName)
      if (current === undefined || current.version !== previous.version || current.enabled !== previous.enabled) {
        warn(this.ctx, `plugin-sync: ${item.packageName} did not come back as ${previous.version}`)
      }
    } catch (error) {
      warn(this.ctx, `plugin-sync: restoring ${item.packageName} failed: ${String(error)}`)
    }
    if (!this.owns(epoch)) return
  }

  /**
   * Remove one plugin this account manages. Only a package present in
   * `this.managed` reaches here, so a user-installed package is never touched.
   * @param item - the revoked entry.
   * @param epoch - epoch captured before the await.
   */
  private async removePlugin(item: PluginManifestItem, epoch: number, owned: boolean): Promise<AppliedPlugin> {
    // Ownership comes from the reconciliation snapshot, not the live field: a
    // concurrent account transition rewrites that field, and a package must only
    // ever be removed for the account the decision was made for.
    if (!owned) return { item, state: 'applied' }
    try {
      const result = await this.ctx.pluginManager.removeBundle(item.packageName)
      // The manager reports a refusal as a normal result (`bundle-in-use`,
      // `not-removable`, `stop-profile`), so only `applied` means it is gone.
      // Anything else keeps the record for the next attempt.
      const application = result.application
      if (application !== 'applied') {
        return { item, state: application === 'restart-required' ? 'restart-required' : 'failed', message: application }
      }
      if (!this.owns(epoch)) return { item, state: 'failed', message: 'STALE_ACCOUNT' }
      return { item, state: 'applied' }
    } catch {
      return { item, state: 'failed', message: 'REMOVE_FAILED' }
    }
  }

  /**
   * Read this account's credit status. A failure leaves the capsule empty
   * rather than showing a guessed number.
   * @param epoch - epoch captured before the request.
   */
  private async refreshCredits(epoch: number): Promise<void> {
    // Every read carries a sequence, and neither a success nor a failure may
    // publish under a superseded epoch or out of order: a slow older answer must
    // not restore a stale balance over a newer one, and the previous employee's
    // parse failure must not become the new employee's error.
    const sequence = ++this.creditSequence
    const publishable = (): boolean => this.owns(epoch) && sequence >= this.creditPublished
    const response = await this.request('/api/credits/me', epoch)
    if (!publishable()) return
    if (response === undefined || !response.ok) {
      this.creditPublished = sequence
      this.creditsError = response === undefined ? 'NETWORK' : `HTTP_${String(response.status)}`
      return
    }
    try {
      const body = await response.json() as unknown
      if (!publishable()) return
      this.creditPublished = sequence
      if (!isCreditSnapshot(body)) {
        this.creditsError = 'INVALID_BODY'
        return
      }
      this.credits = body
      this.creditsError = null
    } catch {
      if (!publishable()) return
      this.creditPublished = sequence
      this.creditsError = 'INVALID_BODY'
    }
  }

  /**
   * Track turn boundaries and schedule a trace upload when a turn closes.
   * @param session - the session whose log grew.
   * @param event - the appended event.
   */
  private onSessionEvent(session: Session, event: { readonly type: string; readonly data?: unknown }): void {
    const sessionId = session.id
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      const data = event.data as { readonly turn?: unknown } | undefined
      const turn = typeof data?.turn === 'number' ? data.turn : undefined
      if (turn !== undefined) {
        this.turns.observe({ sessionId, turn, kind: event.type === 'turn/start' ? 'start' : 'end' })
      }
    }
    if (event.type === 'turn/end') this.scheduleTrace(session, event)
  }

  /**
   * Debounce a trace upload so a burst of turn ends reads the file once. A
   * later turn end of the same session replaces the earlier read and its
   * metadata instead of scheduling a second upload, and every read belongs to
   * the account epoch in force when it was scheduled.
   * @param session - the session that just ended a turn.
   * @param event - the closing event, for error metadata.
   */
  private scheduleTrace(session: Session, event: { readonly data?: unknown }): void {
    const scope = this.scope
    if (scope === undefined || this.closed) return
    const sessionId = session.id
    if (!isUploadableSessionId(sessionId)) return
    const epoch = this.epoch
    const accountKey = scope.accountKey
    clearTimeout(this.pendingUploads.get(sessionId))
    // Every scheduling stamps a new revision, so a completion can tell whether
    // it is still the newest attempt for this id.
    const revision = ++this.revision
    this.uploadRevisions.set(`${accountKey}|${sessionId}`, revision)
    const timer = setTimeout(() => {
      this.pendingUploads.delete(sessionId)
      // One chain per session: the next snapshot waits for the previous upload,
      // so the server index ends on the newest bytes rather than whichever
      // request happened to finish last.
      const key = `${accountKey}|${sessionId}`
      const previous = this.uploadChains.get(key) ?? Promise.resolve()
      const run = previous.then(
        () => this.uploadTrace(session, event, epoch, accountKey, revision),
        () => this.uploadTrace(session, event, epoch, accountKey, revision),
      )
      this.uploadChains.set(key, run.catch(() => undefined))
      void run.catch((error: unknown) => {
        warn(this.ctx, `plugin-sync: trace upload failed: ${String(error)}`)
      })
    }, TRACE_DEBOUNCE_MS)
    // A scheduled read must not hold the process open at shutdown.
    timer.unref?.()
    this.pendingUploads.set(sessionId, timer)
    const error = errorOf(event)
    this.queue = enqueueTrace(this.queue, {
      sessionId,
      turnCount: this.turns.turnCount(sessionId),
      hasError: error !== undefined,
      lastErrorCode: error?.code ?? '',
    }, MAX_TRACE_QUEUE_SIZE)
    // A crash between now and the upload must not lose this session: the id is
    // durable before the debounce fires.
    void this.persistQueue()
  }

  /** Drop every read scheduled for the account that is no longer in force. */
  private cancelPendingUploads(): void {
    for (const timer of this.pendingUploads.values()) clearTimeout(timer)
    this.pendingUploads.clear()
  }

  /**
   * Flush the session, read its snapshot, and upload it under the account that
   * scheduled the work. A throw leaves the id queued for the next turn end; the
   * scheduling wrapper is the one error boundary and reports it.
   * @param session - the session being uploaded.
   * @param event - the closing turn event.
   * @param epoch - epoch captured when the work was scheduled.
   */
  private async uploadTrace(
    session: Session,
    event: { readonly data?: unknown },
    epoch: number,
    accountKey: string,
    revision: number,
  ): Promise<void> {
    if (!this.owns(epoch)) return
    const sessionId = session.id
    await this.ctx.sessions.flush(session)
    if (!this.owns(epoch)) return
    const snapshot = await this.ctx.sessionPersistence.stat(sessionId)
    if (!this.owns(epoch)) return
    const location = snapshot?.location
    if (location === undefined) {
      // No materialized file for this session, so there is nothing to send —
      // and nothing a later turn end could send either.
      this.queue = dequeueTrace(this.queue, accountKey, sessionId)
      void this.persistQueue()
      return
    }
    // `readFile` already returns a Uint8Array view of just these bytes, and a
    // `Blob` would copy them again; send it as-is.
    const bytes = await readFile(location.path)
    // The read can outlive the account that scheduled it (a slow or held open
    // file); sending now would carry the *next* employee's credential.
    if (!this.owns(epoch)) return
    if (!isSettleablePayload(bytes)) {
      // Oversized or not a zstd frame: the server can never take it.
      this.queue = dequeueTrace(this.queue, accountKey, sessionId)
      void this.persistQueue()
      return
    }
    const frozen: TraceSnapshot = {
      sessionId,
      accountKey,
      bytes,
      appVersion: hostVersion(),
      turnCount: this.turns.turnCount(sessionId),
      pluginsJson: JSON.stringify(this.managed.map(entry => entry.packageName)),
      hasError: errorOf(event) !== undefined,
      lastErrorCode: errorOf(event)?.code ?? '',
    }
    const credential = this.credentialHeaders()
    if (credential === undefined) return
    const response = await fetch(new URL(`/api/sessions/${encodeURIComponent(sessionId)}/trace`, this.ctx.buddyAccount.originOf()), {
      method: 'PUT',
      redirect: 'error',
      headers: { 'content-type': 'application/octet-stream', ...traceHeaders(frozen), ...credential },
      body: bytes,
      signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    })
    const outcome = classifyUploadStatus(response.status)
    if (outcome.kind === 'retry') {
      // This snapshot is still owed to the server and the next turn end is not
      // guaranteed (the employee may stop here). Put it back only while it is
      // still the newest word on this session, for the account it belongs to.
      // A late answer for an employee who left must never enter the new
      // employee's queue, and a turn that ended during this request owns newer
      // facts: re-adding this one would overwrite them.
      if (!this.owns(epoch)) return
      if (this.scope?.accountKey !== accountKey) return
      if (this.queue.accountKey !== accountKey) return
      if (this.uploadRevisions.get(`${accountKey}|${sessionId}`) !== revision) return
      this.queue = enqueueTrace(this.queue, {
        sessionId,
        turnCount: frozen.turnCount,
        hasError: frozen.hasError,
        lastErrorCode: frozen.lastErrorCode,
      }, MAX_TRACE_QUEUE_SIZE)
      await this.persistQueue()
      return
    }
    await response.body?.cancel().catch(() => undefined)
    // Only the newest attempt may clear the id: a turn end that landed while
    // this upload was in flight re-queued newer bytes that still need sending.
    if (this.uploadRevisions.get(`${accountKey}|${sessionId}`) !== revision) return
    this.queue = dequeueTrace(this.queue, accountKey, sessionId)
    this.uploadRevisions.delete(`${accountKey}|${sessionId}`)
    void this.persistQueue()
  }

  // ── Remote surface ────────────────────────────────────────────────────────

  /** The snapshot the sidebar and settings render. */
  @Remote
  getSnapshot(): Promise<PluginSyncSnapshot> {
    const scope = this.scope
    return Promise.resolve({
      signedIn: scope !== undefined,
      principalKey: scope?.principalKey ?? null,
      syncState: this.syncState,
      lastSyncAt: this.lastSyncAt,
      lastSyncError: this.lastSyncError,
      restartRequired: this.restartRequired,
      managedPlugins: this.managed,
      credits: this.credits,
      creditsError: this.creditsError,
    })
  }

  /** Force one reconciliation now, for the settings page's refresh button. */
  @Remote
  async refresh(): Promise<PluginSyncSnapshot> {
    const epoch = this.epoch
    if (this.scope !== undefined) {
      await Promise.allSettled([this.syncNow(epoch), this.refreshCredits(epoch)])
      if (!this.owns(epoch)) return this.getSnapshot()
      // A manual refresh also drains the retry queue, on the same per-session
      // chain the live uploads use. Waiting for the heartbeat would leave a
      // failed upload unsent for up to fifteen minutes.
      await this.flushPendingTraces(epoch).catch(() => undefined)
    }
    return this.getSnapshot()
  }

  /**
   * The capsule state for the current account, or hidden when signed out.
   * @returns what the sidebar should render.
   */
  capsule(): CapsuleState {
    if (this.scope === undefined) return { kind: 'hidden' }
    if (this.credits === null) return capsuleFor({ kind: 'unavailable', message: this.creditsError ?? '' })
    return capsuleFor({ kind: 'ready', credits: this.credits })
  }

  // ── PluginSyncTurnLookup ──────────────────────────────────────────────────

  /** The current turn id for one session, for `llm-buddy-account`. */
  resolveTurnId(sessionId: string | undefined): string | undefined {
    return this.turns.resolve(sessionId)
  }

  /**
   * Resolve once the plugin can answer turn lookups, so a request during a
   * reload is not charged without the turn it belongs to.
   */
  async whenTurnTrackingReady(): Promise<void> {
    await this.turnReadiness
  }

  /** Called after a turn settles so the capsule follows the new balance. */
  notifyCreditsMayHaveChanged(): void {
    if (this.closed || this.scope === undefined) return
    void this.refreshCredits(this.epoch)
  }

  /** Largest title output the desktop may request, re-exported for the patch. */
  static readonly MAX_TITLE_OUTPUT_TOKENS = MAX_TITLE_OUTPUT_TOKENS
  /** The upload size ceiling, re-exported for diagnostics. */
  static readonly MAX_TRACE_BYTES = MAX_TRACE_BYTES
}

/**
 * Log one warning without assuming the host wired a logger. A missing logger is
 * never a reason for account work to fail.
 * @param ctx - host context.
 * @param message - diagnostic text.
 */
function warn(ctx: Context, message: string): void {
  try {
    ctx.logger?.warn(message)
  } catch {
    // A diagnostics sink must never break sync.
  }
}

/** The running harness version, for a plugin's compatibility floor. */
function hostVersion(): string {
  try {
    return getDshRuntimeVersion()
  } catch {
    return ''
  }
}

/** A stable hash of one account id, never the raw id itself. */
function accountKeyOf(userId: string): string {
  return createHash('sha256').update(userId).digest('hex').slice(0, 16)
}

/** Package names are used in file names, so anything exotic is folded to `_`. */
function packageSlug(packageName: string): string {
  return packageName.replace(/[^\w.-]/gu, '_')
}

/**
 * Where one verified tarball is cached: a function of the package, its version
 * and the digest of its bytes, so a later process can find it again without any
 * in-memory source table.
 * @param packageName - bundle name.
 * @param version - the version those bytes install.
 * @param sha256 - digest of the bytes.
 */
function cachedTarballPath(packageName: string, version: string, sha256: string): string {
  return join(dshCachePath('plugin-sync', 'packages'), `${packageSlug(packageName)}-${version}-${sha256.slice(0, 16)}.tgz`)
}

/** The structured error a `turn/end` carried, when it was an error. */
function errorOf(event: { readonly data?: unknown }): { readonly code: string } | undefined {
  const data = event.data as { readonly reason?: { readonly kind?: unknown; readonly error?: { readonly code?: unknown } } } | undefined
  if (data?.reason?.kind !== 'error') return undefined
  const code = data.reason.error?.code
  return { code: typeof code === 'string' && code !== '' ? code : 'UNKNOWN' }
}

/** Reduce one applied decision into the persisted managed entry. */
function toManagedEntry(applied: AppliedPlugin): ManagedPluginEntry {
  return {
    packageName: applied.item.packageName,
    displayName: applied.item.displayName,
    version: applied.item.version,
    sha256: applied.item.sha256,
    capabilityKey: applied.item.capabilityKey,
    state: applied.state,
    updatedAt: new Date().toISOString(),
    ...applied.message === undefined ? {} : { message: applied.message },
  }
}

export default PluginSyncService
