// The installer for Windows, tried as people will meet it: it takes the place of the app they have today, and that one can
// take its place again.
//   ZK_TODAY=<installer of today's app> ZK_NEW=<ours> node --test tests/installer.mjs
// Only for a computer that nobody needs afterwards: see tests/installed.mjs.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { forget, hand, screen, until, wait } from './app.mjs';
import {
  DATA, LOGIN, NEW, OLD_DATA, OURS, PLACE, PROGRAM, TODAY, TODAYS, endTheSite, goThrough, install, known, left, linksTo, logged,
  only, open, opened, signInToday, signedIn, start, startAt, step, stop, takeOff, takeWebViewAway, webView, went, write,
} from './installed.mjs';
import { TASKBAR, beDisturbed, keys, powershell, there } from './made-up.mjs';

const { LOCALAPPDATA, ProgramFiles } = process.env;

/** Somebody writes, and they click on the notification. Ends when the page has heard it. */
async function clickOnNews() {
  const before = went.length;
  write();
  await hand('click', 'notification', '^Sam$');
  await until('the page hears it', () => went.slice(before).includes('/clicked'));
}

/** Opens the menu of the icon beside the clock and gives its entries. Windows keeps a new icon behind its small arrow. */
async function menu(name) {
  const ICON = '^Zekktris(?! -)';
  let all = '';
  // Windows moves these icons now and then. Another one may lie there by the time of the click.
  for (let time = 1; time <= 3 && !/Open Zekktris/.test(all); time++) {
    let window = TASKBAR;
    if (!(await there(window, ICON))) {
      if (!(await there('Overflow', ICON))) await hand('click', window, 'Hidden Icons|Chevron');
      window = 'Overflow';
    }
    await wait(500);
    await hand('click', window, ICON, 'right');
    await wait(1_000);
    screen(name);
    all = await hand('list', '^#32768');
    keys('{ESC}{ESC}');
  }
  console.log(`${name}:\n${all}`);
  return [...all.matchAll(/^MenuItem "(.*)" .*?( On)?\r?$/gm)].map(([, entry, ticked]) => entry + (ticked ?? ''));
}
const light = (yes) => {
  powershell(`'AppsUseLightTheme', 'SystemUsesLightTheme' | ForEach-Object { Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize' $_ ${yes ? 1 : 0} }`);
  return wait(1_500);
};

// ── What people do ──

step('somebody has the app of today, and is signed in', async () => {
  const is = await signInToday();
  screen('the app of today');
  assert.deepEqual(is.size, [1000, 600, 1]);
  await beDisturbed();
  await clickOnNews();
});

step('they open the new installer while the old app runs', async () => {
  const next = opened(240_000);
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

/** With its button. Only the icon beside the clock is left then. */
async function close() {
  await hand('press', 40 + 1000 - 23, 40 + 16);
  await until('it is closed', async () => !(await inFront()));
}

step('it was closed, somebody writes, and a click on the notification leads back', async () => {
  await close();
  await clickOnNews();
  await until('it is back', inFront);
  await wait(1_000);
  screen('after a click on a notification');
});

/** Somebody writes, and they look into the list behind the clock only after `then`. It comes in from the side. */
async function clickInTheList(then) {
  write();
  await hand('find', 'notification', '^Sam$');
  await then();
  await hand('news');
  await wait(2_000);
  await hand('click', '(ction|ification) [Cc]enter', '^Sam');
}

step('so does a click in the list of notifications', async () => {
  await close();
  const before = went.length;
  await clickInTheList(() => {});
  await until('the page hears it', () => went.slice(before).includes('/clicked'));
  await until('it is back', inFront);
});

// Windows moves a new icon to another place after a while. By now it has found its own.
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

step('a click in that list starts the app when it was quit in the meantime', async () => {
  const next = opened();
  await clickInTheList(async () => {
    await hand('leave');
    await until('it has ended', () => !known().runs.length);
  });
  signedIn(await next, OURS);
  await until('it is in front', inFront);
  await wait(1_000);
  screen('started by a click on a notification');
});

step('where everything is shown larger, the window is as large as ever, at each start', async () => {
  const sizes = [];
  const where = () => JSON.parse(readFileSync(`${DATA}\\zekktris-desktop.json`, 'utf8')).windowBounds;
  const before = where();
  // By now everything was made larger and smaller once while the window was open.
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
  // With these words that updater starts what it has loaded.
  await install(NEW, '--updated', '/S', '--force-run');
  signedIn(await next, OURS);
  only(known(), '2.0.0');
  assert.equal(known().login, `"${PROGRAM}" --hidden`);
});

step('taken off, nothing is left but what somebody has stored', async () => {
  await takeOff();
  const is = known();
  assert.deepEqual([is.entries, is.links, is.scheme, is.login, is.runs, is.notes], [[], [], '', '', [], []]);
  assert.ok(existsSync(DATA) && existsSync(OLD_DATA));
});

step("in a folder with a name like Jörg O'Neill", async () => {
  const place = `${LOCALAPPDATA}\\Jörg O'Neill\\Zekktris`;
  await install(NEW, '/S', `/D=${place}`);
  const next = opened();
  startAt(place);
  signedIn(await next, OURS);
  const links = linksTo(place);
  assert.deepEqual([known().runs, known().links], [[`${place}\\Zekktris.exe`], links]);
  // It knows by itself where the app is.
  await install(NEW, '/S');
  assert.deepEqual([known().runs, known().links, existsSync(PLACE)], [[], links, false]);
  await takeOff(place);
});

// At GitHub everybody is an administrator, and Windows doesn't ask for one.
step('an app that is there for everybody is replaced, and stays there for everybody', async () => {
  const place = `${ProgramFiles}\\Zekktris`;
  const has = (version) => only(known(place), version, place, 'HKLM');
  await install(TODAY, '/S', '/allusers');
  has('1.0.6');
  let next = opened();
  startAt(place);
  signedIn(await next, TODAYS);
  next = opened(240_000);
  await open(NEW);
  await goThrough('the new installer, for everybody');
  has('2.0.0');
  await hand('click', '^#32770 Zekktris', '^Finish$');
  signedIn(await next, OURS);
  assert.deepEqual([known().runs, known().scheme], [[`${place}\\Zekktris.exe`], `"${place}\\Zekktris.exe" "%1"`]);
  await install(TODAY, '/S');
  has('1.0.6');
  next = opened(120_000);
  await install(NEW, '--updated', '/S', '--force-run');
  has('2.0.0');
  signedIn(await next, OURS);
  await takeOff(place, '/allusers');
  const is = known();
  assert.deepEqual([is.entries, is.links, is.scheme, is.runs, existsSync(PLACE)], [[], [], '', [], false]);
});

step('a month later the folder of the app before this one is gone', async () => {
  await install(NEW, '/S');
  assert.ok(existsSync(OLD_DATA));
  // Here nobody can wait for that, so all of it happened a month ago.
  powershell(`$then = (Get-Date).AddDays(-31)
    (Get-Item '${DATA}\\EBWebView').CreationTime = $then
    Get-ChildItem '${OLD_DATA}' -File | ForEach-Object { $_.LastWriteTime = $then }`);
  const next = opened();
  start();
  signedIn(await next, OURS);
  await until('the other folder is gone', () => !existsSync(OLD_DATA));
  await stop();
});

step('the part of Windows that shows the pages is missing, and comes along', async () => {
  const before = takeWebViewAway();
  const next = opened(390_000);
  await open(NEW);
  await wait(5_000);
  screen('the missing part comes');
  await goThrough('the installer that had to fetch something', { within: 300_000 });
  await hand('click', '^#32770 Zekktris', '^Finish$');
  signedIn(await next, OURS);
  console.log(`WebView2 was ${before} and is ${webView()}`);
  await stop();
  await takeOff();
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
  await takeOff();
});
