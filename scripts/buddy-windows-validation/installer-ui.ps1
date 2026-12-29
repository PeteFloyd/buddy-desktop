# Real native wizard actions; no product configuration is written by this probe.
[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('install', 'cancel')][string] $Action,
      [Parameter(Mandatory)][string] $Installer, [Parameter(Mandatory)][string] $Directory,
      [Parameter(Mandatory)][string] $Executable, [Parameter(Mandatory)][string] $Output)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Native Windows is required for the actual installer UI.' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$config = Join-Path ([Environment]::GetFolderPath('ApplicationData')) '山桥AI平台\sso-client.env'
$before = if (Test-Path -LiteralPath $config) { (Get-FileHash -LiteralPath $config).Hash } else { $null }
$process = Start-Process -FilePath $Installer -ArgumentList ('/THEME=light /D=' + $Directory) -PassThru
function Find-Control([string[]] $Names) {
    $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $process.Id)
    $elements = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
    foreach ($element in $elements) {
        if ($Names -contains $element.Current.Name -and -not $element.Current.IsOffscreen -and $element.Current.IsEnabled) { return $element }
    }
    return $null
}
function Wait-Control([string[]] $Names, [int] $Seconds = 60) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        $process.Refresh()
        if ($process.HasExited) { throw 'Installer exited before its expected native control appeared.' }
        $control = Find-Control $Names
        if ($null -ne $control) { return $control }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Expected native installer control did not appear before the deadline.'
}
function Invoke-Control($Element) {
    $pattern = $Element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    ([System.Windows.Automation.InvokePattern]$pattern).Invoke()
}
function Capture([string] $Suffix) {
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bitmap = [System.Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try { $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size); $bitmap.Save($Output + $Suffix + '.png') }
    finally { $graphics.Dispose(); $bitmap.Dispose() }
}
try {
    $installButton = Wait-Control @('立即安装', 'Install now')
    Capture '-welcome'
    if ($Action -eq 'cancel') {
        Invoke-Control (Wait-Control @('×'))
        $deadline = [DateTime]::UtcNow.AddSeconds(20)
        while (-not $process.WaitForExit(250) -and [DateTime]::UtcNow -lt $deadline) {
            $confirmation = Find-Control @('是(&Y)', '是', 'Yes', '&Yes', '确定', 'OK')
            if ($null -ne $confirmation) { Invoke-Control $confirmation }
        }
        if (-not $process.HasExited) { throw 'Installer did not exit after cancellation.' }
        $after = if (Test-Path -LiteralPath $config) { (Get-FileHash -LiteralPath $config).Hash } else { $null }
        if ($before -ne $after) { throw 'Cancelling the wizard modified the previous SSO configuration.' }
        @{ action = 'cancel'; native_wizard = $true; configuration_unchanged = $true; exit_code = $process.ExitCode } | ConvertTo-Json | Set-Content -LiteralPath $Output -Encoding utf8
        exit
    }
    if ($null -ne $before) { throw 'The clean-install UI scenario requires no existing SSO configuration.' }
    Invoke-Control $installButton
    $finish = Wait-Control @('完成', 'Finish') 480
    & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'verify-sso-config.ps1') -Action installed | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'The completed wizard did not publish a private configuration before Launch now.' }
    $launch = Wait-Control @('立即启动', 'Launch now')
    $toggle = [System.Windows.Automation.TogglePattern]$launch.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
    if ($toggle.Current.ToggleState -ne [System.Windows.Automation.ToggleState]::On) { throw 'Launch now was not enabled by the real completed wizard.' }
    Capture '-completed'
    Invoke-Control $finish
    if (-not $process.WaitForExit(30000) -or $process.ExitCode -ne 0) { throw 'The completed installer did not exit successfully.' }
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    $welcomeReady = $false
    $productPid = $null
    do {
        foreach ($item in @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $Executable })) {
            $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$item.ProcessId)
            $elements = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
            foreach ($element in $elements) {
                if (-not $element.Current.IsOffscreen -and $element.Current.Name -in @('点击登录', 'Click to sign in', 'Sign in')) { $welcomeReady = $true; $productPid = $item.ProcessId; break }
            }
            if ($welcomeReady) { break }
        }
        if (-not $welcomeReady) { Start-Sleep -Milliseconds 500 }
    } while (-not $welcomeReady -and [DateTime]::UtcNow -lt $deadline)
    Capture '-immediate-launch'
    if (-not $welcomeReady) { throw 'Launch now did not expose the actual visible welcome sign-in control.' }
    @{ action = 'install'; native_wizard = $true; no_preimport = $true; configuration_ready_before_finish = $true;
       launch_now_checked = $true; visible_login_after_launch = $true; product_pid = $productPid; exit_code = 0 } | ConvertTo-Json | Set-Content -LiteralPath $Output -Encoding utf8
} finally {
    if (-not $process.HasExited) { $process.Kill($true); [void]$process.WaitForExit(15000) }
    $process.Dispose()
}
