/**
 * Frozen cross-module contracts and wire constants for Wave M1-B
 * (`@deepseek-ai/dsh-plugin-sync` & `llm-buddy-account` integration).
 *
 * Pure types and protocol constants only — zero I/O, zero business logic.
 * Locked via `wf-boundary --freeze` before Step 4 implementation.
 * Aligned 1:1 with `buddy-auth-server/src/platform/contracts.ts`.
 */

// ── 1. HTTP Headers & Protocol Limits ────────────────────────────────────────

export const TURN_ID_HEADER = 'x-buddy-turn-id' as const
export const REQUEST_KIND_HEADER = 'x-buddy-request-kind' as const
export const REQUEST_KIND_TITLE = 'title' as const

export const TRACE_HEADER_APP_VERSION = 'x-buddy-app-version' as const
export const TRACE_HEADER_TURN_COUNT = 'x-buddy-turn-count' as const
export const TRACE_HEADER_PLUGINS = 'x-buddy-plugins' as const
export const TRACE_HEADER_HAS_ERROR = 'x-buddy-has-error' as const
export const TRACE_HEADER_ERROR_CODE = 'x-buddy-error-code' as const

export const PLUGIN_MANIFEST_SCHEMA_VERSION = 1 as const
export const MAX_TRACE_BYTES = 20 * 1024 * 1024
export const MAX_TRACE_QUEUE_SIZE = 50
export const MAX_TITLE_OUTPUT_TOKENS = 64
export const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{3,95}$/u

// ── 2. Server Wire Contracts (Mirror of M1-A buddy-auth-server) ──────────────

export type PluginInstallMode = 'required' | 'optional'

export interface PluginManifestItem {
  readonly packageName: string
  readonly displayName: string
  readonly version: string
  readonly url: string
  readonly sha256: string
  readonly capabilityKey: string
  readonly installMode: PluginInstallMode
  readonly minDshVersion: string
}

export interface PluginManifestResponse {
  readonly schemaVersion: 1
  readonly principalKey: string
  readonly loginName: string
  readonly plugins: readonly PluginManifestItem[]
}

export interface CreditStatusSnapshot {
  readonly enabled: boolean
  readonly dailyLimit: number
  readonly requestCost: number
  readonly timezone: string
  readonly principalKey: string
  readonly usageDate: string
  readonly resetAt: string
  readonly exempt: boolean
  readonly simulatingNonAdmin: boolean
  readonly consumed: number
  readonly adjustment: number
  readonly remaining: number
  readonly remainingRequests: number
  readonly canRequest: boolean
}

// ── 3. Managed Plugin Ledger & Sync Status Snapshot (Client Remote View) ─────

export type ManagedPluginApplyState =
  | 'applied'
  | 'restart-required'
  | 'incompatible'
  | 'failed'

export interface ManagedPluginEntry {
  readonly packageName: string
  readonly displayName: string
  readonly version: string
  readonly sha256: string
  readonly capabilityKey: string
  readonly state: ManagedPluginApplyState
  readonly updatedAt: string
  readonly message?: string
}

export type SyncHealthState = 'idle' | 'syncing' | 'ok' | 'degraded'

export interface PluginSyncSnapshot {
  readonly signedIn: boolean
  readonly principalKey: string | null
  readonly syncState: SyncHealthState
  readonly lastSyncAt: string | null
  readonly lastSyncError: string | null
  readonly restartRequired: boolean
  readonly managedPlugins: readonly ManagedPluginEntry[]
  readonly credits: CreditStatusSnapshot | null
  readonly creditsError: string | null
}

// ── 4. Cross-Package Optional Service Seam (llm-buddy-account -> plugin-sync) ─

/**
 * Minimal read-only lookup exposed on Cordis Context (`ctx.get('pluginSync')`)
 * so `llm-buddy-account` can attach `x-buddy-turn-id` and notify post-turn
 * credit refresh without circular package dependencies.
 */
export interface PluginSyncTurnLookup {
  resolveTurnId(sessionId: string | undefined): string | undefined
  notifyCreditsMayHaveChanged(): void
}
