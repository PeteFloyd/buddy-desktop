/**
 * Internal (unsigned-installer) update packaging.
 *
 * A public release keeps `publish: null` and lets electron-builder write nothing.
 * An internal release has no certificate, so the updater feed is authenticated
 * by an Ed25519 key baked into the app instead. This module decides whether a
 * build is that kind, validates its inputs before any work starts, and writes
 * the `resources/app-update.yml` electron-updater reads at runtime.
 *
 * The file deliberately lives outside `app.asar` in `resources/`, which is where
 * the library looks for it; `publish` stays `null` so electron-builder's own
 * publish manager never writes a second, unsigned copy over it.
 *
 * @module scripts/internal-app-update-config
 */

import { createPublicKey } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** The metadata field a packaged build carries the key in. */
export const INTERNAL_UPDATE_PUBLIC_KEY_FIELD = 'dshBuddyUpdatePublicKey'
/** The publisher marker electron-updater compares against. */
export const INTERNAL_UPDATE_PUBLISHER = 'Shanqiao-Ed25519'
/** Legacy private default. */
export const INTERNAL_UPDATE_CHANNEL = 'nightly'
/** A 44-byte Ed25519 SPKI, base64. */
const ED25519_SPKI_DER_LENGTH = 44

/**
 * Whether one base64 value is a canonical 44-byte Ed25519 SPKI.
 * @param value - candidate key.
 */
export function isInternalUpdatePublicKey(value) {
  if (typeof value !== 'string' || value === '') return false
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== ED25519_SPKI_DER_LENGTH) return false
  if (bytes.toString('base64') !== value) return false
  try {
    return createPublicKey({ key: bytes, format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519'
  } catch {
    return false
  }
}

/**
 * Read the internal-update request out of the environment.
 *
 * A build is internal only when it is unsigned *and* names a public key. Naming
 * a key without an origin, or an origin without a usable key, is a mistake the
 * caller must surface at `--check` time rather than discover after packaging.
 * @param environment - packaging environment.
 * @param options - target facts.
 * @returns the request, or the reason it is invalid.
 */
export function resolveInternalUpdateRequest(environment, options) {
  const key = environment.BUDDY_UPDATE_PUBLIC_KEY?.trim() ?? ''
  const origin = environment.BUDDY_AUTH_ORIGIN?.trim() ?? ''
  const unsigned = environment.DSH_DESKTOP_UNSIGNED === '1'
  if (key === '' && environment.BUDDY_AUTH_ORIGIN === undefined && environment.BUDDY_UPDATE_PUBLIC_KEY === undefined) return { kind: 'absent' }
  if (!key) return { kind: 'invalid', reason: 'BUDDY_UPDATE_PUBLIC_KEY is required for private updates' }
  if (options.arch !== undefined && options.arch !== 'x64') return { kind: 'invalid', reason: 'private updates require Windows x64' }
  const channel = environment.DSH_DESKTOP_UPDATE_CHANNEL ?? INTERNAL_UPDATE_CHANNEL
  if (channel !== 'nightly' && channel !== 'stable') return { kind: 'invalid', reason: 'unsupported private channel' }
  if (!unsigned) return { kind: 'invalid', reason: 'BUDDY_UPDATE_PUBLIC_KEY only applies to an unsigned build' }
  if (!isInternalUpdatePublicKey(key)) {
    return { kind: 'invalid', reason: 'BUDDY_UPDATE_PUBLIC_KEY must be a 44-byte Ed25519 SPKI, base64' }
  }
  if (options.platform !== 'win32') {
    return { kind: 'invalid', reason: 'BUDDY_UPDATE_PUBLIC_KEY applies only to a Windows build' }
  }
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return { kind: 'invalid', reason: 'BUDDY_AUTH_ORIGIN must be an absolute http(s) origin' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { kind: 'invalid', reason: 'BUDDY_AUTH_ORIGIN must be an absolute http(s) origin' }
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    return { kind: 'invalid', reason: 'BUDDY_AUTH_ORIGIN must be an origin without a path' }
  }
  return { kind: 'internal', publicKey: key, origin: parsed.origin, channel }
}

/**
 * The `resources/app-update.yml` body for an internal build.
 * @param request - the validated internal request.
 * @param updaterCacheDirName - electron-builder's own cache directory name.
 */
export function renderInternalAppUpdateConfig(request, updaterCacheDirName) {
  return [
    'provider: generic',
    `url: ${request.origin}/updates`,
    `channel: ${request.channel}`,
    'publisherName:',
    `  - ${INTERNAL_UPDATE_PUBLISHER}`,
    `updaterCacheDirName: ${updaterCacheDirName}`,
    '',
  ].join('\n')
}

/**
 * Write the config beside the packaged app, where the runtime looks for it.
 * @param resourcesDir - `context.packager.getResourcesDir(context.appOutDir)`.
 * @param request - the validated internal request.
 * @param updaterCacheDirName - electron-builder's own cache directory name.
 */
export async function writeInternalAppUpdateConfig(resourcesDir, request, updaterCacheDirName) {
  await mkdir(resourcesDir, { recursive: true })
  await writeFile(join(resourcesDir, 'app-update.yml'),
    renderInternalAppUpdateConfig(request, updaterCacheDirName), { encoding: 'utf8', mode: 0o600 })
}
