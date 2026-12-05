/**
 * Durable per-account sync state, so ownership survives a restart.
 *
 * The managed ledger is what makes a package *this employee's*: without it, a
 * restart would forget which installed bundles plugin sync added and could
 * never clean up a revoked role, while a re-login would have no way to tell an
 * owned package from one the user installed by hand. The pending queue is the
 * same for traces: a session whose upload was interrupted must be retried on
 * the next start, not silently dropped.
 */
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'

/** One package this account owns, with the content digest that was installed. */
export interface ManagedPluginRecord {
  readonly packageName: string
  readonly displayName: string
  readonly version: string
  readonly sha256: string
  readonly capabilityKey: string
  readonly state: string
  readonly updatedAt: string
  readonly message?: string | undefined
}

/** One account's managed set; the storage key is a hash of the account id. */
export interface ManagedPlugins {
  readonly entries: readonly ManagedPluginRecord[]
}

/** One queued session, with the turn facts its index row must keep. */
export interface PendingTrace {
  readonly sessionId: string
  /** Turns started when the snapshot was taken, for `x-buddy-turn-count`. */
  readonly turnCount: number
  readonly hasError: boolean
  readonly lastErrorCode: string
}

/** One account's trace work that has not been confirmed yet. */
export interface PendingTraces {
  readonly items: readonly PendingTrace[]
}

const managedSchema = z.object({
  entries: z.array(z.object({
    packageName: z.string(),
    displayName: z.string(),
    version: z.string(),
    sha256: z.string(),
    capabilityKey: z.string(),
    state: z.string(),
    updatedAt: z.string(),
    message: z.string().optional(),
  })),
})

const pendingSchema = z.object({
  items: z.array(z.object({
    sessionId: z.string(),
    turnCount: z.number().int().nonnegative(),
    hasError: z.boolean(),
    lastErrorCode: z.string(),
  })),
})

/**
 * Account-keyed sync state. Both tables are keyed by the account hash, never by
 * the raw user id, so one employee's rows are unreachable from another's.
 */
export const pluginSyncDomain = defineDomain({
  name: 'plugin_sync',
  version: 1,
  tables: {
    managed: domainTable<string, ManagedPlugins>(managedSchema),
    pending: domainTable<string, PendingTraces>(pendingSchema),
  },
})
