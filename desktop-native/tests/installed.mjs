// What the tests of the installer have in common: what this computer knows about Zekktris, and a made-up zekktris.com that
// nobody else finds.
//   ZK_TODAY  the installer of the app that people have today      ZK_NEW  ours
// Only for a computer that nobody needs afterwards, and as an administrator. They stop at once where somebody uses Zekktris.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';
import { hand, screen, until, wait } from './app.mjs';
import { html, powershell } from './made-up.mjs';

export const { ZK_TODAY: TODAY, ZK_NEW: NEW } = process.env;
const { APPDATA, LOCALAPPDATA, SystemRoot } = process.env;
export const PLACE = `${LOCALAPPDATA}\\Programs\\Zekktris`;
export const PROGRAM = `${PLACE}\\Zekktris.exe`;
export const OLD_DATA = `${APPDATA}\\zekktris-desktop`;
export const DATA = `${LOCALAPPDATA}\\com.zekktris.desktop`;
const ENTRY = 'c066b0b5-61e5-5f1d-af63-a8bed8e4367e';
export const LOGIN = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const KEPT = 'what the website stores: ü';
export const logged = () => (existsSync(`${DATA}\\log.txt`) ? readFileSync(`${DATA}\\log.txt`, 'utf8') : '');

/** What the whole system knows about Zekktris, wherever it stands. `place`: where its files are looked for. */
export const known = (place = PLACE) => JSON.parse(powershell(`
  $uninstall = 'Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
  $entries = @("HKCU:\\Software\\$uninstall", "HKLM:\\Software\\$uninstall", "HKLM:\\Software\\WOW6432Node\\$uninstall" |
    ForEach-Object { Get-ItemProperty $_ -ErrorAction SilentlyContinue } | Where-Object { $_.DisplayName -like '*zekktris*' } |
    ForEach-Object { "$($_.PSDrive) $($_.PSChildName) $($_.DisplayVersion)" })
  $shell = New-Object -ComObject WScript.Shell
  $links = @('Desktop', 'Programs', 'CommonDesktopDirectory', 'CommonPrograms' |
    ForEach-Object { Get-ChildItem ([Environment]::GetFolderPath($_)) -Recurse -Filter *zekktris*.lnk } |
    ForEach-Object { "$($_.Directory.Name)\\$($_.Name) > $($shell.CreateShortcut($_.FullName).TargetPath)" } | Sort-Object)
  $scheme = (Get-ItemProperty 'Registry::HKEY_CLASSES_ROOT\\zekktris\\shell\\open\\command' -ErrorAction SilentlyContinue).'(default)'
  $login = (Get-ItemProperty '${LOGIN}').'com.zekktris.desktop'
  $version = if (Test-Path '${place}\\Zekktris.exe') { (Get-Item '${place}\\Zekktris.exe').VersionInfo.ProductVersion } else { '' }
  $runs = @(Get-Process Zekktris -ErrorAction SilentlyContinue | Where-Object Path | ForEach-Object Path)
  $files = @(Get-ChildItem '${place}' -ErrorAction SilentlyContinue | ForEach-Object Name)
  $notes = @('AppUserModelId\\com.zekktris.desktop', 'CLSID\\{3369E107-DF65-5012-8B34-87CBA3254D9A}' | Where-Object { Test-Path "HKCU:\\Software\\Classes\\$_" })
  @{ entries = $entries; links = $links; scheme = "$scheme"; login = "$login"; version = "$version"; runs = $runs; files = $files; notes = $notes } | ConvertTo-Json -Compress`));

export const linksTo = (place) => ['Desktop', 'Programs'].map((folder) => `${folder}\\Zekktris.lnk > ${place}\\Zekktris.exe`);
/** One app called Zekktris, and it is this one. `whose`: HKCU, it is there for one person, or HKLM, for everybody. */
export function only(is, version, place = PLACE, whose = 'HKCU') {
  assert.deepEqual(is.entries, [`${whose} ${ENTRY} ${version}`]);
  assert.deepEqual(is.links, linksTo(place));
  assert.ok(is.version.startsWith(version), is.version);
  if (version.startsWith('1.')) assert.ok(is.files.includes('resources'), `what this app needs: ${is.files}`);
  else assert.deepEqual(is.files, ['Uninstall Zekktris.exe', 'Zekktris.exe'], 'nothing of the other one is left');
}

/** Starts an installer, and `ended` gives its number, or "never" when it was still there after this time. Word for word as it
 *  is given: it takes the name of a folder only without quotes around it. */
export function begin(file, given, { env = {}, within = 300_000 } = {}) {
  const runs = spawn(file, given, { stdio: 'ignore', argv0: `"${file}"`, windowsVerbatimArguments: true, env: { ...process.env, ...env } });
  let never;
  const late = setTimeout(() => {
    never = 'never';
    screen(`it does not end ${given}`);
    cut(runs);
  }, within);
  runs.ended = new Promise((done, failed) => runs.on('error', failed).on('exit', (code) => (clearTimeout(late), done(never ?? code))));
  return runs;
}
/** At once, with the programs that work for it. */
export function cut(runs) {
  try {
    execFileSync('taskkill', ['/T', '/F', '/PID', `${runs.pid}`], { stdio: 'ignore' });
  } catch {
    // It was faster.
  }
}
export const install = async (file, ...given) => assert.equal(await begin(file, given).ended, 0, `${file} ${given}`);
/** Somebody opens it from a folder, so it comes to the front. What a test starts would stay behind the other windows. */
export async function open(file) {
  powershell('(New-Object -ComObject Shell.Application).MinimizeAll()');
  await wait(1_000);
  spawn(file, { stdio: 'ignore', detached: true }).unref();
}
/** There may be none: then the website hears nothing. */
export const startAt = (place, ...given) =>
  spawn(`${place}\\Zekktris.exe`, given, { stdio: 'ignore', detached: true }).on('error', (error) => console.log(`${error}`)).unref();
export const start = (...given) => startAt(PLACE, ...given);
export const stop = () => until('none runs', async () => {
  powershell('Get-Process Zekktris -ErrorAction SilentlyContinue | Stop-Process -Force; exit 0');
  return !known().runs.length;
}, 30_000);
/** As Windows does it from its list of installed apps. The uninstaller copies itself away, and that copy does the work. */
export async function takeOff(place = PLACE, ...given) {
  await install(`${place}\\Uninstall Zekktris.exe`, ...given, '/S');
  await until('nothing is left of it', () => {
    if (existsSync(place)) return false;
    const { entries, links } = known();
    return !entries.length && !links.length;
  }, 60_000);
}

// The part of Windows that shows our pages.
const WEB_VIEW = 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
export const webView = () => powershell(`(Get-ItemProperty '${WEB_VIEW}' -ErrorAction SilentlyContinue).pv`);
/** Gives the version that was there. */
export function takeWebViewAway() {
  const before = webView();
  powershell(`Start-Process -Wait "\${env:ProgramFiles(x86)}\\Microsoft\\EdgeWebView\\Application\\${before}\\Installer\\setup.exe" '--uninstall --msedgewebview --system-level --force-uninstall'; exit 0`);
  assert.equal(webView(), '', `${before} is gone`);
  return before;
}

// ── A website that signs somebody in once, and hears what it finds at every later start ──

const HOSTS = `${SystemRoot}\\System32\\drivers\\etc\\hosts`;
const PROOF = `${tmpdir()}\\made-up`;
/** Who has opened it, where it has gone without loading anew, and who has said goodbye. */
export const found = [], went = [], left = [];
let site, hosts;
/** Somebody writes. */
export let write;

/** This computer, and no other one, finds these names here. */
export function playing(...names) {
  hosts ??= readFileSync(HOSTS, 'utf8');
  writeFileSync(HOSTS, `${hosts}${names.map((name) => `\r\n127.0.0.1 ${name}`).join('')}\r\n`);
  powershell('ipconfig /flushdns | Out-Null');
}

/** The app of today knows one address only. */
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
  playing('zekktris.com');
});
export async function endTheSite() {
  if (!site) return;
  playing();
  powershell(`'My', 'Root' | ForEach-Object { Get-ChildItem "Cert:\\LocalMachine\\$_" } | Where-Object Subject -eq 'CN=zekktris.com' | Remove-Item`);
  site.closeAllConnections();
  site.close();
  site = null;
}
after(async () => {
  if (!hosts) return;
  await stop();
  await endTheSite();
});

/** What the website finds the next time that it is opened. Ask for it before that happens. */
export const opened = (within = 60_000) => {
  const before = found.length;
  const is = until('the website is open', () => found[before], within);
  // A test may fail before it waits for this.
  is.catch(() => {});
  return is;
};
export function signedIn(is, browser) {
  assert.match(is.agent, browser);
  assert.deepEqual([is.cookie, is.kept], ['session=made-up', KEPT], 'they are signed in as before');
}
export const TODAYS = /Electron/, OURS = /Edg\//;

/** Somebody has the app of today, and signs in. It goes on running. Gives what the website has found. */
export async function signInToday() {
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
  return is;
}

export const step = (name, run) => test(name, { timeout: 600_000 }, async () => {
  const began = logged().length;
  try {
    await run();
  } catch (error) {
    screen(`failed ${name}`);
    console.log(`${JSON.stringify(known(), null, 1)}\n${logged().slice(began)}\nfound: ${JSON.stringify(found)}`);
    throw error;
  }
});

/** Goes through the pages of an installer as somebody does who wants nothing special. Ends where this button is. */
export async function goThrough(setup, { within = 150_000, ends = 'Finish' } = {}) {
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
    if (buttons.includes(ends)) return;
    const next = ['OK', 'Next >', 'Install'].find((name) => buttons.includes(name));
    if (next) await hand('click', '^#32770 Zekktris', `^${next}$`, '-Seconds', '1').catch(() => {});
  }
}
