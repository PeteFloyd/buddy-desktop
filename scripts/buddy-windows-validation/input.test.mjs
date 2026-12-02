/** Small, dependency-free input/parser qualification; never launches Windows or the gateway. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { randomBytes } from 'node:crypto'
import { DEFAULT_RUN_ID, DEFAULT_SHA256, LIMITS, extractGatewayBundle, inspectGatewayBundle, validateDispatchJson, validateInputs } from './input.mjs'

function header({ name, content = '', type = '0', link = '', magic = 'ustar\0', size = Buffer.byteLength(content) }) {
  const bytes = Buffer.alloc(512)
  bytes.write(name, 0, 100)
  bytes.write('0000644\0', 100, 8)
  bytes.write('0000000\0', 108, 8)
  bytes.write('0000000\0', 116, 8)
  bytes.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12)
  bytes.write('00000000000\0', 136, 12)
  bytes.fill(32, 148, 156)
  bytes.write(type, 156, 1)
  bytes.write(link, 157, 100)
  bytes.write(magic, 257, 6)
  bytes.write('00', 263, 2)
  const checksum = bytes.reduce((sum, byte) => sum + byte, 0)
  bytes.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8)
  return bytes
}

function tar(entries) {
  return Buffer.concat([...entries.flatMap(entry => {
    const data = Buffer.from(entry.content ?? '')
    return [header(entry), data, Buffer.alloc((512 - data.length % 512) % 512)]
  }), Buffer.alloc(1024)])
}

const sourceEntries = [
  { name: 'src/', type: '5' },
  { name: 'src/server.ts', content: "export { AuthStore } from './store/sqlite.ts'\nexport function createServer() {}\n" },
  { name: 'src/store/', type: '5' },
  { name: 'src/store/sqlite.ts', content: 'export class AuthStore {}\n' },
]
const encode = entries => gzipSync(tar(entries)).toString('base64')
const validBundle = encode(sourceEntries)

// The fixtures establish archive admission only; they are not executable gateway substitutes.
test('accepts complete src tar, dispatch defaults, and official dispatch JSON without extracting', () => {
  const result = validateDispatchJson({ ref: 'validation-branch', inputs: { gateway_bundle: validBundle } })
  assert.equal(result.runId, DEFAULT_RUN_ID)
  assert.equal(result.expectedSha256, DEFAULT_SHA256)
  assert.equal(result.ssoMode, 'desktop_direct_demo')
  assert.equal(result.bundle.fileCount, 2)
  assert.deepEqual(result.bundle.entries.map(entry => entry.name), ['src', 'src/server.ts', 'src/store', 'src/store/sqlite.ts'])
  const explicit = validateInputs({ run_id: '123', expected_sha256: 'A'.repeat(64), gateway_bundle: validBundle })
  assert.equal(explicit.runId, '123')
  assert.equal(explicit.expectedSha256, 'a'.repeat(64))
})

test('joins bounded source pieces before full archive validation and preserves the legacy single input', () => {
  const split = validateInputs({ gateway_bundle: validBundle.slice(0, 7), gateway_bundle_cont: validBundle.slice(7), sso_mode: 'server_delegated' })
  assert.equal(split.bundle.sha256, inspectGatewayBundle(validBundle).sha256)
  assert.equal(split.ssoMode, 'server_delegated')
  assert.equal(validateInputs({ gateway_bundle: validBundle, gateway_bundle_cont: '' }).bundle.fileCount, 2)
  for (const inputs of [
    { gateway_bundle: 'A'.repeat(LIMITS.chunk + 1) },
    { gateway_bundle: validBundle, gateway_bundle_cont: 'A'.repeat(LIMITS.chunk + 1) },
    { gateway_bundle: 'A'.repeat(LIMITS.chunk), gateway_bundle_cont: 'A'.repeat(LIMITS.chunk) },
    { gateway_bundle: validBundle, gateway_bundle_cont: null },
    { gateway_bundle: validBundle, gateway_bundle_cont: '!' },
    { gateway_bundle: validBundle, sso_mode: 'automatic' },
    { gateway_bundle: validBundle, sso_mode: null },
  ]) assert.throws(() => validateInputs(inputs), /gateway_bundle|sso_mode/)
  const large = encode([...sourceEntries, { name: 'src/complete-current-source.ts', content: randomBytes(27000).toString('base64') }])
  assert.ok(large.length > LIMITS.chunk && large.length < LIMITS.base64)
  assert.equal(validateInputs({ gateway_bundle: large.slice(0, LIMITS.chunk), gateway_bundle_cont: large.slice(LIMITS.chunk) }).bundle.fileCount, 3)
  assert.throws(() => validateInputs({ gateway_bundle: large }), /each source piece/)
})

test('rejects malformed dispatch fields and JSON documents before extracting', () => {
  for (const run_id of ['0', '-1', '1; echo injected', ' 123', 123]) {
    assert.throws(() => validateInputs({ run_id, gateway_bundle: validBundle }), /run_id/)
  }
  for (const expected_sha256 of ['', 'z'.repeat(64), 'a'.repeat(63), 123]) {
    assert.throws(() => validateInputs({ expected_sha256, gateway_bundle: validBundle }), /expected_sha256/)
  }
  for (const document of [null, [], { ref: '', inputs: { gateway_bundle: validBundle } }, { ref: 'branch', inputs: {}, extra: 'field' }]) {
    assert.throws(() => validateDispatchJson(document), /Dispatch|dispatch/)
  }
  assert.throws(() => validateInputs({ gateway_bundle: validBundle, surprise: 'input' }), /Unknown dispatch input/)
  assert.throws(() => validateInputs({}), /gateway_bundle is required/)
  assert.throws(() => validateInputs({ run_id: null, gateway_bundle: validBundle }), /run_id/)
  assert.throws(() => validateInputs({ expected_sha256: null, gateway_bundle: validBundle }), /expected_sha256/)
})

test('internal installation requires explicit source and kit identities and cannot use delegated mode', () => {
  const input = { gateway_bundle: validBundle, installation_mode: 'installer_internal', source_sha: 'a'.repeat(40), manifest_sha256: 'b'.repeat(64) }
  const result = validateInputs(input)
  assert.equal(result.installationMode, 'installer_internal')
  assert.equal(result.sourceSha, input.source_sha)
  assert.equal(validateInputs({ ...input, validation_scope: 'diagnose' }).validationScope, 'diagnose')
  for (const change of [{ source_sha: undefined }, { source_sha: ['a'.repeat(40)] }, { manifest_sha256: null },
    { sso_mode: 'server_delegated' }, { installation_mode: 'companion' }, { installation_mode: null }]) {
    assert.throws(() => validateInputs({ ...input, ...change }), /Internal installer|Kit identities|installation_mode/)
  }
  assert.throws(() => validateInputs({ gateway_bundle: validBundle, validation_scope: 'diagnose' }), /Diagnostic scope/)
  assert.throws(() => validateInputs({ ...input, validation_scope: 'automatic' }), /validation_scope/)
})

test('rejects noncanonical base64, invalid gzip and oversized compressed input', () => {
  for (const value of ['', `${validBundle}\n`, 'A===', 'AAAA!', 'Zh==', 'AAAA', 'A'.repeat(LIMITS.base64 + 4)]) {
    assert.throws(() => inspectGatewayBundle(value), /gateway_bundle/)
  }
  assert.throws(() => inspectGatewayBundle(gzipSync(Buffer.alloc(LIMITS.tar + 1)).toString('base64')), /decompressed size limit/)
})

test('refuses traversal, absolute, Windows special and case-colliding paths', () => {
  for (const name of ['../src/escape.ts', '/src/escape.ts', 'C:/src/escape.ts', 'src/../escape.ts', 'src/./escape.ts', 'src//escape.ts', 'src\\escape.ts', 'src/a:stream', 'src/CON.ts', 'src/com1.txt', 'src/LPT¹.txt', 'src/trailing.', 'src/trailing ', 'other/file.ts']) {
    assert.throws(() => inspectGatewayBundle(encode([...sourceEntries, { name, content: 'x' }])), /path|under src/)
  }
  for (const name of ['src/server.ts', 'src/SERVER.ts']) {
    assert.throws(() => inspectGatewayBundle(encode([...sourceEntries, { name, content: 'x' }])), /Duplicate or case-colliding/)
  }
  assert.throws(() => inspectGatewayBundle(encode([...sourceEntries, { name: 'src/store', content: 'x' }])), /Duplicate/)
  assert.throws(() => inspectGatewayBundle(encode([...sourceEntries, { name: 'src/file', content: 'x' }, { name: 'src/file/child.ts', content: 'x' }])), /parent directory/)
  assert.throws(() => inspectGatewayBundle(encode([...sourceEntries, { name: 'src/parent/child.ts', content: 'x' }, { name: 'src/parent', content: 'x' }])), /parent directory/)
})

test('rejects symlinks, hard links, devices, PAX, GNU long names, and disguised link targets', () => {
  for (const type of ['1', '2', '3', '4', '6', '7', 'x', 'g', 'L', 'K', 'S']) {
    assert.throws(() => inspectGatewayBundle(encode([...sourceEntries, { name: 'src/link', type, link: '../../outside' }])), /forbidden/)
  }
  assert.throws(() => inspectGatewayBundle(encode([...sourceEntries, { name: 'src/disguised', link: '../../outside' }])), /link targets/)
})

test('rejects corrupt, truncated, trailing, oversized and non-source archives', () => {
  const corrupt = tar(sourceEntries)
  corrupt[0] ^= 1
  assert.throws(() => inspectGatewayBundle(gzipSync(corrupt).toString('base64')), /checksum/)
  assert.throws(() => inspectGatewayBundle(gzipSync(tar(sourceEntries).subarray(0, -1)).toString('base64')), /Truncated/)
  assert.throws(() => inspectGatewayBundle(gzipSync(tar(sourceEntries).subarray(0, -1024)).toString('base64')), /end marker/)
  assert.throws(() => inspectGatewayBundle(gzipSync(Buffer.concat([tar(sourceEntries), tar(sourceEntries)])).toString('base64')), /trailing archive/)
  assert.throws(() => inspectGatewayBundle(encode([{ name: 'src/', type: '5' }])), /src\/server.ts/)
  assert.throws(() => inspectGatewayBundle(encode([{ name: 'src/server.ts', content: 'x' }])), /src\/store\/sqlite.ts/)
  assert.throws(() => inspectGatewayBundle(encode([...sourceEntries, { name: 'src/large', size: LIMITS.file + 1 }])), /size limit/)
  assert.throws(() => inspectGatewayBundle(encode([...sourceEntries, { name: 'src/dir/', type: '5', content: 'x' }])), /directory has data/)
  assert.throws(() => inspectGatewayBundle(encode([{ ...sourceEntries[1], magic: 'broken' }])), /format=ustar/)
  const tooMany = [...sourceEntries, ...Array.from({ length: LIMITS.entries }, (_, index) => ({ name: `src/n${index}` }))]
  assert.throws(() => inspectGatewayBundle(encode(tooMany)), /Too many tar entries/)
})

test('extracts only into a new private src directory and refuses evidence or existing destinations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'buddy-input-'))
  try {
    await mkdir(join(root, 'evidence'))
    const bundle = inspectGatewayBundle(validBundle)
    await assert.rejects(extractGatewayBundle(bundle, root, join(root, 'evidence')), /outside evidence/)
    await assert.rejects(extractGatewayBundle(bundle, root, join(root, '..', 'escape')), /below VALIDATION_ROOT/)
    await extractGatewayBundle(bundle, root, join(root, 'gateway'))
    assert.equal(await readFile(join(root, 'gateway', 'src', 'store', 'sqlite.ts'), 'utf8'), sourceEntries[3].content)
    assert.deepEqual(await readdir(join(root, 'evidence')), [])
    await assert.rejects(extractGatewayBundle(bundle, root, join(root, 'gateway')), { code: 'EEXIST' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('--json preflight writes no extracted source and does not print bundle or malformed JSON secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'buddy-json-'))
  const cli = fileURLToPath(new URL('./input.mjs', import.meta.url))
  try {
    const input = join(root, 'dispatch.json')
    await writeFile(input, JSON.stringify({ ref: 'validation', inputs: { gateway_bundle: validBundle } }))
    const output = execFileSync(process.execPath, [cli, '--json', input], { encoding: 'utf8', timeout: 5000 })
    assert.equal(JSON.parse(output).mode, 'preflight-only; no extraction')
    assert.equal(output.includes(validBundle), false)
    assert.deepEqual(await readdir(root), ['dispatch.json'])
    await writeFile(input, JSON.stringify({ inputs: { gateway_bundle: validBundle }, ref: 'refs/heads/validation', repository: { name: 'public' }, sender: { login: 'fixture' } }))
    const eventOutput = execFileSync(process.execPath, [cli, '--event', input], { encoding: 'utf8', timeout: 5000 })
    assert.equal(JSON.parse(eventOutput).mode, 'preflight-only; no extraction')
    assert.equal(eventOutput.includes(validBundle), false)
    await writeFile(input, '{"secret":"DO_NOT_PRINT_THIS", broken')
    assert.throws(() => execFileSync(process.execPath, [cli, '--json', input], { encoding: 'utf8', timeout: 5000, stdio: 'pipe' }), error => {
      assert.match(error.stderr, /valid JSON/)
      assert.equal(error.stderr.includes('DO_NOT_PRINT_THIS'), false)
      return true
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
