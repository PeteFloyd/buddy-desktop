/** Windows preflight; prints only safe installer provenance. */
import { readFile } from 'node:fs/promises'
import { verifySyntheticInstaller } from './synthetic-sso.mjs'
const [installer, metadataPath, inputPath] = process.argv.slice(2)
try {
  const result = await verifySyntheticInstaller(installer, JSON.parse(await readFile(metadataPath, 'utf8')), JSON.parse(await readFile(inputPath, 'utf8')))
  console.log(JSON.stringify(result))
} catch (_invalidArtifact) { console.error('Synthetic installer provenance verification failed (artifact contents withheld).'); process.exitCode = 1 }
