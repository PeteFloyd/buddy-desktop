/** Public test values only. Never load company configuration in validation workflows. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'

export const SYNTHETIC_PORT = 18793
export const SYNTHETIC_SSO = Object.freeze({
  SSO_DESKTOP_DIRECT_DEMO: '1', SSO_CLIENT_ID: 'buddy-zero-config-validation',
  SSO_CLIENT_SECRET: 'BUDDY_SYNTHETIC_PRIVATE_MARKER_ZERO_CONFIG_ONLY',
  SSO_ENTRY_URL: `http://127.0.0.1:${SYNTHETIC_PORT}/coohub-entry`,
  SSO_AUTHORIZE_URL: `http://127.0.0.1:${SYNTHETIC_PORT}/idp/oauth2/authorize`,
  SSO_TOKEN_URL: `http://127.0.0.1:${SYNTHETIC_PORT}/idp/oauth2/getToken`,
  SSO_USERINFO_URL: `http://127.0.0.1:${SYNTHETIC_PORT}/idp/oauth2/getUserInfo`,
})
export const syntheticContents = () => Object.entries(SYNTHETIC_SSO).map(([key, value]) => `${key}=${value}\r\n`).join('')
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export async function fileDigest(path) {
  const hash = createHash('sha256')
  for await (const part of createReadStream(path)) hash.update(part)
  return hash.digest('hex')
}
export async function verifyInstalledSyntheticConfig(path) {
  let contents
  try { contents = await readFile(path, 'utf8') } catch { throw new Error('The installer did not create its synthetic configuration') }
  assert.ok(contents === syntheticContents(), 'The installed synthetic configuration differs from the embedded test payload')
  return true
}

/** Bind the generated synthetic file to the exact public recipe and dispatch. */
export async function verifySyntheticInstaller(installer, metadata, input) {
  assert.equal(metadata.format, 1, 'Unknown synthetic installer evidence format')
  assert.equal(metadata.syntheticOnly, true, 'Only a synthetic installer may enter public validation')
  assert.match(metadata.source ?? '', /^[a-f0-9]{40}$/, 'Missing exact installer source identity')
  assert.match(metadata.manifestSha256 ?? '', /^[a-f0-9]{64}$/, 'Missing exact manifest identity')
  assert.match(metadata.publicInstallerSha256 ?? '', /^[a-f0-9]{64}$/, 'Missing exact public installer identity')
  assert.equal(metadata.source, input.source_sha, 'Synthetic installer source differs from dispatch')
  assert.equal(metadata.manifestSha256, input.manifest_sha256, 'Synthetic installer manifest differs from dispatch')
  assert.equal(metadata.publicInstallerSha256, input.expected_sha256, 'Public installer differs from dispatch')
  assert.equal(metadata.validationScope ?? 'full', input.validation_scope ?? 'full', 'Synthetic validation scope differs from dispatch')
  if ((input.validation_scope ?? 'full') === 'diagnose') assert.match(metadata.diagnosticManifestSha256 ?? '', /^[a-f0-9]{64}$/, 'Diagnostic overlay identity is missing')
  else assert.equal(metadata.diagnosticManifestSha256, undefined, 'A diagnostic installer cannot satisfy full acceptance')
  assert.equal(metadata.configurationSha256, digest(syntheticContents()), 'Synthetic payload does not use the public test configuration')
  assert.match(metadata.appPayloadSha256, /^[a-f0-9]{64}$/, 'Missing application payload identity')
  assert.match(metadata.installerSha256, /^[a-f0-9]{64}$/, 'Missing synthetic installer identity')
  assert.equal(await fileDigest(installer), metadata.installerSha256, 'Synthetic installer bytes differ from prepared identity')
  return { source: metadata.source, manifestSha256: metadata.manifestSha256, installerSha256: metadata.installerSha256,
    publicInstallerSha256: metadata.publicInstallerSha256, appPayloadSha256: metadata.appPayloadSha256, syntheticOnly: true,
    validationScope: metadata.validationScope ?? 'full', ...(metadata.diagnosticManifestSha256 ? { diagnosticManifestSha256: metadata.diagnosticManifestSha256 } : {}) }
}
