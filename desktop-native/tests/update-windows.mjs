// Updates on Windows, as people will meet them: from the app they have today to this one, and from this one to the next.
//   node --test tests/update-windows.mjs, and in the environment:
//   ZK_TODAY  the installer of the app they have today      ZK_NEW, ZK_NEWER  ours as 2.0.0, and the same program as 2.0.1
//   ZK_FEED   examples/feed.rs, built                       ZK_TESTED         a folder with the app for tests as both
// Only for a computer that nobody needs afterwards, and as an administrator. It stops at once where somebody uses Zekktris.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { forget, hand, screen, settings, startAt, until, wait } from './app.mjs';
import { TASKBAR, at, home, html, keys, powershell, there } from './made-up.mjs';

const { ZK_TODAY: TODAY, ZK_NEW: NEW, ZK_NEWER: NEWER, ZK_FEED: FEED, ZK_TESTED: TESTED } = process.env;
const { APPDATA, LOCALAPPDATA, ProgramFiles, SystemRoot } = process.env;
const SEEN = process.env.ZK_SEEN ?? tmpdir();
const PLACE = `${LOCALAPPDATA}\\Programs\\Zekktris`;
const PROGRAM = `${PLACE}\\Zekktris.exe`;
const OLD_DATA = `${APPDATA}\\zekktris-desktop`;
const DATA = `${LOCALAPPDATA}\\com.zekktris.desktop`;
/** Here a newer version waits until it is taken, and here the older updater and the installers leave what nobody needs. */
const WAITS = `${DATA}\\update`, LEFT = `${LOCALAPPDATA}\\zekktris-desktop-updater`;
const ENTRY = 'c066b0b5-61e5-5f1d-af63-a8bed8e4367e';
const KEPT = 'what the website stores: ü';
const TODAYS = /Electron/, OURS = /Edg\//;
const logged = () => (existsSync(`${DATA}\\log.txt`) ? readFileSync(`${DATA}\\log.txt`, 'utf8') : '');
const SETTINGS = `${DATA}\\zekktris-desktop.json`;
const stored = () => JSON.parse(readFileSync(SETTINGS, 'utf8'));
/** The version of ours that started last. */
const started = () => [...logged().matchAll(/Zekktris ([\d.]+) starts/g)].at(-1)?.[1];

// ── What is on this computer ──

/** What the whole system knows about Zekktris, wherever it stands, and what lies in this folder. */
const known = (folder = PLACE) => JSON.parse(powershell(`
  $uninstall = 'Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
  $entries = @("HKCU:\\Software\\$uninstall", "HKLM:\\Software\\$uninstall", "HKLM:\\Software\\WOW6432Node\\$uninstall" |
    ForEach-Object { Get-ItemProperty $_ -ErrorAction SilentlyContinue } | Where-Object { $_.DisplayName -like '*zekktris*' } |
    ForEach-Object { "$($_.PSChildName) $($_.DisplayVersion)" })
  $shell = New-Object -ComObject WScript.Shell
  $links = @('Desktop', 'Programs', 'CommonDesktopDirectory', 'CommonPrograms' |
    ForEach-Object { Get-ChildItem ([Environment]::GetFolderPath($_)) -Recurse -Filter *zekktris*.lnk } |
    ForEach-Object { "$($_.Directory.Name)\\$($_.Name) > $($shell.CreateShortcut($_.FullName).TargetPath)" } | Sort-Object)
  $program = '${folder}\\Zekktris.exe'
  $version = if (Test-Path $program) { (Get-Item $program).VersionInfo.ProductVersion } else { '' }
  $files = @(Get-ChildItem '${folder}' -ErrorAction SilentlyContinue | ForEach-Object Name)
  @{ entries = $entries; links = $links; version = "$version"; files = $files } | ConvertTo-Json -Compress`));

/** One app called Zekktris, and it is the one in this folder. */
function only(version, folder = PLACE) {
  const is = known(folder);
  assert.deepEqual(is.entries, [`${ENTRY} ${version}`]);
  assert.deepEqual(is.links, ['Desktop', 'Programs'].map((name) => `${name}\\Zekktris.lnk > ${folder}\\Zekktris.exe`));
  assert.ok(is.version.startsWith(version), is.version);
  assert.equal(is.files.includes('resources'), version.startsWith('1.'), `what the other app needs: ${is.files}`);
}

/** The programs that run. An installer has its version in the name. */
const running = () => powershell(`(Get-Process Zekktris*).ProcessName; exit 0`).split(/\s+/).filter(Boolean);
const number = () => Number(powershell('(Get-Process Zekktris).Id'));
const lives = (program) => {
  try {
    return process.kill(program, 0);
  } catch {
    return false;
  }
};

// Word for word as it is given: see tests/installer.mjs.
const install = (file, ...given) => new Promise((done, failed) => {
  const runs = spawn(file, given, { stdio: 'ignore', timeout: 180_000, argv0: `"${file}"`, windowsVerbatimArguments: true });
  runs.on('error', failed).on('exit', (code) => (code === 0 ? done() : failed(new Error(`${file} ${given} ended with ${code}`))));
});
/** In the middle of an update there may be no program. */
const start = (...given) => spawn(PROGRAM, given, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
/** As somebody does it: with the icon on the desktop. */
async function doubleClick() {
  powershell('(New-Object -ComObject Shell.Application).MinimizeAll()');
  await wait(1_000);
  const [x, y, width, height] = /at (.*)$/.exec(await hand('find', 'Progman|WorkerW', '^Zekktris$'))[1].split(',').map(Number);
  await hand('press', x + width / 2, y + height / 2, 'twice');
}
/** As a browser does it. */
const clickOn = (link) => spawn('cmd', ['/c', 'start', '', `zekktris:/${link}`], { stdio: 'ignore' });

/** In peace, if it listens. One that is stopped by force leaves its icon beside the clock until the mouse comes by. */
async function end() {
  await hand('leave');
  for (const late = Date.now() + 5_000; running().length && Date.now() < late; ) await wait(300);
  if (!running().length) return;
  await until('none runs', () => (powershell('Get-Process Zekktris* | Stop-Process -Force; exit 0'), !running().length), 30_000);
  await hand('sweep', TASKBAR, ICON);
  await behind().catch(() => {});
  await hand('sweep', 'Overflow', '^');
  keys('{ESC}');
}
/** This version is there, and doesn't run. */
async function has(version, installer) {
  await end();
  if (!known().version.startsWith(version)) await install(installer, '/S');
  only(version);
}

// ── A website that signs somebody in once, and what it has for the apps ──

const HOSTS = `${SystemRoot}\\System32\\drivers\\etc\\hosts`;
const PROOF = `${tmpdir()}\\made-up`;
const UPDATES = '/desktop/updates/', ELSEWHERE = 'elsewhere.test';
/** Each page that was opened or has gone somewhere, and by which version. */
const found = [];
/** What lies at the place for updates, by name: bytes, or somebody who answers. And who has asked for it. */
let place = {}, wanted = [];
let site, hosts, theme = 'dark';

/** As whoever releases a version would do it. */
function release(version, share, installer) {
  const folder = mkdtempSync(`${tmpdir()}\\release-`), name = `Zekktris-${version}.exe`;
  copyFileSync(installer, `${folder}\\${name}`);
  execFileSync(FEED, [folder, version, String(share), `windows=${name}`]);
  place = Object.fromEntries(readdirSync(folder).map((file) => [file, readFileSync(`${folder}\\${file}`)]));
  wanted = [];
}
const wants = (what) => wanted.filter(({ name }) => what.test(name));

const COLOURS = {
  dark: { bar: '#0a0f1c', accents: ['#3dd7ec', '#9d7bff'], words: '#dfe6f5' },
  light: { bar: '#f4f6fb', accents: ['#0b7fa5', '#6a45e0'], words: '#1b2333' },
};
function page() {
  const { bar, accents, words } = COLOURS[theme];
  return `<meta charset="utf-8"><meta name="theme-color" content="${bar}"><title>At home</title>
    <style>:root { --accent: ${accents[0]}; --accent-2: ${accents[1]} }</style>
    <body style="margin:0;background:${bar};color:${words};font:16px system-ui;display:grid;place-items:center;height:100vh">A made-up website
    <script>
      const kept = localStorage.getItem('kept');
      localStorage.setItem('kept', kept ?? '${KEPT}');
      const tell = (what) => fetch('/found', { method: 'POST', body: JSON.stringify({ what, kept, path: location.pathname, agent: navigator.userAgent }) });
      if (!/Electron/.test(navigator.userAgent)) zekktris.setAppIcon({});
      addEventListener('popstate', () => tell('goes'));
      tell('opens');
    </script>`;
}

const listen = () => new Promise((done) => site.listen(443, '127.0.0.1', done));
const close = () => new Promise((done) => (site.close(done), site.closeAllConnections()));

/** The app of today knows one address only. So this computer, and no other one, finds the made-up website there. */
before(async () => {
  assert.deepEqual([known().entries, existsSync(DATA), existsSync(OLD_DATA)], [[], false, false], 'somebody uses Zekktris here');
  powershell(`$ErrorActionPreference = 'Stop'
    $is = New-SelfSignedCertificate -DnsName zekktris.com, ${ELSEWHERE} -CertStoreLocation Cert:\\LocalMachine\\My
    Export-PfxCertificate -Cert $is -FilePath '${PROOF}.pfx' -Password (ConvertTo-SecureString made-up -AsPlainText -Force) | Out-Null
    Export-Certificate -Cert $is -FilePath '${PROOF}.cer' | Out-Null
    Import-Certificate -FilePath '${PROOF}.cer' -CertStoreLocation Cert:\\LocalMachine\\Root | Out-Null`);
  site = createServer({ pfx: readFileSync(`${PROOF}.pfx`), passphrase: 'made-up' }, async (request, answer) => {
    const path = request.url.split('?')[0];
    if (path.startsWith(UPDATES)) {
      const name = path.slice(UPDATES.length), is = place[name];
      wanted.push({ name, host: request.headers.host, at: Date.now() });
      if (typeof is === 'function') return is(request, answer);
      return is ? answer.writeHead(200, { 'content-length': is.length }).end(is) : answer.writeHead(404).end();
    }
    if (path === '/found') {
      let said = '';
      for await (const part of request) said += part;
      const cookie = request.headers.cookie ?? '';
      // As the real one: no script can read it, and it lasts.
      if (!cookie) answer.setHeader('set-cookie', 'session=made-up; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000');
      answer.end();
      return found.push({ cookie, by: started(), ...JSON.parse(said) });
    }
    if (path === '/api/v1/instance/info') return answer.writeHead(200, { 'content-type': 'application/json' }).end('{"software":"zekktris"}');
    if (/\./.test(path)) return answer.writeHead(404).end();
    html(answer, page());
  });
  await listen();
  // Only the Windows of a server knows this command.
  powershell('Set-DisplayResolution -Width 1920 -Height 1080 -Force');
  await closeOthers();
  nameless = (await behind()).filter(({ name }) => !name).length;
  keys('{ESC}');
  hosts = readFileSync(HOSTS, 'utf8');
  writeFileSync(HOSTS, `${hosts}\r\n127.0.0.1 zekktris.com ${ELSEWHERE}\r\n`);
  powershell('ipconfig /flushdns | Out-Null');
});
after(async () => {
  await end();
  powershell('Stop-Process -Name notepad -ErrorAction SilentlyContinue; exit 0');
  if (!hosts) return;
  writeFileSync(HOSTS, hosts);
  powershell(`ipconfig /flushdns | Out-Null
    'My', 'Root' | ForEach-Object { Get-ChildItem "Cert:\\LocalMachine\\$_" } | Where-Object Subject -eq 'CN=zekktris.com' | Remove-Item`);
  await close();
});

/** The next page that is opened. Ask for it before that happens. */
const opened = (within = 90_000) => {
  const before = found.length;
  const is = until('the website is open', () => found.slice(before).find(({ what }) => what === 'opens'), within);
  is.catch(() => {});
  return is;
};
function signedIn(is, browser) {
  assert.match(is.agent, browser);
  assert.deepEqual([is.cookie, is.kept], ['session=made-up', KEPT], 'they are signed in as before');
}

// ── What somebody sees and does ──

const HOUR = Boolean(process.env.ZK_HOUR);
let good = 0, bad = 0;
/** When nothing works at all, the others would only take their time. `hour`: this one takes more than that, and is tried alone. */
const step = (name, run, { hour = false } = {}) => hour === HOUR && test(name, { timeout: hour ? 90 * 60_000 : 400_000 }, async (t) => {
  if (!good && bad === 2) return t.skip();
  const began = logged().length;
  try {
    await run();
    good++;
  } catch (error) {
    bad++;
    screen(`failed ${name}`);
    const windows = await hand('windows').catch((why) => why.message);
    console.log(`${error.message}\n${windows}\n${running()}\n${JSON.stringify(known(), null, 1)}\n${logged().slice(began)}`);
    console.log(`wanted: ${JSON.stringify(wanted)}\nfound: ${JSON.stringify(found.slice(-4))}`);
    throw error;
  }
});

/** Not what a computer at GitHub may have to say about its own memory when it has just begun. */
const DIALOG = '^#32770 (?!System Properties)';
/** The dialogs of other programs. They would lie in the way of the mouse. */
async function closeOthers() {
  for (const [, program] of (await hand('windows')).matchAll(/^(\d+) .*\(#32770\)/gm)) process.kill(Number(program));
}
/** The dialog that is open: its title, what it says, and its buttons. */
async function dialog(within = 15) {
  await hand('find', DIALOG, '.', '-Seconds', within);
  await wait(700);
  const all = await hand('list', DIALOG);
  return [...all.matchAll(/^(\w+) "(.+?)" \(/gm)].map(([, kind, name]) => `${kind} ${name}`);
}
const press = (button) => hand('click', DIALOG, `^${button}$`);
const noDialog = async () => assert.equal(await there(DIALOG, '.'), null, 'no window waits for an answer');
const words = (is) => is.filter((line) => line.startsWith('Text ')).map((line) => line.slice(5));

/** Pictures of all that changes from now on. What it gives ends that, and names them by how long after `zero` they were. */
async function film(name) {
  const folder = `${SEEN}\\${name.replace(/[^a-z0-9]+/gi, '-')}`;
  const runs = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('film.ps1', import.meta.url)), folder], { stdio: 'ignore' });
  await until('the first picture', () => readdirSync(folder).length, 30_000);
  return async (zero) => {
    await wait(1_500);
    const ended = new Promise((done) => runs.on('exit', done));
    runs.kill();
    await ended;
    for (const file of readdirSync(folder)) renameSync(`${folder}\\${file}`, `${folder}\\${parseInt(file) - zero}.jpg`);
  };
}

/** The button of a window in the taskbar has more words behind a line. */
const ICON = '^Zekktris(?! -)';
const ARROW = 'Hidden Icons|Chevron';
const buttons = async (window) => [...(await hand('list', window)).matchAll(/^Button "(.*?)" \(.*?\) at ([-\d.,]+)/gm)].map(([, name, at]) => ({ name, at }));
/** Windows keeps a new icon behind its small arrow, and moves it there after a while. The newest stands first. */
async function behind() {
  if (!(await there(TASKBAR, ARROW))) return [];
  if (!/Overflow\w*\) at -?\d/.test(await hand('windows'))) {
    await hand('click', TASKBAR, ARROW);
    await hand('find', 'Overflow', '.');
    await wait(500);
  }
  return buttons('Overflow');
}
const isOurs = ({ name }) => new RegExp(ICON).test(name);
/** Windows 11 finds no name for that of the app of today. So each one without a name counts that wasn't there before. */
let nameless = 0;
async function icons() {
  const beside = await buttons(TASKBAR), rest = await behind();
  keys('{ESC}');
  return [...[...beside, ...rest].filter(isOurs), ...rest.filter(({ name }) => !name).slice(nameless)].map(({ name, at }) => `"${name}" at ${at}`);
}
/** Opens its menu. */
async function rightClick() {
  if (await there(TASKBAR, ICON)) return hand('click', TASKBAR, ICON, 'right');
  const all = await behind();
  if (all.some(isOurs)) return hand('click', 'Overflow', ICON, 'right');
  console.log(`behind the arrow: ${all.map(({ name, at }) => `"${name}" at ${at}`).join(', ')}`);
  assert.ok(all.length, 'there is an icon');
  const [x, y, width, height] = all[0].at.split(',').map(Number);
  return hand('press', Math.round(x + width / 2), Math.round(y + height / 2), 'right');
}
const MENUS = '^#32768|^Chrome_WidgetWin';
/** By name, or by the keys that lead there: the app of today draws its menu itself, and Windows may not read it out. */
const OPEN = ['^Open Zekktris$', '{DOWN}{ENTER}'], CHECK = ['^Check for updates', '{DOWN 3}{ENTER}'], QUIT = ['^Quit$', '{UP}{ENTER}'];
async function choose([name, way]) {
  for (let time = 1; ; time++) {
    await rightClick();
    if (await there(MENUS, name)) return hand('click', MENUS, name);
    if (time < 3) {
      keys('{ESC}{ESC}');
      continue;
    }
    screen(`nobody can read this menu, ${name}`);
    return keys(way);
  }
}

/** Where the window of ours is. */
const where = async () => new RegExp(`^${number()} \\w+ "At home" .* at (.*)$`, 'm').exec(await hand('windows'))?.[1].trim();

/** One Zekktris is there and runs, in front of the others, and nothing of the update is left. */
async function settled(version, folder) {
  await until('only the app runs', () => running().join() === 'Zekktris', 30_000);
  only(version, folder);
  await noDialog();
  const program = `${number()}`;
  await until('it is in front', async () => (await hand('front')) === program);
  const all = await icons();
  assert.equal(all.length, 1, all.join('\n'));
  await until('what was loaded is gone', () => !existsSync(WAITS) && !existsSync(LEFT), 40_000);
}

const light = (yes) => {
  theme = yes ? 'light' : 'dark';
  powershell(`'AppsUseLightTheme', 'SystemUsesLightTheme' | ForEach-Object { Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize' $_ ${yes ? 1 : 0} }`);
};

// ── From the app of today to this one ──

/** What the app of today shows, word for word. This one is measured by it. */
const today = {};

step('the app of today, while the new one is for nobody yet', async () => {
  await install(TODAY, '/S');
  only('1.0.6');
  mkdirSync(OLD_DATA, { recursive: true });
  writeFileSync(`${OLD_DATA}\\zekktris-desktop.json`, JSON.stringify({ closeToTray: true, windowBounds: { x: 40, y: 40, width: 1000, height: 600 } }));
  release('2.0.0', 0, NEW);
  let next = opened();
  start();
  assert.match((await next).agent, TODAYS);
  // The browser writes down after half a minute who is signed in.
  const signed = wait(40_000);
  await until('it has looked', () => wants(/latest/).length, 30_000);
  await wait(3_000);
  await noDialog();
  assert.deepEqual(wants(/exe/), [], 'nothing was loaded');
  await signed;
  await end();

  // Whoever looks by hand gets an answer as long as it has had none by itself. So first there is none.
  place = {};
  wanted = [];
  next = opened();
  start();
  signedIn(await next, TODAYS);
  await until('it has looked', () => wants(/latest/).length, 30_000);
  release('2.0.0', 0, NEW);
  await choose(CHECK);
  today.newest = await dialog();
  screen('today, nothing newer');
  console.log(`today, with nothing newer:\n${await hand('list', DIALOG)}`);
  await press('OK');
  assert.deepEqual(wants(/exe/), [], 'nothing was loaded');
  await choose(QUIT);
  await until('it has ended', () => !running().length, 30_000);
  only('1.0.6');
});

step('it finds the new one by itself, and after "Restart now" that one runs', async () => {
  await has('1.0.6', TODAY);
  release('2.0.0', 100, NEW);
  await doubleClick();
  const began = Date.now();
  today.question = await dialog(60);
  console.log(`today, ${Date.now() - began} ms after the start:\n${await hand('list', DIALOG)}`);
  screen('today asks');
  const next = opened(), shown = await film('from the app of today');
  await press('Restart now');
  const clicked = Date.now();
  try {
    signedIn(await next, OURS);
    console.log(`the new one shows its page ${Date.now() - clicked} ms after the click`);
  } finally {
    await shown(clicked);
  }
  screen('the new one after the update from the app of today');
  await settled('2.0.0');
});

step('after "Later" and "Quit" the next start is the new one', async () => {
  await has('1.0.6', TODAY);
  release('2.0.0', 100, NEW);
  start();
  await dialog(60);
  await press('Later');
  await wait(3_000);
  await noDialog();
  assert.ok(running().length > 1, 'it goes on');
  const shown = await film('the app of today quits');
  let quit = Date.now();
  try {
    await choose(QUIT);
    quit = Date.now();
    await until('it has ended, and its installer too', () => !running().length && known().version.startsWith('2.0.0'), 90_000);
  } finally {
    await shown(quit);
  }
  only('2.0.0');
  const next = opened();
  await doubleClick();
  signedIn(await next, OURS);
  await settled('2.0.0');
});

// ── From this one to the next ──

/** 2.0.0 runs and asks about 2.0.1. It knows nothing of the times before. */
async function asks() {
  await has('2.0.0', NEW);
  writeFileSync(SETTINGS, JSON.stringify({ ...stored(), update: undefined }));
  release('2.0.1', 100, NEWER);
  await doubleClick();
  const began = Date.now();
  const is = await dialog(60);
  console.log(`asks ${Date.now() - began} ms after the start`);
  return is;
}

step('this one finds the next by itself and asks as the app of today, and after "Restart now" that one runs', async () => {
  light(false);
  const is = await asks();
  screen('this one asks, dark');
  console.log(await hand('list', DIALOG));
  assert.deepEqual(is, today.question.map((line) => line.replace('2.0.0', '2.0.1')));
  await press('Later');
  await wait(1_000);
  await noDialog();
  // They work with something else, too, come back to the window, and move it.
  spawn('notepad', { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  await hand('find', '^Notepad', '.');
  await choose(OPEN);
  const first = await where();
  await hand('pull', 400, 56, 500, 106);
  const before = await where();
  assert.notEqual(before, first);
  await choose(CHECK);
  assert.deepEqual(await dialog(), today.question.map((line) => line.replace('2.0.0', '2.0.1')));
  const next = opened(), shown = await film('from this one to the next');
  await press('Restart now');
  const clicked = Date.now();
  try {
    signedIn(await next, OURS);
    console.log(`the next one shows its page ${Date.now() - clicked} ms after the click`);
  } finally {
    await shown(clicked);
  }
  screen('the next one after the update');
  await settled('2.0.1');
  assert.equal(await where(), before, 'its window is where it was');
});

step('with nothing newer it says so as the app of today', async () => {
  for (const is of [true, false]) {
    light(is);
    const next = opened();
    await end();
    start();
    await next;
    await wait(1_000);
    await choose(CHECK);
    const told = await dialog();
    screen(`this one with nothing newer, ${theme}`);
    console.log(`this one, with nothing newer: ${told.join(' | ')}`);
    // Only its title is another one. That of the app of today has the name that it has for programmers.
    assert.deepEqual(told, today.newest.map((line) => line.replace('zekktris-desktop', 'Zekktris')));
    await press('OK');
  }
});

step('after "Later" and "Quit" its next start is the next version, before there is a window', async () => {
  light(true);
  await asks();
  screen('this one asks, light');
  await press('Later');
  await choose(QUIT);
  await until('it has ended', () => !running().length, 15_000);
  only('2.0.0');
  const next = opened();
  await doubleClick();
  const began = Date.now();
  const is = await next;
  console.log(`the next one shows its page ${Date.now() - began} ms after the start`);
  signedIn(is, OURS);
  assert.equal(is.by, '2.0.1');
  await settled('2.0.1');
});

// ── What is wrong is not taken ──

const half = (all) => all.subarray(0, all.length / 2);
const elsewhere = (all) => (request, answer) => {
  if (request.headers.host === ELSEWHERE) return answer.end(all);
  answer.writeHead(302, { location: `https://${ELSEWHERE}${request.url}` }).end();
};
const says = (change) => () => {
  const is = JSON.parse(place['desktop.json']);
  change(is.windows);
  place['desktop.json'] = Buffer.from(JSON.stringify(is));
};
const program = (change) => (name) => (place[name] = change(place[name]));
const NEWEST = () => "You're on the latest version.", NO_ANSWER = () => "Zekktris couldn't check for updates.";
const FAILED = (version) => `Zekktris ${version} couldn't be installed, but you can get it from zekktris.com.`;
/** What is wrong, how it came to that, and what somebody hears who has asked. */
const WRONG = [
  ['it is larger than it says', says((is) => is.size--), FAILED],
  ['it is smaller than it says', says((is) => is.size++), FAILED],
  ['it is another program', says((is) => (is.sha256 = is.sha256.replace(/^./, (first) => (first === '0' ? '1' : '0')))), FAILED],
  ['only half of it is there', program(half), FAILED],
  ['the line breaks in the middle', program((all) => (_, answer) => answer.writeHead(200, { 'content-length': all.length }).write(half(all), () => answer.destroy())), FAILED],
  ['the server stops in the middle', program((all) => (_, answer) => answer.writeHead(200, { 'content-length': all.length }).write(half(all))), FAILED],
  ['it lies at another place', program(elsewhere), FAILED],
  ['the file that names it lies at another place', () => (place['desktop.json'] = elsewhere(place['desktop.json'])), NO_ANSWER],
  ['the file that names it makes no sense', () => (place['desktop.json'] = Buffer.from('<h1>We are back soon</h1>')), NO_ANSWER],
  ['there is no network', close, NO_ANSWER],
  ['it is for nobody', () => {}, NEWEST, 0],
  ['it is older', () => {}, NEWEST, 100, '1.9.9'],
];

let last = 0;
for (const [name, spoil, tells, share = 100, version = `2.1.${++last}`] of WRONG) {
  step(`not taken: ${name}`, async () => {
    release(version, share, NEWER);
    // The one that runs from the step before, if that went well.
    if (!running().length) {
      const next = opened();
      start();
      await next;
    }
    const [before, pages] = [number(), found.length];
    await spoil(`Zekktris-${version}.exe`);
    try {
      await choose(CHECK);
      const is = await dialog(30);
      screen(`not taken, ${name}`);
      console.log(`${name}: ${is.join(' | ')}`);
      assert.deepEqual(words(is), [tells(version)]);
      await press('OK');
    } finally {
      if (!site.listening) await listen();
    }
    await wait(1_000);
    await noDialog();
    assert.deepEqual([running(), number(), found.length, existsSync(WAITS)], [['Zekktris'], before, pages, false], 'it goes on, and nothing is left');
  });
}

step('nobody hears of it who has not asked', async () => {
  await end();
  release('2.2.0', 100, NEWER);
  says((is) => is.size++)();
  start();
  await until('it has tried', () => wants(/exe/).length, 40_000);
  await wait(4_000);
  await noDialog();
  assert.deepEqual([running(), existsSync(WAITS)], [['Zekktris'], false]);
  assert.match(logged().split('starts').at(-1), /it didn't come: it isn't the file that was asked for/);
});

// ── In the middle of it ──

/** When the program that is there was made. 0: there is none. */
const made = () => {
  try {
    return statSync(PROGRAM).mtimeMs;
  } catch {
    return 0;
  }
};
/** How far it is: 1, it begins. 2, the old one has ended. 3, its program is gone. 4, the new program is there. */
function far(old, first) {
  const now = made();
  if (now !== first) return now ? 4 : 3;
  // It counts before it begins.
  return lives(old) ? Number(/"times": [1-9]/.test(readFileSync(SETTINGS, 'utf8'))) : 2;
}
/** To this moment, or to the next one: there may be no time without a program. */
async function comesTo(moment, old) {
  const first = made();
  let is = 0;
  for (const late = Date.now() + 60_000; is < moment; await wait(1)) {
    is = far(old, first);
    assert.ok(Date.now() < late, `it only came to ${is}`);
  }
  return is;
}

for (const [moment, name] of [[1, 'just begins'], [2, 'has ended the old one'], [3, 'exchanges the program'], [4, 'has exchanged it']]) {
  step(`a click on a link while it ${name}`, async () => {
    await asks();
    const link = `/invite/moment-${moment}`, old = number(), before = found.length;
    const click = press('Restart now');
    const was = await comesTo(moment, old), began = Date.now();
    clickOn(link);
    while (lives(old)) await wait(2);
    const ended = Date.now() - began;
    await click;
    await until('the next one is open', () => found.slice(before).some(({ by }) => by === '2.0.1'), 60_000);
    await wait(3_000);
    const went = found.slice(before).map(({ what, path, by }) => `${by} ${what} ${path}`);
    console.log(`at moment ${was}, the old one has ended ${ended} ms after the click on the link, the next one is open ${Date.now() - began - 3_000} ms after it: ${went.join(', ')}`);
    const box = await there(DIALOG, '.');
    if (box) {
      // Windows itself speaks here. It has no program for the link at this moment.
      screen(`a link while it ${name}`);
      console.log(`Windows says: ${(await dialog()).join(' | ')}`);
      await closeOthers();
    }
    await settled('2.0.1');
    const arrived = found.slice(before).some(({ path, by }) => path === link && by === '2.0.1');
    assert.ok(arrived || box, `the link leads on: ${went}`);
  });
}

step('somebody starts it again and again in the meantime', async () => {
  await asks();
  const before = found.length, old = number(), click = press('Restart now');
  await comesTo(1, old);
  for (const late = Date.now() + 60_000; !found.slice(before).some(({ by }) => by === '2.0.1'); await wait(400)) {
    assert.ok(Date.now() < late, 'the next one comes');
    start();
  }
  await click;
  await settled('2.0.1');
});

step('Windows ends while it is being loaded, and while the question is open', async () => {
  const shutsDown = async () => {
    const old = number();
    await hand('shut', 'down', old);
    await until('it has ended', () => !lives(old), 10_000);
  };
  await has('2.0.0', NEW);
  release('2.0.1', 100, NEWER);
  const name = 'Zekktris-2.0.1.exe', whole = place[name];
  place[name] = (_, answer) => answer.writeHead(200, { 'content-length': whole.length }).write(half(whole));
  start();
  await until('it is being loaded', () => existsSync(`${WAITS}\\${name}`), 40_000);
  await shutsDown();
  place[name] = whole;
  start();
  await dialog(60);
  await shutsDown();
  only('2.0.0');
  const next = opened();
  await doubleClick();
  const is = await next;
  signedIn(is, OURS);
  assert.equal(is.by, '2.0.1');
  await settled('2.0.1');
});

step('not taken: the disk is full', async () => {
  await has('2.0.0', NEW);
  release('2.3.0', 100, NEWER);
  // A small disk, for what the app stores.
  const disk = `${tmpdir()}\\small.vhdx`, orders = `${tmpdir()}\\disk.txt`;
  const diskpart = (...lines) => (writeFileSync(orders, lines.join('\r\n')), powershell(`diskpart /s '${orders}'`));
  diskpart(`create vdisk file="${disk}" maximum=600 type=expandable`, `select vdisk file="${disk}"`, 'attach vdisk', 'create partition primary', 'format fs=ntfs quick', 'assign letter=Z');
  powershell(`robocopy '${DATA}' Z:\\data /E /MOVE /R:10 /W:1 | Out-Null; New-Item -ItemType Junction -Path '${DATA}' -Target Z:\\data | Out-Null`);
  try {
    const next = opened();
    // It has looked before there is no more room, and asks for nothing by itself.
    place['desktop.json'] = Buffer.from('');
    start();
    await next;
    await until('it has looked', () => wants(/json/).length, 30_000);
    release('2.3.0', 100, NEWER);
    powershell(`fsutil file createnew Z:\\full ((Get-PSDrive Z).Free - 1000000)`);
    await choose(CHECK);
    const is = await dialog(30);
    screen('not taken, the disk is full');
    console.log(`the disk is full: ${is.join(' | ')}, ${logged().trim().split('\n').at(-1)}`);
    assert.deepEqual(words(is), [FAILED('2.3.0')]);
    await press('OK');
    assert.deepEqual([running(), existsSync(WAITS)], [['Zekktris'], false]);
  } finally {
    await end();
    powershell(`Remove-Item Z:\\full; (Get-Item '${DATA}').Delete(); robocopy Z:\\data '${DATA}' /E /MOVE /R:10 /W:1 | Out-Null; exit 0`);
    try {
      diskpart(`select vdisk file="${disk}"`, 'detach vdisk');
    } catch {
      // Windows may still look at it. It is empty, and nobody needs this computer afterwards.
    }
  }
});

// Then it lies in another folder, and Windows asks for an administrator before it is replaced. At GitHub everybody is one,
// and nobody is asked.
step('there for everybody, it is replaced after "Restart now" only, and stays there for everybody', async () => {
  const folder = `${ProgramFiles}\\Zekktris`;
  await end();
  // It copies itself away, and that copy does the work.
  await install(`${PLACE}\\Uninstall Zekktris.exe`, '/S');
  await until('it is gone', () => !existsSync(PLACE), 60_000);
  await install(TODAY, '/S', '/allusers');
  only('1.0.6', folder);
  release('2.0.0', 100, NEW);
  await doubleClick();
  await dialog(60);
  let next = opened();
  await press('Restart now');
  signedIn(await next, OURS);
  await settled('2.0.0', folder);

  await end();
  release('2.0.1', 100, NEWER);
  await doubleClick();
  await dialog(60);
  await press('Later');
  await choose(QUIT);
  await until('it has ended', () => !running().length, 15_000);
  next = opened();
  await doubleClick();
  assert.equal((await next).by, '2.0.0', 'nobody has said yes');
  await dialog(60);
  next = opened();
  await press('Restart now');
  const clicked = Date.now(), is = await next;
  console.log(`there for everybody, the next one shows its page ${Date.now() - clicked} ms after the click`);
  signedIn(is, OURS);
  assert.equal(is.by, '2.0.1');
  await settled('2.0.1', folder);
});

// ── By itself ──
//
// People's app waits for an hour until it counts as out of use, the one for tests for two seconds. In place of an installer
// it gets its own next version, which begins and waits in the same way.

function alone(name, run) {
  step(name, async () => {
    const tells = `const say = (is) => void fetch('/seen?' + is); zekktris.getOnScreen().then(say); zekktris.onOnScreenChange(say);`;
    home.pages = { '/': (_, answer) => html(answer, `<script>${tells}</script>`) };
    home.asked.length = 0;
    release('2.0.1', 100, `${TESTED}\\2.0.1.exe`);
    for (const [name, is] of Object.entries(place)) home.pages[`/updates/${name}`] = (_, answer) => answer.end(is);
    await end();
    await forget();
    settings({ serverUrl: home.origin });
    const app = startAt(`${TESTED}\\2.0.0.exe`, [], { env: { ZK_UPDATES: `${home.origin}/updates/` } });
    try {
      await at(app, '/', 45_000);
      await run(app);
    } catch (error) {
      error.message += `\n${app.orders.slice(-12).join('\n')}\n${app.complaints}`;
      throw error;
    } finally {
      await app.end();
      await until('the next one has ended, too', () => !running().length, 30_000);
    }
  });
}
const ASKS = /^AskToUpdate/;
/** The next one runs in place of the old one, and nobody can see it. */
async function changed(app, before, seen) {
  assert.deepEqual(await until('the old one has ended', () => app.ended, 30_000), { code: 0, signal: null });
  await until('the next one opens its page', () => home.wanted('/') > before);
  await wait(3_000);
  assert.equal(home.wanted('/seen?true'), seen, 'its window stays closed');
}

alone('out of use, it takes the next one without a word and stays closed', async (app) => {
  await app.do('close');
  await app.computer('locked');
  await until('nobody can see it', () => home.wanted('/seen?false') > 0);
  await changed(app, home.wanted('/'), home.wanted('/seen?true'));
  assert.ok(!app.saw(ASKS), 'nobody was asked');
});

alone('asleep and awake again with nobody there, it does the same', async (app) => {
  await app.do('close');
  await app.computer('asleep');
  await app.computer('awake');
  await app.computer('locked');
  await changed(app, home.wanted('/'), home.wanted('/seen?true'));
});

alone('in a call never, and after it at once', async (app) => {
  await app.js('zekktris.setCallActive(true)');
  await app.do('close');
  await app.computer('locked');
  await until('it is here', () => app.saw(ASKS), 30_000);
  assert.ok(app.saw(/This ends your call\./));
  await wait(6_000);
  assert.equal(app.ended, false, 'it waits for the end of the call');
  const before = home.wanted('/'), seen = home.wanted('/seen?true');
  await app.js('zekktris.setCallActive(false)');
  await changed(app, before, seen);
});

alone('open, or with somebody there, it only asks', async (app) => {
  await app.computer('locked');
  await until('it is here', () => app.saw(ASKS), 30_000);
  assert.ok(!app.saw(/This ends your call\./));
  await wait(4_000);
  assert.equal(app.ended, false, 'its window is open');
  await app.computer('unlocked');
  await app.do('close');
  await wait(4_000);
  assert.equal(app.ended, false, 'somebody is at the computer');
});

// With people's app. Only for when there is time: see desktop-windows-updates.yml.
step('closed for a real hour, it takes the next one by itself and stays closed', async () => {
  await install(NEW, '/S');
  mkdirSync(DATA, { recursive: true });
  writeFileSync(SETTINGS, JSON.stringify({ windowBounds: { x: 40, y: 40, width: 1000, height: 600 } }));
  release('2.0.1', 100, NEWER);
  const first = opened();
  start();
  await first;
  // Its button to close, before it asks. Then nobody answers.
  await hand('press', 40 + 1000 - 23, 40 + 16);
  const closed = Date.now(), old = number();
  await dialog(60);
  screen('closed, and nobody answers');
  const is = await opened(85 * 60_000);
  console.log(`it took the next one ${Math.round((Date.now() - closed) / 60_000)} minutes after it was closed`);
  signedIn(is, OURS);
  assert.deepEqual([is.by, lives(old)], ['2.0.1', false]);
  await wait(5_000);
  screen('the next one an hour later');
  await noDialog();
  assert.equal(await where(), undefined, 'its window stays closed');
  only('2.0.1');
  assert.equal((await icons()).length, 1);
}, { hour: true });
