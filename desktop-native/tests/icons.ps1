# For now: does a click on the icon behind the small arrow reach the program, and does its window come back?
$ErrorActionPreference = 'Continue'
. "$PSScriptRoot\hand.ps1"
$Seconds = 6
$folder = "$env:LOCALAPPDATA\com.zekktris.desktop"
New-Item -ItemType Directory -Force $folder | Out-Null
$exe = (Resolve-Path "$PSScriptRoot\..\target\release\zekktris-desktop.exe").Path
$trace = "$folder\tray.txt"
function Look([string]$window, [string]$name) {
  $script:Window = $window; $script:Name = $name
  foreach ($part in @(Parts)) { try { if ($part.Current.Name -cmatch $name -and -not $part.Current.BoundingRectangle.IsEmpty) { return $part } } catch { } }
}
function Flyout { $w = [Hand.User]::FindWindowExW(0, 0, 'NotifyIconOverflowWindow', 0); if ($w -eq 0) { $w = [Hand.User]::FindWindowExW(0, 0, 'TopLevelWindowForOverflowXamlIsland', 0) }; if ($w -eq 0) { 'none' } else { "$([Hand.User]::IsWindowVisible($w))" } }
function Front { $p = 0; [Hand.User]::GetWindowThreadProcessId([Hand.User]::GetForegroundWindow(), [ref]$p) | Out-Null; (Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName }
function Rect($part) { try { "$($part.Current.BoundingRectangle)" } catch { 'gone' } }
function Traced { if (Test-Path $trace) { (Get-Content $trace) -join ' '; Remove-Item $trace } else { '' } }
$ICON = '^Zekktris(?! -)'
function Shown($id) { $w = [IntPtr]::Zero; while (($w = [Hand.User]::FindWindowExW(0, $w, 'Window Class', 0)) -ne 0) { $p = 0; [Hand.User]::GetWindowThreadProcessId($w, [ref]$p) | Out-Null; if ($p -eq $id -and [Hand.User]::IsWindowVisible($w)) { return $true } }; $false }

foreach ($start in 1..4) {
  '{"serverUrl":"http://127.0.0.1:9","windowBounds":{"x":40,"y":40,"width":900,"height":500}}' | Set-Content "$folder\zekktris-desktop.json" -Encoding ascii
  $app = Start-Process $exe -PassThru
  foreach ($time in 1..80) { if (Shown $app.Id) { break }; Start-Sleep -Milliseconds 500 }
  Start-Sleep 3
  "START ${start}: shown $(Shown $app.Id), front $(Front)"
  foreach ($round in 1..5) {
    foreach ($button in 'left', 'right', 'right') {
      if ($button -eq 'left') {
        [Hand.User]::SetCursorPos(40 + 900 - 23, 40 + 16) | Out-Null
        Press 2, 4
        Start-Sleep -Milliseconds 800
        if (Shown $app.Id) { "START $start ROUND ${round}: IT DID NOT CLOSE"; continue }
      }
      Traced | Out-Null
      $where = 'taskbar'
      $part = Look '^Shell_TrayWnd' $ICON
      if (-not $part) {
        $where = "behind the arrow (still open: $(Flyout))"
        if ((Flyout) -ne 'True') {
          $arrow = Look '^Shell_TrayWnd' 'Hidden Icons|Chevron'
          if ($arrow) { Point $arrow; Press 2, 4 }
          Start-Sleep -Milliseconds 900
        }
        $part = Look 'Overflow' $ICON
      }
      if (-not $part) { "START $start ROUND $round ${button}: NO ICON, flyout $(Flyout)"; [Windows.Forms.SendKeys]::SendWait('{ESC}'); continue }
      # As in the tests: another program starts before the click.
      if ($round -gt 2) { powershell -NoProfile -Command 'exit 0' }
      $before = "$(Rect $part), flyout $(Flyout)"
      Point $part
      $then = "$(Rect $part), flyout $(Flyout)"
      if ($button -eq 'left') { Press 2, 4 } else { Press 8, 16 }
      Start-Sleep -Milliseconds 1500
      if ($button -eq 'left') { $good = (Shown $app.Id) } else { $menu = Look '^#32768' '^Open Zekktris$'; $good = [bool]$menu; $where += ", menu at $(if ($menu) { Rect $menu })" }
      "START $start ROUND $round ${button}: $(if ($good) { 'GOOD' } else { 'NOTHING' }), $where, $before -> $then, front $(Front), messages $(Traced)"
      if (-not $good -or $round -eq 1) { & "$PSScriptRoot\screen.ps1" "$env:ZK_SEEN\icons-$start-$round-$button.png" }
      if ($button -eq 'right') { [Windows.Forms.SendKeys]::SendWait('{ESC}{ESC}'); Start-Sleep -Milliseconds 500 }
      # Back to the window by a second start.
      if (-not (Shown $app.Id)) { Start-Process $exe; Start-Sleep 2 }
    }
  }
  [Hand.User]::SendMessageW([Hand.User]::FindWindowExW(0, 0, 'ZekktrisTray', 0), 0x10, 0, 0) | Out-Null
  $app.WaitForExit(8000) | Out-Null
  if (-not $app.HasExited) { $app.Kill() }
}
exit 0
