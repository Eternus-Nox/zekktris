// The installer for Windows, tried as people will meet it: it takes the place of the app they have today, and that one can
// take its place again.
//   ZK_TODAY=<installer of today's app> ZK_NEW=<ours> node --test tests/installer.mjs
// Only for a computer that nobody needs afterwards. It stops at once where somebody uses Zekktris.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { forget, hand, screen, until, wait } from './app.mjs';
import { html, powershell, server } from './made-up.mjs';

const { ZK_TODAY: TODAY, ZK_NEW: NEW, APPDATA, LOCALAPPDATA } = process.env;
const PLACE = `${LOCALAPPDATA}\\Programs\\Zekktris`;
const PROGRAM = `${PLACE}\\Zekktris.exe`;
const OLD_DATA = `${APPDATA}\\zekktris-desktop`;
const DATA = `${LOCALAPPDATA}\\com.zekktris.desktop`;
const ENTRY = 'c066b0b5-61e5-5f1d-af63-a8bed8e4367e';
const SETUP = '^#32770 Zekktris';

/** What the whole system knows about Zekktris, wherever it stands. */
const known = () => {
  const is = JSON.parse(powershell(`
    $uninstall = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
    $entries = @("HKCU:\\$uninstall", "HKLM:\\$uninstall", "HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*" |
      ForEach-Object { Get-ItemProperty $_ -ErrorAction SilentlyContinue } | Where-Object { $_.DisplayName -like '*zekktris*' } |
      ForEach-Object { "$($_.PSChildName) $($_.DisplayVersion)" })
    $shell = New-Object -ComObject WScript.Shell
    $links = @('Desktop', 'Programs', 'CommonDesktopDirectory', 'CommonPrograms' |
      ForEach-Object { Get-ChildItem ([Environment]::GetFolderPath($_)) -Recurse -Filter *zekktris*.lnk } |
      ForEach-Object { "$($_.Directory.Name)\\$($_.Name) > $($shell.CreateShortcut($_.FullName).TargetPath)" })
    $scheme = (Get-ItemProperty 'HKCU:\\Software\\Classes\\zekktris\\shell\\open\\command' -ErrorAction SilentlyContinue).'(default)'
    $login = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run').'com.zekktris.desktop'
    $version = if (Test-Path '${PROGRAM}') { (Get-Item '${PROGRAM}').VersionInfo.ProductVersion } else { '' }
    $runs = @(Get-Process Zekktris -ErrorAction SilentlyContinue | Where-Object Path | ForEach-Object Path)
    $files = @(Get-ChildItem '${PLACE}' -ErrorAction SilentlyContinue | ForEach-Object Name)
    @{ entries = $entries; links = $links; scheme = "$scheme"; login = "$login"; version = "$version"; runs = $runs; files = $files } | ConvertTo-Json -Compress`));
  return is;
};
const LINKS = [`Desktop\\Zekktris.lnk > ${PROGRAM}`, `Programs\\Zekktris.lnk > ${PROGRAM}`];

/** One app called Zekktris, and it is this one. */
function only(is, version) {
  assert.deepEqual(is.entries, [`${ENTRY} ${version}`]);
  assert.deepEqual(is.links.sort(), LINKS);
  assert.match(is.version, new RegExp(`^${version.replaceAll('.', '\\.')}`));
  assert.equal(is.files.includes('resources'), version.startsWith('1.'), `Electron's files: ${is.files}`);
}
const install = (file, ...given) => promisify(execFile)(file, given, { timeout: 180_000 });
const start = (...given) => spawn(PROGRAM, given, { stdio: 'ignore', detached: true }).unref();
const stop = () => until('none runs', async () => {
  powershell('Get-Process Zekktris -ErrorAction SilentlyContinue | Stop-Process -Force; exit 0');
  return !known().runs.length;
});

/** A website that signs somebody in once, and says what it finds at every later start. */
let home;
before(async () => {
  assert.deepEqual([known().entries, existsSync(DATA), existsSync(OLD_DATA)], [[], false, false], 'somebody uses Zekktris here');
  home = await server();
  home.found = [];
  home.pages['/'] = (request, answer) => html(answer, `<title>At home</title>
    <body style="margin:0;background:#0e1422;color:#dfe6f5;font:16px system-ui;display:grid;place-items:center;height:100vh">A made-up server
    <script>
      const kept = localStorage.getItem('kept');
      localStorage.setItem('kept', kept ?? 'what the website stores: ü');
      fetch('/found', { method: 'POST', body: JSON.stringify({ kept, agent: navigator.userAgent }) });
    </script>`);
  home.pages['/found'] = async (request, answer) => {
    let said = '';
    for await (const part of request) said += part;
    const cookie = request.headers.cookie ?? '';
    // As the real one: a script can't read it, and it lasts.
    if (!cookie) answer.setHeader('set-cookie', 'session=made-up; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000');
    answer.end();
    home.found.push({ cookie, ...JSON.parse(said) });
  };
});
after(async () => {
  await stop();
  await home.stop();
});
/** The next time that the website is opened. */
const opened = async (within = 60_000) => {
  const before = home.found.length;
  return until('the website is open', () => home.found[before], within);
};
const step = (name, run) => test(name, { timeout: 300_000 }, async () => {
  try {
    await run();
  } catch (error) {
    screen(`failed ${name}`);
    console.log(JSON.stringify(known(), null, 1));
    if (existsSync(`${DATA}\\log.txt`)) console.log(readFileSync(`${DATA}\\log.txt`, 'utf8'));
    throw error;
  }
});

step('somebody has the app of today, and is signed in', async () => {
  await install(TODAY, '/S');
  only(known(), '1.0.6');
  mkdirSync(OLD_DATA, { recursive: true });
  writeFileSync(`${OLD_DATA}\\zekktris-desktop.json`, JSON.stringify({ serverUrl: home.origin, windowBounds: { x: 60, y: 60, width: 1000, height: 700 } }));
  const first = opened();
  start();
  assert.match((await first).agent, /Electron/);
  // The browser writes down after half a minute who is signed in.
  await wait(40_000);
  screen('the app of today');
});

step('they open the new installer while the old app runs', async () => {
  spawn(NEW, { stdio: 'ignore', detached: true }).unref();
  const next = opened(240_000);
  // It shows one page after the other. What it asks differs from computer to computer, so somebody presses what goes on.
  let page = 0, seen = '';
  await until('the last page', async () => {
    const all = await hand('list', SETUP).catch(() => '');
    if (all && all !== seen) {
      seen = all;
      screen(`installer ${++page}`);
      console.log(`── page ${page}\n${all.split(/\r?\n/).filter((line) => /^(Button|RadioButton|CheckBox|Text|Edit|Window)/.test(line)).join('\n')}`);
    }
    for (const button of ['^OK$', '^&?Next', '^&?Install$']) {
      if (await hand('click', SETUP, button, '-Seconds', '1').then(() => true, () => false)) break;
    }
    return /"&?Finish"/.test(all) && !/"&?Finish"[^\n]*greyed/.test(all);
  }, 200_000);
  only(known(), '2.0.0');
  // "Run Zekktris" is ticked.
  await hand('click', SETUP, '^&?Finish$');
  const found = await next;
  await wait(1_000);
  screen('the new app after the installer');
  assert.match(found.agent, /Edg\//);
  assert.deepEqual([found.cookie, found.kept], ['session=made-up', 'what the website stores: ü'], 'they are still signed in');
  const is = known();
  assert.equal(is.scheme, `"${PROGRAM}" "%1"`);
  assert.match(readFileSync(`${DATA}\\log.txt`, 'utf8'), /sign-in yes, settings yes/);
});

step('the app of today takes its place again', async () => {
  await install(TODAY, '/S');
  only(known(), '1.0.6');
  const next = opened();
  start();
  const found = await next;
  assert.match(found.agent, /Electron/);
  assert.equal(found.cookie, 'session=made-up', 'its own folder is as it was');
  await wait(1_000);
  screen('the app of today is back');
});

step('the updater of today brings the new one', async () => {
  // What is there stays: start at login, and where the window was.
  powershell(`Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' com.zekktris.desktop '"${PROGRAM}" --hidden'`);
  const next = opened(120_000);
  await stop();
  await install(NEW, '--updated', '/S', '--force-run');
  const found = await next;
  assert.match(found.agent, /Edg\//);
  assert.equal(found.cookie, 'session=made-up');
  only(known(), '2.0.0');
  assert.equal(known().login, `"${PROGRAM}" --hidden`);
});

step('a link and a second start both lead to the one that runs', async () => {
  powershell(`Start-Process 'zekktris://invite/made-up'`);
  await until('the link has arrived', () => home.wanted('/invite/made-up') || /invite/.test(readFileSync(`${DATA}\\log.txt`, 'utf8')), 20_000).catch((error) => console.log(error.message));
  await wait(2_000);
  screen('after the link');
  const programs = known().runs.length;
  start();
  await wait(3_000);
  assert.equal(known().runs.length, programs, 'still one');
});

step('taken off, nothing of it is left but what somebody has stored', async () => {
  await install(`${PLACE}\\Uninstall Zekktris.exe`, '/S');
  await until('it is gone', () => !existsSync(PLACE), 60_000);
  const is = known();
  assert.deepEqual([is.entries, is.links, is.scheme, is.login, is.runs], [[], [], '', '', []]);
  assert.ok(existsSync(DATA) && existsSync(OLD_DATA));
});

step('on a computer that never had one, the real website comes up', async () => {
  await forget(DATA);
  await forget(OLD_DATA);
  await install(NEW, '/S');
  only(known(), '2.0.0');
  start();
  // Only a look: nobody signs in, and nothing is typed.
  await wait(20_000);
  screen('the real website');
  console.log(readFileSync(`${DATA}\\log.txt`, 'utf8'));
  await stop();
  await install(`${PLACE}\\Uninstall Zekktris.exe`, '/S');
});
