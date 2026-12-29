/**
 * Boot-time assembly of the internal update gate.
 *
 * A packaged build either carries the update public key metadata or it does
 * not. When it does, the promise is that *every* installer this process runs is
 * Ed25519-signed, so anything missing — the key, `app-update.yml`, the
 * publisher marker, the gateway origin — is a configuration error that suspends
 * updates. Returning `undefined` for that case would silently weaken the check,
 * which is exactly the failure this module exists to prevent.
 *
 * @module updates/internal-update-setup
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { load as parseYaml } from 'js-yaml'
import type { InternalUpdateGate } from '../update-coordinator.ts'
import { INTERNAL_UPDATE_PUBLIC_KEY_METADATA_FIELD } from './internal-update-contracts.ts'
import {
  parseInternalUpdatePublicKey,
  parseInternalUpdateTarget,
  readInternalAppUpdateConfig,
  verifyInternalUpdate,
} from './internal-signature.ts'

/** The signer metadata this build carries, if any. */
interface AppManifest {
  readonly dshDesktopUpdateChannel?: unknown
  readonly [INTERNAL_UPDATE_PUBLIC_KEY_METADATA_FIELD]?: unknown
}

export type InternalUpdateSetup =
  | { readonly kind: 'absent' }
  | { readonly kind: 'configured'; readonly channel: 'stable' | 'nightly'; readonly gate: InternalUpdateGate }
  | { readonly kind: 'invalid'; readonly detail: string }

/** Where electron-updater reads its feed configuration from. */
function appUpdateYmlPath(): string {
  return join(process.resourcesPath, 'app-update.yml')
}

/**
 * Decide whether this build uses the internal chain, and build its gate.
 *
 * Never throws: a bad configuration is reported as `invalid` so the caller can
 * suspend updates with a safe message instead of crashing the window.
 * @param manifest - parsed `app.asar/package.json`.
 * @param packagedOrigin - the `dshBuddyAuthOrigin` this build carries, if any.
 * @param packaged - whether the app is running from an installed bundle.
 * @param readYaml - overridable reader, for tests.
 */
export function readInternalUpdateSetup(
  manifest: unknown,
  packagedOrigin: string | undefined,
  packaged: boolean,
  readYaml: (path: string) => unknown = defaultReadYaml,
): InternalUpdateSetup {
  const record = (manifest !== null && typeof manifest === 'object' ? manifest : {}) as AppManifest
  const declared = record[INTERNAL_UPDATE_PUBLIC_KEY_METADATA_FIELD]
  if (declared === undefined && packagedOrigin === undefined && !('dshBuddyAuthOrigin' in record)
      && !(INTERNAL_UPDATE_PUBLIC_KEY_METADATA_FIELD in record)) return { kind: 'absent' }
  const channel = record.dshDesktopUpdateChannel === undefined ? 'nightly' : record.dshDesktopUpdateChannel
  if (channel !== 'stable' && channel !== 'nightly') return { kind: 'invalid', detail: 'unsupported private update channel' }
  // From here on the build has promised signed updates: every failure is fatal
  // for the update feature rather than a fallback.
  if (!packaged) return { kind: 'invalid', detail: 'internal update key is present in an unpackaged build' }
  if (typeof declared !== 'string' || declared.trim() === '') {
    return { kind: 'invalid', detail: 'internal update key metadata is empty' }
  }
  const key = parseInternalUpdatePublicKey(declared.trim())
  if (key === undefined) return { kind: 'invalid', detail: 'internal update key is not an Ed25519 SPKI' }
  const origin = packagedOrigin?.trim() ?? ''
  if (origin === '') return { kind: 'invalid', detail: 'internal update build has no gateway origin' }

  let raw: unknown
  try {
    raw = readYaml(appUpdateYmlPath())
  } catch {
    return { kind: 'invalid', detail: 'internal update build has no app-update.yml' }
  }
  if (raw === undefined || raw === null) {
    return { kind: 'invalid', detail: 'internal update build has no app-update.yml' }
  }
  const base = readInternalAppUpdateConfig(raw, origin, channel)
  if ('problem' in base) return { kind: 'invalid', detail: base.problem }

  const gate: InternalUpdateGate = {
    readTarget(info, channel) {
      // The signature names the channel it was issued for, so a nightly target
      // can never satisfy a stable selection (or the reverse).
      if (channel !== 'stable' && channel !== 'nightly') return { problem: 'unsupported private channel' }
      return parseInternalUpdateTarget(info, channel, origin)
    },
    async verify(path, target) {
      const result = await verifyInternalUpdate(path, target, key)
      return result.ok ? { ok: true } : { ok: false, reason: result.reason }
    },
  }
  return { kind: 'configured', gate, channel }
}

/** Read one YAML document from disk. */
function defaultReadYaml(path: string): unknown {
  return parseYaml(readFileSync(path, 'utf8'))
}

/**
 * Read the build's own gateway origin from its packaged manifest.
 *
 * This is deliberately independent of the process environment: an operator's
 * `BUDDY_AUTH_ORIGIN` decides whether the Host needs this default, and must
 * never make a packaged value look absent to the update check.
 * @param manifest - parsed `app.asar/package.json`.
 * @returns the trimmed origin, or undefined when the build carries none.
 */
export function packagedAuthOriginOf(manifest: unknown): string | undefined {
  if (manifest === null || typeof manifest !== 'object') return undefined
  if (!('dshBuddyAuthOrigin' in manifest)) return undefined
  const value = (manifest as { dshBuddyAuthOrigin?: unknown }).dshBuddyAuthOrigin
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}
