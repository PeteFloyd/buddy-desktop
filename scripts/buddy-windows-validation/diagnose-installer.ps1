# Short native-Windows counterexample: no Electron, IdP, model or 22-scenario replay.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Installer diagnosis requires native Windows.' }
$root = [IO.Path]::GetFullPath($env:VALIDATION_ROOT)
if ([IO.Path]::GetDirectoryName($root) -ne [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')) { throw 'Unexpected validation root.' }
$evidence = Join-Path $root 'evidence'
$install = Join-Path $root 'diagnostic-installed'
$oldAppData = $env:APPDATA; $oldTemp = $env:TEMP; $oldTmp = $env:TMP
$private = Join-Path $root 'private-diagnostic'
New-Item -ItemType Directory -Path $private -ErrorAction Stop | Out-Null
$rows = [Collections.Generic.List[object]]::new()
function Record([string] $Name, $Value) { $Value | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath (Join-Path $evidence $Name) -Encoding utf8 }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DiagnosticKnownFolder {
    [DllImport("shell32.dll", CharSet=CharSet.Unicode)] private static extern int SHSetKnownFolderPath(ref Guid id, uint flags, IntPtr token, string path);
    [DllImport("shell32.dll")] private static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);
    private static Guid Roaming = new Guid("3EB685DB-65F9-4CF6-A03A-E3EF65729F3D");
    public static string Get() { IntPtr value; Marshal.ThrowExceptionForHR(SHGetKnownFolderPath(ref Roaming,0,IntPtr.Zero,out value)); try { return Marshal.PtrToStringUni(value); } finally { Marshal.FreeCoTaskMem(value); } }
    public static void Set(string path) { Marshal.ThrowExceptionForHR(SHSetKnownFolderPath(ref Roaming,0,IntPtr.Zero,path)); }
}
'@
$known = [DiagnosticKnownFolder]::Get()
function Step([string] $Name, [scriptblock] $Body) {
    $row = [ordered]@{ step = $Name; status = 'running'; started = [DateTime]::UtcNow.ToString('o') }
    $rows.Add($row)
    try { & $Body; $row.status = 'passed' }
    catch { $row.status = 'failed'; $row.error = $_.Exception.Message }
    finally { Record 'installer-diagnostic-results.json' @{ scope = 'Instrumented synthetic installer diagnostic only; not full product acceptance'; steps = $rows.ToArray() } }
}
function Installer([string] $Name, [int[]] $Expected = @(0)) {
    $trace = Join-Path $env:TEMP 'buddy-installer-stage.log'
    Remove-Item -LiteralPath $trace -ErrorAction SilentlyContinue
    $process = Start-Process -FilePath $script:installer -ArgumentList ('/S /D=' + $install) -PassThru
    try {
        if (-not $process.WaitForExit(480000)) { $process.Kill($true); throw 'Diagnostic installer timed out.' }
        $code = $process.ExitCode
        if (Test-Path -LiteralPath $trace) {
            & node (Join-Path $PSScriptRoot 'diagnostic-log.mjs') $trace (Join-Path $evidence ($Name + '-stages.json'))
            if ($LASTEXITCODE -ne 0) { throw 'Installer diagnostics contained an unrecognized or unsafe record.' }
        } else { throw 'Instrumented installer did not produce a stage record.' }
        Record ($Name + '.json') @{ exit_code = $code; expected_codes = $Expected }
        if ($code -notin $Expected) { throw ('Diagnostic installer returned unexpected exit code: ' + $code) }
    } finally { $process.Dispose() }
}
try {
    $env:APPDATA = Join-Path $root 'diagnostic-roaming'
    $env:TEMP = Join-Path $private 'temp'; $env:TMP = $env:TEMP
    New-Item -ItemType Directory -Path $env:APPDATA, $env:TEMP -Force | Out-Null
    [DiagnosticKnownFolder]::Set($env:APPDATA)
    $config = Join-Path $env:APPDATA '山桥AI平台\sso-client.env'
    $files = @(Get-ChildItem -LiteralPath (Join-Path $root 'artifact') -Filter '*.exe' -File)
    if ($files.Count -ne 1) { throw 'Expected exactly one diagnostic synthetic installer.' }
    $script:installer = $files[0].FullName
    $checked = & node (Join-Path $PSScriptRoot 'check-synthetic.mjs') $installer (Join-Path $root 'artifact\synthetic-installer.json') (Join-Path $evidence 'input.json')
    if ($LASTEXITCODE -ne 0) { throw 'Diagnostic installer lineage did not match dispatch.' }
    Record 'synthetic-installer.json' ($checked | ConvertFrom-Json)
    Step 'new-install' {
        if (Test-Path -LiteralPath $config) { throw 'Diagnostic new installation has pre-existing configuration.' }
        Installer 'new-install'
        if (-not (Test-Path -LiteralPath $config -PathType Leaf)) { throw 'New installation did not publish configuration.' }
    }
    Step 'existing-valid-configuration' {
        [IO.File]::AppendAllText($config, "`r`n# preserve-existing-valid-synthetic-config`r`n", [Text.UTF8Encoding]::new($false))
        $acl = Get-Acl -LiteralPath $config
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'), 'Read', 'Allow'))
        Set-Acl -LiteralPath $config -AclObject $acl
        $script:baseline = (Get-FileHash -LiteralPath $config).Hash
        Installer 'existing-valid'
        if ((Get-FileHash -LiteralPath $config).Hash -ne $baseline) { throw 'Normal overwrite changed the valid configuration.' }
    }
    Step 'locked-failure-and-release' {
        $locked = [IO.File]::Open($config, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
        try { Installer 'locked-config' @(2) } finally { $locked.Dispose() }
        $reopened = [IO.File]::Open($config, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
        $reopened.Dispose()
        if ((Get-FileHash -LiteralPath $config).Hash -ne $baseline) { throw 'Locked failure changed the configuration.' }
        Record 'exclusive-lock-released.json' @{ reopened_exclusively = $true; unchanged = $true }
    }
    Step 'unlocked-repair' {
        Installer 'unlocked-repair'
        if ((Get-FileHash -LiteralPath $config).Hash -ne $baseline) { throw 'Repair changed the valid configuration.' }
    }
} finally {
    [DiagnosticKnownFolder]::Set($known)
    $env:APPDATA = $oldAppData; $env:TEMP = $oldTemp; $env:TMP = $oldTmp
    Record 'result.json' @{ windows_executed = $true; scope = 'diagnostic-only; instrumented synthetic installer, no product acceptance'; status = $(if ($rows.Count -eq 4 -and @($rows | Where-Object { $_.status -ne 'passed' }).Count -eq 0) { 'passed' } else { 'failed' }) }
}
if ($rows.Count -ne 4 -or @($rows | Where-Object { $_.status -ne 'passed' }).Count -gt 0) { exit 1 }
