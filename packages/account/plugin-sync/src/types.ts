/** Complete owner-only state. Sequence numbers order frames within a Host lifetime. */
export interface CreditBalance {
  principalKey: string
  enabled: boolean
  remaining: number
  remainingRequests: number
  dailyLimit: number
  canRequest: boolean
  resetAt: string
  exempt: boolean
}

/** Target and actual application outcome for one granted capability. */
export interface Capability {
  packageName: string
  version: string
  displayName: string
  hasClientUi: boolean
  required: boolean
  restoredVersion?: string
  status: 'waiting' | 'download' | 'verify' | 'install' | 'client' | 'applied' | 'conflict' | 'disabled' | 'unavailable' | 'failed' | 'restart-required'
  detail: string
}

/** A selection is valid only for the displayed release generation. */
export interface PendingUpdate {
  packageName: string
  displayName: string
  hasClientUi: boolean
  from: string
  version: string
  releaseNote: string
}

/** One window's settled entry observation, correlated even when A reuses a prior revision. */
export interface ClientReceipt {
  windowId: string
  epoch: number
  operationId: string
  packageName: string
  graphRevision: string
  entryRevision: string
  failure: string
}

/** Full snapshot sent on subscription and after each change. */
export interface PluginSyncSnapshot {
  userId: string
  sequence: number
  epoch: number
  operationId: string
  generation: number
  phase: 'idle' | 'checking' | 'initial-installing' | 'ready' | 'updates-available' | 'updating' | 'error'
  restartRequired: boolean
  restartReason: string
  canEnterApp: boolean
  cancelled: boolean
  updated: number
  error: string
  credits: CreditBalance | null
  capabilities: Capability[]
  pendingUpdates: PendingUpdate[]
  dismissed: boolean
  progress: { stage: string; packageName: string; received: number; total: number; ready: number; required: number }
  awaitingClient: ClientReceipt | null
  receipts: ClientReceipt[]
}
