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
    public static string WindowClass(IntPtr window) {
        var name = new StringBuilder(256);
        GetClassName(window, name, name.Capacity);
        return name.ToString();
    }
    public static IntPtr[] VisibleWindows(uint processId) {
        var result = new List<IntPtr>();
        EnumProc visit = (window, parameter) => {
            if (!IsWindowVisible(window) || ProcessId(window) != processId) return true;
            result.Add(window);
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
  discovery = 'all visible top-level HWNDs owned by the supplied PID; UIA menu descendants without a window-class filter'
  startedAt = [DateTime]::UtcNow.ToString('o')
  windows = @()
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
  $condition = [System.Windows.Automation.OrCondition]::new([System.Windows.Automation.Condition[]]@(
    [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Menu),
    [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuBar),
    [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem)))
  $selected = $null
  Save-MenuEvidence
  do {
    $currentProduct = Get-Process -Id $ProductPid -ErrorAction Stop
    if ($currentProduct.StartTime.ToUniversalTime().Ticks -ne $started) { throw 'The supplied process was replaced.' }
    $commandItems = [Collections.Generic.List[object]]::new()
    $targetIds = [Collections.Generic.HashSet[string]]::new()
    $observed = [Collections.Generic.List[object]]::new()
    foreach ($window in @([ValidationCliMenu]::VisibleWindows([uint32]$ProductPid))) {
      $windowFacts = [ordered]@{
        handle = Format-WindowHandle $window
        class = [ValidationCliMenu]::WindowClass($window)
        nativeProcessId = [ValidationCliMenu]::ProcessId($window)
        uiaProcessId = $null
        menuElementCount = 0
        menuElements = @()
      }
      $observed.Add($windowFacts)
      $evidence.windows = @($observed.ToArray())
      Save-MenuEvidence
      try {
        $popup = [System.Windows.Automation.AutomationElement]::FromHandle($window)
        $windowFacts.uiaProcessId = $popup.Current.ProcessId
        if ($windowFacts.uiaProcessId -ne $ProductPid) {
          $windowFacts.providerState = 'process-mismatch; excluded from activation'
          Save-MenuEvidence
          continue
        }
        $items = $popup.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
        $menuFacts = [Collections.Generic.List[object]]::new()
        for ($index = 0; $index -lt $items.Count; $index++) {
          $item = $items.Item($index)
          $itemState = $item.Current
          $name = $itemState.Name
          $isTarget = $expectedNames -ccontains $name
          # Only fixed command labels leave this process; unrelated menu text stays private.
          $menuFacts.Add(@{
            name = $(if ($isTarget) { $name } else { '[redacted-menu-label]' })
            type = $itemState.ControlType.ProgrammaticName
            processId = $itemState.ProcessId
            nativeHandle = Format-WindowHandle ([IntPtr]::new([long]$itemState.NativeWindowHandle))
            enabled = $itemState.IsEnabled
            offscreen = $itemState.IsOffscreen
          })
          if ($isTarget -and $itemState.ControlType -eq [System.Windows.Automation.ControlType]::MenuItem) {
            if ($itemState.ProcessId -ne $ProductPid) { throw 'The exact menu target belongs to another UIA process.' }
            if (-not $itemState.IsEnabled -or $itemState.IsOffscreen) { continue }
            $identity = [string]::Join(',', $item.GetRuntimeId())
            if ($targetIds.Add($identity)) {
              $commandItems.Add([pscustomobject]@{ Element = $item; Window = $window; Name = $name })
            }
          }
        }
        $windowFacts.menuElementCount = $items.Count
        $windowFacts.menuElements = @($menuFacts.ToArray())
      } catch [System.Windows.Automation.ElementNotAvailableException] {
        $windowFacts.providerState = 'element-unavailable'
        # A window can close between enumeration and UIA discovery; retry within the deadline.
      }
      Save-MenuEvidence
    }
    if ($commandItems.Count -gt 1) { throw 'More than one matching command-management menu item is visible.' }
    if ($commandItems.Count -eq 1) { $selected = $commandItems[0]; break }
    Start-Sleep -Milliseconds 150
  } while ([DateTime]::UtcNow -lt $deadline)
  if ($null -eq $selected) { throw 'No exact command-management MenuItem found under a visible top-level window owned by the supplied PID.' }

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
    popupClass = [ValidationCliMenu]::WindowClass($selected.Window)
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
