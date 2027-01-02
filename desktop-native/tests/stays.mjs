// For now: what keys, the buttons of a mouse and the browser's own parts do in the app of today and in the new one.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PROGRAM, forget, hand as finger, settings, start, until, wait } from './app.mjs';
import { home } from './made-up.mjs';

const SEEN = `${process.env.ZK_SEEN}\\stays`;
mkdirSync(SEEN, { recursive: true });
const powershell = (command) => execFileSync('powershell', ['-NoProfile', '-Command', `${command}\nexit 0`]).toString().trim();
const PLACE = { x: 60, y: 40, width: 1280, height: 800 };
powershell('Set-DisplayResolution -Width 1920 -Height 1080 -Force; Start-Sleep 2');
const picture = (name, [x, y, width, height] = [40, 20, 1320, 840]) =>
  powershell(`Add-Type -AssemblyName System.Drawing
    Add-Type -Namespace Screen -Name Dots -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr window); [DllImport("gdi32.dll")] public static extern bool BitBlt(IntPtr to, int x, int y, int width, int height, IntPtr from, int left, int top, uint how);'
    $one = New-Object Drawing.Bitmap ${width}, ${height}
    $pen = [Drawing.Graphics]::FromImage($one)
    $to = $pen.GetHdc()
    [Screen.Dots]::BitBlt($to, 0, 0, ${width}, ${height}, [Screen.Dots]::GetDC([IntPtr]::Zero), ${x}, ${y}, 0x40CC0020) | Out-Null
    $pen.ReleaseHdc($to); $pen.Dispose()
    $one.Save('${SEEN}\\${name}.png')`);

// ── A hand that stays ──

const helper = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('fingers.ps1', import.meta.url))]);
helper.stderr.on('data', (data) => console.log(`${data}`));
let lines = [], done;
createInterface({ input: helper.stdout }).on('line', (line) => (line === '.' ? done?.(lines.splice(0)) : lines.push(line)));
const hand = (...what) => new Promise((yes) => ((done = yes), helper.stdin.write(`${what.join(' ')}\n`)));

const [CTRL, SHIFT, ALT] = [0x11, 0x10, 0x12];
const NAMES = {
  Ctrl: CTRL, Shift: SHIFT, Alt: ALT, Esc: 0x1b, Tab: 9, Enter: 13, Space: 32, Backspace: 8, Left: 0x25, Up: 0x26, Right: 0x27, Down: 0x28,
  Home: 0x24, End: 0x23, PageUp: 0x21, PageDown: 0x22, Delete: 0x2e, Insert: 0x2d, Menu: 0x5d, Plus: 0xbb, Minus: 0xbd, NumPlus: 0x6b, NumMinus: 0x6d, Num0: 0x60,
  Back: 0xa6, Forward: 0xa7, Refresh: 0xa8, Stop: 0xa9, Search: 0xaa, Favourites: 0xab, Home2: 0xac, Quiet: 0xad, Quieter: 0xae, Louder: 0xaf, Next: 0xb0, Play: 0xb3, Mail: 0xb4, Music: 0xb5, Explorer: 0xb6, Calculator: 0xb7, Period: 0xbe, Comma: 0xbc,
};
const key = (name) => NAMES[name] ?? (/^F\d+$/.test(name) ? 0x6f + Number(name.slice(1)) : name.charCodeAt(0));
const press = (keys) => hand('keys', ...keys.split('+').map(key));

// ── The two apps ──

const OLD = process.env.ZK_OLD, OLD_DATA = `${process.env.APPDATA}\\zekktris-desktop`;
async function old(of) {
  mkdirSync(OLD_DATA, { recursive: true });
  writeFileSync(`${OLD_DATA}\\zekktris-desktop.json`, JSON.stringify(of));
  spawn(OLD, ['--remote-debugging-port=9333'], { stdio: 'ignore' });
  let line, last = 0;
  const waiting = new Map();
  const js = async (script) => {
    const page = (await (await fetch('http://127.0.0.1:9333/json')).json()).find((it) => it.type === 'page' && it.url.startsWith('http'));
    if (line?.url !== page.webSocketDebuggerUrl) {
      line?.close();
      line = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((yes, no) => Object.assign(line, { onopen: yes, onerror: no }));
      line.onmessage = ({ data }) => {
        const { id, result } = JSON.parse(data);
        waiting.get(id)?.(result?.result?.value);
        waiting.delete(id);
      };
    }
    return Promise.race([
      wait(5_000).then(() => { throw new Error('no answer'); }),
      new Promise((yes) => {
        waiting.set(++last, yes);
        line.send(JSON.stringify({ id: last, method: 'Runtime.evaluate', params: { expression: script, awaitPromise: true, returnByValue: true } }));
      }),
    ]);
  };
  const end = async () => (line?.close(), powershell('Stop-Process -Name Zekktris -Force -ErrorAction SilentlyContinue'), await wait(1_500));
  return { name: 'old', js, end, back: () => spawn(OLD, { stdio: 'ignore' }), orders: [] };
}
async function fresh(of) {
  settings(of);
  const app = start();
  return { name: 'new', js: app.js, end: () => app.end(), back: () => spawn(PROGRAM, { stdio: 'ignore' }), orders: app.orders };
}

// ── Does a button of the bar keep its colour while the window is away? ──

const X = (x) => PLACE.x + x, Y = (y) => PLACE.y + y;
const dot = (x, y) => powershell(`Add-Type -AssemblyName System.Drawing
  $dot = New-Object Drawing.Bitmap 1, 1
  [Drawing.Graphics]::FromImage($dot).CopyFromScreen(${X(x)}, ${Y(y)}, 0, 0, $dot.Size)
  '#{0:x6}' -f ($dot.GetPixel(0, 0).ToArgb() -band 0xffffff)`);
for (const make of [old, fresh]) {
  test(`the buttons of ${make.name}`, { timeout: 120_000 }, async () => {
    const app = await make({ serverUrl: home.origin, closeToTray: true, windowBounds: PLACE });
    try {
      await until('the page', () => app.js(`document.readyState === 'complete' && !!document.querySelector('#zk-frame-bar')`), 30_000);
      await wait(1_500);
      for (const [name, x] of [['minimize', 1280 - 132], ['close', 1280 - 40]]) {
        for (const how of ['the mouse goes', 'the mouse stays']) {
          await hand('at', X(x + 15), Y(16));
          await wait(400);
          const under = dot(x, 8);
          await hand('press', 0, 2, 4);
          await wait(1_200);
          if (how === 'the mouse goes') await hand('at', 1700, 950);
          await wait(300);
          app.back();
          await wait(2_500);
          console.log(`BUTTON ${app.name} ${name}, ${how}: under the mouse ${under}, back again ${dot(x, 8)}, elsewhere on the bar ${dot(600, 8)}`);
          picture(`${app.name}-${name}-${how.replaceAll(' ', '-')}`);
          await hand('at', 1700, 950);
          await wait(300);
          await hand('at', X(640), Y(400));
          await wait(300);
          await hand('at', 1700, 950);
          await wait(500);
          console.log(`  after the mouse has passed: ${dot(x, 8)}`);
        }
      }
    } finally {
      await app.end();
    }
  });
}
