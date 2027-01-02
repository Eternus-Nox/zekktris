# Somebody who looks at the screen of Windows and has a hand on its mouse:
#   powershell -File tests/hand.ps1 windows                        prints all windows, each behind the number of its program
#   powershell -File tests/hand.ps1 list <window>                  prints everything in it
#   powershell -File tests/hand.ps1 find <window> <name>           waits for something with this name, and prints where it is
#   powershell -File tests/hand.ps1 click <window> <name> [right]  and clicks on it. "toggle" in place of "right": only on a switch
#   powershell -File tests/hand.ps1 drag <window> <name> <x> <y>   and drags it to this place on the screen
#   powershell -File tests/hand.ps1 press <x> <y>                  clicks at this place on the screen
#   powershell -File tests/hand.ps1 again <x> <y> <times>          clicks there and presses Esc after a while, again and again
#   powershell -File tests/hand.ps1 front                          prints the number of the program that is used right now
#   powershell -File tests/hand.ps1 scale <step>                   makes everything larger, step by step. 0: as it was
# <window> and <name> are patterns. Small and large letters differ in a name. A window also goes by the name of its kind. What isn't there in time ends with 1.
param([string]$What, [string]$Window, [string]$Name, [string]$Button, [string]$Y, [int]$Seconds = 10)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type -Namespace Hand -Name User -MemberDefinition @'
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint what, int x, int y, int data, IntPtr more);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint program);
  [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint what, int number, IntPtr nothing, uint how);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr inside, IntPtr after, string kind, IntPtr name);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr window, int what, out int value, int size);
'@
# Places are dots on the screen, also where everything is larger.
[Hand.User]::SetProcessDPIAware() | Out-Null
$all = [Windows.Automation.Condition]::TrueCondition

function See($part) {
  $is = $part.Current
  $switch = $null
  if ($part.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$switch)) { $switch = " $($switch.Current.ToggleState)" }
  '{0} "{1}" ({2}) at {3}{4}' -f $is.ControlType.ProgrammaticName.Replace('ControlType.', ''), $is.Name, $is.ClassName, $is.BoundingRectangle, $switch
}

# All windows that can be seen. UI Automation's own list leaves out those of Windows itself, such as notifications.
function Seen {
  [Windows.Automation.AutomationElement]::RootElement.FindAll('Children', $all)
  $window = [IntPtr]::Zero
  while (($window = [Hand.User]::FindWindowExW(0, $window, 'Windows.UI.Core.CoreWindow', 0)) -ne 0) {
    $put_away = 0
    [Hand.User]::DwmGetWindowAttribute($window, 14, [ref]$put_away, 4) | Out-Null
    if ([Hand.User]::IsWindowVisible($window) -and -not $put_away) {
      try { [Windows.Automation.AutomationElement]::FromHandle($window) } catch { }
    }
  }
}

# The window itself comes first. What goes while somebody looks isn't there.
function Parts {
  foreach ($one in Seen) {
    try {
      if ("$($one.Current.ClassName) $($one.Current.Name)" -match $Window) { $one; $one.FindAll('Descendants', $all) }
    } catch { }
  }
}

function Find {
  $end = (Get-Date).AddSeconds($Seconds)
  do {
    foreach ($part in Parts) {
      try {
        if ($part.Current.Name -cmatch $Name -and -not $part.Current.BoundingRectangle.IsEmpty) {
          $switch = $null
          if ($Button -ne 'toggle' -or $part.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$switch)) { return $part }
        }
      } catch { }
    }
    Start-Sleep -Milliseconds 200
  } while ((Get-Date) -lt $end)
  exit 1
}

function Point($part) {
  $at = $part.Current.BoundingRectangle
  [Hand.User]::SetCursorPos($at.X + $at.Width / 2, $at.Y + $at.Height / 2) | Out-Null
  Start-Sleep -Milliseconds 200
}

function Press([int[]]$Steps) {
  foreach ($step in $Steps) { [Hand.User]::mouse_event($step, 0, 0, 0, [IntPtr]::Zero) }
}

switch ($What) {
  'windows' {
    foreach ($one in Seen) {
      try { '{0} {1}' -f $one.Current.ProcessId, (See $one) } catch { }
    }
  }
  'list' { Parts | ForEach-Object { try { See $_ } catch { } } }
  'find' { See (Find) }
  'click' {
    $part = Find
    See $part
    Point $part
    Press $(if ($Button -eq 'right') { 8, 16 } else { 2, 4 })
  }
  'drag' {
    $part = Find
    See $part
    Point $part
    Press 2
    # Windows takes it for a drag when the mouse has gone a little way, and tells whoever lies under it at each step.
    $from = [Windows.Forms.Cursor]::Position
    foreach ($step in 1..20) {
      [Hand.User]::SetCursorPos($from.X + ([int]$Button - $from.X) * $step / 20, $from.Y + ([int]$Y - $from.Y) * $step / 20) | Out-Null
      Start-Sleep -Milliseconds 50
    }
    Start-Sleep -Milliseconds 300
    Press 4
  }
  'press' {
    [Hand.User]::SetCursorPos([int]$Window, [int]$Name) | Out-Null
    Press 2, 4
  }
  'again' {
    foreach ($time in 1..[int]$Button) {
      [Hand.User]::SetCursorPos([int]$Window, [int]$Name) | Out-Null
      Press 2, 4
      Start-Sleep -Milliseconds (Get-Random -Minimum 800 -Maximum 2600)
      [Windows.Forms.SendKeys]::SendWait('{ESC}')
      Start-Sleep -Milliseconds 500
    }
  }
  # The same as in the settings of the screen. Microsoft has no name for this number, but uses it there.
  'scale' { [Hand.User]::SystemParametersInfo(0x9f, [int]$Window, [IntPtr]::Zero, 1) }
  'front' {
    $program = 0
    [Hand.User]::GetWindowThreadProcessId([Hand.User]::GetForegroundWindow(), [ref]$program) | Out-Null
    $program
  }
}
