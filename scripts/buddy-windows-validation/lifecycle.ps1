# Real prior installers and the final EXE exercise payload upgrade and independent data roots.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows) { throw 'Native Windows is required.' }
$root = [IO.Path]::GetFullPath($env:LIFECYCLE_ROOT)
$evidence = Join-Path $root 'evidence'
if ([IO.Path]::GetDirectoryName($root) -ne [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')) { throw 'Unexpected lifecycle root.' }
$results = [Collections.Generic.List[object]]::new()
function Record([string]$Name, $Data) { $Data | ConvertTo-Json -Depth 12 | Set-Content (Join-Path $evidence $Name) -Encoding utf8 }
function Check([bool]$Condition, [string]$Message) { if (-not $Condition) { throw $Message } }
function Run-Installer([string]$File, [string]$Arguments) {
    $process = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru
    try {
        if (-not $process.WaitForExit(480000)) { $process.Kill($true); throw 'Installer timed out.' }
        Check ($process.ExitCode -eq 0) ("Installer exit " + $process.ExitCode)
    } finally { $process.Dispose() }
}
function One-Installer([string]$Folder, [string]$Hash) {
    $files = @(Get-ChildItem -LiteralPath (Join-Path $root $Folder) -Filter '*.exe' -File)
    Check ($files.Count -eq 1) ("Expected one " + $Folder + " installer.")
    Check ((Get-FileHash -LiteralPath $files[0].FullName -Algorithm SHA256).Hash -eq $Hash) ("Incorrect " + $Folder + " installer hash.")
    return $files[0].FullName
}
function Stop-Owned([string]$Directory) {
    foreach ($item in @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and ([string]$_.ExecutablePath).StartsWith($Directory + '\', [StringComparison]::OrdinalIgnoreCase) })) {
        $process = Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
        if ($process) {
            try { if (-not $process.HasExited) { $process.Kill($true); $process.WaitForExit(15000) | Out-Null } }
            finally { $process.Dispose() }
        }
    }
}
function Boot([string]$Executable, [int]$Port, [string]$Name, [string]$Language = '') {
    $process = Start-Process -FilePath $Executable -ArgumentList ("--remote-debugging-port=" + $Port + " --remote-debugging-address=127.0.0.1") -PassThru
    try {
        & node (Join-Path $PSScriptRoot 'ready.mjs') $Port (Join-Path $evidence ($Name + '.json')) $Language
        Check ($LASTEXITCODE -eq 0) ("No ready welcome or workspace for " + $Name)
        $process.Refresh()
        Check (-not $process.HasExited) ("Desktop exited during " + $Name)
    } finally {
        Stop-Owned ([IO.Path]::GetDirectoryName($Executable))
        $process.Dispose()
    }
}
function Write-Marker([string]$Path, [string]$Text) {
    New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($Path)) -Force | Out-Null
    [IO.File]::WriteAllText($Path, $Text)
}
function Snapshot([string[]]$Paths) {
    return @($Paths | ForEach-Object { @{ path = $_; hash = (Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash } })
}
function Preserved($Files) {
    foreach ($file in $Files) { Check ((Test-Path -LiteralPath $file.path) -and (Get-FileHash -LiteralPath $file.path -Algorithm SHA256).Hash -eq $file.hash) ("File changed or removed: " + $file.path) }
}
function Registration([string]$Directory) {
    return @(Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' | Where-Object { $_.GetValue('InstallLocation') -and ([string]$_.GetValue('InstallLocation')).TrimEnd('\') -eq $Directory })
}
function Installed-Identity([string]$Directory) {
    $json = & node (Join-Path $PSScriptRoot 'identity.mjs') (Join-Path $Directory 'resources\app.asar')
    Check ($LASTEXITCODE -eq 0) 'Could not read installed application identity.'
    return $json | ConvertFrom-Json
}
function Command-State([string]$Directory, [string]$Operation = 'inspect', [string]$Expected = '') {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Join-Path $Directory 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.ArgumentList.Add((Join-Path $Directory 'resources\runtime\cli\command-manager.js'))
    $start.ArgumentList.Add($Operation)
    if ($Expected) { $start.ArgumentList.Add($Expected) }
    foreach ($key in @($start.Environment.Keys)) {
        if ($key -match '(?i)KEY|SECRET|TOKEN|PASSWORD|NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE') { $start.Environment.Remove($key) | Out-Null }
    }
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    try {
        Check ($process.Start()) 'Could not start installed command manager.'
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(45000)) { $process.Kill($true); throw 'Installed command manager timed out.' }
        $response = $stdout.GetAwaiter().GetResult() | ConvertFrom-Json
        Check ($process.ExitCode -eq 0 -and $response.ok) 'Installed command manager failed.'
        return $response.state
    } finally { $process.Dispose() }
}
function Enable-Command([string]$Directory) {
    $before = Command-State $Directory
    [void](Command-State $Directory 'install' $before.fingerprint)
    $after = Command-State $Directory
    $expected = Join-Path $Directory 'resources\runtime\cli\bin\dsh.cmd'
    Check ($after.managed -and $after.available -and $after.activeCommand -eq $expected) 'The selected command does not belong to the requested installation.'
    return @{ before = $before; after = $after; invocation = 'unmodified installed Node and command-manager.js worker; no UI installation claimed here' }
}
$oldDshHome = $env:DSH_HOME
$oldShanqiaoHome = $env:SHANQIAO_HOME
$legacyDirectory = Join-Path $root 'legacy-installed'
$env:DSH_HOME = Join-Path $root 'legacy-home'
$legacyMarker = Join-Path $env:DSH_HOME 'history-preservation.marker'
$projectMarker = Join-Path $root 'original-project\source.marker'
Write-Marker $legacyMarker 'old DSH history marker must survive'
Write-Marker $projectMarker 'original project must survive'
$final = One-Installer 'final' $env:EXPECTED_SHA256
$previous = One-Installer 'previous' '16ec418efacff73e6a32bd049d051a53f5bcd0fe4213de12c45b5a148f6b79e1'
$legacy = One-Installer 'legacy' 'a3a1e3a7d38dfec2e2fd4b22a893eed958ef822b175735043788c123146539fc'
$legacyReady = $false
try {
    Remove-Item Env:SHANQIAO_HOME -ErrorAction SilentlyContinue
    Run-Installer $legacy ("/S /D=" + $legacyDirectory)
    $legacyExe = Join-Path $legacyDirectory 'DeepSeek Harness.exe'
    Check (Test-Path -LiteralPath $legacyExe) 'The legacy installer did not create DeepSeek Harness.exe.'
    Boot $legacyExe 19301 'legacy-before-shanqiao'
    $legacyCommand = Enable-Command $legacyDirectory
    Record 'legacy-cli-before.json' $legacyCommand
    $legacyBaseline = Snapshot @($legacyMarker, $projectMarker, $legacyExe)
    $legacyReady = $true
    foreach ($mode in @('default', 'relative', 'absolute')) {
        $row = [ordered]@{ mode = $mode; status = 'running' }
        $results.Add($row)
        $directory = Join-Path $root ($mode + '-installed')
        $profileHome = switch ($mode) {
            'default' { Remove-Item Env:SHANQIAO_HOME -ErrorAction SilentlyContinue; Join-Path $env:USERPROFILE '.shanqiao' }
            'relative' { $env:SHANQIAO_HOME = "buddy-relative-$env:GITHUB_RUN_ID"; Join-Path $env:USERPROFILE $env:SHANQIAO_HOME }
            'absolute' { $env:SHANQIAO_HOME = Join-Path $root 'absolute-home'; $env:SHANQIAO_HOME }
        }
        try {
            Check (-not (Test-Path -LiteralPath $profileHome)) ("Expected fresh test-owned home: " + $profileHome)
            $marker = Join-Path $profileHome 'upgrade-preservation.marker'
            Write-Marker $marker ("preserve " + $mode)
            $localePatch = Join-Path $profileHome 'cordis.patch.yml'
            Write-Marker $localePatch "- id: locale`n  config:`n    preference: en`n"
            Run-Installer $previous ("/S /D=" + $directory)
            $exe = Join-Path $directory '山桥AI平台.exe'
            $previousIdentity = Installed-Identity $directory
            $oldVersion = $previousIdentity.version
            $row.previousIdentity = $previousIdentity
            Boot $exe 19302 ("previous-" + $mode) 'en'
            # Distinct post-upgrade language proves the final executable reads this home,
            # rather than seeing a directory left by the previous version or its locale cache.
            $finalLanguage = switch ($mode) { 'default' { 'ja' } 'relative' { 'de' } 'absolute' { 'fr' } }
            Write-Marker $localePatch ("- id: locale`n  config:`n    preference: " + $finalLanguage + "`n")
            $files = @($marker, $legacyMarker, $projectMarker, $localePatch)
            $profilePatch = Join-Path $profileHome 'profiles\desktop\cordis.patch.yml'
            Check (Test-Path -LiteralPath $profilePatch) 'Previous desktop did not load the expected home.'
            $files += $profilePatch
            $baseline = Snapshot $files
            Run-Installer $final ("/S /D=" + $directory)
            $finalIdentity = Installed-Identity $directory
            $newVersion = $finalIdentity.version
            $row.finalIdentity = $finalIdentity
            $row.commandEnabled = Enable-Command $directory
            Check ($newVersion -ne $oldVersion) 'Cross-version upgrade must change installed application version.'
            Check ($finalIdentity.archiveSha256 -ne $previousIdentity.archiveSha256) 'Upgrade did not replace the installed application payload.'
            Check ([IO.Path]::GetFileName($final).Contains('-' + $newVersion + '-win-x64-unsigned.exe')) 'Installed application version differs from the final installer.'
            Check (@(Registration $directory).Count -eq 1) 'Upgrade did not preserve a unique installation record.'
            Preserved $baseline
            Preserved $legacyBaseline
            Boot $exe 19303 ("final-" + $mode) $finalLanguage
            Check (Test-Path -LiteralPath (Join-Path $profileHome 'profiles\desktop')) 'Final desktop did not use the expected data root.'
            $uninstaller = @(Get-ChildItem -LiteralPath $directory -Filter 'Uninstall *.exe' -File)
            Check ($uninstaller.Count -eq 1) 'Missing unique uninstaller.'
            $copy = Join-Path $root ("uninstall-" + $mode + ".exe")
            Copy-Item -LiteralPath $uninstaller[0].FullName -Destination $copy
            Run-Installer $copy ("/S _?=" + $directory)
            Check (-not (Test-Path -LiteralPath $exe)) 'Uninstall left the product executable.'
            Check (@(Registration $directory).Count -eq 0) 'Uninstall left the product registration.'
            $row.commandAfterUninstall = Command-State $legacyDirectory
            Check ($row.commandAfterUninstall.activeCommand -eq (Join-Path $legacyDirectory 'resources\runtime\cli\bin\dsh.cmd')) 'Uninstall did not restore selection of the retained legacy command.'
            Preserved $baseline
            Preserved $legacyBaseline
            $row.status = 'passed'
            $row.previousVersion = $oldVersion
            $row.finalVersion = $newVersion
            $row.expectedHome = $profileHome
            $row.preservedFiles = $baseline
        } catch {
            $row.status = 'failed'
            $row.error = $_.Exception.Message
            $row.line = $_.InvocationInfo.ScriptLineNumber
        } finally {
            Stop-Owned $directory
            Record 'lifecycle-cases.json' $results.ToArray()
        }
    }
    Boot $legacyExe 19304 'legacy-after-shanqiao-uninstall'
    Preserved $legacyBaseline
} finally {
    Stop-Owned $legacyDirectory
    [Environment]::SetEnvironmentVariable('DSH_HOME', $oldDshHome)
    [Environment]::SetEnvironmentVariable('SHANQIAO_HOME', $oldShanqiaoHome)
    Record 'result.json' @{ finalRun = $env:FINAL_RUN_ID; expectedSha256 = $env:EXPECTED_SHA256; legacyInstalled = $legacyReady; cases = $results.ToArray(); scope = 'Native prior DSH binary, prior Shanqiao payload upgraded to dated candidate, default/relative/absolute data root, preserved project and profile files. No employee SSO/HQ or pre-existing real chat archive.' }
}
Check ($legacyReady -and $results.Count -eq 3 -and @($results | Where-Object { $_.status -ne 'passed' }).Count -eq 0) 'Lifecycle acceptance has unresolved cases.'
