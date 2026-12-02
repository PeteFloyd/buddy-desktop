/** Linux final-NSIS replay of the real public kit with public synthetic values, never company secrets. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { replayNsis } from '../../apps/desktop/scripts/nsis-replay.mjs'
import { validateInputs } from './input.mjs'
import { digest, fileDigest, syntheticContents, verifySyntheticInstaller } from './synthetic-sso.mjs'

export async function prepareSynthetic({ kit, publicInstaller, output, source, manifest, publicHash, sevenZip = '7z', validationScope = 'full' }) {
  assert.equal(process.platform, 'linux', 'Synthetic NSIS preparation requires Linux')
  assert.match(source, /^[a-f0-9]{40}$/, 'Expected exact source SHA')
  assert.match(manifest, /^[a-f0-9]{64}$/, 'Expected exact kit manifest digest')
  assert.equal(await fileDigest(publicInstaller), publicHash, 'Public installer SHA-256 mismatch')
  const recipe = JSON.parse(await readFile(join(kit, 'manifest.json'), 'utf8'))
  await mkdir(output, { recursive: true, mode: 0o700 })
  let diagnostic
  if (validationScope === 'diagnose') {
    const { makeDiagnosticKit } = await import('./installer-diagnostic-kit.mjs')
    diagnostic = await makeDiagnosticKit({ kit, source, manifest, output: join(output, 'diagnostic-kit') })
  } else assert.equal(validationScope, 'full', 'Unknown validation scope')
  const config = join(output, 'synthetic.env')
  await writeFile(config, syntheticContents(), { mode: 0o600, flag: 'wx' })
  const artifact = join(output, 'artifact')
  await mkdir(artifact)
  const installer = join(artifact, '山桥AI平台-synthetic-internal.exe')
  const installerSha256 = await replayNsis({ kit: diagnostic?.kit ?? kit, source, manifest: diagnostic?.manifest ?? manifest, config, output: installer, sevenZip })
  const listing = file => execFileSync(sevenZip, ['l', '-slt', file], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  assert.ok(!listing(publicInstaller).includes('private-sso/config'), 'The public installer contains a private payload')
  assert.ok(listing(installer).includes('private-sso/config'), 'The synthetic installer omitted its configuration payload')
  const extracted = execFileSync(sevenZip, ['x', '-so', installer, '$PLUGINSDIR/private-sso/config'], { maxBuffer: 65536 })
  assert.equal(extracted.toString('utf8'), syntheticContents(), 'The actual compiled payload differs from the synthetic configuration')
  const metadata = { format: 1, syntheticOnly: true, source, manifestSha256: manifest,
    publicInstallerSha256: publicHash, installerSha256, configurationSha256: digest(extracted),
    appPayloadSha256: recipe.files['payload/app-64.7z'], validationScope,
    ...(diagnostic ? { diagnosticManifestSha256: diagnostic.manifest, diagnosticChangedFiles: diagnostic.changedFiles } : {}) }
  await verifySyntheticInstaller(installer, metadata, { source_sha: source, manifest_sha256: manifest, expected_sha256: publicHash, validation_scope: validationScope })
  await writeFile(join(artifact, 'synthetic-installer.json'), JSON.stringify(metadata, null, 2) + '\n')
  return metadata
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: Object.fromEntries(['event', 'kit', 'public', 'output', 'sevenZip'].map(key => [key, { type: 'string' }])) })
    const checked = validateInputs(JSON.parse(await readFile(values.event, 'utf8')).inputs)
    assert.equal(checked.installationMode, 'installer_internal', 'Select the explicit synthetic internal installer mode')
    const candidates = (await readdir(values.public)).filter(name => name.endsWith('.exe'))
    assert.equal(candidates.length, 1, 'Expected exactly one public installer')
    const result = await prepareSynthetic({ kit: values.kit, publicInstaller: join(values.public, candidates[0]), output: values.output,
      source: checked.sourceSha, manifest: checked.manifestSha256, publicHash: checked.expectedSha256, sevenZip: values.sevenZip, validationScope: checked.validationScope })
    console.log(JSON.stringify(result))
  } catch (_invalidInput) { console.error('Synthetic installer preparation failed; check the bound public kit and inputs (configuration contents withheld).'); process.exitCode = 1 }
}
