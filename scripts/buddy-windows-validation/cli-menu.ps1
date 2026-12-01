# Start this helper before clicking the installed application's visible Application menu.
# It requests the real command-management menu action; the caller must verify its dialog.
param(
  [Parameter(Mandatory)][ValidateRange(1, 2147483647)][int]$ProductPid,
  [Parameter(Mandatory)][string]$Output,
  [ValidateRange(1, 60)][int]$TimeoutSeconds = 25
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'This helper requires Windows.' }

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class ValidationCliMenu {
    private delegate bool EnumProc(IntPtr window, IntPtr parameter);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback, IntPtr parameter);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder text, int length);
    public static uint ProcessId(IntPtr window) {
        uint processId;
        GetWindowThreadProcessId(window, out processId);
        return processId;
    }
    public static IntPtr[] Popups(uint processId) {
        var result = new List<IntPtr>();
        EnumProc visit = (window, parameter) => {
            if (!IsWindowVisible(window) || ProcessId(window) != processId) return true;
            var name = new StringBuilder(256);
            GetClassName(window, name, name.Capacity);
            if (name.ToString() == "#32768") result.Add(window);
            return true;
        };
        if (!EnumWindows(visit, IntPtr.Zero)) throw new InvalidOperationException("Native window enumeration failed.");
        return result.ToArray();
    }
}
'@

$expectedNames = @('管理 dsh 命令…', 'Manage dsh Command…')
$evidence = [ordered]@{
  status = 'waiting'
  processId = $ProductPid
  expectedNames = $expectedNames
  discovery = 'visible native #32768 windows owned by the supplied PID; UIA MenuItem descendants'
  startedAt = [DateTime]::UtcNow.ToString('o')
  popups = @()
  target = $null
  activation = $null
}
function Save-MenuEvidence {
  $evidence | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $Output -Encoding utf8
}
function Format-WindowHandle([IntPtr]$Handle) {
  if ($Handle -eq [IntPtr]::Zero) { return $null }
  return '0x' + $Handle.ToInt64().ToString('X')
}

try {
  $product = Get-Process -Id $ProductPid -ErrorAction Stop
  $started = $product.StartTime.ToUniversalTime().Ticks
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  $condition = [System.Windows.Automation.AndCondition]::new(
    [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $ProductPid),
    [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem))
  $selected = $null
  Save-MenuEvidence
  do {
    $currentProduct = Get-Process -Id $ProductPid -ErrorAction Stop
    if ($currentProduct.StartTime.ToUniversalTime().Ticks -ne $started) { throw 'The supplied process was replaced.' }
    $commandItems = [Collections.Generic.List[object]]::new()
    $observed = [Collections.Generic.List[object]]::new()
    foreach ($window in @([ValidationCliMenu]::Popups([uint32]$ProductPid))) {
      try {
        $popup = [System.Windows.Automation.AutomationElement]::FromHandle($window)
        if ($popup.Current.ProcessId -ne $ProductPid) { throw 'Popup UIA process does not match its HWND owner.' }
        $items = $popup.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
        $labels = [Collections.Generic.List[string]]::new()
        for ($index = 0; $index -lt $items.Count; $index++) {
          $item = $items.Item($index)
          $name = $item.Current.Name
          # Only fixed command labels leave this process; unrelated menu text stays private.
          if ($expectedNames -ccontains $name) {
            $labels.Add($name)
            $commandItems.Add([pscustomobject]@{ Element = $item; Window = $window; Name = $name })
          } else { $labels.Add('[redacted-menu-label]') }
        }
        $observed.Add(@{
          handle = Format-WindowHandle $window
          nativeProcessId = [ValidationCliMenu]::ProcessId($window)
          uiaProcessId = $popup.Current.ProcessId
          itemCount = $items.Count
          labels = @($labels.ToArray())
        })
      } catch [System.Windows.Automation.ElementNotAvailableException] {
        # A popup can close between enumeration and UIA discovery; retry within the deadline.
      }
    }
    $evidence.popups = @($observed.ToArray())
    if ($commandItems.Count -gt 1) { throw 'More than one matching command-management menu item is visible.' }
    if ($commandItems.Count -eq 1) { $selected = $commandItems[0]; break }
    Start-Sleep -Milliseconds 150
  } while ([DateTime]::UtcNow -lt $deadline)
  if ($null -eq $selected) { throw 'No exact command-management item found in a popup owned by the supplied PID.' }

  $target = $selected.Element
  $state = $target.Current
  if ($state.ProcessId -ne $ProductPid -or $state.Name -cne $selected.Name -or
      -not $state.IsEnabled -or $state.IsOffscreen -or
      [ValidationCliMenu]::ProcessId($selected.Window) -ne $ProductPid -or
      -not [ValidationCliMenu]::IsWindowVisible($selected.Window)) {
    throw 'Menu target identity, ownership, or availability changed before activation.'
  }
  $targetWindow = [IntPtr]::new([long]$state.NativeWindowHandle)
  if ($targetWindow -ne [IntPtr]::Zero -and [ValidationCliMenu]::ProcessId($targetWindow) -ne $ProductPid) {
    throw 'The menu item HWND belongs to another process.'
  }
  $evidence.target = @{
    name = $state.Name
    processId = $state.ProcessId
    nativeHandle = Format-WindowHandle $targetWindow
    popupHandle = Format-WindowHandle $selected.Window
    runtimeId = @($target.GetRuntimeId())
    enabled = $state.IsEnabled
    offscreen = $state.IsOffscreen
  }
  $evidence.status = 'target-observed'
  Save-MenuEvidence
  $pattern = $null
  if ($target.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
    $evidence.activation = 'UIA.InvokePattern.Invoke'
    Save-MenuEvidence
    ([System.Windows.Automation.InvokePattern]$pattern).Invoke()
  } elseif ($target.TryGetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern, [ref]$pattern)) {
    $evidence.activation = 'UIA.LegacyIAccessiblePattern.DoDefaultAction'
    Save-MenuEvidence
    ([System.Windows.Automation.LegacyIAccessiblePattern]$pattern).DoDefaultAction()
  } else { throw 'The observed menu item exposes no supported activation pattern.' }
  $evidence.status = 'activation-requested'
  $evidence.finishedAt = [DateTime]::UtcNow.ToString('o')
  Save-MenuEvidence
} catch {
  $evidence.status = 'failed'
  $evidence.errorType = $_.Exception.GetType().FullName
  $evidence.finishedAt = [DateTime]::UtcNow.ToString('o')
  Save-MenuEvidence
  throw
}
