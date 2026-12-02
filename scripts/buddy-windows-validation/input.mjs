/** Dependency-free dispatch preflight and restricted gateway tar extraction. */
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'

export const DEFAULT_RUN_ID = '46646129057'
export const DEFAULT_SHA256 = '16ec418efacff73e6a32bd049d051a53f5bcd0fe4213de12c45b5a148f6b79e1'
// Preserve old 32k single-input dispatches, but allow two bounded pieces of one archive.
export const LIMITS = Object.freeze({ chunk: 32000, base64: 60000, tar: 8 * 1024 * 1024, file: 2 * 1024 * 1024, entries: 2048, path: 200 })
const decoder = new TextDecoder('utf-8', { fatal: true })

function demand(condition, reason) {
  if (!condition) throw new Error(reason)
}

function text(bytes) {
  const end = bytes.indexOf(0)
  if (end !== -1) demand(bytes.subarray(end).every(byte => byte === 0), 'Nonzero bytes after tar string terminator')
  return decoder.decode(end === -1 ? bytes : bytes.subarray(0, end))
}

function octal(bytes) {
  const value = decoder.decode(bytes).replaceAll('\0', '').trim()
  demand(/^[0-7]+$/.test(value), 'Unsupported tar numeric field')
  const result = Number.parseInt(value, 8)
  demand(Number.isSafeInteger(result), 'Tar numeric field exceeds integer range')
  return result
}

function entryPath(raw, directory) {
  const name = directory && raw.endsWith('/') ? raw.slice(0, -1) : raw
  demand(name.length <= LIMITS.path && name.normalize('NFC') === name, 'Noncanonical or overlong tar path')
  const parts = name.split('/')
  demand(parts[0] === 'src' && (directory || parts.length > 1), 'Every archive entry must be under src/')
  for (const part of parts) {
    demand(part !== '' && part !== '.' && part !== '..' && !/[\\:\x00-\x1f\x7f<>"|?*]/.test(part), 'Unsafe tar path')
    demand(!/[. ]$/.test(part) && !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part), 'Windows-special tar path')
  }
  return name
}

/** Validate gzip+tar without writing; only ustar/GNU regular files and directories are admitted.
 * @param {string} base64 Canonical base64, with no whitespace.
 * @returns {{ entries: object[], tar: Buffer, sha256: string, compressedBytes: number, fileCount: number }} Validated archive and bounded payload views.
 */
export function inspectGatewayBundle(base64) {
  demand(typeof base64 === 'string' && base64.length > 0 && base64.length <= LIMITS.base64, 'gateway_bundle is required and must fit the combined limit (60000 base64 characters)')
  demand(base64.length % 4 === 0 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64), 'gateway_bundle must be canonical base64')
  const compressed = Buffer.from(base64, 'base64')
  demand(compressed.toString('base64') === base64, 'gateway_bundle has noncanonical base64 padding')
  let tar
  try {
    tar = gunzipSync(compressed, { maxOutputLength: LIMITS.tar })
  } catch (_invalidGzip) {
    throw new Error('gateway_bundle must be gzip within the decompressed size limit')
  }
  demand(tar.length >= 1024 && tar.length % 512 === 0, 'Truncated tar archive')
  const entries = []
  const paths = new Map()
  let offset = 0
  let terminated = false
  let fileCount = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) {
      demand(offset + 1024 <= tar.length && tar.subarray(offset).every(byte => byte === 0), 'Tar must end with two zero blocks and no trailing archive')
      terminated = true
      break
    }
    demand(entries.length < LIMITS.entries, 'Too many tar entries')
    let checksum = 0
    for (let index = 0; index < 512; index++) checksum += index >= 148 && index < 156 ? 32 : header[index]
    demand(octal(header.subarray(148, 156)) === checksum, 'Tar header checksum mismatch')
    const magic = header.subarray(257, 263).toString('ascii')
    demand(magic === 'ustar\0' || magic === 'ustar ', 'Use tar --format=ustar for the gateway bundle')
    const type = header[156]
    demand(type === 0 || type === 48 || type === 53, 'Tar links, devices, PAX, sparse and long-name entries are forbidden')
    demand(header.subarray(157, 257).every(byte => byte === 0), 'Tar link targets are forbidden')
    const directory = type === 53
    const prefix = magic === 'ustar\0' ? text(header.subarray(345, 500)) : ''
    const name = entryPath(`${prefix ? `${prefix}/` : ''}${text(header.subarray(0, 100))}`, directory)
    const key = name.toLowerCase()
    demand(!paths.has(key), 'Duplicate or case-colliding tar path')
    const parts = key.split('/')
    for (let index = 1; index < parts.length; index++) {
      demand(paths.get(parts.slice(0, index).join('/')) !== 'file', 'Tar file is also a parent directory')
    }
    if (!directory) {
      for (const prior of paths.keys()) demand(!prior.startsWith(`${key}/`), 'Tar file replaces a parent directory')
    }
    paths.set(key, directory ? 'directory' : 'file')
    const size = octal(header.subarray(124, 136))
    demand(size <= LIMITS.file && (!directory || size === 0), 'Tar entry exceeds size limit or directory has data')
    const start = offset + 512
    const end = start + size
    const next = start + Math.ceil(size / 512) * 512
    demand(next <= tar.length, 'Truncated tar entry')
    demand(tar.subarray(end, next).every(byte => byte === 0), 'Nonzero tar padding')
    entries.push({ name, directory, size, start, end })
    if (!directory) fileCount++
    offset = next
  }
  demand(terminated, 'Tar archive has no end marker')
  for (const required of ['src/server.ts', 'src/store/sqlite.ts']) {
    demand(entries.some(entry => entry.name === required && !entry.directory && entry.size > 0), 'Bundle must contain nonempty src/server.ts and src/store/sqlite.ts from the real gateway')
  }
  return { entries, tar, fileCount, compressedBytes: compressed.length, sha256: createHash('sha256').update(compressed).digest('hex') }
}

/** Validate the workflow inputs; defaults match workflow_dispatch.
 * @param {object} inputs Dispatch inputs or values read from the environment.
 * @returns {{ runId: string, expectedSha256: string, bundle: object }} Normalized non-shell values and checked source archive.
 */
export function validateInputs(inputs) {
  demand(inputs !== null && typeof inputs === 'object' && !Array.isArray(inputs), 'Dispatch inputs must be an object')
  demand(Object.keys(inputs).every(key => ['run_id', 'expected_sha256', 'gateway_bundle', 'gateway_bundle_cont', 'sso_mode', 'installation_mode', 'source_sha', 'manifest_sha256', 'validation_scope'].includes(key)), 'Unknown dispatch input')
  const runId = inputs.run_id === undefined ? DEFAULT_RUN_ID : inputs.run_id
  const expectedSha256 = inputs.expected_sha256 === undefined ? DEFAULT_SHA256 : inputs.expected_sha256
  demand(typeof runId === 'string' && /^[1-9][0-9]{0,19}$/.test(runId), 'run_id must be a positive decimal string')
  demand(typeof expectedSha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(expectedSha256), 'expected_sha256 must be a SHA-256 hex string')
  const first = inputs.gateway_bundle
  const continuation = inputs.gateway_bundle_cont === undefined ? '' : inputs.gateway_bundle_cont
  demand(typeof first === 'string' && first.length > 0 && first.length <= LIMITS.chunk, 'gateway_bundle is required and each source piece must be at most 32000 characters')
  demand(typeof continuation === 'string' && continuation.length <= LIMITS.chunk, 'gateway_bundle_cont must be at most 32000 characters')
  demand(first.length + continuation.length <= LIMITS.base64, 'Combined gateway_bundle exceeds 60000 characters')
  const ssoMode = inputs.sso_mode === undefined ? 'desktop_direct_demo' : inputs.sso_mode
  demand(['desktop_direct_demo', 'server_delegated'].includes(ssoMode), 'sso_mode must explicitly select desktop_direct_demo or server_delegated')
  const installationMode = inputs.installation_mode === undefined ? 'companion' : inputs.installation_mode
  demand(['companion', 'installer_internal'].includes(installationMode), 'installation_mode must explicitly select companion or installer_internal')
  if (installationMode === 'installer_internal') {
    demand(ssoMode === 'desktop_direct_demo' && typeof inputs.source_sha === 'string' && /^[a-f0-9]{40}$/.test(inputs.source_sha)
      && typeof inputs.manifest_sha256 === 'string' && /^[a-f0-9]{64}$/.test(inputs.manifest_sha256), 'Internal installer requires direct mode, exact source_sha and manifest_sha256')
  } else demand(inputs.source_sha === undefined && inputs.manifest_sha256 === undefined, 'Kit identities are only accepted in installer_internal mode')
  const validationScope = inputs.validation_scope === undefined ? 'full' : inputs.validation_scope
  demand(['full', 'diagnose'].includes(validationScope), 'validation_scope must select full or diagnose')
  demand(validationScope !== 'diagnose' || installationMode === 'installer_internal', 'Diagnostic scope requires the synthetic internal installer')
  return { runId, expectedSha256: expectedSha256.toLowerCase(), ssoMode, installationMode, validationScope, sourceSha: inputs.source_sha, manifestSha256: inputs.manifest_sha256, bundle: inspectGatewayBundle(first + continuation) }
}

/** Check a GitHub dispatch JSON body ({ref, inputs}) or a bare inputs object.
 * @param {unknown} document Parsed dispatch document.
 * @returns {object} The validated input result, without extracting any files.
 */
export function validateDispatchJson(document) {
  demand(document !== null && typeof document === 'object' && !Array.isArray(document), 'Dispatch JSON must be an object')
  if (Object.hasOwn(document, 'inputs')) {
    demand(Object.keys(document).every(key => key === 'ref' || key === 'inputs'), 'Unknown dispatch JSON field')
    demand(typeof document.ref === 'string' && document.ref.length > 0 && !/[\x00-\x1f]/.test(document.ref), 'Dispatch ref is required')
    return validateInputs(document.inputs)
  }
  return validateInputs(document)
}

function inside(root, path) {
  const suffix = relative(root, path)
  return suffix !== '' && suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix)
}

/** Extract a completely validated archive into a new gateway directory within VALIDATION_ROOT.
 * @param {object} bundle Result of inspectGatewayBundle.
 * @param {string} validationRoot Owned temporary root, not an evidence directory.
 * @param {string} gatewayRoot New extraction directory below validationRoot.
 */
export async function extractGatewayBundle(bundle, validationRoot, gatewayRoot) {
  const root = await realpath(validationRoot)
  const destination = resolve(gatewayRoot)
  demand(inside(root, destination) && !inside(join(root, 'evidence'), destination) && destination !== join(root, 'evidence'), 'GATEWAY_ROOT must be below VALIDATION_ROOT and outside evidence')
  demand(await realpath(dirname(destination)) === root, 'GATEWAY_ROOT must be an immediate child of VALIDATION_ROOT')
  await mkdir(destination, { mode: 0o700 })
  for (const entry of bundle.entries) {
    const path = join(destination, ...entry.name.split('/'))
    demand(inside(destination, path), 'Extraction escaped GATEWAY_ROOT')
    if (entry.directory) {
      await mkdir(path, { recursive: true, mode: 0o700 })
    } else {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, bundle.tar.subarray(entry.start, entry.end), { flag: 'wx', mode: 0o600 })
    }
  }
}

function summary(result) {
  return { run_id: result.runId, expected_sha256: result.expectedSha256, gateway_bundle_sha256: result.bundle.sha256,
    sso_mode: result.ssoMode,
    installation_mode: result.installationMode, source_sha: result.sourceSha, manifest_sha256: result.manifestSha256,
    validation_scope: result.validationScope,
    gateway_compressed_bytes: result.bundle.compressedBytes, gateway_tar_bytes: result.bundle.tar.length,
    gateway_files: result.bundle.fileCount, gateway_entries: result.bundle.entries.length, source_format: 'restricted-ustar', windows_execution: 'pending' }
}

async function main(args) {
  if (args.length === 2 && ['--json', '--event'].includes(args[0])) {
    const event = args[0] === '--event'
    demand((await stat(args[1])).size <= (event ? 1024 * 1024 : 65536), 'Dispatch JSON exceeds its bounded input size')
    let document
    try {
      document = JSON.parse(await readFile(args[1], 'utf8'))
    } catch (_invalidJson) {
      throw new Error('Dispatch file must be valid JSON (input contents withheld)')
    }
    const checked = event ? validateInputs(document?.inputs) : validateDispatchJson(document)
    console.log(JSON.stringify({ ...summary(checked), mode: 'preflight-only; no extraction' }, null, 2))
    return
  }
  demand(args.length === 0, 'Usage: node input.mjs [--json dispatch.json | --event github-event.json]')
  let inputs = { run_id: process.env.RUN_ID, expected_sha256: process.env.EXPECTED_SHA256, gateway_bundle: process.env.GATEWAY_BUNDLE, gateway_bundle_cont: process.env.GATEWAY_BUNDLE_CONT, sso_mode: process.env.SSO_MODE }
  if (process.env.GITHUB_EVENT_PATH) {
    try {
      inputs = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8')).inputs
    } catch (_invalidEvent) {
      throw new Error('Dispatch event must be valid JSON (input contents withheld)')
    }
  }
  const result = validateInputs(inputs)
  delete process.env.GATEWAY_BUNDLE
  delete process.env.GATEWAY_BUNDLE_CONT
  demand(process.env.VALIDATION_ROOT && process.env.GATEWAY_ROOT && process.env.RUNNER_TEMP, 'VALIDATION_ROOT, GATEWAY_ROOT and RUNNER_TEMP are required')
  const temp = await realpath(process.env.RUNNER_TEMP)
  const root = resolve(process.env.VALIDATION_ROOT)
  demand(inside(temp, root), 'VALIDATION_ROOT must be within RUNNER_TEMP')
  const rootInfo = await lstat(root)
  demand(rootInfo.isDirectory() && !rootInfo.isSymbolicLink() && await realpath(dirname(root)) === temp, 'VALIDATION_ROOT must be a real immediate child directory of RUNNER_TEMP')
  await extractGatewayBundle(result.bundle, root, process.env.GATEWAY_ROOT)
  await writeFile(join(root, 'evidence', 'input.json'), `${JSON.stringify(summary(result), null, 2)}\n`, { flag: 'wx' })
  if (process.env.GITHUB_OUTPUT) await writeFile(process.env.GITHUB_OUTPUT, `run_id=${result.runId}\nsso_mode=${result.ssoMode}\n`, { flag: 'a' })
  console.log('Dispatch inputs checked; gateway source extracted only into the temporary gateway directory.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    // Parser diagnostics never include the source bundle or JSON contents.
    console.error(`Input validation failed: ${error.message}`)
    process.exitCode = 1
  })
}
