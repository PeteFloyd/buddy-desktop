/**
 * Frozen cross-module contracts and wire constants for Wave M1-C
 * (Shanqiao internal Ed25519 update verification & feed metadata).
 *
 * Pure types and protocol constants only — zero I/O, zero business logic.
 * Locked via `wf-boundary --freeze` before Step 4 implementation.
 */

export const INTERNAL_UPDATE_PAYLOAD_HEADER = 'shanqiao-desktop-update-v1' as const
export const INTERNAL_UPDATE_PUBLISHER_NAME = 'Shanqiao-Ed25519' as const
export const INTERNAL_UPDATE_PUBLIC_KEY_METADATA_FIELD = 'dshBuddyUpdatePublicKey' as const
export const INTERNAL_UPDATE_SIGNATURE_FIELD = 'shanqiaoSignature' as const
export const INTERNAL_UPDATE_FEED_PATH = '/updates' as const
export const ED25519_SPKI_DER_LENGTH = 44 as const
export const ED25519_SIGNATURE_LENGTH = 64 as const

export type InternalUpdateChannel = 'nightly' | 'stable'

export interface InternalUpdatePayloadFields {
  readonly channel: InternalUpdateChannel
  readonly version: string
  readonly file: string
  readonly size: number
  readonly sha512: string
}

export interface InternalUpdateVerificationTarget {
  readonly channel: InternalUpdateChannel
  readonly version: string
  readonly file: string
  readonly expectedSize: number
  readonly expectedSha512: string
  readonly signatureBase64: string
}

export interface InternalAppUpdateConfig {
  readonly provider: 'generic'
  readonly url: string
  readonly channel: InternalUpdateChannel
  readonly publisherName: readonly [typeof INTERNAL_UPDATE_PUBLISHER_NAME]
  readonly updaterCacheDirName: string
}

export type InternalUpdateVerifyResult =
  | { readonly ok: true; readonly size: number; readonly sha512: string }
  | { readonly ok: false; readonly reason: string }
