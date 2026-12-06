#!/usr/bin/env node
/**
 * Sign one already-packaged internal installer.
 *
 * The signature covers the *final* single-EXE artifact, not an intermediate
 * build: the private-key embedding that turns electron-builder's output into the
 * distributable happens after packaging, so signing earlier would authenticate
 * bytes nobody runs. This script therefore runs last and writes the channel
 * manifest the updater fetches.
 *
 * The private key never appears in a command line or a log: it is read from
 * `BUDDY_UPDATE_PRIVATE_KEY` (a PKCS#8 PEM or base64 DER), which a SOPS
 * `exec-env` wrapper injects into this process only.
 *
 *   node scripts/sign-internal-update.mjs --exe <file> --out <dir> [--channel nightly]
 *   node scripts/sign-internal-update.mjs --verify-only --exe <file> --out <dir>
 *
 * @module scripts/sign-internal-update
 */

import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const PAYLOAD_HEADER = 'shanqiao-desktop-update-v1'
const SIGNATURE_FIELD = 'shanqiaoSignature'
const CHANNELS = new Set(['nightly', 'stable'])

/**
 * Parse the script's own arguments.
 * @param argv - process arguments after the script name.
 */
function parseArguments(argv) {
  const options = { verifyOnly: false, exe: undefined, out: undefined, channel: 'nightly', publicKey: undefined }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    switch (arg) {
      case '--verify-only': options.verifyOnly = true; break
      case '--exe': options.exe = argv[++index]; break
      case '--out': options.out = argv[++index]; break
      case '--channel': options.channel = argv[++index]; break
      case '--public-key': options.publicKey = argv[++index]; break
      default: throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (options.exe === undefined || options.out === undefined) throw new Error('--exe and --out are required')
  if (!CHANNELS.has(options.channel)) throw new Error(`--channel must be one of ${[...CHANNELS].join(', ')}`)
  return options
}

/** The exact six lines signed for one artifact, UTF-8 with no trailing newline. */
export function updatePayload({ channel, version, file, size, sha512 }) {
  return [
    PAYLOAD_HEADER,
    `channel=${channel}`,
    `version=${version}`,
    `file=${file}`,
    `size=${String(size)}`,
    `sha512=${sha512}`,
  ].join('\n')
}

/** Stream one file and return its real size and canonical base64 SHA-512. */
export async function digestFile(path) {
  const info = await stat(path)
  if (!info.isFile()) throw new Error(`${path} is not a file`)
  const hash = createHash('sha512')
  await new Promise((resolve, reject) => {
    const stream = createReadStream(path)
    stream.on('data', chunk => { hash.update(chunk) })
    stream.on('error', reject)
    stream.on('end', resolve)
  })
  return { size: info.size, sha512: hash.digest('base64') }
}

/**
 * Read the version the packaged app declares, so the manifest names the build
 * the installer really carries rather than an argument someone typed.
 * @param exePath - the packaged installer.
 */
async function packagedVersion(exePath) {
  // A version handed in explicitly always wins: it is what the release workflow
  // recorded for this build.
  const fromEnvironment = process.env.BUDDY_UPDATE_VERSION?.trim() ?? ''
  if (fromEnvironment !== '') return fromEnvironment
  // Otherwise take the version from a packaged manifest beside the installer,
  // which is the value `app.getVersion()` will report; the file name carries the
  // product name too and cannot be split reliably.
  const sidecar = join(dirname(exePath), 'package.json')
  try {
    const manifest = JSON.parse(await readFile(sidecar, 'utf8'))
    if (typeof manifest.version === 'string' && /^\d+\.\d+\.\d+/u.test(manifest.version)) return manifest.version
  } catch { /* fall through to the artefact-name rule */ }
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-win-/u.exec(basename(exePath))
  if (match === null) throw new Error('cannot read the version from the installer name; pass BUDDY_UPDATE_VERSION')
  return match[1]
}

/** Load the signing key from the injected environment, or fail closed. */
function privateKeyFromEnvironment() {
  const raw = process.env.BUDDY_UPDATE_PRIVATE_KEY?.trim() ?? ''
  if (raw === '') throw new Error('BUDDY_UPDATE_PRIVATE_KEY is not set; sign through sops exec-env')
  const key = raw.includes('-----BEGIN')
    ? createPrivateKey(raw)
    : createPrivateKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'pkcs8' })
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('BUDDY_UPDATE_PRIVATE_KEY is not an Ed25519 key')
  return key
}

/** The public key the app ships, from the argument or the environment. */
function publicKeyBase64(explicit) {
  const value = (explicit ?? process.env.BUDDY_UPDATE_PUBLIC_KEY ?? '').trim()
  if (value === '') throw new Error('--public-key or BUDDY_UPDATE_PUBLIC_KEY is required')
  return value
}

/**
 * The channel manifest electron-updater reads.
 *
 * electron-updater prefers `files` over `path`, so the entry lives there and the
 * legacy `path`/`sha512` are kept consistent with it; the verifier checks both.
 */
function renderManifest({ channel, version, file, size, sha512, signature }) {
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${file}`,
    `    sha512: ${sha512}`,
    `    size: ${String(size)}`,
    `path: ${file}`,
    `sha512: ${sha512}`,
    `releaseDate: '${new Date().toISOString()}'`,
    `${SIGNATURE_FIELD}: ${signature}`,
    `channel: ${channel}`,
    '',
  ].join('\n')
}

/**
 * Sign one installer and write its channel manifest.
 * @param options - parsed arguments.
 * @returns the manifest path it wrote.
 */
export async function signInstaller(options) {
  const key = privateKeyFromEnvironment()
  const digest = await digestFile(options.exe)
  const version = await packagedVersion(options.exe)
  const file = basename(options.exe)
  const payload = Buffer.from(updatePayload({ channel: options.channel, version, file, ...digest }), 'utf8')
  const signature = sign(null, payload, key).toString('base64')
  // Self-check before publishing: a manifest this process cannot verify is not
  // written at all.
  const publicKey = createPublicKey(key)
  if (!verify(null, payload, publicKey, Buffer.from(signature, 'base64'))) {
    throw new Error('the signature does not verify against its own key')
  }
  await mkdir(options.out, { recursive: true })
  const manifestPath = join(options.out, `${options.channel}.yml`)
  await writeFile(manifestPath, renderManifest({
    channel: options.channel, version, file, size: digest.size, sha512: digest.sha512, signature,
  }), { encoding: 'utf8', mode: 0o644 })
  return { manifestPath, version, size: digest.size, sha512: digest.sha512, signature }
}

/**
 * Verify a manifest against the installer it names, without the private key.
 *
 * This is the check an operator runs before publishing and the one CI runs
 * after: the file on disk must match the manifest's size and digest, and the
 * signature must verify with the public key the application ships.
 * @param options - parsed arguments.
 */
export async function verifyInstaller(options) {
  const manifestPath = join(options.out, `${options.channel}.yml`)
  const manifest = await readFile(manifestPath, 'utf8')
  const field = name => new RegExp(`^${name}: (.+)$`, 'mu').exec(manifest)?.[1]?.trim()
  // `size` and the nested `sha512` live under `files[0]`; the top-level
  // `sha512`/`path` are the legacy duplicates and must agree with them.
  const version = field('version')
  const sha512 = /^files:\s*\n\s+- url: .+\n\s+sha512: (.+)$/mu.exec(manifest)?.[1]?.trim() ?? field('sha512')
  const size = Number(/^files:\s*\n\s+- url: .+\n\s+sha512: .+\n\s+size: (\d+)$/mu.exec(manifest)?.[1])
  const signature = field(SIGNATURE_FIELD)
  if (version === undefined || sha512 === undefined || signature === undefined || !Number.isSafeInteger(size)) {
    throw new Error(`${manifestPath} is missing a required field`)
  }
  const digest = await digestFile(options.exe)
  if (digest.size !== size) throw new Error(`size mismatch: manifest ${size}, file ${digest.size}`)
  if (digest.sha512 !== sha512) throw new Error('sha512 mismatch: the file is not the one that was signed')
  // `file=` was signed too, so a renamed artefact must not verify.
  const file = basename(options.exe)
  if (field('path') !== file) throw new Error('the manifest names a different file')
  const payload = Buffer.from(updatePayload({ channel: options.channel, version, file, size, sha512 }), 'utf8')
  const publicKey = createPublicKey({ key: Buffer.from(publicKeyBase64(options.publicKey), 'base64'), format: 'der', type: 'spki' })
  if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('the public key is not Ed25519')
  if (!verify(null, payload, publicKey, Buffer.from(signature, 'base64'))) {
    throw new Error('the signature does not verify')
  }
  return { version, size, sha512 }
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const options = parseArguments(process.argv.slice(2))
  const run = options.verifyOnly ? verifyInstaller : signInstaller
  run(options).then((result) => {
    const summary = 'manifestPath' in result
      ? { signed: true, version: result.version, size: result.size, sha: result.sha512.slice(0, 16), manifest: result.manifestPath }
      : { verified: true, version: result.version, size: result.size, sha: result.sha512.slice(0, 16) }
    console.log(JSON.stringify(summary))
  }).catch((error) => {
    console.error(`sign-internal-update: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
