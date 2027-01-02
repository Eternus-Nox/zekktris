# For now: takes one order after the other from its input, and answers each with a line that ends with "."
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class Hand {
  public struct Rect { public int Left, Top, Right, Bottom; }
  delegate bool Each(IntPtr window, IntPtr more);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint what, int x, int y, int data, IntPtr more);
  [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint how, IntPtr more);
  [DllImport("user32.dll")] static extern uint MapVirtualKeyW(uint code, uint kind);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr more);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr window);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect at);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int most);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder text, int most);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint program);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int what, out int value, int size);
  public static void Key(byte key, bool down) {
    uint far = (key >= 0x21 && key <= 0x2e) || (key >= 0xa6 && key <= 0xb7) || key == 0x5d ? 1u : 0u;
    keybd_event(key, (byte)MapVirtualKeyW(key, 0), far | (down ? 0u : 2u), IntPtr.Zero);
  }
  public static string Windows() {
    var all = new List<string>();
    var front = GetForegroundWindow();
    EnumWindows((window, more) => {
      int away = 0;
      DwmGetWindowAttribute(window, 14, out away, 4);
      if (!IsWindowVisible(window) || away != 0) return true;
      var title = new StringBuilder(200); var kind = new StringBuilder(200);
      GetWindowTextW(window, title, 200); GetClassNameW(window, kind, 200);
      uint program; GetWindowThreadProcessId(window, out program);
      Rect at; GetWindowRect(window, out at);
      if (at.Right > at.Left && at.Bottom > at.Top)
        all.Add(program + "|" + kind + "|" + title + "|" + (at.Right - at.Left) + "x" + (at.Bottom - at.Top) + (IsIconic(window) ? " small" : "") + (IsZoomed(window) ? " large" : "") + (window == front ? " front" : ""));
      return true;
    }, IntPtr.Zero);
    return string.Join("\n", all);
  }
}
'@
[Hand]::SetProcessDPIAware() | Out-Null
function Rest { Start-Sleep -Milliseconds 40 }
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $what, $rest = $line -split ' '
  switch ($what) {
    'keys' {
      foreach ($key in $rest) { [Hand]::Key([int]$key, $true); Rest }
      [array]::Reverse($rest)
      foreach ($key in $rest) { [Hand]::Key([int]$key, $false); Rest }
    }
    'hold' { foreach ($key in $rest) { [Hand]::Key([int]$key, $true); Rest } }
    'free' { foreach ($key in $rest) { [Hand]::Key([int]$key, $false); Rest } }
    'at' { [Hand]::SetCursorPos([int]$rest[0], [int]$rest[1]) | Out-Null; Rest }
    'press' { foreach ($step in $rest[1..9]) { if ($step) { [Hand]::mouse_event([int]$step, 0, 0, [int]$rest[0], [IntPtr]::Zero); Rest } } }
    'windows' { [Hand]::Windows() }
  }
  [Console]::Out.WriteLine('.')
  [Console]::Out.Flush()
}
