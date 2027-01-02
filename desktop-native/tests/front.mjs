// The app for Windows as people get it, without the door through which the other tests drive it. Its icon beside the clock, its
// notifications and the browser's list of what can be shared are real here, and so is the mouse that uses them.
// Build it first: cargo build --release
//   node --test tests/built.mjs
// It stores things where everybody's own Zekktris does. So it stops at once on a computer where somebody uses one. And it is
// only for a computer that nobody needs afterwards: it changes the screen and the browser's entries, and locks it at the end.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { colourAt, forget, hand, screen, until, wait } from './app.mjs';
import { html, powershell, server } from './made-up.mjs';

const PROGRAM = fileURLToPath(new URL('../target/release/zekktris-desktop.exe', import.meta.url));
const FOLDER = `${process.env.LOCALAPPDATA}/com.zekktris.desktop`;
const BOUNDS = { x: 40, y: 40, width: 900, height: 640 };

const start = (...given) => spawn(PROGRAM, given, { stdio: 'ignore' });
const end = (program) => new Promise((done) => program.on('exit', done));
const logged = () => readFileSync(`${FOLDER}/log.txt`, 'utf8');

const keys = (what) => powershell(`Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.SendKeys]::SendWait('${what}')`);
/** Left, top, width and height, out of what the hand says. */
const at = (line) => line.match(/ at (-?\d+),(-?\d+),(\d+),(\d+)/).slice(1).map(Number);
const inFront = async (app) => Number(await hand('front')) === app.program.pid;
/** Its window, whatever it is called right now. */
const OWN = '^Window Class ';
/** Those that somebody can see: one without a name is never drawn. */
const windows = async (app) =>
  (await hand('windows')).split(/\r?\n/).filter((line) => line.startsWith(`${app.program.pid} `) && !/^\d+ \w+ ""/.test(line));

/** A page that does what it is told: this app has no door for a test. */
function obedient(home) {
  const orders = [];
  let asks, runs;
  const next = () => {
    if (!asks || runs || !orders.length) return;
    runs = orders.shift();
    asks.end(runs.script);
    asks = null;
  };
  home.pages['/'] = (_, answer) => html(answer, `<title>At home</title>
    <body style="margin:0;background:#0e1422;color:#dfe6f5;font:16px system-ui;display:grid;place-items:center;height:100vh">The website of a made-up server
    <script>
      addEventListener('popstate', () => fetch('/went' + location.pathname));
      (async () => {
        for (;;) {
          const script = await (await fetch('/next')).text();
          const is = await Promise.resolve().then(() => (0, eval)(script)).catch((error) => String(error));
          await fetch('/said', { method: 'POST', body: JSON.stringify(is ?? null) });
        }
      })();
    </script>`);
  home.pages['/next'] = (_, answer) => {
    asks = answer;
    next();
  };
  home.pages['/said'] = async (request, answer) => {
    let said = '';
    for await (const part of request) said += part;
    answer.end();
    const { done } = runs;
    runs = null;
    done(JSON.parse(said));
    next();
  };
  return (script) => new Promise((done) => {
    orders.push({ script, done });
    next();
  });
}

const writes = (home) => {
  mkdirSync(FOLDER, { recursive: true });
  writeFileSync(`${FOLDER}/zekktris-desktop.json`, JSON.stringify({ serverUrl: home.origin, windowBounds: BOUNDS }));
};

before(() => assert.ok(!existsSync(FOLDER), 'somebody uses Zekktris on this computer'));

/** In peace. Otherwise the icon stays beside the clock until the mouse comes by, and the next test finds that one. */
async function leave(program) {
  if (program.exitCode !== null) return;
  const ended = end(program);
  await hand('leave');
  await Promise.race([ended, wait(5_000)]);
  program.kill();
}

/** One start of the app. `run` gets its page (`js`), its program and its server. */
function app(name, run, ...given) {
  test(name, { timeout: 180_000 }, async () => {
    const home = await server();
    const js = obedient(home);
    writes(home);
    const began = Date.now();
    const program = start(...given);
    try {
      await js('1');
      console.log(`"${name}": the page spoke ${Date.now() - began} ms after the start`);
      // No person has started it, and then Windows 10 leaves it behind.
      if (!given.includes('--hidden')) await hand('press', BOUNDS.x + 300, BOUNDS.y + 16);
      await run({ home, js, program, ended: end(program) });
    } catch (error) {
      screen(`failed ${name}`);
      console.log(`"${name}": ${error.message}\n${logged()}`);
      throw error;
    } finally {
      await leave(program);
      await home.stop();
      await forget(FOLDER);
    }
  });
}

const TASKBAR = 'Shell_TrayWnd';
/** The button of the window has more words behind a line. */
const ICON = '^Zekktris(?! -)';
const MENU = '^#32768';
/** Windows keeps a new icon behind this small arrow. Its name has changed with Windows 11. */
const ARROW = 'Hidden Icons|Chevron';
/** What the right mouse button opens above the taskbar. */
const LIST = 'Jump List|CoreWindow|Popup|Xaml';
const there = (window, name) => hand('find', window, name, '-Seconds', '1').catch(() => null);
/** Gives the window that the icon is in. */
async function icon() {
  if (await there(TASKBAR, ICON)) return TASKBAR;
  if (!(await there('Overflow', ICON))) await hand('click', TASKBAR, ARROW);
  await hand('find', 'Overflow', ICON);
  await hand('sweep', 'Overflow', ICON);
  await wait(500);
  return 'Overflow';
}

const NOTE = 'notification';
/** The Windows of a server keeps back whatever could disturb. */
async function beDisturbed() {
  if (!(await there(TASKBAR, 'Do not disturb on'))) return;
  await hand('click', TASKBAR, '^Notifications');
  await hand('click', 'Experience Host', '^Do Not Disturb$');
  await wait(700);
  keys('{ESC}');
  await wait(700);
}


// For now: does Windows still call the class when the start menu has a shortcut of the app?
const LINK = '$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\Zekktris.lnk';
const link = (withClass) => powershell(`
  $link = (New-Object -ComObject WScript.Shell).CreateShortcut("${LINK}"); $link.TargetPath = '${PROGRAM}'; $link.Save()
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Link {
  [StructLayout(LayoutKind.Sequential, Pack = 4)] public struct Key { public Guid Kind; public uint Id; }
  [StructLayout(LayoutKind.Sequential)] public struct Value { public ushort Kind; public ushort A, B, C; public IntPtr Is; public IntPtr More; }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface Store { void GetCount(out uint n); void GetAt(uint i, out Key key); void GetValue(ref Key key, out Value value); void SetValue(ref Key key, ref Value value); void Commit(); }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)] static extern void SHGetPropertyStoreFromParsingName(string path, IntPtr context, int how, ref Guid kind, out Store store);
  public static void Set(string path, string id, string of) {
    var kind = typeof(Store).GUID; Store store;
    SHGetPropertyStoreFromParsingName(path, IntPtr.Zero, 2, ref kind, out store);
    var all = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
    var key = new Key { Kind = all, Id = 5 }; var value = new Value { Kind = 31, Is = Marshal.StringToCoTaskMemUni(id) };
    store.SetValue(ref key, ref value);
    if (of != "") {
      var bytes = Marshal.AllocCoTaskMem(16); Marshal.Copy(new Guid(of).ToByteArray(), 0, bytes, 16);
      key = new Key { Kind = all, Id = 26 }; value = new Value { Kind = 72, Is = bytes };
      store.SetValue(ref key, ref value);
    }
    store.Commit();
  }
}
'@
  [Link]::Set("${LINK}", 'com.zekktris.desktop', '${withClass ? '3369e107-df65-5012-8b34-87cba3254d9a' : ''}')
  Start-Sleep 6
  Get-StartApps | Where-Object Name -eq Zekktris | Format-List | Out-String`);
const other = spawn('charmap.exe');
const works = async () => {
  const [x, y, width] = at(await hand('find', 'Character Map$', '^Character Map$'));
  await hand('press', x + width / 2, y + 12);
  keys('{TAB}');
  await wait(300);
  return hand('front');
};
before(async () => {
  powershell('Set-DisplayResolution -Width 1920 -Height 1080 -Force; Start-Sleep 2');
  const [x, y, width] = at(await hand('find', 'Character Map$', '^Character Map$'));
  await hand('pull', x + width / 2, y + 12, 1300, 300);
});
after(() => (other.kill(), powershell('Set-DisplayResolution -Width 1024 -Height 768 -Force')));
for (const way of ['no shortcut', 'a shortcut', 'a shortcut with the class']) {
  test(`now with ${way}`, () => { if (way !== 'no shortcut') console.log(link(way.endsWith('class'))); });
  app(way, async (app) => {
    await beDisturbed();
    const said = [];
    for (const how of ['hidden', 'behind']) {
      const before = await works();
      await app.js(`void (() => { const note = new Notification('Sam ${how}', { body: 'hello' }); note.onclick = () => note.close(); })()`);
      await hand('find', NOTE, '^Sam ' + how + '$');
      await wait(900);
      if (how === 'hidden') screen(`note ${way}`);
      await hand('click', NOTE, '^Sam ' + how + '$');
      await wait(2_000);
      const now = await hand('front');
      said.push(`${how}: ${now === before ? 'the other one stays' : Number(now) === app.program.pid ? 'IN FRONT' : `somebody else, ${now}`}`);
      await wait(4_000);
    }
    console.log(`WAY ${way}: ${said.join(', ')}\n${logged().split('\n').filter((line) => /TRIAL|clicked/.test(line)).join('\n')}`);
  }, '--hidden');
}
