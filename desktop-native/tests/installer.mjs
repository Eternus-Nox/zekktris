// The installer for Windows, tried as people will meet it: it takes the place of the app they have today, and that one can
// take its place again.
//   ZK_TODAY=<installer of today's app> ZK_NEW=<ours> node --test tests/installer.mjs
// Only for a computer that nobody needs afterwards, and as an administrator. It stops at once where somebody uses Zekktris.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { after, before, test } from 'node:test';
import { forget, hand, screen, until, wait } from './app.mjs';
import { TASKBAR, beDisturbed, html, keys, powershell, there } from './made-up.mjs';

const { ZK_TODAY: TODAY, ZK_NEW: NEW, APPDATA, LOCALAPPDATA, SystemRoot } = process.env;
const PLACE = `${LOCALAPPDATA}\\Programs\\Zekktris`;
const PROGRAM = `${PLACE}\\Zekktris.exe`;
const OLD_DATA = `${APPDATA}\\zekktris-desktop`;
const DATA = `${LOCALAPPDATA}\\com.zekktris.desktop`;
const ENTRY = 'c066b0b5-61e5-5f1d-af63-a8bed8e4367e';
const LOGIN = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const LINKS = [`Desktop\\Zekktris.lnk > ${PROGRAM}`, `Programs\\Zekktris.lnk > ${PROGRAM}`];
const KEPT = 'what the website stores: ü';
const logged = () => (existsSync(`${DATA}\\log.txt`) ? readFileSync(`${DATA}\\log.txt`, 'utf8') : '');

/** What the whole system knows about Zekktris, wherever it stands. */
const known = () => JSON.parse(powershell(`
  $uninstall = 'Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
  $entries = @("HKCU:\\Software\\$uninstall", "HKLM:\\Software\\$uninstall", "HKLM:\\Software\\WOW6432Node\\$uninstall" |
    ForEach-Object { Get-ItemProperty $_ -ErrorAction SilentlyContinue } | Where-Object { $_.DisplayName -like '*zekktris*' } |
    ForEach-Object { "$($_.PSChildName) $($_.DisplayVersion)" })
  $shell = New-Object -ComObject WScript.Shell
  $links = @('Desktop', 'Programs', 'CommonDesktopDirectory', 'CommonPrograms' |
    ForEach-Object { Get-ChildItem ([Environment]::GetFolderPath($_)) -Recurse -Filter *zekktris*.lnk } |
    ForEach-Object { "$($_.Directory.Name)\\$($_.Name) > $($shell.CreateShortcut($_.FullName).TargetPath)" } | Sort-Object)
  $scheme = (Get-ItemProperty 'HKCU:\\Software\\Classes\\zekktris\\shell\\open\\command' -ErrorAction SilentlyContinue).'(default)'
  $login = (Get-ItemProperty '${LOGIN}').'com.zekktris.desktop'
  $version = if (Test-Path '${PROGRAM}') { (Get-Item '${PROGRAM}').VersionInfo.ProductVersion } else { '' }
  $runs = @(Get-Process Zekktris -ErrorAction SilentlyContinue | Where-Object Path | ForEach-Object Path)
  $files = @(Get-ChildItem '${PLACE}' -ErrorAction SilentlyContinue | ForEach-Object Name)
  $notes = @('AppUserModelId\\com.zekktris.desktop', 'CLSID\\{3369E107-DF65-5012-8B34-87CBA3254D9A}' | Where-Object { Test-Path "HKCU:\\Software\\Classes\\$_" })
  @{ entries = $entries; links = $links; scheme = "$scheme"; login = "$login"; version = "$version"; runs = $runs; files = $files; notes = $notes } | ConvertTo-Json -Compress`));

/** One app called Zekktris, and it is this one. */
function only(is, version) {
  assert.deepEqual(is.entries, [`${ENTRY} ${version}`]);
  assert.deepEqual(is.links, LINKS);
  assert.ok(is.version.startsWith(version), is.version);
  assert.equal(is.files.includes('resources'), version.startsWith('1.'), `what the other app needs: ${is.files}`);
}

// Word for word as it is given: an installer takes the name of a folder only without quotes around it.
const install = (file, ...given) => new Promise((done, failed) => {
  const runs = spawn(file, given, { stdio: 'ignore', timeout: 180_000, argv0: `"${file}"`, windowsVerbatimArguments: true });
  runs.on('error', failed).on('exit', (code) => (code === 0 ? done() : failed(new Error(`${file} ${given} ended with ${code}`))));
});
/** Somebody opens it from a folder, so it comes to the front. What a test starts would stay behind the other windows. */
async function open(file) {
  powershell('(New-Object -ComObject Shell.Application).MinimizeAll()');
  await wait(1_000);
  spawn(file, { stdio: 'ignore', detached: true }).unref();
}
const start = (...given) => spawn(PROGRAM, given, { stdio: 'ignore', detached: true }).unref();
const stop = () => until('none runs', async () => {
  powershell('Get-Process Zekktris -ErrorAction SilentlyContinue | Stop-Process -Force; exit 0');
  return !known().runs.length;
}, 30_000);

// ── A website that signs somebody in once, and hears what it finds at every later start ──

const HOSTS = `${SystemRoot}\\System32\\drivers\\etc\\hosts`;
const PROOF = `${tmpdir()}\\made-up`;
const found = [], went = [], left = [];
let site, hosts, write;

/** The app of today knows one address only. So this computer, and no other one, finds the made-up website there. */
before(async () => {
  assert.deepEqual([known().entries, existsSync(DATA), existsSync(OLD_DATA)], [[], false, false], 'somebody uses Zekktris here');
  powershell(`$ErrorActionPreference = 'Stop'
    $is = New-SelfSignedCertificate -DnsName zekktris.com -CertStoreLocation Cert:\\LocalMachine\\My
    Export-PfxCertificate -Cert $is -FilePath '${PROOF}.pfx' -Password (ConvertTo-SecureString made-up -AsPlainText -Force) | Out-Null
    Export-Certificate -Cert $is -FilePath '${PROOF}.cer' | Out-Null
    Import-Certificate -FilePath '${PROOF}.cer' -CertStoreLocation Cert:\\LocalMachine\\Root | Out-Null`);
  site = createServer({ pfx: readFileSync(`${PROOF}.pfx`), passphrase: 'made-up' }, async (request, answer) => {
    const path = request.url.split('?')[0];
    if (path === '/found') {
      let said = '';
      for await (const part of request) said += part;
      const cookie = request.headers.cookie ?? '';
      // As the real one: no script can read it, and it lasts.
      if (!cookie) answer.setHeader('set-cookie', 'session=made-up; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000');
      answer.end();
      return found.push({ cookie, ...JSON.parse(said) });
    }
    if (path.startsWith('/went/')) return went.push(path.slice(5)), answer.end();
    if (path === '/left') return left.push(path), answer.end();
    if (path === '/news') return (write = () => answer.end());
    if (path === '/api/v1/instance/info') return answer.writeHead(200, { 'content-type': 'application/json' }).end('{"software":"zekktris"}');
    if (/\./.test(path)) return answer.writeHead(404).end();
    html(answer, `<meta charset="utf-8"><title>At home</title>
      <body style="margin:0;background:#0e1422;color:#dfe6f5;font:16px system-ui;display:grid;place-items:center;height:100vh">A made-up website
      <script>
        const kept = localStorage.getItem('kept');
        localStorage.setItem('kept', kept ?? '${KEPT}');
        const size = [innerWidth, innerHeight, devicePixelRatio];
        fetch('/found', { method: 'POST', body: JSON.stringify({ kept, agent: navigator.userAgent, size }) });
        addEventListener('popstate', () => fetch('/went' + location.pathname));
        addEventListener('pagehide', () => navigator.sendBeacon('/left'));
        (async () => {
          for (;;) {
            await fetch('/news');
            new Notification('Sam', { body: 'Hello' }).onclick = () => fetch('/went/clicked');
          }
        })();
      </script>`);
  });
  await new Promise((done) => site.listen(443, '127.0.0.1', done));
  // Only the Windows of a server knows this command. On a smaller screen nothing can be shown larger.
  powershell('Set-DisplayResolution -Width 1920 -Height 1080 -Force');
  hosts = readFileSync(HOSTS, 'utf8');
  writeFileSync(HOSTS, `${hosts}\r\n127.0.0.1 zekktris.com\r\n`);
  powershell('ipconfig /flushdns | Out-Null');
});
async function endTheSite() {
  if (!site) return;
  writeFileSync(HOSTS, hosts);
  powershell(`ipconfig /flushdns | Out-Null
    'My', 'Root' | ForEach-Object { Get-ChildItem "Cert:\\LocalMachine\\$_" } | Where-Object Subject -eq 'CN=zekktris.com' | Remove-Item`);
  site.closeAllConnections();
  site.close();
  site = null;
}
after(async () => {
  await stop();
  await endTheSite();
});

/** What the website finds the next time that it is opened. Ask for it before that happens. */
const opened = async (within = 60_000) => {
  const before = found.length;
  return until('the website is open', () => found[before], within);
};
function signedIn(is, browser) {
  assert.match(is.agent, browser);
  assert.deepEqual([is.cookie, is.kept], ['session=made-up', KEPT], 'they are signed in as before');
}
const TODAYS = /Electron/, OURS = /Edg\//;
/** Somebody writes, and they click on the notification. Ends when the page has heard it. */
async function clickOnNews() {
  const before = went.length;
  write();
  await hand('click', 'notification', '^Sam$');
  await until('the page hears it', () => went.slice(before).includes('/clicked'));
}

const OTHER = '{5b1c6b7e-3f0e-4c55-9d52-6f3c1a0b7e11}';
const link = (what, ...more) => powershell(`& '${import.meta.dirname}\\link.ps1' ${what} "$([Environment]::GetFolderPath('Programs'))\\Zekktris.lnk" ${more.map((one) => `'${one}'`).join(' ')}`);
/** For now: what becomes of a notification of today's app that nobody has clicked when the app is quit? */
async function leftOver() {
  const count = () => powershell(`[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    try { @([Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory('com.zekktris.desktop')).Count } catch { "no answer: $($_.Exception.Message)" }; exit 0`);
  const says = [`before ${count()}`];
  write();
  await hand('find', 'notification', '^Sam$');
  says.push(`shown ${count()}`);
  await until('it is in the list', async () => !(await there('notification', '^Sam$')), 30_000);
  says.push(`gone from the screen ${count()}`);
  await hand('news');
  await wait(2_500);
  screen('left by the app of today while it runs');
  says.push(`in the list while it runs: ${(await there('(ction|ification) [Cc]enter', '^Sam')) ?? 'nothing'}`);
  keys('{ESC}');
  await wait(1_000);
  const ICON = '^Zekktris(?! -)';
  let window = TASKBAR;
  if (!(await there(window, ICON))) {
    if (!(await there('Overflow', ICON))) await hand('click', window, 'Hidden Icons|Chevron');
    window = 'Overflow';
  }
  await wait(500);
  await hand('click', window, ICON, 'right');
  await wait(1_500);
  keys('{UP}{ENTER}');
  await until('it has ended', () => !known().runs.length, 20_000);
  await wait(2_000);
  says.push(`after "Quit" ${count()}`);
  await hand('news');
  await wait(2_500);
  screen('left by the app of today');
  const clicked = await hand('click', '(ction|ification) [Cc]enter', '^Sam', '-Seconds', '3').then(() => 'clicked', () => 'nothing to click');
  await wait(7_000);
  screen('left by the app of today after a click');
  says.push(`${clicked}: runs ${JSON.stringify(known().runs)}, in the list ${count()}`);
  keys('{ESC}');
  console.log(`LEFT BY TODAY'S APP: ${says.join('; ')}`);
}

const step = (name, run) => test(name, { timeout: 400_000 }, async () => {
  const began = logged().length;
  try {
    await run();
  } catch (error) {
    screen(`failed ${name}`);
    console.log(`${JSON.stringify(known(), null, 1)}\n${logged().slice(began)}\nfound: ${JSON.stringify(found)}`);
    throw error;
  }
});

/** Goes through the pages of an installer as somebody does who wants nothing special. Ends at the last one. */
async function goThrough(setup, within = 150_000) {
  const pages = [];
  for (const end = Date.now() + within; ; await wait(300)) {
    assert.ok(Date.now() < end, 'the installer comes to its last page');
    const all = await hand('list', '^#32770 Zekktris').catch(() => '');
    const buttons = [...all.matchAll(/^Button "(.*?)" \(Button\) at [^\r\n]*?( greyed)?\r?$/gm)].filter(([, , grey]) => !grey).map(([, name]) => name);
    if (!buttons.length) continue;
    const page = [...all.matchAll(/^(?:Text|RadioButton|CheckBox|Edit) "([^"]{3,})"/gm)].map(([, text]) => text.trim()).join(' | ');
    if (!pages.includes(page)) {
      pages.push(page);
      screen(`${setup} ${pages.length}`);
      console.log(`${setup}, page ${pages.length}: ${page}  [${buttons.join('] [')}]`);
    }
    if (buttons.includes('Finish')) return;
    const next = ['OK', 'Next >', 'Install'].find((name) => buttons.includes(name));
    if (next) await hand('click', '^#32770 Zekktris', `^${next}$`, '-Seconds', '1').catch(() => {});
  }
}

/** Opens the menu of the icon beside the clock and gives its entries. Windows keeps a new icon behind its small arrow. */
async function menu(name) {
  const ICON = '^Zekktris(?! -)';
  let window = TASKBAR;
  if (!(await there(window, ICON))) {
    if (!(await there('Overflow', ICON))) await hand('click', window, 'Hidden Icons|Chevron');
    window = 'Overflow';
  }
  await wait(500);
  await hand('click', window, ICON, 'right');
  await wait(1_000);
  screen(name);
  const all = await hand('list', '^#32768');
  keys('{ESC}{ESC}');
  console.log(`${name}:\n${all}`);
  return [...all.matchAll(/^MenuItem "(.*)" .*?( On)?\r?$/gm)].map(([, entry, ticked]) => entry + (ticked ?? ''));
}
const light = (yes) => {
  powershell(`'AppsUseLightTheme', 'SystemUsesLightTheme' | ForEach-Object { Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize' $_ ${yes ? 1 : 0} }`);
  return wait(1_500);
};

// ── What people do ──

step('somebody has the app of today, and is signed in', async () => {
  await install(TODAY, '/S');
  only(known(), '1.0.6');
  mkdirSync(OLD_DATA, { recursive: true });
  writeFileSync(`${OLD_DATA}\\zekktris-desktop.json`, JSON.stringify({ closeToTray: true, windowBounds: { x: 40, y: 40, width: 1000, height: 600 } }));
  const first = opened();
  start();
  const is = await first;
  assert.match(is.agent, TODAYS);
  // The browser writes down after half a minute who is signed in.
  await wait(40_000);
  screen('the app of today');
  assert.deepEqual(is.size, [1000, 600, 1]);
  await beDisturbed();
  await clickOnNews();
  await leftOver().catch((why) => console.log(`LEFT failed: ${why.stack}`));
  if (!known().runs.length) {
    const next = opened();
    start();
    await next;
    await wait(3_000);
  }
  console.log(`LINK of today's app: ${link('get')}`);
  console.log(`LINK as of a newer Electron: ${link('set', OTHER)}`);
  powershell(`New-Item 'HKCU:\\Software\\Classes\\CLSID\\${OTHER}\\LocalServer32' -Force -Value '${PROGRAM}' | Out-Null`);
});

step('they open the new installer while the old app runs', async () => {
  const next = opened(240_000);
  next.catch(() => {});
  await open(NEW);
  await goThrough('the new installer');
  only(known(), '2.0.0');
  // "Run Zekktris" is ticked.
  await hand('click', '^#32770 Zekktris', '^Finish$');
  signedIn(await next, OURS);
  await wait(1_500);
  screen('the new app after the installer');
  assert.equal(known().scheme, `"${PROGRAM}" "%1"`);
  assert.match(logged(), /sign-in yes, settings yes/);
  assert.equal(JSON.parse(readFileSync(`${DATA}\\zekktris-desktop.json`, 'utf8')).windowBounds.width, 1000);
  console.log(`LINK after our installer: ${link('get')}`);
});

step('a link and a second start lead to the one that runs', async () => {
  const before = went.length;
  powershell(`Start-Process 'zekktris://invite/made-up'`);
  await until('the page has gone there', () => went.length > before, 20_000);
  assert.deepEqual(went.slice(before), ['/invite/made-up']);
  start();
  await wait(3_000);
  assert.equal(known().runs.length, 1, 'still one');
});

const inFront = async () => (await hand('front')) === powershell('(Get-Process Zekktris).Id');

step('it was closed, somebody writes, and a click on the notification leads back', async () => {
  // Its button to close. Only the icon beside the clock is left then.
  await hand('press', 40 + 1000 - 23, 40 + 16);
  await until('it is closed', async () => !(await inFront()));
  await clickOnNews();
  await until('it is back', inFront);
  await wait(1_000);
  screen('after a click on a notification');
});

step('somebody has written, the app was quit, and a click in the list of notifications starts it', async () => {
  write();
  await hand('find', 'notification', '^Sam$');
  // It goes into the list after it was on the screen for a while.
  await until('it is in the list', async () => !(await there('notification', '^Sam$')), 30_000);
  await hand('leave');
  await until('it has ended', () => !known().runs.length);
  const next = opened();
  next.catch(() => {});
  await hand('news');
  await hand('click', '(ction|ification) [Cc]enter', '^Sam');
  signedIn(await next, OURS);
  await until('it is in front', inFront);
  await wait(1_000);
  screen('started by a click on a notification');
});

step('the menu beside the clock', async () => {
  const entries = ['Open Zekktris', 'Reload', 'Change server… (zekktris.com)', 'Start on login', 'Close to tray On', 'Quit'];
  try {
    for (const is of [true, false]) {
      await light(is);
      assert.deepEqual(await menu(`the menu ${is ? 'light' : 'dark'}`), entries);
    }
    await hand('scale', 2);
    await wait(3_000);
    assert.deepEqual(await menu('the menu at 150 percent'), entries);
  } finally {
    await hand('scale', 0);
    await light(true);
  }
});

step('where everything is shown larger, the window is as large as ever, at each start', async () => {
  const sizes = [];
  const where = () => JSON.parse(readFileSync(`${DATA}\\zekktris-desktop.json`, 'utf8')).windowBounds;
  const before = where();
  // The step before this one has made everything larger and smaller while the window was open.
  assert.deepEqual(before, { x: 40, y: 40, width: 1000, height: 600 });
  try {
    await hand('scale', 2);
    for (let n = 0; n < 3; n++) {
      await stop();
      const next = opened();
      start();
      sizes.push((await next).size);
      await wait(2_000);
      if (!n) screen('the new app at 150 percent');
      // Its button to close. By then it has stored where it was.
      await hand('press', 1.5 * (before.x + before.width - 23), 1.5 * (before.y + 16));
      await wait(1_500);
      assert.deepEqual(where(), before);
    }
  } finally {
    await hand('scale', 0);
  }
  assert.deepEqual(sizes, Array(3).fill([1000, 600, 1.5]));
});

step('the same version once more, over the one that runs', async () => {
  // That is what it is called on the download page: as the program itself.
  const loaded = `${tmpdir()}\\loaded\\Zekktris.exe`;
  mkdirSync(dirname(loaded), { recursive: true });
  copyFileSync(NEW, loaded);
  for (const file of [NEW, loaded]) {
    const next = opened();
    next.catch(() => {});
    if (!known().runs.length) start();
    const before = left.length;
    await install(file, '/S');
    only(known(), '2.0.0');
    assert.deepEqual([known().runs, left.length], [[], before + 1], 'it has ended, and its page could say goodbye');
    start();
    signedIn(await next, OURS);
    await wait(1_000);
  }
});

step('the app of today takes its place again', async () => {
  const next = opened(120_000);
  next.catch(() => {});
  await open(TODAY);
  await goThrough('the installer of today');
  only(known(), '1.0.6');
  await hand('click', '^#32770 Zekktris', '^Finish$');
  signedIn(await next, TODAYS);
  await wait(1_500);
  screen('the app of today is back');
  assert.deepEqual(known().notes, [], 'nothing of the new one is in its way');
  await clickOnNews();
});

step('the updater of today brings the new one', async () => {
  // Whether it starts with the computer stays as it was.
  powershell(`Set-ItemProperty '${LOGIN}' com.zekktris.desktop '"${PROGRAM}" --hidden'`);
  await stop();
  const next = opened(120_000);
  next.catch(() => {});
  // With these words that updater starts what it has loaded.
  await install(NEW, '--updated', '/S', '--force-run');
  signedIn(await next, OURS);
  only(known(), '2.0.0');
  assert.equal(known().login, `"${PROGRAM}" --hidden`);
});

step('taken off, nothing is left but what somebody has stored', async () => {
  // It copies itself away, and that copy does the work.
  await install(`${PLACE}\\Uninstall Zekktris.exe`, '/S');
  await until('it is gone', () => !existsSync(PLACE), 60_000);
  const is = known();
  assert.deepEqual([is.entries, is.links, is.scheme, is.login, is.runs, is.notes], [[], [], '', '', [], []]);
  assert.ok(existsSync(DATA) && existsSync(OLD_DATA));
});

step("in a folder with a name like Jörg O'Neill", async () => {
  const place = `${LOCALAPPDATA}\\Jörg O'Neill\\Zekktris`;
  await install(NEW, '/S', `/D=${place}`);
  const next = opened();
  spawn(`${place}\\Zekktris.exe`, { stdio: 'ignore', detached: true }).unref();
  signedIn(await next, OURS);
  const links = [`Desktop\\Zekktris.lnk > ${place}\\Zekktris.exe`, `Programs\\Zekktris.lnk > ${place}\\Zekktris.exe`];
  assert.deepEqual([known().runs, known().links], [[`${place}\\Zekktris.exe`], links]);
  // It knows by itself where the app is.
  await install(NEW, '/S');
  assert.deepEqual([known().runs, known().links, existsSync(PLACE)], [[], links, false]);
  await install(`${place}\\Uninstall Zekktris.exe`, '/S');
  await until('it is gone', () => !existsSync(place), 60_000);
});

step('the part of Windows that shows the pages is missing, and comes along', async () => {
  const PART = 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  const version = () => powershell(`(Get-ItemProperty '${PART}' -ErrorAction SilentlyContinue).pv`);
  const before = version();
  powershell(`Start-Process -Wait "\${env:ProgramFiles(x86)}\\Microsoft\\EdgeWebView\\Application\\${before}\\Installer\\setup.exe" '--uninstall --msedgewebview --system-level --force-uninstall'; exit 0`);
  assert.equal(version(), '', `${before} is gone`);
  const next = opened(390_000);
  next.catch(() => {});
  await open(NEW);
  await wait(5_000);
  screen('the missing part comes');
  await goThrough('the installer that had to fetch something', 300_000);
  await hand('click', '^#32770 Zekktris', '^Finish$');
  signedIn(await next, OURS);
  console.log(`WebView2 was ${before} and is ${version()}`);
  await stop();
  await install(`${PLACE}\\Uninstall Zekktris.exe`, '/S');
});

step('on a computer that never had one, the real website comes up', async () => {
  await endTheSite();
  await forget(DATA);
  await forget(OLD_DATA);
  await install(NEW, '/S');
  only(known(), '2.0.0');
  start();
  // Only a look: nobody signs in, and nothing is typed.
  await wait(20_000);
  screen('the real website');
  console.log(logged());
  await stop();
  await install(`${PLACE}\\Uninstall Zekktris.exe`, '/S');
});
