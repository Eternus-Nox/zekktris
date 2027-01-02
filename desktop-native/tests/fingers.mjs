// For now: what keys, the buttons of a mouse and the browser's own parts do in the app of today and in the new one.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PROGRAM, forget, hand as finger, settings, start, until, wait } from './app.mjs';
import { home } from './made-up.mjs';

const SEEN = `${process.env.ZK_SEEN}\\fingers`;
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

// ── What happens ──

const PAGE = `void (() => {
  window.heard = [];
  window.count ??= 0;
  const add = (kind, style, more) => document.body.append(Object.assign(document.createElement(kind), more, { style: 'position:fixed;margin:0;font-size:20px;' + style }));
  document.body.innerHTML = '';
  add('button', 'left:40px;top:60px;width:200px;height:60px', { id: 'further', textContent: 'further', onclick: () => history.pushState(null, '', '/' + ++count) });
  add('textarea', 'left:40px;top:160px;width:500px;height:120px', { id: 'field', value: 'some words to change' });
  add('a', 'left:40px;top:320px', { id: 'out', href: 'http://localhost:1/out', textContent: 'a link to elsewhere' });
  add('a', 'left:340px;top:320px', { id: 'in', href: '/inside', textContent: 'a link inside' });
  const much = '<p>' + 'a line<br>'.repeat(200) + '</p>';
  add('div', 'left:40px;top:400px;width:600px;height:200px;overflow:auto', { id: 'much', innerHTML: much });
  const note = (kind, what) => addEventListener(kind, (e) => heard.push(kind + (what ? ':' + what(e) : '')), true);
  for (const kind of ['keydown', 'keyup']) note(kind, (e) => ['ctrl', 'shift', 'alt', 'meta'].filter((it) => e[it + 'Key']).map((it) => it + '+').join('') + e.key);
  for (const kind of ['mousedown', 'mouseup', 'click', 'auxclick', 'contextmenu']) note(kind, (e) => e.button);
  note('wheel', (e) => Math.sign(e.deltaY) + ',' + Math.sign(e.deltaX));
  for (const kind of ['popstate', 'beforeprint']) note(kind);
})()`;
const LOOK = `JSON.stringify({
  heard: window.heard?.filter((it) => !/keyup|mouseup/.test(it)).join(' ') ?? 'LOADED AGAIN',
  path: location.pathname.replace(/\\d+/, (n) => n - (window.count ?? 0)),
  size: innerWidth + 'x' + innerHeight + '@' + Math.round(devicePixelRatio * 100),
  field: document.querySelector('#field')?.value,
  selected: getSelection().toString().length + '/' + (document.querySelector('#field')?.selectionStart + '-' + document.querySelector('#field')?.selectionEnd),
  scrolled: Math.sign(document.querySelector('#much')?.scrollTop) + ',' + Math.sign(document.documentElement.scrollTop),
  active: document.activeElement?.id || document.activeElement?.tagName,
  full: !!document.fullscreenElement || innerHeight === screen.height,
})`;
const windows = async () => (await hand('windows')).filter((line) => !/Shell_TrayWnd|Progman|WorkerW|ConsoleWindowClass|CASCADIA/.test(line)).map((line) => line.replace(/^\d+\|/, ''));
const X = (x) => PLACE.x + x, Y = (y) => PLACE.y + y;

/** One thing somebody does, and what comes of it. */
const KEYS = [
  'Alt+Left', 'Alt+Right', 'Alt+Home', 'Backspace', 'Back', 'Forward', 'Refresh', 'Stop', 'Search', 'Favourites', 'Home2', 'Mail', 'Music', 'Explorer', 'Calculator', 'Louder', 'Quieter', 'Quiet', 'Play', 'Next',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12', 'Shift+F5', 'Ctrl+F5', 'Shift+F10', 'Menu', 'Shift+Esc', 'Esc', 'Alt', 'Alt+F', 'Alt+D', 'Alt+E',
  'Ctrl+A', 'Ctrl+B', 'Ctrl+D', 'Ctrl+E', 'Ctrl+F', 'Ctrl+G', 'Ctrl+H', 'Ctrl+I', 'Ctrl+J', 'Ctrl+K', 'Ctrl+L', 'Ctrl+M', 'Ctrl+N', 'Ctrl+O', 'Ctrl+P', 'Ctrl+Q', 'Ctrl+R', 'Ctrl+S', 'Ctrl+T', 'Ctrl+U', 'Ctrl+W', 'Ctrl+Y', 'Ctrl+Z',
  'Ctrl+1', 'Ctrl+9', 'Ctrl+0', 'Ctrl+Plus', 'Ctrl+Minus', 'Ctrl+Shift+Plus', 'Ctrl+NumPlus', 'Ctrl+NumMinus', 'Ctrl+Num0', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+F4', 'Ctrl+Space', 'Ctrl+Enter', 'Ctrl+Period', 'Ctrl+Comma',
  'Ctrl+Shift+A', 'Ctrl+Shift+B', 'Ctrl+Shift+C', 'Ctrl+Shift+Delete', 'Ctrl+Shift+E', 'Ctrl+Shift+F', 'Ctrl+Shift+G', 'Ctrl+Shift+I', 'Ctrl+Shift+J', 'Ctrl+Shift+K', 'Ctrl+Shift+L', 'Ctrl+Shift+M', 'Ctrl+Shift+N', 'Ctrl+Shift+O', 'Ctrl+Shift+P', 'Ctrl+Shift+Q', 'Ctrl+Shift+R',
  'Ctrl+Shift+S', 'Ctrl+Shift+T', 'Ctrl+Shift+U', 'Ctrl+Shift+V', 'Ctrl+Shift+W', 'Ctrl+Shift+X', 'Ctrl+Shift+Y', 'Ctrl+Shift+Z', 'Tab', 'Space', 'PageDown', 'End', 'Ctrl+Home', 'Insert', 'Ctrl+Backspace', 'Ctrl+Delete', 'Alt+Enter', 'Alt+Up', 'Alt+Down',
];
const IN_A_FIELD = [
  'Ctrl+Y', 'Ctrl+Z', 'Ctrl+B', 'Ctrl+I', 'Ctrl+U', 'Ctrl+H', 'Ctrl+D', 'Ctrl+K', 'Ctrl+L', 'Ctrl+E', 'Backspace', 'Ctrl+Backspace', 'Ctrl+Delete', 'Insert', 'Alt+Left', 'Alt+Up', 'F7', 'Menu', 'Shift+F10',
  'Ctrl+Shift+V', 'Ctrl+Shift+Z', 'Ctrl+Shift+X', 'Ctrl+Period', 'Ctrl+Space', 'Ctrl+Enter', 'PageDown', 'End', 'Ctrl+Home', 'Tab',
];
const thumb = (which) => hand('press', which, 0x80, 0x100);
const middle = () => hand('press', 0, 0x20, 0x40);
const left = () => hand('press', 0, 2, 4);
const turn = (by) => hand('press', by, 0x800);
const with_ = async (held, what) => (await hand('hold', held), await what(), await hand('free', held));
const MOUSE = [
  ['thumb back', [140, 500], () => thumb(1)],
  ['thumb forward', [140, 500], () => thumb(2)],
  ['wheel', [140, 500], () => turn(-240)],
  ['wheel with Ctrl', [140, 500], () => with_(CTRL, () => turn(240))],
  ['wheel with Shift', [140, 500], () => with_(SHIFT, () => turn(-240))],
  ['middle button on text', [140, 500], middle],
  ['middle button on a link out', [100, 332], middle],
  ['middle button on a link in', [380, 332], middle],
  ['click with Ctrl on a link out', [100, 332], () => with_(CTRL, left)],
  ['click with Shift on a link out', [100, 332], () => with_(SHIFT, left)],
  ['click with Ctrl on a link in', [380, 332], () => with_(CTRL, left)],
  ['click with Shift on a link in', [380, 332], () => with_(SHIFT, left)],
  ['click with Alt on a link out', [100, 332], () => with_(ALT, left)],
  ['right button on the page', [900, 500], () => hand('press', 0, 8, 16)],
];

async function everything(make) {
  const app = await make({ serverUrl: home.origin, windowBounds: PLACE });
  const found = new Map();
  const ready = () => until('the page', () => app.js(`document.readyState === 'complete' && !!document.querySelector('h1, #further')`), 30_000);
  await ready();
  await wait(1_500);
  const before = await windows();
  const isThere = before.find((line) => /\|(At home|Zekktris)\|/.test(line));
  console.log(app.name, before);
  /** A fresh page, two places further, and the keyboard in the field (or not). */
  const begin = async (field) => {
    if (await app.js('window.heard ? 1 : 0') !== 1) await app.js(PAGE);
    await hand('at', X(140), Y(90));
    for (let i = 0; i < 2; i++) await left();
    await app.js(`void (document.querySelector('#field').value = 'some words to change', document.querySelector('#much').scrollTop = 0)`);
    await hand('at', X(field ? 300 : 1000), Y(field ? 240 : 300));
    await left();
    await wait(80);
    await app.js(`void (heard.length = 0)`);
    app.orders.length = 0;
  };
  const after = async (name) => {
    await wait(350);
    const now = await windows();
    const came = now.filter((line) => !before.includes(line)), went = before.filter((line) => !now.includes(line));
    const looks = JSON.parse((await app.js(LOOK).catch(() => null)) ?? '{"heard":"NO ANSWER"}');
    found.set(name, { ...looks, windows: came.length || went.length ? `+ ${came.join(' ; ')} - ${went.join(' ; ')}` : '', orders: app.orders.filter((it) => !/^(Theme|Look|Offers|LeaveOut)/.test(it)).join(' ') });
    // And back to how it was.
    if (came.length || went.length) {
      await press('Esc');
      await wait(200);
      if ((await windows()).join() !== before.join()) {
        if (looks.full) await press('F11');
        app.back();
        await wait(1_200);
        powershell(`Stop-Process -Name msedge, chrome, firefox -Force -ErrorAction SilentlyContinue`);
      }
      if ((await windows()).join() !== before.join()) console.log(app.name, name, 'is not as before', await windows());
    }
    if (looks.size && looks.size !== '1280x800@100') {
      if (/Shift\+[IJC]$/.test(name)) await press('Ctrl+Shift+I');
      await press('Ctrl+0');
      await wait(300);
    }
    await ready();
  };
  for (const [field, all] of [[false, KEYS], [true, IN_A_FIELD]]) {
    for (const keys of all) {
      try {
        await begin(field);
        await press(keys);
        await after(field ? `${keys} in a field` : keys);
      } catch (error) { console.log(app.name, keys, `${error.message}`.slice(0, 200)); app.back(); await wait(1_500); }
    }
  }
  for (const [name, [x, y], what] of MOUSE) {
    try {
      await begin(false);
      await hand('at', X(x), Y(y));
      await what();
      await after(name);
      await press('Esc');
    } catch (error) { console.log(app.name, name, `${error.message}`.slice(0, 200)); app.back(); await wait(1_500); }
  }
  await app.end();
  return found;
}

test('a click on a notification', { timeout: 150_000 }, async () => {
  const key = 'HKCU:\\Software\\Classes\\AppUserModelId\\com.zekktris.desktop';
  powershell(`New-Item -Force '${key}' | Out-Null; Set-ItemProperty '${key}' DisplayName Zekktris`);
  const NOTE = 'notification', MAP = ['Character Map$', '^Character Map$'];
  const app = await old({ serverUrl: home.origin, windowBounds: PLACE });
  await until('the page', () => app.js(`document.readyState === 'complete' && !!document.querySelector('h1')`), 30_000);
  const other = spawn('charmap.exe');
  const place = async () => (await finger('find', ...MAP)).match(/at (-?\d+),(-?\d+),(\d+),(\d+)/).slice(1).map(Number);
  let [x, y, width] = await until('the other window', place);
  await finger('pull', x + width / 2, y + 12, 900, 300);
  if (await finger('find', 'Shell_TrayWnd', 'Do not disturb on').catch(() => '')) {
    await finger('click', 'Shell_TrayWnd', '^Notifications');
    await finger('click', 'Experience Host', '^Do Not Disturb$');
    await wait(700);
    await press('Esc');
  }
  for (const how of ['behind', 'hidden']) {
    try {
      if (how === 'hidden') {
        await finger('press', PLACE.x + 300, PLACE.y + 600);
        await press('Ctrl+W');
        await wait(600);
      }
      [x, y, width] = await place();
      await finger('press', x + width / 2, y + 12);
      await wait(300);
      const before = await finger('front');
      await app.js(`void (() => { const note = new Notification('Sam ${how}', { body: 'hello', silent: true }); note.onclick = () => { window.focus(); note.close(); }; })()`);
      await finger('find', NOTE, `^Sam ${how}$`);
      await wait(900);
      await finger('click', NOTE, `^Sam ${how}$`);
      await wait(2_500);
      const now = await finger('front');
      console.log(`THE ELECTRON APP ${how}: before ${before}, now ${now}, its own ${powershell('(Get-Process Zekktris).Id')}\n${(await windows()).join('\n')}`);
    } catch (error) { console.log(`THE ELECTRON APP ${how}: ${error.message}`); }
    picture(`note-${how}`, [0, 0, 1920, 1080]);
    await wait(3_000);
  }
  other.kill();
  await app.end();
});

test('keys and buttons', { timeout: 900_000 }, async () => {
  const both = {};
  for (const make of [old, fresh]) both[make.name] = await everything(make);
  let same = 0;
  for (const [name, was] of both.old) {
    const is = both.fresh.get(name) ?? {};
    const differ = Object.keys(was).filter((it) => it !== 'orders' && was[it] !== is[it]);
    if (!differ.length) { same++; continue; }
    console.log(`DIFFERS ${name}: ${differ.map((it) => `${it}: [${was[it]}] now [${is[it]}]`).join('   ')}${is.orders ? `   orders: ${is.orders}` : ''}`);
  }
  console.log(`THE SAME: ${same} of ${both.old.size}`);
});

// ── What the browser draws ──

const PARTS = `void (() => {
  document.documentElement.style.colorScheme = 'dark';
  document.body.style = 'margin:0;background:#0a0f1c;color:#e6edf3;font:16px system-ui';
  const words = 'some words that are too long for their place, '.repeat(12);
  document.body.innerHTML = '<div style="position:fixed;inset:32px 0 0;display:grid;grid-template-columns:repeat(4,280px);gap:20px 30px;padding:20px;align-content:start;justify-items:start">' +
    '<select id="select"><optgroup label="Some">' + ['One', 'Two', 'Three', 'Four', 'Five', 'Six'].map((it) => '<option>' + it + '</option>').join('') + '</optgroup><option disabled>Not this one</option><option>Last</option></select>' +
    '<input id="when" type="datetime-local" value="2027-01-02T10:00">' +
    '<input id="colour" type="color" value="#9d7bff">' +
    '<input type="range" id="range">' +
    '<input type="number" id="number" value="5">' +
    '<input type="search" id="search" value="some words">' +
    '<input type="password" id="secret">' +
    '<span><input type="checkbox" checked> <input type="checkbox"> <input type="radio" checked> <input type="radio"> <button id="tip" title="A tip for this button">a button</button></span>' +
    '<progress value=".4"></progress>' +
    '<textarea style="height:70px">' + words + '</textarea>' +
    '<div style="height:70px;width:240px;overflow:auto">' + words + '</div>' +
    '<input type="file">' +
    '<img id="picture" width="160" height="120">' +
    '<video id="video" controls muted autoplay width="280" height="160"></video>' +
    '<p id="words" style="margin:0;width:240px;user-select:text">words to read and to select</p>' +
    '<a id="link" style="color:#9d7bff" href="https://example.com/a/long/address">a link</a>' +
    '<audio id="audio" controls style="width:280px"></audio>' +
    '</div>';
  const canvas = Object.assign(document.createElement('canvas'), { width: 560, height: 320 }), pen = canvas.getContext('2d');
  const paint = (colour) => ((pen.fillStyle = colour), pen.fillRect(0, 0, 560, 320));
  paint('#335577');
  document.querySelector('#picture').src = canvas.toDataURL();
  document.querySelector('#video').srcObject = canvas.captureStream(5);
  setInterval(() => paint('#335577'), 200);
})()`;

test('what the browser draws', { timeout: 300_000 }, async () => {
  powershell('Stop-Process -Name Zekktris, zekktris-desktop -Force -ErrorAction SilentlyContinue');
  await forget();
  for (const make of [old, fresh]) {
    const app = await make({ serverUrl: home.origin, windowBounds: PLACE });
    await until('the page', () => app.js(`document.readyState === 'complete' && !!document.querySelector('h1')`), 30_000);
    await app.js(PARTS);
    await wait(1_500);
    const where = async (id, right) => JSON.parse(await app.js(`JSON.stringify((({ x, y, width, height }) => [Math.round(${right ? `x + width - ${right}` : 'x + width / 2'}), Math.round(y + height / 2)])(document.getElementById('${id}').getBoundingClientRect()))`));
    const shot = async (name, run, rest = 1_200) => {
      try { await run(); await wait(rest); picture(`${name}-${app.name}`); } catch (error) { console.log(app.name, name, error.message); }
    };
    const over = async (id, right) => { const [x, y] = await where(id, right); await hand('at', X(x - 3), Y(y)); await hand('at', X(x), Y(y)); };
    await hand('at', X(1270), Y(790));
    await left();
    await shot('1-parts', () => {});
    for (const [name, id, right] of [['2-select', 'select'], ['3-when', 'when', 12], ['4-colour', 'colour']]) {
      await shot(name, async () => (await over(id, right), await left()));
      await press('Esc');
      await press('Esc');
      await wait(300);
    }
    await shot('5-secret', async () => { await over('secret'); await left(); for (const letter of 'ABC') await press(letter); });
    await shot('6-tip', () => over('tip'), 1_800);
    await shot('7-picture', () => over('picture'), 2_500);
    await shot('8-video', () => over('video'), 1_500);
    await shot('9-words', async () => { await over('words'); await left(); await left(); }, 2_500);
    await shot('10-link', () => over('link'), 1_800);
    await shot('11-number', () => over('number'));
    await shot('12-search', async () => { await over('search'); await left(); });
    await app.end();
  }
  powershell(`Add-Type -AssemblyName System.Drawing
    foreach ($one in Get-ChildItem '${SEEN}' -Filter '*-old.png') {
      $two = $one.FullName -replace '-old.png$', '-new.png'
      if (-not (Test-Path $two)) { continue }
      $a = [Drawing.Image]::FromFile($one.FullName); $b = [Drawing.Image]::FromFile($two)
      $both = New-Object Drawing.Bitmap ([int]($a.Width + $b.Width + 12)), ([int]$a.Height)
      $pen = [Drawing.Graphics]::FromImage($both)
      $pen.Clear([Drawing.Color]::Magenta)
      $pen.DrawImage($a, 0, 0, $a.Width, $a.Height); $pen.DrawImage($b, $a.Width + 12, 0, $b.Width, $b.Height)
      $pen.Dispose(); $a.Dispose(); $b.Dispose()
      $both.Save(($one.FullName -replace '-old.png$', '.png'))
      $both.Dispose()
      Remove-Item $one.FullName, $two
    }`);
  helper.stdin.end();
});
