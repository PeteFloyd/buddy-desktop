/** Stage-only traces for a disposable copy of the verified public NSIS recipe. */
import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileHash } from '../../apps/desktop/scripts/nsis-replay-kit.mjs'

function replace(text, needle, value) {
  assert.equal(text.split(needle).length, 2, 'Diagnostic template anchor changed')
  return text.replace(needle, () => value)
}
function instrumentInstaller(text) {
  const macro = [
    '!macro buddyDiag STAGE', 'Push $R8', 'Push $R9', 'StrCpy $R8 0', '${If} ${Errors}', 'StrCpy $R8 1', '${EndIf}',
    'FileOpen $R9 "$TEMP\\buddy-installer-stage.log" a', 'IfErrors +4', 'FileSeek $R9 0 END', 'FileWrite $R9 "${STAGE}$\\r$\\n"', 'FileClose $R9',
    '${If} $R8 == 1', 'SetErrors', '${Else}', 'ClearErrors', '${EndIf}', 'Pop $R9', 'Pop $R8', '!macroend',
  ].join('\n')
  text = replace(text, '!macro customInstall\n', macro + '\n!macro customInstall\n  !insertmacro buddyDiag nsis.enter\n')
  text = replace(text, '    StrCpy $0 1\n  ${EndIf}\n  !insertmacro InstallerPublishStage 4', '    StrCpy $0 1\n    !insertmacro buddyDiag nsis.incoming_error\n  ${EndIf}\n  !insertmacro InstallerPublishStage 4')
  return replace(text, '    IfErrors 0 +2\n      StrCpy $0 1', '    ${If} ${Errors}\n      !insertmacro buddyDiag nsis.registry_error\n      StrCpy $0 1\n    ${EndIf}')
}
function instrumentPrivate(text) {
  const before = (needle, stage) => { text = replace(text, needle, '!insertmacro buddyDiag nsis.' + stage + '\n    ' + needle) }
  before('File "/oname=$PLUGINSDIR\\private-sso-install.ps1"', 'helpers')
  const exec = 'nsExec::Exec \'"$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\\private-sso-install.ps1" -Action '
  before(exec + 'Prepare', 'prepare')
  before('File "/oname=$PLUGINSDIR\\private-sso\\config"', 'extract')
  before(exec + 'Publish', 'publish')
  text = replace(text, 'buddySsoFailed:\n', 'buddySsoFailed:\n  !insertmacro buddyDiag nsis.failed\n')
  return replace(text, 'buddySsoDone:\n', 'buddySsoDone:\n  !insertmacro buddyDiag nsis.complete\n')
}
async function instrumentPowerShell(text) {
  const current = (await readFile(new URL('../../apps/desktop/scripts/private-sso-install.ps1', import.meta.url), 'utf8')).replaceAll('\r\n', '\n')
  const fixed = '[IO.File]::SetAccessControl($destination, $acl)'
  if (text !== current) assert.equal(replace(text, 'Set-Acl -LiteralPath $destination -AclObject $acl', fixed), current)
  text = current
  const mark = (needle, stage) => {
    text = replace(text, needle, "$diagStage = 'ps." + stage + "'\n    Write-Diagnostic $diagStage\n    " + needle)
  }
  const trace = [
    "$diagStage = 'ps.enter'", 'function Write-Diagnostic([string]$Line) {',
    "    try { [IO.File]::AppendAllText((Join-Path $env:TEMP 'buddy-installer-stage.log'), $Line + [Environment]::NewLine, [Text.Encoding]::ASCII) }",
    '    catch { return }', '}',
  ].join('\n')
  text = replace(text, 'try {\n    if ($Action', trace + '\ntry {\n    if ($Action')
  mark('if (Test-Path -LiteralPath $Stage)', 'prepare')
  mark('[void][IO.Directory]::CreateDirectory($profile)', 'profile')
  mark('$replace = Test-Path', 'lookup')
  mark('& $Node $validator $destination', 'validate_old')
  text = replace(text, 'if ($LASTEXITCODE -eq 0)', "Write-Diagnostic ('ps.old_result ' + [int]$LASTEXITCODE)\n        if ($LASTEXITCODE -eq 0)")
  mark(fixed, 'acl_old')
  text = replace(text, fixed + '\n', fixed + "\n            Write-Diagnostic 'ps.retained'\n")
  mark('$file = [IO.FileStream]::new', 'stage')
  mark('& $Node $validator $temp', 'validate_new')
  mark('if (-not [Shanqiao.PrivateConfig]', 'promote')
  return replace(text, '} catch {\n    exit 2', "} catch {\n    Write-Diagnostic ($diagStage + ' ' + [int]$_.Exception.HResult)\n    exit 2")
}

/** @param {object} options Public kit, source SHA, original manifest SHA-256 and a new output directory. @returns {Promise<object>} Bound diagnostic recipe identities. */
export async function makeDiagnosticKit({kit, source, manifest, output}) {
  assert.match(manifest, /^[a-f0-9]{64}$/u)
  assert.equal(await fileHash(join(kit, 'manifest.json')), manifest)
  const recipe = JSON.parse(await readFile(join(kit, 'manifest.json'), 'utf8'))
  assert.match(source, /^[a-f0-9]{40}$/u)
  assert.equal(recipe.source, source)
  await mkdir(output)
  const editors = new Map([
    ['project/scripts/installer.nsh', instrumentInstaller], ['project/scripts/private-sso-install.nsh', instrumentPrivate],
    ['project/scripts/private-sso-install.ps1', instrumentPowerShell],
  ])
  for (const [rel, hash] of Object.entries(recipe.files)) {
    assert.ok(/^[A-Za-z0-9_-][A-Za-z0-9._/-]*$/u.test(rel) && !rel.split('/').includes('..'))
    const src = join(kit, rel), dst = join(output, rel)
    assert.equal(await fileHash(src), hash)
    await mkdir(dirname(dst), {recursive:true})
    if (editors.has(rel)) {
      const text = (await readFile(src, 'utf8')).replaceAll('\r\n', '\n')
      await writeFile(dst, await editors.get(rel)(text))
      recipe.files[rel] = await fileHash(dst)
      assert.notEqual(recipe.files[rel], hash)
    } else await copyFile(src, dst)
  }
  for (const rel of editors.keys()) assert.ok(recipe.files[rel])
  const result = join(output, 'manifest.json')
  await writeFile(result, JSON.stringify(recipe, null, 2) + '\n')
  return {kit:output, source, originalManifestSha256:manifest, manifest:await fileHash(result), changedFiles:[...editors.keys()]}
}
