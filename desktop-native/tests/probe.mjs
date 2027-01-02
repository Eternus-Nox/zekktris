// Only to find out what Windows and its browser do. It goes again when that is known.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { forget, settings, start, wait } from './app.mjs';
import { server } from './made-up.mjs';

const home = await server();
home.pages['/file'] = (request, answer) => {
  console.log('        the server was asked');
  answer.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.bin"' }).end('new');
};
const scratch = mkdtempSync(join(tmpdir(), 'zk-probe-'));
const LINK = `void Object.assign(document.createElement('a'), { href: '/file' }).click()`;
const MADE = `void Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob(['x'])), download: 'made.txt' }).click()`;
const LATER = `void setTimeout(() => { ${MADE} }, 6000)`;

async function opened() {
  await forget();
  settings({ serverUrl: home.origin });
  const app = start();
  const began = Date.now();
  createInterface({ input: app.program.stdout }).on('line', (line) => {
    const { order } = JSON.parse(line);
    if (order && !/^(Tray|Bar|MakeWindow|Open|Show|ReadComputer|StillUsed|Title)/.test(order)) console.log(`${String(Date.now() - began).padStart(6)}  ${order.slice(0, 180)}`);
  });
  for (let n = 0; n < 50 && !app.saw('Show'); n++) await wait(100);
  await wait(1_000);
  return app;
}

let n = 0;
for (const ahead of [false, true]) {
  if (ahead) delete process.env.ZK_NOT_AHEAD;
  else process.env.ZK_NOT_AHEAD = '1';
  for (const [name, save, pause] of [
    ['a file of the server, three times', LINK, 1_500],
    ['a file the page has made, three times', MADE, 1_500],
    ['a file the page has made, long after the click, three times', LATER, 7_500],
  ]) {
    console.log(`\n── ${name}, ${ahead ? 'allowed ahead' : 'not allowed ahead'}`);
    const app = await opened();
    for (let times = 0; times < 3; times++) {
      await app.place(join(scratch, `${++n}.bin`));
      console.log(`        save: ${await app.js('navigator.userActivation.isActive')}`);
      await app.js(save);
      await wait(pause);
    }
    await app.end();
  }
}

console.log('\n── every window while the message is there that the web view is missing');
process.env.WEBVIEW2_BROWSER_EXECUTABLE_FOLDER = join(scratch, 'nothing');
await forget();
const app = start();
await wait(3_000);
console.log(`the app is ${app.program.pid}`);
writeFileSync(join(scratch, 'look.ps1'), String.raw`
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public static class All {
  delegate bool Each(IntPtr w, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr w, Each each, IntPtr p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr w, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr w, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint p);
  [StructLayout(LayoutKind.Sequential)] struct R { public int l, t, r, b; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w, out R r);
  static string Say(IntPtr w) {
    var text = new StringBuilder(400); var kind = new StringBuilder(200); uint p; R r;
    GetWindowTextW(w, text, 400); GetClassNameW(w, kind, 200); GetWindowThreadProcessId(w, out p); GetWindowRect(w, out r);
    return p + " [" + kind + "] \"" + text.ToString().Replace("\n", " / ") + "\" " + r.l + "," + r.t + " " + (r.r - r.l) + "x" + (r.b - r.t);
  }
  public static List<string> Look() {
    var all = new List<string>();
    EnumWindows((w, _) => {
      if (!IsWindowVisible(w)) return true;
      all.Add(Say(w));
      EnumChildWindows(w, (c, __) => { if (Say(c).IndexOf("\"\"") < 0) all.Add("      " + Say(c)); return true; }, IntPtr.Zero);
      return true;
    }, IntPtr.Zero);
    return all;
  }
}
'@
[All]::Look()
Get-Process | ForEach-Object { "$($_.Id) $($_.ProcessName)" } | Select-String -NotMatch 'svchost|msedge|RuntimeBroker'
`);
console.log(execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(scratch, 'look.ps1')]).toString());
app.program.kill();
process.exit(0);
