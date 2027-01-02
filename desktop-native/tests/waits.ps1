# For now: which thread of a program and of its browser waits for which, and all windows.
param([int]$Program)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class Waits {
  delegate bool Each(IntPtr window, IntPtr more);
  [DllImport("advapi32.dll", SetLastError = true)] static extern IntPtr OpenThreadWaitChainSession(uint flags, IntPtr callback);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetThreadWaitChain(IntPtr session, IntPtr context, uint flags, int thread, ref int count, IntPtr nodes, out int cycle);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr more);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr window, Each each, IntPtr more);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool GetWindowDisplayAffinity(IntPtr window, out uint how);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int InternalGetWindowText(IntPtr window, StringBuilder text, int most);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder text, int most);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int program);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenThread(uint what, bool inherit, int thread);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int GetThreadDescription(IntPtr thread, out IntPtr text);
  static readonly string[] Kinds = { "?", "CriticalSection", "SendMessage", "Mutex", "Alpc", "Com", "ThreadWait", "ProcessWait", "Thread", "ComActivation", "Unknown", "Socket", "Smb" };
  static readonly string[] States = { "?", "NoAccess", "Running", "Blocked", "PidOnly", "PidOnlyRpcss", "Owned", "NotOwned", "Abandoned", "Unknown", "Error" };
  static string Name(int thread) {
    IntPtr text, open = OpenThread(0x800, false, thread);
    if (open == IntPtr.Zero || GetThreadDescription(open, out text) < 0) return "";
    return Marshal.PtrToStringUni(text);
  }
  public static string Chains(int process) {
    var lines = new List<string>();
    IntPtr session = OpenThreadWaitChainSession(0, IntPtr.Zero), nodes = Marshal.AllocHGlobal(280 * 16);
    foreach (ProcessThread thread in Process.GetProcessById(process).Threads) {
      int count = 16, cycle;
      if (!GetThreadWaitChain(session, IntPtr.Zero, 7, thread.Id, ref count, nodes, out cycle) || count < 2) continue;
      var text = new StringBuilder(cycle != 0 ? "  CYCLE " : "  ");
      for (int n = 0; n < Math.Min(count, 16); n++) {
        IntPtr at = IntPtr.Add(nodes, 280 * n);
        int kind = Marshal.ReadInt32(at), state = Marshal.ReadInt32(at, 4);
        text.Append(n > 0 ? " -> " : "").Append(Kinds[kind]).Append(' ').Append(States[state]);
        if (kind == 8) text.AppendFormat(" {0}/{1} \"{2}\" {3} ms", Marshal.ReadInt32(at, 8), Marshal.ReadInt32(at, 12), Name(Marshal.ReadInt32(at, 12)), Marshal.ReadInt32(at, 16));
      }
      lines.Add(text.ToString());
    }
    return string.Join("\n", lines);
  }
  static string Of(IntPtr window) {
    var title = new StringBuilder(200); var kind = new StringBuilder(200);
    InternalGetWindowText(window, title, 200); GetClassNameW(window, kind, 200);
    int program, thread = GetWindowThreadProcessId(window, out program);
    uint how; GetWindowDisplayAffinity(window, out how);
    return string.Format("{0}/{1} {2} \"{3}\" {4:x}{5}", program, thread, kind, title, how, IsWindowVisible(window) ? "" : " hidden");
  }
  public static string Windows() {
    var all = new List<string>();
    EnumWindows((window, more) => {
      if (!IsWindowVisible(window)) return true;
      all.Add("  " + Of(window));
      if (Of(window).Contains("Window Class")) EnumChildWindows(window, (child, none) => { all.Add("    " + Of(child)); return true; }, IntPtr.Zero);
      return true;
    }, IntPtr.Zero);
    return string.Join("\n", all);
  }
}
'@
'windows:'; [Waits]::Windows()
"the app, $($Program):"; [Waits]::Chains($Program)
foreach ($one in Get-CimInstance Win32_Process -Filter "ParentProcessId=$Program AND Name='msedgewebview2.exe'") { "its browser, $($one.ProcessId):"; [Waits]::Chains($one.ProcessId) }
