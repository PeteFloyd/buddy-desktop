# Native Windows validation of an existing installer; never builds the product.
[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'run.ps1 requires native Windows PowerShell 7; Windows validation has not run on this host.' }
. (Join-Path $PSScriptRoot 'shortcut.ps1')

$root = [IO.Path]::GetFullPath($env:VALIDATION_ROOT)
$runnerTemp = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\', '/')
if ([IO.Path]::GetDirectoryName($root) -ne $runnerTemp -or -not (Test-Path -LiteralPath $root -PathType Container)) {
    throw 'VALIDATION_ROOT must be an existing immediate child of RUNNER_TEMP.'
}
$evidence = Join-Path $root 'evidence'
$private = Join-Path $root 'private'
$install = Join-Path $root 'installed'
$internalInstaller = $env:INSTALLATION_MODE -eq 'installer_internal'
$ssoConfig = $null
$env:PRODUCT_EXE = Join-Path $install '山桥AI平台.exe'
$env:PLAYWRIGHT_ROOT = Join-Path $root 'tools'
$env:SHANQIAO_HOME = Join-Path $root 'shanqiao-home'
$env:DSH_HOME = Join-Path $root 'legacy-dsh'
$env:DSH_TELEMETRY_DISABLED = '1'
$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1'
$oldEnvironment = @{}
foreach ($key in @('APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP')) { $oldEnvironment[$key] = [Environment]::GetEnvironmentVariable($key) }
$stages = [Collections.Generic.List[object]]::new()
$processes = [Collections.Generic.List[object]]::new()
$legacyFiles = [Collections.Generic.List[string]]::new()
$legacySnapshot = @()
$preserveSnapshot = @()
$configurationSnapshot = @()
$installedIntegration = $null
$installer = $null
$firstVersion = $null
$firstExeHash = $null
$knownFolders = [Collections.Generic.List[object]]::new()
$localCacheRoot = [IO.Path]::GetFullPath($env:LOCALAPPDATA)
$localCacheMarkers = @(
    (Join-Path $localCacheRoot ("dsh-desktop-updater\buddy-validation-$env:GITHUB_RUN_ID.marker")),
    (Join-Path $localCacheRoot ("@deepseek-aidsh-desktop-updater\buddy-validation-$env:GITHUB_RUN_ID.marker"))
)
$setupReady = $false
$installAttempted = $false
New-Item -ItemType Directory -Path $private -ErrorAction Stop | Out-Null

function Write-Evidence([string] $Name, $Value) {
    $Value | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath (Join-Path $evidence $Name) -Encoding utf8
}

function Invoke-Stage([string] $Name, [scriptblock] $Action) {
    $row = [ordered]@{ stage = $Name; started_at = [DateTime]::UtcNow.ToString('o'); status = 'running' }
    $stages.Add($row)
    try {
        & $Action | Out-Null
        $row.status = 'passed'
    } catch {
        $row.status = 'failed'
        # No process output, environment dumps, DB contents or credentials enter evidence.
        $row.error = $_.Exception.Message
        $row.error_line = $_.InvocationInfo.ScriptLineNumber
        Write-Warning ('Validation stage failed: ' + $Name + '. See lifecycle.json; raw process logs remain private.')
    } finally {
        $row.finished_at = [DateTime]::UtcNow.ToString('o')
        Write-Evidence 'lifecycle.json' @{ platform = 'native-windows'; stages = @($stages.ToArray()); processes = @($processes.ToArray()) }
    }
}

function Stop-Tree([Diagnostics.Process] $Process) {
    if (-not $Process.HasExited) {
        $Process.Kill($true)
        if (-not $Process.WaitForExit(15000)) { throw 'A validation child process did not exit within the cleanup deadline.' }
    }
}

function Invoke-BoundedProcess([string] $Name, [string] $File, [string[]] $Arguments, [int] $Seconds, [string] $RawArguments = '', [int[]] $AllowedExitCodes = @(0)) {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $File
    $start.WorkingDirectory = $root
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    if ($RawArguments -ne '') { $start.Arguments = $RawArguments }
    else { foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) } }
    foreach ($key in @($start.Environment.Keys)) {
        if ($key -match '(?i)(KEY|SECRET|TOKEN|PASSWORD|GATEWAY_BUNDLE)' -or $key -in @('NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE')) {
            $start.Environment.Remove($key) | Out-Null
        }
    }
    $out = [IO.File]::Create((Join-Path $private ($Name + '.stdout.log')))
    $err = [IO.File]::Create((Join-Path $private ($Name + '.stderr.log')))
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    $row = [ordered]@{ name = $Name; timed_out = $false; exit_code = $null }
    $processes.Add($row)
    $started = $false
    $outTask = $null
    $errTask = $null
    try {
        $started = $process.Start()
        if (-not $started) { throw ('Could not start validation child: ' + $Name) }
        $row.pid = $process.Id
        $outTask = $process.StandardOutput.BaseStream.CopyToAsync($out)
        $errTask = $process.StandardError.BaseStream.CopyToAsync($err)
        $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
        $lastProgress = ''
        while (-not $process.WaitForExit(1000)) {
            if ([DateTime]::UtcNow -ge $deadline) {
                $row.timed_out = $true
                Stop-Tree $process
                break
            }
            if ($Name -eq 'ui') {
                $uiState = $null
                try { $uiState = Get-Content -LiteralPath (Join-Path $evidence 'ui-results.json') -Raw -ErrorAction Stop | ConvertFrom-Json }
                catch {
                    # The writer may be replacing an incomplete JSON document; the next poll retries it.
                    $uiState = $null
                }
                if ($null -ne $uiState) {
                    $progress = (@($uiState.cases | ForEach-Object { [string]$_.id + ':' + [string]$_.status })) -join ', '
                    if ($progress -ne $lastProgress) {
                        Write-Host ("[Windows acceptance] " + $progress)
                        $lastProgress = $progress
                    }
                }
            }
        }
        $row.exit_code = $process.ExitCode
        # Detached children retaining inherited pipes must not hang lifecycle cleanup.
        if (-not [Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($outTask, $errTask), 15000)) {
            throw ('Validation child retained output pipes after exit: ' + $Name)
        }
        if ($row.timed_out -or $row.exit_code -notin $AllowedExitCodes) { throw ('Validation child failed: ' + $Name + '; exit=' + $row.exit_code + '; timed_out=' + $row.timed_out) }
    } finally {
        if ($started) { Stop-Tree $process }
        $out.Dispose()
        $err.Dispose()
        $process.Dispose()
    }
}

function Stop-ProductProcesses {
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
        # Include leaked gateway/helper children carrying this run's unique private directory.
        $owned = @(Get-CimInstance Win32_Process | Where-Object {
            $_.ProcessId -ne $PID -and $_.ExecutablePath -and (
                ([string]$_.ExecutablePath).StartsWith($install + '\', [StringComparison]::OrdinalIgnoreCase) -or
                ($_.CommandLine -and ([string]$_.CommandLine).IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0)
            )
        })
        if ($owned.Count -eq 0) { return }
        foreach ($item in $owned) {
            $process = Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
            if ($null -ne $process) { Stop-Tree $process; $process.Dispose() }
        }
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Product processes remain after the 30-second cleanup deadline.'
}

function Assert-PrivatePath([string] $Path) {
    $full = [IO.Path]::GetFullPath($Path)
    $localMarker = $localCacheMarkers -contains $full
    if ((-not $localMarker -and -not $full.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) -or
        $full.StartsWith($evidence + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Preservation file is outside the allowed validation paths.' }
    $boundary = if ($localMarker) { $localCacheRoot } else { $root }
    $cursor = $full
    while ($cursor -ne $boundary) {
        $item = Get-Item -LiteralPath $cursor -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Preservation paths must not traverse links or junctions.' }
        $cursor = [IO.Path]::GetDirectoryName($cursor)
    }
    return $full
}

function Snapshot-Files([string[]] $Paths) {
    foreach ($path in ($Paths | Sort-Object -Unique)) {
        $full = Assert-PrivatePath $path
        $item = Get-Item -LiteralPath $full
        if ($item.PSIsContainer) { throw 'Preservation manifest must list files, not directories.' }
        [ordered]@{ path = [IO.Path]::GetRelativePath($root, $full); bytes = $item.Length; sha256 = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash.ToLowerInvariant() }
    }
}

function Assert-Snapshot([string] $Name, $Snapshot) {
    if (@($Snapshot).Count -eq 0) { throw ('No preservation baseline was captured: ' + $Name) }
    $rows = @(
        foreach ($entry in $Snapshot) {
            $path = [IO.Path]::GetFullPath($entry.path, $root)
            $exists = Test-Path -LiteralPath $path -PathType Leaf
            $actual = if ($exists) { (Get-FileHash -LiteralPath (Assert-PrivatePath $path) -Algorithm SHA256).Hash.ToLowerInvariant() } else { $null }
            [ordered]@{ path = $entry.path; expected_sha256 = $entry.sha256; actual_sha256 = $actual; preserved = $exists -and $actual -eq $entry.sha256 }
        }
    )
    Write-Evidence ($Name + '.json') $rows
    if (@($rows | Where-Object { -not $_.preserved }).Count -ne 0) { throw ('Data preservation failed: ' + $Name) }
}

function Get-DurableHomeFiles {
    $directories = [Collections.Generic.Stack[string]]::new()
    $directories.Push($env:SHANQIAO_HOME)
    while ($directories.Count -gt 0) {
        foreach ($item in Get-ChildItem -LiteralPath $directories.Pop() -Force) {
            $relative = [IO.Path]::GetRelativePath($env:SHANQIAO_HOME, $item.FullName)
            if ($relative -match '^(dsh-runtimes|cache)(\\|/|$)|(^|[\\/])node_modules([\\/]|$)|^data[\\/]knowledge-local[\\/](package|models)([\\/]|$)') { continue }
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Durable product data must not escape through a link or junction.' }
            if ($item.PSIsContainer) { $directories.Push($item.FullName) }
            else { $item.FullName }
        }
    }
}

function Seed-File([string] $Path, [string] $Content, [switch] $Legacy) {
    New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($Path)) -Force | Out-Null
    [IO.File]::WriteAllText($Path, $Content, [Text.UTF8Encoding]::new($false))
    if ($Legacy) { $legacyFiles.Add($Path) }
}

function Get-Integrations {
    $uninstallEntries = @(
        foreach ($base in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKCU:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall')) {
            if (-not (Test-Path $base)) { continue }
            foreach ($key in Get-ChildItem $base) {
                if ($key.GetValue('DisplayName') -eq '山桥AI平台' -or $key.GetValue('InstallLocation') -eq $install) {
                    [ordered]@{ key = $key.Name; display_name = $key.GetValue('DisplayName'); display_version = $key.GetValue('DisplayVersion'); install_location = $key.GetValue('InstallLocation'); uninstall_string = $key.GetValue('UninstallString'); display_icon = $key.GetValue('DisplayIcon'); publisher = $key.GetValue('Publisher') }
                }
            }
        }
    )
    $protocolPath = 'HKCU:\Software\Classes\shanqiao\shell\open\command'
    $protocol = if (Test-Path $protocolPath) { (Get-Item $protocolPath).GetValue('') } else { $null }
    $links = @(
            $folders = @(
                @{ kind = 'desktop'; path = [Environment]::GetFolderPath('DesktopDirectory') },
                @{ kind = 'start-menu'; path = [Environment]::GetFolderPath('StartMenu') },
                @{ kind = 'start-menu'; path = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu' }
            )
            $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
            foreach ($folder in $folders) {
                if (-not (Test-Path -LiteralPath $folder.path)) { continue }
                foreach ($file in Get-ChildItem -LiteralPath $folder.path -Filter '*.lnk' -Recurse -File) {
                    if (-not $seen.Add($file.FullName)) { continue }
                    $link = [ValidationShortcut]::Read($file.FullName)
                    if ($link[0] -eq $env:PRODUCT_EXE -or $file.BaseName -eq '山桥AI平台') {
                        Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $evidence ("shortcut-" + $folder.kind + ".lnk.bin")) -Force
                        [ordered]@{ kind = $folder.kind; path = $file.FullName; bytes = $file.Length; target = $link[0]; arguments = $link[2]; icon = $link[1] }
                    }
                }
            }
    )
    return [ordered]@{ uninstall = $uninstallEntries; protocol_command = $protocol; shortcuts = $links }
}

function Assert-InstalledIntegrations($Value) {
    if ($Value.uninstall.Count -ne 1 -or $Value.uninstall[0].install_location.TrimEnd('\') -ne $install -or $Value.uninstall[0].display_name -ne '山桥AI平台') {
        throw 'Installed Apps registration must uniquely identify the Chinese product and isolated install directory.'
    }
    if ($Value.protocol_command -and -not $Value.protocol_command.Contains($env:PRODUCT_EXE)) { throw 'shanqiao:// protocol registration targets another executable.' }
    foreach ($kind in @('desktop', 'start-menu')) {
        if (@($Value.shortcuts | Where-Object { $_.kind -eq $kind -and $_.target -eq $env:PRODUCT_EXE -and [IO.Path]::GetFileNameWithoutExtension($_.path) -eq '山桥AI平台' }).Count -lt 1) {
            throw ('Missing Chinese-named installed shortcut: ' + $kind)
        }
    }
}

try {
    Invoke-Stage 'prepare-isolated-windows-environment' {
        $edgePolicy = 'HKCU:\Software\Policies\Microsoft\Edge'
        New-Item -Path $edgePolicy -Force | Out-Null
        New-ItemProperty -Path $edgePolicy -Name HideFirstRunExperience -Value 1 -PropertyType DWord -Force | Out-Null
        Write-Evidence 'windows-thread.json' @{ apartment = [Threading.Thread]::CurrentThread.ApartmentState.ToString() }
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ValidationKnownFolders {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHSetKnownFolderPath(ref Guid id, uint flags, IntPtr token, string path);
    [DllImport("shell32.dll")]
    private static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);
    public static string Get(Guid id) {
        IntPtr value;
        Marshal.ThrowExceptionForHR(SHGetKnownFolderPath(ref id, 0, IntPtr.Zero, out value));
        try { return Marshal.PtrToStringUni(value); } finally { Marshal.FreeCoTaskMem(value); }
    }
    public static void Set(Guid id, string path) { Marshal.ThrowExceptionForHR(SHSetKnownFolderPath(ref id, 0, IntPtr.Zero, path)); }
}
'@
        foreach ($folder in @(
            @{ id = [Guid]'3EB685DB-65F9-4CF6-A03A-E3EF65729F3D'; env = 'APPDATA'; name = 'Roaming' }
        )) {
            $path = Join-Path $root ('user\' + $folder.name)
            New-Item -ItemType Directory -Path $path -Force | Out-Null
            $original = [ValidationKnownFolders]::Get($folder.id)
            [ValidationKnownFolders]::Set($folder.id, $path)
            $knownFolders.Add(@{ id = $folder.id; original = $original })
            if ([ValidationKnownFolders]::Get($folder.id) -ne $path) { throw 'Windows Known Folder redirection did not take effect.' }
            [Environment]::SetEnvironmentVariable($folder.env, $path)
        }
        $env:TEMP = Join-Path $private 'temp'
        $env:TMP = $env:TEMP
        New-Item -ItemType Directory -Path $env:TEMP -Force | Out-Null
        Seed-File (Join-Path $env:DSH_HOME 'settings.yaml') "locale:`n  preference: en-US`n"
        Seed-File (Join-Path $env:DSH_HOME 'profiles\desktop\cordis.patch.yml') "- id: locale`n  config:`n    preference: en-US`n" -Legacy
        $legacyFiles.Add((Join-Path $env:DSH_HOME 'settings.yaml'))
        Seed-File (Join-Path $env:DSH_HOME 'sessions\legacy-validation\history.marker') 'legacy-history-must-not-be-adopted-or-removed' -Legacy
        Seed-File (Join-Path $root 'projects\legacy-project\project.marker') 'legacy-project-must-survive' -Legacy
        foreach ($legacyName in @('DeepSeek Harness', '@deepseek-ai\dsh-desktop')) {
            Seed-File (Join-Path $env:APPDATA ($legacyName + '\desktop\locale-cache')) 'en-US' -Legacy
            Seed-File (Join-Path $env:APPDATA ($legacyName + '\legacy.marker')) 'legacy-brand-appdata-must-survive' -Legacy
        }
        foreach ($marker in $localCacheMarkers) {
            if (Test-Path -LiteralPath $marker) { throw 'Legacy cache marker already exists.' }
            Seed-File $marker 'legacy-updater-cache-must-survive' -Legacy
        }
        Seed-File (Join-Path $env:APPDATA '山桥AI平台\desktop\locale-cache') 'zh-CN'
        $script:ssoConfig = Join-Path $env:APPDATA '山桥AI平台\sso-client.env'
        Seed-File (Join-Path $env:SHANQIAO_HOME 'cordis.patch.yml') "- id: locale`n  config:`n    preference: zh`n"
        Seed-File (Join-Path $env:SHANQIAO_HOME 'preservation.marker') 'shanqiao-home-must-survive'
        Seed-File (Join-Path $root 'projects\shanqiao-project\project.marker') 'shanqiao-project-must-survive'
        $script:legacySnapshot = @(Snapshot-Files $legacyFiles.ToArray())
        Write-Evidence 'legacy-baseline.json' $legacySnapshot
        $script:setupReady = $true
    }
    if ($setupReady) {
        Invoke-Stage 'installer-identity' {
            $input = Get-Content -LiteralPath (Join-Path $evidence 'input.json') -Raw | ConvertFrom-Json
            $executables = @(Get-ChildItem -LiteralPath (Join-Path $root 'artifact') -Recurse -File -Filter '*.exe')
            if ($executables.Count -ne 1 -or $executables[0].Name -notmatch '^山桥AI平台-.+\.exe$') { throw 'Artifact must contain exactly one Chinese-named 山桥AI平台 installer EXE.' }
            $hash = (Get-FileHash -LiteralPath $executables[0].FullName -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($internalInstaller) {
                if ($input.installation_mode -ne 'installer_internal') { throw 'Internal installer mode differs from dispatch.' }
                $checked = & node (Join-Path $PSScriptRoot 'check-synthetic.mjs') $executables[0].FullName (Join-Path $root 'artifact\synthetic-installer.json') (Join-Path $evidence 'input.json')
                if ($LASTEXITCODE -ne 0) { throw 'Synthetic internal installer does not match the bound source and kit.' }
                Write-Evidence 'synthetic-installer.json' ($checked | ConvertFrom-Json)
            } elseif ($hash -ne $input.expected_sha256) { throw 'Installer SHA-256 differs from the authorized dispatch digest.' }
            $script:installer = $executables[0].FullName
            Write-Evidence 'installer.json' @{ source_run_id = $input.run_id; name = $executables[0].Name; bytes = $executables[0].Length; sha256 = $hash; authenticode_status = [string](Get-AuthenticodeSignature -LiteralPath $installer).Status; windows_execution = 'running'; build_performed = $false }
        }
        if ($null -ne $installer) {
            foreach ($theme in @('light', 'dark')) {
                Invoke-Stage ("installer-theme-" + $theme) {
                    Add-Type -AssemblyName System.Drawing
                    Add-Type -AssemblyName System.Windows.Forms
                    $preview = Start-Process -FilePath $installer -ArgumentList ("/THEME=" + $theme + " /D=" + (Join-Path $root ("preview-" + $theme))) -PassThru
                    try {
                        $deadline = [DateTime]::UtcNow.AddSeconds(30)
                        do {
                            Start-Sleep -Milliseconds 200
                            $preview.Refresh()
                        } while (-not $preview.HasExited -and $preview.MainWindowHandle -eq 0 -and [DateTime]::UtcNow -lt $deadline)
                        if ($preview.HasExited -or $preview.MainWindowHandle -eq 0) { throw 'Installer wizard window did not appear.' }
                        if ($preview.MainWindowTitle -notmatch '山桥AI平台') { throw 'Installer wizard title is missing the product name.' }
                        $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
                        $bitmap = [System.Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
                        $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
                        try {
                            $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
                            $bitmap.Save((Join-Path $evidence ("installer-" + $theme + ".png")), [System.Drawing.Imaging.ImageFormat]::Png)
                        } finally { $graphics.Dispose(); $bitmap.Dispose() }
                        Write-Evidence ("installer-" + $theme + ".json") @{ title = $preview.MainWindowTitle; theme = $theme; pid = $preview.Id }
                    } finally { Stop-Tree $preview; $preview.Dispose() }
                }
            }
            if ($internalInstaller) {
                Invoke-Stage 'single-exe-clean-configuration-precondition' {
                    if (Test-Path -LiteralPath $ssoConfig) { throw 'Fresh internal installation must start without an SSO configuration.' }
                    if (Test-Path -LiteralPath $env:PRODUCT_EXE) { throw 'Fresh internal installation must start without the product executable.' }
                    Write-Evidence 'single-exe-precondition.json' @{ configuration_existed = $false; companion_import_called = $false; synthetic_only = $true }
                }
                Invoke-Stage 'single-exe-cancel-before-install' {
                    Invoke-BoundedProcess 'wizard-cancel-fresh' (Get-Command pwsh).Source @('-NoProfile', '-STA', '-File', (Join-Path $PSScriptRoot 'installer-ui.ps1'), '-Action', 'cancel', '-Installer', $installer, '-Directory', $install, '-Executable', $env:PRODUCT_EXE, '-Output', (Join-Path $evidence 'wizard-cancel-fresh.json')) 90
                    if (Test-Path -LiteralPath $ssoConfig) { throw 'Cancelling the fresh wizard created an SSO configuration.' }
                }
            }
            Invoke-Stage 'install' {
                $script:installAttempted = $true
                if ($internalInstaller) {
                    # The actual wizard's default Launch now checkbox launches the first app process.
                    Invoke-BoundedProcess 'install-wizard' (Get-Command pwsh).Source @('-NoProfile', '-STA', '-File', (Join-Path $PSScriptRoot 'installer-ui.ps1'), '-Action', 'install', '-Installer', $installer, '-Directory', $install, '-Executable', $env:PRODUCT_EXE, '-Output', (Join-Path $evidence 'install-wizard.json')) 600
                } else {
                    # Historical mode tests the existing silent path and later companion import.
                    Invoke-BoundedProcess 'install' $installer @() 480 ('/S /D=' + $install)
                }
                Stop-ProductProcesses
                if (-not (Test-Path -LiteralPath $env:PRODUCT_EXE -PathType Leaf)) { throw 'Installer did not create the expected product executable.' }
                $script:firstVersion = (Get-Item -LiteralPath $env:PRODUCT_EXE).VersionInfo.ProductVersion
                $script:firstExeHash = (Get-FileHash -LiteralPath $env:PRODUCT_EXE -Algorithm SHA256).Hash
                if ($internalInstaller) {
                    Invoke-BoundedProcess 'installed-icon' (Get-Command pwsh).Source @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'installed-icon.ps1'), '-Executable', $env:PRODUCT_EXE, '-Output', (Join-Path $evidence 'installed-application-icon')) 30
                }
                $shortcutProbe = Join-Path $private 'shortcut-probe.lnk'
                [ValidationShortcut]::Create($shortcutProbe, $env:PRODUCT_EXE)
                $probeLink = [ValidationShortcut]::Read($shortcutProbe)
                Write-Evidence 'shortcut-reader-probe.json' @{ expected = $env:PRODUCT_EXE; target = $probeLink[0]; icon = $probeLink[1]; bytes = (Get-Item $shortcutProbe).Length }
                if ($probeLink[0] -ne $env:PRODUCT_EXE) { throw 'Native Unicode shortcut reader qualification failed.' }
                $script:installedIntegration = Get-Integrations
                Write-Evidence 'installed-integrations.json' $installedIntegration
                Assert-InstalledIntegrations $installedIntegration
                Assert-Snapshot 'legacy-after-install' $legacySnapshot
            }
            if (Test-Path -LiteralPath $env:PRODUCT_EXE -PathType Leaf) {
                Invoke-Stage 'temporary-playwright-dependencies' {
                    $npmCli = Join-Path (Split-Path (Get-Command node.exe).Source) 'node_modules\npm\bin\npm-cli.js'
                    Invoke-BoundedProcess 'npm-install' (Get-Command node.exe).Source @($npmCli, 'install', '--prefix', $env:PLAYWRIGHT_ROOT, '--no-audit', '--no-fund', '--ignore-scripts', '--no-package-lock', 'playwright@1.58.2', 'fflate@0.8.2') 180
                }
                Invoke-Stage 'installed-electron-ui' {
                    Stop-ProductProcesses
                    # ui.mjs owns Electron's desktop profile, the gateway origin, and its normal shutdown.
                    Invoke-BoundedProcess 'ui' (Get-Command node.exe).Source @((Join-Path $PSScriptRoot 'ui.mjs')) 2280
                }
                Invoke-Stage 'protocol-after-first-launch' {
                    $integration = Get-Integrations
                    Write-Evidence 'launched-integrations.json' $integration
                    if (-not $integration.protocol_command -or -not $integration.protocol_command.Contains($env:PRODUCT_EXE)) {
                        throw 'First launch did not register shanqiao:// for this executable.'
                    }
                }
            }
        }
    }
} finally {
    if ($setupReady) {
        Invoke-Stage 'stop-electron-before-lifecycle' { Stop-ProductProcesses }
        Invoke-Stage 'snapshot-preserved-data' {
            $files = [Collections.Generic.List[string]]::new()
            $files.AddRange([string[]]$legacyFiles.ToArray())
            $files.Add((Join-Path $env:SHANQIAO_HOME 'preservation.marker'))
            $files.Add((Join-Path $root 'projects\shanqiao-project\project.marker'))
            if ($internalInstaller) {
                if (-not (Test-Path -LiteralPath $ssoConfig -PathType Leaf)) { throw 'Cannot preserve an internal configuration that the installer did not create.' }
                # A valid existing file differs from the embedded file, so replacement would be observable.
                [IO.File]::AppendAllText($ssoConfig, "`r`n# preserve-existing-valid-synthetic-config`r`n", [Text.UTF8Encoding]::new($false))
                $acl = Get-Acl -LiteralPath $ssoConfig
                $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'), 'Read', 'Allow'))
                Set-Acl -LiteralPath $ssoConfig -AclObject $acl
                # AppData credentials survive overwrite, while normal uninstall removes
                # that application-owned directory. SHANQIAO_HOME remains durable data.
                $script:configurationSnapshot = @(Snapshot-Files @($ssoConfig))
                Write-Evidence 'configuration-before-overwrite.json' $configurationSnapshot
            }
            $manifest = Join-Path $root 'preserve-files.json'
            if (Test-Path -LiteralPath $manifest) {
                $requested = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json -NoEnumerate
                if ($requested -isnot [Array] -or $requested.Count -gt 10000) { throw 'preserve-files.json must be an array of at most 10000 private file paths.' }
                foreach ($path in $requested) {
                    if ($path -isnot [string]) { throw 'Preservation manifest paths must be strings.' }
                    $files.Add($path)
                }
            }
            # Include real settings, account state and knowledge index even when UI lists only projects.
            foreach ($path in Get-DurableHomeFiles) { $files.Add($path) }
            $script:preserveSnapshot = @(Snapshot-Files $files.ToArray())
            Write-Evidence 'preservation-baseline.json' $preserveSnapshot
        }
        if ($installAttempted -and (Test-Path -LiteralPath $env:PRODUCT_EXE)) {
            if ($internalInstaller) {
                Invoke-Stage 'single-exe-cancel-preserves-existing-configuration' {
                    Invoke-BoundedProcess 'wizard-cancel-existing' (Get-Command pwsh).Source @('-NoProfile', '-STA', '-File', (Join-Path $PSScriptRoot 'installer-ui.ps1'), '-Action', 'cancel', '-Installer', $installer, '-Directory', $install, '-Executable', $env:PRODUCT_EXE, '-Output', (Join-Path $evidence 'wizard-cancel-existing.json')) 90
                }
                Invoke-Stage 'single-exe-locked-config-fails-without-overwrite' {
                    $before = (Get-FileHash -LiteralPath $ssoConfig).Hash
                    $locked = [IO.File]::Open($ssoConfig, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
                    try { Invoke-BoundedProcess 'locked-config-install' $installer @() 480 ('/S /D=' + $install) @(2) }
                    finally { $locked.Dispose() }
                    # Prove this fixture released its exclusive handle before the repair attempt.
                    $reopened = [IO.File]::Open($ssoConfig, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
                    $reopened.Dispose()
                    if ((Get-FileHash -LiteralPath $ssoConfig).Hash -ne $before) { throw 'Failed installation overwrote existing configuration bytes.' }
                    Write-Evidence 'locked-config-install.json' @{ scope = 'Silent installation failure; no GUI failure-page claim'; expected_exit_code = 2; configuration_unchanged = $true; exclusive_reopen_after_dispose = $true; immediate_launch = $false }
                }
            }
            Invoke-Stage 'same-version-overwrite-not-cross-version-upgrade' {
                Stop-ProductProcesses
                Invoke-BoundedProcess 'same-version-overwrite' $installer @() 480 ('/S /D=' + $install)
                Stop-ProductProcesses
                $afterVersion = (Get-Item -LiteralPath $env:PRODUCT_EXE).VersionInfo.ProductVersion
                $afterHash = (Get-FileHash -LiteralPath $env:PRODUCT_EXE -Algorithm SHA256).Hash
                Write-Evidence 'same-version-overwrite.json' @{ scope = 'Same installer/version overwrite only; NOT cross-version upgrade or updater acceptance.'; before_version = $firstVersion; after_version = $afterVersion; executable_sha256_unchanged = $afterHash -eq $firstExeHash }
                if ($afterVersion -ne $firstVersion -or $afterHash -ne $firstExeHash) { throw 'Same-version overwrite changed executable identity.' }
                $value = Get-Integrations
                Write-Evidence 'overwritten-integrations.json' $value
                Assert-InstalledIntegrations $value
                if ($internalInstaller) {
                    $aclCheck = & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'verify-sso-config.ps1') -Action installed
                    if ($LASTEXITCODE -ne 0) { throw 'Overwrite did not tighten the existing configuration ACL.' }
                    Write-Evidence 'single-exe-overwrite-config.json' ($aclCheck | ConvertFrom-Json)
                }
            }
            Invoke-Stage 'data-after-overwrite' {
                Assert-Snapshot 'preserved-after-overwrite' $preserveSnapshot
                if ($internalInstaller) { Assert-Snapshot 'configuration-after-overwrite' $configurationSnapshot }
            }
        }
        if ($installAttempted) {
            Invoke-Stage 'uninstall' {
                Stop-ProductProcesses
                $uninstallers = @(Get-ChildItem -LiteralPath $install -Filter 'Uninstall *.exe' -File -ErrorAction Stop)
                if ($uninstallers.Count -ne 1) { throw 'Expected exactly one installed product uninstaller.' }
                $copy = Join-Path $private 'uninstall.exe'
                Copy-Item -LiteralPath $uninstallers[0].FullName -Destination $copy
                # Running a private copy with _? avoids the NSIS asynchronous self-copy handoff.
                Invoke-BoundedProcess 'uninstall' $copy @() 240 ('/S _?=' + $install)
                if (Test-Path -LiteralPath $env:PRODUCT_EXE) { throw 'Product executable remains after uninstallation.' }
                $value = Get-Integrations
                Write-Evidence 'uninstalled-integrations.json' $value
                if ($value.uninstall.Count -ne 0 -or $value.shortcuts.Count -ne 0 -or $value.protocol_command) { throw 'Product registration or shortcuts remain after uninstallation.' }
                if ($null -ne $installedIntegration) {
                    foreach ($link in $installedIntegration.shortcuts) {
                        if (Test-Path -LiteralPath $link.path) { throw 'An originally installed shortcut remains after uninstallation.' }
                    }
                }
            }
        }
        Invoke-Stage 'data-after-uninstall' { Assert-Snapshot 'preserved-after-uninstall' $preserveSnapshot }
        if ($internalInstaller) {
            Invoke-Stage 'single-exe-configuration-removed-with-application-data' {
                if (Test-Path -LiteralPath $ssoConfig) { throw 'Uninstall left the application-owned SSO configuration behind.' }
                Write-Evidence 'configuration-after-uninstall.json' @{ scope = 'Application-owned AppData credentials are removed; SHANQIAO_HOME, accounts and knowledge data have separate preservation checks'; configuration_removed = $true }
            }
        }
        Invoke-Stage 'legacy-isolation-after-uninstall' { Assert-Snapshot 'legacy-after-uninstall' $legacySnapshot }
    }
    Invoke-Stage 'final-process-cleanup' { Stop-ProductProcesses }
    Invoke-Stage 'firewall-cleanup' {
        $removed = @(
            foreach ($rule in Get-NetFirewallRule -Name 'BuddyValidation-*' -ErrorAction SilentlyContinue) {
                $applications = @($rule | Get-NetFirewallApplicationFilter)
                if (@($applications | Where-Object { $_.Program -eq $env:PRODUCT_EXE }).Count -gt 0) {
                    $rule | Remove-NetFirewallRule
                    $rule.Name
                }
            }
        )
        Write-Evidence 'firewall-cleanup.json' @{ removed_owned_rules = $removed }
    }
    foreach ($folder in $knownFolders) {
        Invoke-Stage ('restore-known-folder-' + $folder.id) { [ValidationKnownFolders]::Set($folder.id, $folder.original) }
    }
    foreach ($marker in $localCacheMarkers) {
        if (Test-Path -LiteralPath $marker) { Remove-Item -LiteralPath $marker -Force }
    }
    foreach ($key in $oldEnvironment.Keys) { [Environment]::SetEnvironmentVariable($key, $oldEnvironment[$key]) }
    $failed = @($stages | Where-Object { $_.status -ne 'passed' })
    Write-Evidence 'result.json' @{ windows_executed = $true; platform = [Environment]::OSVersion.VersionString; node = (& node --version); status = $(if ($failed.Count -eq 0) { 'passed' } else { 'failed' }); failed_stages = @($failed | ForEach-Object { $_.stage }); cross_version_upgrade = 'not tested'; sensitive_material = 'Private temporary directories only; DB, source bundle, credentials and raw logs are not uploaded.' }
}
if (@($stages | Where-Object { $_.status -ne 'passed' }).Count -gt 0) { exit 1 }
