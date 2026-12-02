/** Export only fixed stage names and bounded numeric reason codes; never copy the raw log. */
import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const nsis = new Set(['enter', 'incoming_error', 'registry_error', 'helpers', 'prepare', 'extract', 'publish', 'failed', 'complete'])
const ps = new Set(['enter', 'prepare', 'profile', 'lookup', 'validate_old', 'acl_old', 'stage', 'validate_new', 'promote'])
export function parseDiagnosticLog(contents) {
  assert.ok(Buffer.byteLength(contents) <= 16384, 'Diagnostic stage log exceeds 16 KiB')
  return contents.split(/\r?\n/u).filter(Boolean).map(line => {
    const parsed = /^(nsis|ps)\.([a-z_]+)(?: (-?\d{1,12}))?$/u.exec(line)
    assert.ok(parsed, 'Diagnostic stage log contains an unsafe record')
    const [, owner, stage, number] = parsed
    if (owner === 'nsis') assert.ok(nsis.has(stage) && number === undefined, 'Unknown NSIS diagnostic stage')
    else if (stage === 'retained') assert.equal(number, undefined, 'Retained stage must not contain a value')
    else if (stage === 'old_result') assert.ok(['0', '1', '2'].includes(number), 'Unknown previous-config validation result')
    else {
      assert.ok(ps.has(stage), 'Unknown PowerShell diagnostic stage')
      assert.ok(number === undefined || Number(number) >= -2147483648 && Number(number) <= 2147483647, 'Diagnostic reason code is outside signed 32-bit range')
    }
    return { owner, stage, ...(number === undefined ? {} : { code: Number(number) }) }
  })
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [input, output] = process.argv.slice(2)
    assert.ok((await stat(input)).size <= 16384, 'Diagnostic stage log exceeds 16 KiB')
    const stages = parseDiagnosticLog(await readFile(input, 'utf8'))
    assert.ok(stages.length > 0, 'Diagnostic stage log is empty')
    await writeFile(output, JSON.stringify({ scope: 'instrumented synthetic installer only', containsRawLog: false, stages }, null, 2))
  } catch (_invalidLog) { console.error('Installer stage diagnostics were not safe to publish (raw contents withheld).'); process.exitCode = 1 }
}
