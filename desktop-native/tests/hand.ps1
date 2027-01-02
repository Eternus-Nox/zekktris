# Somebody who looks at the screen of Windows and has a hand on its mouse:
#   powershell -File tests/hand.ps1 list <window>                  prints everything in it
#   powershell -File tests/hand.ps1 find <window> <name>           waits for something with this name, and prints where it is
#   powershell -File tests/hand.ps1 click <window> <name> [right]  and clicks on it
#   powershell -File tests/hand.ps1 front                          prints the number of the program that is used right now
# <window> and <name> are patterns. A window also goes by the name of its kind. What isn't there in time ends with 1.
param([string]$What, [string]$Window, [string]$Name, [string]$Button, [int]$Seconds = 10)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Namespace Hand -Name User -MemberDefinition @'
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint what, int x, int y, int data, IntPtr more);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint program);
'@
$all = [Windows.Automation.Condition]::TrueCondition

function See($part) {
  $is = $part.Current
  '{0} "{1}" ({2}) at {3}' -f $is.ControlType.ProgrammaticName.Replace('ControlType.', ''), $is.Name, $is.ClassName, $is.BoundingRectangle
}

# The window itself comes first. What goes while somebody looks isn't there.
function Parts {
  foreach ($one in [Windows.Automation.AutomationElement]::RootElement.FindAll('Children', $all)) {
    try {
      if ("$($one.Current.ClassName) $($one.Current.Name)" -match $Window) { $one; $one.FindAll('Descendants', $all) }
    } catch { }
  }
}

function Find {
  $end = (Get-Date).AddSeconds($Seconds)
  do {
    foreach ($part in Parts) {
      try { if ($part.Current.Name -match $Name -and -not $part.Current.BoundingRectangle.IsEmpty) { return $part } } catch { }
    }
    Start-Sleep -Milliseconds 200
  } while ((Get-Date) -lt $end)
  exit 1
}

switch ($What) {
  'list' { Parts | ForEach-Object { try { See $_ } catch { } } }
  'find' { See (Find) }
  'click' {
    $part = Find
    $at = $part.Current.BoundingRectangle
    See $part
    [Hand.User]::SetCursorPos($at.X + $at.Width / 2, $at.Y + $at.Height / 2) | Out-Null
    Start-Sleep -Milliseconds 200
    foreach ($step in $(if ($Button -eq 'right') { 8, 16 } else { 2, 4 })) { [Hand.User]::mouse_event($step, 0, 0, 0, [IntPtr]::Zero) }
  }
  'front' {
    $program = 0
    [Hand.User]::GetWindowThreadProcessId([Hand.User]::GetForegroundWindow(), [ref]$program) | Out-Null
    $program
  }
}
