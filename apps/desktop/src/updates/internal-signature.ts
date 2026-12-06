/**
 * Verification for the internal (unsigned-installer) update channel.
 *
 * The public update chain trusts an Authenticode publisher name that only a
 * real certificate can produce. Internal builds have no certificate, so the
 * installer is authenticated by an Ed25519 signature over a fixed six-line
 * payload instead. Every decision here is fail-closed: a missing or malformed
 * input is a refusal, never a fallback to the library's default check.
 *
 * The signature covers the bytes that will actually be executed, so the file is
 * hashed from disk rather than from feed metadata — a cache entry whose bytes
 * differ from what was signed cannot pass, however the feed was written.
 *
 * @module updates/internal-signature
 */

import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import {
  ED25519_SIGNATURE_LENGTH,
  ED25519_SPKI_DER_LENGTH,
  INTERNAL_UPDATE_PAYLOAD_HEADER,
  INTERNAL_UPDATE_PUBLISHER_NAME,
  INTERNAL_UPDATE_SIGNATURE_FIELD,
  type InternalAppUpdateConfig,
  type InternalUpdateChannel,
  type InternalUpdatePayloadFields,
  type InternalUpdateVerificationTarget,
  type InternalUpdateVerifyResult,
} from './internal-update-contracts.ts'

/** The six lines signed for one artifact, UTF-8 with no trailing newline. */
export function internalUpdatePayload(fields: InternalUpdatePayloadFields): string {
  return [
    INTERNAL_UPDATE_PAYLOAD_HEADER,
    `channel=${fields.channel}`,
    `version=${fields.version}`,
    `file=${fields.file}`,
    `size=${String(fields.size)}`,
    `sha512=${fields.sha512}`,
  ].join('\n')
}

/**
 * Whether a base64 value decodes to exactly `length` bytes and re-encodes to
 * the same string. A non-canonical encoding is a refusal, not a normalisation.
 * @param value - base64 text.
 * @param length - required decoded length.
 */
export function isCanonicalBase64(value: string, length: number): boolean {
  if (typeof value !== 'string' || value === '') return false
  let bytes: Buffer
  try {
    bytes = Buffer.from(value, 'base64')
  } catch {
    return false
  }
  if (bytes.length !== length) return false
  return bytes.toString('base64') === value
}

/**
 * Parse the built-in public key, refusing anything that is not a 44-byte Ed25519
 * SPKI — including a valid key of another algorithm.
 * @param base64 - SPKI DER, base64.
 * @returns the key, or undefined when it is not usable.
 */
export function parseInternalUpdatePublicKey(base64: string): ReturnType<typeof createPublicKey> | undefined {
  if (!isCanonicalBase64(base64, ED25519_SPKI_DER_LENGTH)) return undefined
  let key: ReturnType<typeof createPublicKey>
  try {
    key = createPublicKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'spki' })
  } catch {
    return undefined
  }
  return key.asymmetricKeyType === 'ed25519' ? key : undefined
}

/**
 * Stream one file and report its exact size and canonical base64 SHA-512.
 * @param path - file to hash.
 */
export async function digestFile(path: string): Promise<{ readonly size: number; readonly sha512: string } | undefined> {
  const info = await stat(path).catch(() => undefined)
  if (info === undefined || !info.isFile()) return undefined
  const hash = createHash('sha512')
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path)
    stream.on('data', (chunk) => { hash.update(chunk) })
    stream.on('error', reject)
    stream.on('end', resolve)
  })
  return { size: info.size, sha512: hash.digest('base64') }
}

/**
 * Verify one downloaded artifact against its signing target.
 *
 * The check is total: the file must exist, its real byte length and SHA-512 must
 * equal the signed values, and the signature must verify against the payload
 * built from those same values. A mismatch anywhere is a refusal.
 * @param path - the artifact on disk.
 * @param target - what the feed claimed and signed.
 * @param publicKey - the built-in Ed25519 key.
 */
export async function verifyInternalUpdate(
  path: string,
  target: InternalUpdateVerificationTarget,
  publicKey: ReturnType<typeof createPublicKey>,
): Promise<InternalUpdateVerifyResult> {
  if (!isCanonicalBase64(target.signatureBase64, ED25519_SIGNATURE_LENGTH)) {
    return { ok: false, reason: 'signature-malformed' }
  }
  const digest = await digestFile(path)
  if (digest === undefined) return { ok: false, reason: 'file-missing' }
  if (digest.size !== target.expectedSize) return { ok: false, reason: 'size-mismatch' }
  if (digest.sha512 !== target.expectedSha512) return { ok: false, reason: 'sha512-mismatch' }
  const payload = Buffer.from(internalUpdatePayload({
    channel: target.channel,
    version: target.version,
    file: target.file,
    size: digest.size,
    sha512: digest.sha512,
  }), 'utf8')
  let valid: boolean
  try {
    valid = verifySignature(null, payload, publicKey, Buffer.from(target.signatureBase64, 'base64'))
  } catch {
    return { ok: false, reason: 'signature-invalid' }
  }
  return valid ? { ok: true, size: digest.size, sha512: digest.sha512 } : { ok: false, reason: 'signature-invalid' }
}

/** What this process learned about the internal update configuration. */
export interface InternalUpdateConfigRead {
  readonly kind: 'absent'
  readonly publicKeyBase64: string
  readonly key: ReturnType<typeof createPublicKey>
  readonly appUpdateYml: InternalAppUpdateConfig | undefined
  readonly problem: undefined
}

/**
 * Read and validate `app-update.yml` for the internal channel.
 *
 * A feed this verifier cannot describe is refused: the provider must be the
 * generic one this design uses, the origin must match the build's own gateway,
 * the channel must be one of the two published names, and the publisher name
 * must be the Ed25519 marker. Anything else would silently weaken the check.
 * @param raw - parsed YAML, or undefined when the file is missing.
 * @param expectedOrigin - the build's `BUDDY_AUTH_ORIGIN`.
 * @param channel - the channel this process selected.
 * @returns the configuration, or the reason it is unusable.
 */
export function readInternalAppUpdateConfig(
  raw: unknown,
  expectedOrigin: string,
  channel: InternalUpdateChannel,
): InternalAppUpdateConfig | { readonly problem: string } {
  if (raw === undefined || raw === null || typeof raw !== 'object') return { problem: 'app-update.yml is missing' }
  const record = raw as Record<string, unknown>
  if (record.provider !== 'generic') return { problem: 'app-update.yml has no generic provider' }
  const url = typeof record.url === 'string' ? record.url.replace(/\/+$/u, '') : ''
  if (url === '') return { problem: 'app-update.yml has no feed url' }
  const expected = `${expectedOrigin.replace(/\/+$/u, '')}/updates`
  if (url !== expected) return { problem: 'app-update.yml feed is not this deployment' }
  if (record.channel !== channel) return { problem: 'app-update.yml channel does not match the selected channel' }
  const publishers = record.publisherName
  const list = Array.isArray(publishers) ? publishers : publishers === undefined ? [] : [publishers]
  if (list.length !== 1 || list[0] !== INTERNAL_UPDATE_PUBLISHER_NAME) {
    return { problem: 'app-update.yml has no Shanqiao-Ed25519 publisher name' }
  }
  const cacheName = typeof record.updaterCacheDirName === 'string' ? record.updaterCacheDirName.trim() : ''
  if (cacheName === '') return { problem: 'app-update.yml has no updater cache directory' }
  return {
    provider: 'generic',
    url,
    channel,
    publisherName: [INTERNAL_UPDATE_PUBLISHER_NAME],
    updaterCacheDirName: cacheName,
  }
}

/** One validated feed entry: the installer this feed names, and its signed facts. */
export interface ParsedInternalUpdateTarget {
  readonly target: InternalUpdateVerificationTarget
}

/**
 * Turn one `UpdateInfo` into a signing target, refusing anything ambiguous.
 *
 * electron-updater prefers `files` over `path`, so both are considered and must
 * agree. The artifact must be a single-segment `.exe` under this deployment's
 * `/updates/`, carry a 64-byte base64 SHA-512, and the feed must carry the
 * Ed25519 signature field. Anything else is refused rather than guessed at.
 * @param info - the update the library reported.
 * @param channel - the channel this check used.
 * @param expectedOrigin - the build's gateway origin.
 * @returns the target, or the reason the feed is unusable.
 */
export function parseInternalUpdateTarget(
  info: unknown,
  channel: InternalUpdateChannel,
  expectedOrigin: string,
): ParsedInternalUpdateTarget | { readonly problem: string } {
  if (info === null || typeof info !== 'object') return { problem: 'feed entry is not an object' }
  const record = info as Record<string, unknown>
  const version = typeof record.version === 'string' ? record.version.trim() : ''
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(version)) return { problem: 'feed version is not a semver' }

  const files = Array.isArray(record.files) ? record.files.filter(entry => entry !== null && typeof entry === 'object') : []
  const installers = files.filter((entry) => {
    const url = (entry as Record<string, unknown>).url
    return typeof url === 'string' && (url.toLowerCase().split('?')[0] ?? '').endsWith('.exe')
  })
  if (installers.length > 1) return { problem: 'feed names more than one installer' }
  const file = installers[0] as Record<string, unknown> | undefined
  const pathUrl = typeof record.path === 'string' ? record.path : undefined
  if (file === undefined) return { problem: 'feed names no installer' }

  const fileUrl = typeof file.url === 'string' ? file.url : ''
  const origin = expectedOrigin.replace(/\/+$/u, '')
  // electron-updater writes `files[].url` as a bare file name and resolves it
  // against the feed (`<origin>/updates`), so both that form and a fully
  // qualified `/updates/<name>` are accepted — and nothing else is.
  const bareName = /^[^/\\]+$/u.test(fileUrl) ? fileUrl : undefined
  let parsed: URL
  try {
    parsed = new URL(bareName === undefined ? fileUrl : `updates/${bareName}`, `${origin}/`)
  } catch {
    return { problem: 'installer url is not a url' }
  }
  if (parsed.origin !== new URL(origin).origin) return { problem: 'installer is not from this origin' }
  if (!parsed.pathname.startsWith('/updates/')) return { problem: 'installer is not published under /updates/' }
  const segments = parsed.pathname.slice('/updates/'.length).split('/')
  if (segments.length !== 1) return { problem: 'installer path is not a single segment' }
  let name: string
  try {
    name = decodeURIComponent(segments[0] ?? '')
  } catch {
    return { problem: 'installer name is not decodable' }
  }
  if (name === '' || name.includes('/') || name.includes('\\') || name.includes('..') || !name.toLowerCase().endsWith('.exe')) {
    return { problem: 'installer name is not a published file name' }
  }
  // `path` duplicates the URL in electron-updater's model; if present it must
  // describe the same artifact, never a different one.
  if (pathUrl !== undefined && pathUrl !== fileUrl) return { problem: 'feed path and files disagree' }

  const size = Number(file.size)
  if (!Number.isSafeInteger(size) || size <= 0) return { problem: 'installer size is not a positive integer' }
  const sha512 = typeof file.sha512 === 'string' ? file.sha512 : ''
  if (!isCanonicalBase64(sha512, 64)) return { problem: 'installer sha512 is not canonical base64' }
  // The feed repeats these at the top level for older clients. When the
  // duplicate is present it must describe the same artifact; a feed edited to
  // carry two different digests is refused rather than resolved by preference.
  if (record.sha512 !== undefined) {
    if (typeof record.sha512 !== 'string' || record.sha512 !== sha512) {
      return { problem: 'feed top-level sha512 disagrees with files' }
    }
  }
  if (record.size !== undefined) {
    const topSize = Number(record.size)
    if (!Number.isSafeInteger(topSize) || topSize !== size) {
      return { problem: 'feed top-level size disagrees with files' }
    }
  }
  const rawSignature = record[INTERNAL_UPDATE_SIGNATURE_FIELD]
  const signatureBase64 = typeof rawSignature === 'string' ? rawSignature : ''
  if (!isCanonicalBase64(signatureBase64, ED25519_SIGNATURE_LENGTH)) return { problem: 'feed carries no usable signature' }

  return { target: { channel, version, file: name, expectedSize: size, expectedSha512: sha512, signatureBase64 } }
}

/**
 * The artifact electron-updater actually downloaded, wherever it decided to keep it.
 *
 * The library omits these private fields from its public types, and its cache
 * hit path never calls this module, so the path is read from the helper the
 * library itself populates. Both the temporary and the package file are tried.
 * @param updater - the process updater.
 */
export function downloadedUpdatePath(updater: object): string | undefined {
  const internal = updater as {
    downloadedUpdateHelper?: { _file?: unknown; _packageFile?: unknown } | null
  }
  const helper = internal.downloadedUpdateHelper
  for (const candidate of [helper?._file, helper?._packageFile]) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return undefined
}
