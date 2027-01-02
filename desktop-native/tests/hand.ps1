# Somebody who looks at the screen of Windows and has a hand on its mouse:
#   powershell -File tests/hand.ps1 windows                        prints all windows, each behind the number of its program
#   powershell -File tests/hand.ps1 list <window>                  prints everything in it
#   powershell -File tests/hand.ps1 find <window> <name>           waits for something with this name, and prints where it is
#   powershell -File tests/hand.ps1 click <window> <name> [right]  and clicks on it. "toggle" in place of "right": only on a switch
#   powershell -File tests/hand.ps1 drag <window> <name> <x> <y>   and drags it to this place on the screen
#   powershell -File tests/hand.ps1 press <x> <y> [right]          clicks at this place on the screen. "twice": a double click
#   powershell -File tests/hand.ps1 pull <x> <y> <x> <y>           holds the button there, and lets go of it at the other place
#   powershell -File tests/hand.ps1 again <x> <y> <times>          clicks there and presses Esc after a while, again and again
#   powershell -File tests/hand.ps1 sweep <window> <name>          moves the mouse over everything with this name
#   powershell -File tests/hand.ps1 news                           opens the list of notifications behind the clock
#   powershell -File tests/hand.ps1 leave                          ends the app in peace
#   powershell -File tests/hand.ps1 front                          prints the number of the program that is used right now
#   powershell -File tests/hand.ps1 scale <step>                   makes everything larger, step by step. 0: as it was
#   powershell -File tests/hand.ps1 contrast [off]                 sets Windows to strong contrasts
#   powershell -File tests/hand.ps1 shut down <program>            tells the program with this number that Windows shuts down
# <window> and <name> are patterns. Small and large letters differ in a name. A window also goes by the name of its kind. What isn't there in time ends with 1.
param([string]$What, [string]$Window, [string]$Name, [string]$Button, [string]$Y, [int]$Seconds = 10)
$ErrorActionPreference = 'Stop'
# What the tests read is UTF-8, whatever this console was set to before.
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type -Namespace Hand -Name User -MemberDefinition @'
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint what, int x, int y, int data, IntPtr more);
  [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte code, uint how, IntPtr more);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint program);
  [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint what, int number, IntPtr nothing, uint how);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr inside, IntPtr after, string kind, IntPtr name);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr window, uint what, IntPtr one, IntPtr other);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr window, int what, out int value, int size);
'@
# Places are dots on the screen, also where everything is larger.
[Hand.User]::SetProcessDPIAware() | Out-Null
$all = [Windows.Automation.Condition]::TrueCondition

function See($part) {
  $is = $part.Current
  $switch = $null
  if ($part.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$switch)) { $switch = " $($switch.Current.ToggleState)" }
  '{0} "{1}" ({2}) at {3}{4}{5}' -f $is.ControlType.ProgrammaticName.Replace('ControlType.', ''), $is.Name, $is.ClassName, $is.BoundingRectangle, $switch, $(if (-not $is.IsEnabled) { ' greyed' })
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
    # Now and then Windows can't say what there is, and a moment later it can.
    $parts = try { @(Parts) } catch { @() }
    foreach ($part in $parts) {
      try {
        # The words that come up beside the mouse have the name of what lies under it.
        $are_words = $part.Current.ControlType -eq [Windows.Automation.ControlType]::ToolTip
        if (-not $are_words -and $part.Current.Name -cmatch $Name -and -not $part.Current.BoundingRectangle.IsEmpty) {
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

# A finger isn't faster.
function Press([int[]]$Steps) {
  foreach ($step in $Steps) {
    [Hand.User]::mouse_event($step, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 40
  }
}

# Windows takes it for a drag when the mouse has gone a little way, and tells whoever lies under it at each step.
function Pull([int]$X, [int]$Y) {
  Press 2
  $from = [Windows.Forms.Cursor]::Position
  foreach ($step in 1..20) {
    [Hand.User]::SetCursorPos($from.X + ($X - $from.X) * $step / 20, $from.Y + ($Y - $from.Y) * $step / 20) | Out-Null
    Start-Sleep -Milliseconds 50
  }
  Start-Sleep -Milliseconds 300
  Press 4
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
    Pull $Button $Y
  }
  'press' {
    [Hand.User]::SetCursorPos([int]$Window, [int]$Name) | Out-Null
    Press $(switch ($Button) { 'right' { 8, 16 } 'twice' { 2, 4, 2, 4 } default { 2, 4 } })
  }
  'pull' {
    [Hand.User]::SetCursorPos([int]$Window, [int]$Name) | Out-Null
    Start-Sleep -Milliseconds 200
    Pull $Button $Y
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
  # A program that was stopped by force leaves its icon beside the clock until the mouse comes by.
  'sweep' { Parts | ForEach-Object { try { if ($_.Current.Name -cmatch $Name) { Point $_ } } catch { } } }
  # The key with the sign of Windows and N. Before Windows 11 it was A.
  'news' {
    $letter = if ([Environment]::OSVersion.Version.Build -ge 22000) { 0x4e } else { 0x41 }
    foreach ($key in 0x5b, $letter) { [Hand.User]::keybd_event($key, 0, 0, [IntPtr]::Zero) }
    foreach ($key in $letter, 0x5b) { [Hand.User]::keybd_event($key, 0, 2, [IntPtr]::Zero) }
  }
  # The installer does it in the same way. A program that ends like this takes its icon along.
  'leave' { [Hand.User]::SendMessageW([Hand.User]::FindWindowExW(0, 0, 'ZekktrisTray', 0), 0x10, 0, 0) | Out-Null }
  # The same as in the settings of the screen. Microsoft has no name for this number, but uses it there.
  'scale' { [Hand.User]::SystemParametersInfo(0x9f, [int]$Window, [IntPtr]::Zero, 1) }
  'contrast' {
    # How large it is, what it says, and the name of a theme: without one Windows takes its own.
    $words = [Runtime.InteropServices.Marshal]::AllocHGlobal(16)
    [Runtime.InteropServices.Marshal]::Copy([int[]](16, $(if ($Window -eq 'off') { 0 } else { 1 }), 0, 0), 0, $words, 4)
    [Hand.User]::SystemParametersInfo(0x43, 16, $words, 3)
  }
  # Windows says it to every window. The app listens in one that nobody can see.
  'shut' {
    $at = [IntPtr]::Zero
    while (($at = [Hand.User]::FindWindowExW(0, $at, 'Tao Thread Event Target', 0)) -ne 0) {
      $program = 0
      [Hand.User]::GetWindowThreadProcessId($at, [ref]$program) | Out-Null
      # First it asks whether that is possible, then it does it.
      if ($program -eq $Name) { foreach ($word in 0x11, 0x16) { [Hand.User]::SendMessageW($at, $word, 1, 0) | Out-Null } }
    }
  }
  'front' {
    $program = 0
    [Hand.User]::GetWindowThreadProcessId([Hand.User]::GetForegroundWindow(), [ref]$program) | Out-Null
    $program
  }
}
