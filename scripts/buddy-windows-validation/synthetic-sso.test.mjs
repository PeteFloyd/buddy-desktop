/** Prove missing configuration and mismatched installer lineage cannot pass the public test preparation. */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { digest, syntheticContents, verifyInstalledSyntheticConfig, verifySyntheticInstaller } from './synthetic-sso.mjs'

test('actual installed configuration must exist and match synthetic payload without exposing arbitrary values', async () => {
  const root = await mkdtemp(join(tmpdir(), 'buddy-synthetic-env-'))
  const path = join(root, 'sso-client.env')
  try {
    await assert.rejects(verifyInstalledSyntheticConfig(path), /did not create/)
    await writeFile(path, 'SSO_CLIENT_SECRET=DO_NOT_PRINT_BAD_CONTENT\n')
    await assert.rejects(verifyInstalledSyntheticConfig(path), error => /differs/.test(error.message) && !error.message.includes('DO_NOT_PRINT_BAD_CONTENT'))
    await writeFile(path, syntheticContents())
    assert.equal(await verifyInstalledSyntheticConfig(path), true)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('synthetic artifact verification binds source, manifest, public EXE, config and resulting bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'buddy-synthetic-lineage-'))
  const installer = join(root, 'synthetic-internal.exe')
  try {
    const bytes = Buffer.from('synthetic-artifact-identity-fixture; not a PE build')
    await writeFile(installer, bytes)
    const input = { source_sha: 'a'.repeat(40), manifest_sha256: 'b'.repeat(64), expected_sha256: 'c'.repeat(64) }
    const metadata = { format: 1, syntheticOnly: true, source: input.source_sha, manifestSha256: input.manifest_sha256,
      publicInstallerSha256: input.expected_sha256, configurationSha256: digest(syntheticContents()), installerSha256: digest(bytes), appPayloadSha256: 'd'.repeat(64) }
    assert.equal((await verifySyntheticInstaller(installer, metadata, input)).syntheticOnly, true)
    const diagnostic = { ...metadata, validationScope: 'diagnose', diagnosticManifestSha256: 'e'.repeat(64) }
    await assert.rejects(verifySyntheticInstaller(installer, diagnostic, input), /scope differs/)
    await assert.rejects(verifySyntheticInstaller(installer, metadata, { ...input, validation_scope: 'diagnose' }), /scope differs/)
    assert.equal((await verifySyntheticInstaller(installer, diagnostic, { ...input, validation_scope: 'diagnose' })).validationScope, 'diagnose')
    for (const changed of [{ syntheticOnly: false }, { source: 'e'.repeat(40) }, { manifestSha256: 'e'.repeat(64) },
      { publicInstallerSha256: 'e'.repeat(64) }, { configurationSha256: 'e'.repeat(64) }, { appPayloadSha256: '' }, { installerSha256: 'e'.repeat(64) }]) {
      await assert.rejects(verifySyntheticInstaller(installer, { ...metadata, ...changed }, input))
    }
    await writeFile(installer, 'tampered')
    await assert.rejects(verifySyntheticInstaller(installer, metadata, input), /bytes differ/)
    await writeFile(installer, bytes)
    assert.equal((await verifySyntheticInstaller(installer, metadata, input)).installerSha256, digest(await readFile(installer)))
  } finally { await rm(root, { recursive: true, force: true }) }
})
