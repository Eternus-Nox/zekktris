// The installer for Windows, tried as people will meet it: it takes the place of the app they have today, and that one can
// take its place again.
//   ZK_TODAY=<installer of today's app> ZK_NEW=<ours> node --test tests/installer.mjs
// Only for a computer that nobody needs afterwards, and as an administrator. It stops at once where somebody uses Zekktris.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { forget, hand, screen, until, wait } from './app.mjs';
import { html, powershell } from './made-up.mjs';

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
  @{ entries = $entries; links = $links; scheme = "$scheme"; login = "$login"; version = "$version"; runs = $runs; files = $files } | ConvertTo-Json -Compress`));

/** One app called Zekktris, and it is this one. */
function only(is, version) {
  assert.deepEqual(is.entries, [`${ENTRY} ${version}`]);
  assert.deepEqual(is.links, LINKS);
  assert.ok(is.version.startsWith(version), is.version);
  assert.equal(is.files.includes('resources'), version.startsWith('1.'), `what the other app needs: ${is.files}`);
}

const install = (file, ...given) => promisify(execFile)(file, given, { timeout: 180_000 });
const start = (...given) => spawn(PROGRAM, given, { stdio: 'ignore', detached: true }).unref();
const stop = () => until('none runs', async () => {
  powershell('Get-Process Zekktris -ErrorAction SilentlyContinue | Stop-Process -Force; exit 0');
  return !known().runs.length;
}, 30_000);

// ── A website that signs somebody in once, and hears what it finds at every later start ──

const HOSTS = `${SystemRoot}\\System32\\drivers\\etc\\hosts`;
const PROOF = `${tmpdir()}\\made-up`;
const found = [], went = [];
let site, hosts;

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
    if (path === '/api/v1/instance/info') return answer.writeHead(200, { 'content-type': 'application/json' }).end('{"software":"zekktris"}');
    if (/\./.test(path)) return answer.writeHead(404).end();
    html(answer, `<title>At home</title>
      <body style="margin:0;background:#0e1422;color:#dfe6f5;font:16px system-ui;display:grid;place-items:center;height:100vh">A made-up website
      <script>
        const kept = localStorage.getItem('kept');
        localStorage.setItem('kept', kept ?? '${KEPT}');
        fetch('/found', { method: 'POST', body: JSON.stringify({ kept, agent: navigator.userAgent }) });
        addEventListener('popstate', () => fetch('/went' + location.pathname));
      </script>`);
  });
  await new Promise((done) => site.listen(443, '127.0.0.1', done));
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

const step = (name, run) => test(name, { timeout: 300_000 }, async () => {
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
async function goThrough(setup) {
  const pages = [];
  for (const end = Date.now() + 150_000; ; await wait(300)) {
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

// ── What people do ──

step('somebody has the app of today, and is signed in', async () => {
  await install(TODAY, '/S');
  only(known(), '1.0.6');
  mkdirSync(OLD_DATA, { recursive: true });
  writeFileSync(`${OLD_DATA}\\zekktris-desktop.json`, JSON.stringify({ closeToTray: true, windowBounds: { x: 60, y: 60, width: 1000, height: 700 } }));
  const first = opened();
  start();
  assert.match((await first).agent, TODAYS);
  // The browser writes down after half a minute who is signed in.
  await wait(40_000);
  screen('the app of today');
});

step('they open the new installer while the old app runs', async () => {
  const next = opened(240_000);
  next.catch(() => {});
  spawn(NEW, { stdio: 'ignore', detached: true }).unref();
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
});

step('a link and a second start lead to the one that runs', async () => {
  powershell(`Start-Process 'zekktris://invite/made-up'`);
  await until('the page has gone there', () => went.length, 20_000);
  assert.deepEqual(went, ['/invite/made-up']);
  start();
  await wait(3_000);
  assert.equal(known().runs.length, 1, 'still one');
});

step('the same version once more, over the one that runs', async () => {
  const next = opened(120_000);
  next.catch(() => {});
  await install(NEW, '/S');
  only(known(), '2.0.0');
  start();
  signedIn(await next, OURS);
});

step('the app of today takes its place again', async () => {
  const next = opened(120_000);
  next.catch(() => {});
  spawn(TODAY, { stdio: 'ignore', detached: true }).unref();
  await goThrough('the installer of today');
  only(known(), '1.0.6');
  await hand('click', '^#32770 Zekktris', '^Finish$');
  signedIn(await next, TODAYS);
  await wait(1_500);
  screen('the app of today is back');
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
  assert.deepEqual([is.entries, is.links, is.scheme, is.login, is.runs], [[], [], '', '', []]);
  assert.ok(existsSync(DATA) && existsSync(OLD_DATA));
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
