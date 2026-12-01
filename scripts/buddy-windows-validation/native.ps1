param(
  [Parameter(Mandatory)][ValidateSet('pick', 'snapshot', 'watch', 'offline-on', 'offline-off')][string]$Action,
  [int]$ProductPid,
  [string]$Directory,
  [string]$Output,
  [string]$Executable,
  [string]$RuleName
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
switch ($Action) {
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
    # Only the real dialog receives input; no renderer or picker implementation is replaced.
    $shell = New-Object -ComObject WScript.Shell
    if (-not $shell.AppActivate($ProductPid)) { throw 'Cannot focus Electron folder dialog' }
    $dialog.SetFocus()
    [System.Windows.Forms.Clipboard]::SetText($Directory)
    [System.Windows.Forms.SendKeys]::SendWait('%d')
    [System.Windows.Forms.SendKeys]::SendWait('^v')
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    $buttonCondition = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    $select = $null
    while ($null -eq $select -and [DateTime]::UtcNow -lt $deadline) {
      $buttons = $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonCondition)
      foreach ($button in $buttons) {
        if ($button.Current.Name -match '^(Select Folder|选择文件夹|选择文件夹\([A-Z]\))' -and $button.Current.IsEnabled) { $select = $button; break }
      }
      if ($null -eq $select) { Start-Sleep -Milliseconds 200 }
    }
    if ($null -eq $select) {
      $nodes = $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      @($nodes | ForEach-Object { @{ name = $_.Current.Name; id = $_.Current.AutomationId; type = $_.Current.ControlType.ProgrammaticName } }) |
        ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$Output.controls.json" -Encoding utf8
      throw 'Native Select Folder button not found'
    }
    # Explorer finishes address navigation asynchronously. Verify its address exposes our path.
    $matched = $false
    while (-not $matched -and [DateTime]::UtcNow -lt $deadline) {
      $nodes = $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      foreach ($node in $nodes) {
        if ($node.Current.Name.Contains($Directory)) { $matched = $true; break }
        $pattern = $null
        if ($node.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
          if ($pattern.Current.Value -eq $Directory) { $matched = $true; break }
        }
      }
      if (-not $matched) { Start-Sleep -Milliseconds 200 }
    }
    if (-not $matched) { throw 'Native dialog did not navigate to requested directory' }
    $buttonName = $select.Current.Name
    $invoke = $select.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $invoke.Invoke()
    @{ directory = $Directory; processId = $ProductPid; button = $buttonName; nativeDialog = $true } |
      ConvertTo-Json | Set-Content -LiteralPath $Output -Encoding utf8
  }
}
