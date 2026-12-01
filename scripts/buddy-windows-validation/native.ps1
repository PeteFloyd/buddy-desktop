param(
  [Parameter(Mandatory)][ValidateSet('pick', 'snapshot', 'watch', 'interrupt-install', 'offline-on', 'offline-off')][string]$Action,
  [int]$ProductPid,
  [string]$Directory,
  [string]$Output,
  [string]$Executable,
  [string]$RuleName
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
switch ($Action) {
  'interrupt-install' {
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    $installer = $null
    do {
      $matches = @(Get-CimInstance Win32_Process | Where-Object {
        $_.ExecutablePath -eq $Executable -and $_.CommandLine -and
        ([string]$_.CommandLine).Contains($Directory) -and
        ([string]$_.CommandLine).Contains('pnpm.mjs') -and
        ([string]$_.CommandLine).Contains('mcp-local-rag@0.23.3')
      })
      if ($matches.Count -gt 1) { throw 'Concurrent plugin installers detected before interruption.' }
      if ($matches.Count -eq 1) { $installer = $matches[0]; break }
      Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    if ($null -eq $installer) { throw 'No installed Electron plugin preparation process found.' }
    $process = Get-Process -Id $installer.ProcessId -ErrorAction Stop
    try {
      $process.Kill($true)
      if (-not $process.WaitForExit(15000)) { throw 'Interrupted installer did not exit.' }
      @{ processId = $installer.ProcessId; parentProcessId = $installer.ParentProcessId; stagingDirectory = $Directory; interruption = 'forced termination of observed plugin preparation child; desktop remains running' } |
        ConvertTo-Json | Set-Content -LiteralPath $Output -Encoding utf8
    } finally { $process.Dispose() }
  }
  'watch' {
    $seen = [Collections.Generic.HashSet[int]]::new()
    [IO.File]::WriteAllText($Output, '')
    while (-not (Test-Path -LiteralPath "$Output.stop")) {
      foreach ($item in @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $Executable })) {
        if ($seen.Add([int]$item.ProcessId)) {
          $item | Select-Object ProcessId, ParentProcessId, ExecutablePath, CommandLine |
            ConvertTo-Json -Compress | Add-Content -LiteralPath $Output -Encoding utf8
        }
      }
      Start-Sleep -Milliseconds 500
    }
  }
  'snapshot' {
    @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $Executable } |
      Select-Object ProcessId, ParentProcessId, ExecutablePath, CommandLine) |
      ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $Output -Encoding utf8
  }
  'offline-on' {
    New-NetFirewallRule -Name $RuleName -DisplayName $RuleName -Direction Outbound -Action Block -Profile Any `
      -Program $Executable -RemoteAddress @('0.0.0.0-126.255.255.255', '128.0.0.0-255.255.255.255', '::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff') | Out-Null
    Get-NetFirewallRule -Name $RuleName | Select-Object Name, Enabled, Direction, Action | ConvertTo-Json | Set-Content -LiteralPath $Output
  }
  'offline-off' {
    Get-NetFirewallRule -Name $RuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  }
  'pick' {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $condition = [System.Windows.Automation.AndCondition]::new(
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $ProductPid),
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ClassNameProperty, '#32770'))
    $deadline = [DateTime]::UtcNow.AddSeconds(45)
    $dialog = $null
    while ($null -eq $dialog -and [DateTime]::UtcNow -lt $deadline) {
      $dialog = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
      if ($null -eq $dialog) { Start-Sleep -Milliseconds 200 }
    }
    if ($null -eq $dialog) { throw 'Electron-owned native folder dialog did not appear' }
    $rect = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bitmap = [System.Drawing.Bitmap]::new($rect.Width, $rect.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
      $graphics.CopyFromScreen($rect.Location, [System.Drawing.Point]::Empty, $rect.Size)
      $bitmap.Save("$Output.png", [System.Drawing.Imaging.ImageFormat]::Png)
    } finally { $graphics.Dispose(); $bitmap.Dispose() }
    $nodes = $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    @($nodes | ForEach-Object { @{ name = $_.Current.Name; id = $_.Current.AutomationId; type = $_.Current.ControlType.ProgrammaticName } }) |
      ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$Output.controls.json" -Encoding utf8
    # The folder picker accepts an absolute directory in its native Folder field.
    $editCondition = [System.Windows.Automation.AndCondition]::new(
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit),
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, '1001'))
    $field = $dialog.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $editCondition)
    if ($null -eq $field) { throw 'Native folder path field 1001 not found; see controls evidence.' }
    $value = $field.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    $value.SetValue($Directory)
    if ($value.Current.Value -ne $Directory) { throw 'Native folder field did not accept the requested path.' }
    $buttonCondition = [System.Windows.Automation.AndCondition]::new(
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button),
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, '1'))
    $select = $dialog.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $buttonCondition)
    if ($null -eq $select -or -not $select.Current.IsEnabled) { throw 'Native folder confirmation button 1 not available.' }
    $buttonName = $select.Current.Name
    $invoke = $select.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $invoke.Invoke()
    @{ directory = $Directory; processId = $ProductPid; button = $buttonName; nativeDialog = $true } |
      ConvertTo-Json | Set-Content -LiteralPath $Output -Encoding utf8
  }
}
