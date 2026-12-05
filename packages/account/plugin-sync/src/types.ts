/**
 * Host-side value shapes for `@deepseek-ai/dsh-plugin-sync`. Wire contracts
 * live in the frozen `contracts.ts`; these are the inputs and decisions the
 * Host computes, kept separate so each module stays testable without a Context.
 */

import type {
  CreditStatusSnapshot,
  ManagedPluginApplyState,
  PluginManifestItem,
} from './contracts.ts'

export type * from './contracts.ts'

/** One account observation, reduced to what sync and upload actually need. */
export interface AccountView {
  readonly userId: string
  readonly username: string
  /** Stable per-account hash; never the raw id. */
  readonly accountKey: string
}

/** A managed plugin as the local (installed) side sees it. */
export interface InstalledPluginView {
  readonly packageName: string
  readonly version: string
}

/** Outcome of one manifest reconciliation for a single plugin. */
export interface SyncDecision {
  readonly item: PluginManifestItem
  /** `install` to add or upgrade, `keep` when already current, `remove` when revoked. */
  readonly action: 'install' | 'keep' | 'remove'
}

/** A download that resolved and passed its digest check. */
export interface DownloadResult {
  readonly bytes: Uint8Array
  readonly sha256: string
}

/** What one managed entry looks like after an attempt. */
export interface AppliedPlugin {
  readonly item: PluginManifestItem
  readonly state: ManagedPluginApplyState
  readonly message?: string
}

/** One finished trace read, with the metadata frozen at read time. */
export interface TraceSnapshot {
  readonly sessionId: string
  readonly accountKey: string
  readonly bytes: Uint8Array
  readonly appVersion: string
  readonly turnCount: number
  readonly pluginsJson: string
  readonly hasError: boolean
  readonly lastErrorCode: string
}

/** Final outcome of one upload attempt, before it leaves the queue. */
export type UploadOutcome =
  | { readonly kind: 'ok' }
  /** Retryable: network, timeout, or a 5xx. */
  | { readonly kind: 'retry'; readonly reason: string }
  /** Terminal: the server will never accept this payload. */
  | { readonly kind: 'drop'; readonly reason: string }

/** Credits as the client renders them, or why they could not be read. */
export type CreditsView =
  | { readonly kind: 'ready'; readonly credits: CreditStatusSnapshot }
  | { readonly kind: 'unavailable'; readonly message: string }
