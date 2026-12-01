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
    # The Windows Shell exposes some native dialog controls to UIA only as Panes.
    # Enumerate their actual HWND classes/ids and drive the standard Folder edit and OK control.
    Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class ValidationFolderControls {
    private delegate bool EnumProc(IntPtr window, IntPtr parameter);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr parameter);
    [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr window);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder text, int length);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder text, int length);
    [DllImport("user32.dll", EntryPoint="SendMessageW", CharSet=CharSet.Unicode)] public static extern IntPtr SetText(IntPtr window, uint message, IntPtr wParam, string value);
    [DllImport("user32.dll", EntryPoint="SendMessageTimeoutW", CharSet=CharSet.Unicode, SetLastError=true)] private static extern IntPtr ReadText(IntPtr window, uint message, IntPtr wParam, StringBuilder value, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll", EntryPoint="SendMessageW")] public static extern IntPtr Send(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
    public static string ClassName(IntPtr window) { var text=new StringBuilder(256); GetClassName(window,text,text.Capacity); return text.ToString(); }
    public static string Text(IntPtr window) { var text=new StringBuilder(32768); GetWindowText(window,text,text.Capacity); return text.ToString(); }
    public static string EditText(IntPtr window) {
        var text=new StringBuilder(32768); IntPtr copied;
        if (ReadText(window,0x000D,new IntPtr(text.Capacity),text,2,5000,out copied)==IntPtr.Zero) throw new InvalidOperationException("Native Folder edit did not answer WM_GETTEXT.");
        return text.ToString();
    }
    public static IntPtr[] Children(IntPtr parent) {
        var windows=new List<IntPtr>();
        EnumProc visit=(window,parameter)=>{windows.Add(window);return true;};
        EnumChildWindows(parent,visit,IntPtr.Zero);
        return windows.ToArray();
    }
}
'@
    $windows = @([ValidationFolderControls]::Children([IntPtr]$dialog.Current.NativeWindowHandle))
    @($windows | ForEach-Object { @{ handle = $_.ToInt64(); id = [ValidationFolderControls]::GetDlgCtrlID($_); class = [ValidationFolderControls]::ClassName($_); text = [ValidationFolderControls]::Text($_) } }) |
      ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$Output.win32-controls.json" -Encoding utf8
    $fields = @($windows | Where-Object { [ValidationFolderControls]::ClassName($_) -eq 'Edit' -and [ValidationFolderControls]::GetDlgCtrlID($_) -eq 1152 })
    $buttons = @($windows | Where-Object { [ValidationFolderControls]::ClassName($_) -eq 'Button' -and [ValidationFolderControls]::GetDlgCtrlID($_) -eq 1 })
    if ($fields.Count -ne 1 -or $buttons.Count -ne 1) { throw 'Unique native Folder edit 1152 and confirmation button 1 not found; see Win32 controls.' }
    [void][ValidationFolderControls]::SetText($fields[0], 0x000C, [IntPtr]::Zero, $Directory)
    if ([ValidationFolderControls]::EditText($fields[0]) -ne $Directory) { throw 'Native Folder edit did not accept the requested path.' }
    if (-not [ValidationFolderControls]::IsWindowEnabled($buttons[0])) { throw 'Native folder confirmation is disabled.' }
    $buttonName = [ValidationFolderControls]::Text($buttons[0])
    [void][ValidationFolderControls]::Send($buttons[0], 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
    @{ directory = $Directory; processId = $ProductPid; button = $buttonName; nativeDialog = $true } |
      ConvertTo-Json | Set-Content -LiteralPath $Output -Encoding utf8
  }
}
