// The installer for Windows, when something goes wrong in the middle of it. What was there before still opens, and the next
// installation puts everything in order.
//   ZK_TODAY=<installer of today's app> ZK_NEW=<ours> node --test tests/interrupted.mjs
// Only for a computer that nobody needs afterwards: see tests/installed.mjs.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { screen, until, wait } from './app.mjs';
import {
  NEW, OURS, PLACE, PROGRAM, TODAY, TODAYS, begin, goThrough, install, known, only, open, opened, playing, signInToday, signedIn,
  startAt, step, stop, takeOff, takeWebViewAway,
} from './installed.mjs';
import { keys, powershell, there } from './made-up.mjs';

/** How a version that runs lets a newer one take its place. */
const UPDATE = ['--updated', '/S'];
/** What may be there when a newer one comes. */
const BEFORE = [['the app of today', TODAY, '1.0.6'], ['the version before', NEW, '2.0.0']];

/** Somebody opens what is there now. They are still signed in, whichever it is. */
async function opens(place = PLACE) {
  const { version } = known(place);
  if (!version) return 'nothing is there';
  const next = opened(40_000);
  startAt(place);
  const is = await next.catch(() => null);
  if (is) signedIn(is, version.startsWith('1.') ? TODAYS : OURS);
  else screen(`${version} does not open`);
  await stop();
  return `${version} ${is ? 'opens' : "doesn't open"}`;
}
/** Says it when all of them are known. */
const allOpen = (seen) => assert.ok(seen.every((is) => is.endsWith(' opens')), `\n${seen.join('\n')}`);

/** As when the computer goes off after this many thousandths of a second. */
async function cutOff(after) {
  const runs = begin(NEW, UPDATE);
  await wait(after);
  try {
    // With the programs that work for it.
    execFileSync('taskkill', ['/T', '/F', '/PID', `${runs.pid}`], { stdio: 'ignore' });
  } catch {
    // It was faster.
  }
  await runs.ended;
}

step('somebody has the app of today, and is signed in', async () => {
  await signInToday();
  console.log(`its files: ${known().files.join(', ')}`);
});

step('they open the new installer, and click on Cancel at the last moment', async () => {
  await open(NEW);
  await goThrough('the new installer, cancelled', { ends: 'OK' });
  keys('{ESC}');
  await until('the installer has ended', async () => !(await there('^#32770 Zekktris', '.')));
  only(known(), '1.0.6');
  assert.ok(known().runs.length, 'it still runs');
  await stop();
});

for (const [name, file, version] of BEFORE) {
  step(`the installer is cut off over ${name}, at one moment after the other`, async () => {
    await install(file, '/S');
    const began = Date.now();
    await install(NEW, ...UPDATE);
    const takes = Date.now() - began, moments = 8, seen = [];
    for (let n = 1; n <= moments; n++) {
      await install(file, '/S');
      only(known(), version);
      const after = Math.round((takes * n) / (moments + 1));
      await cutOff(after);
      seen.push(`after ${after} of ${takes} ms: ${await opens()}`);
      console.log(seen.at(-1));
      await install(NEW, '/S');
      only(known(), '2.0.0');
    }
    allOpen(seen);
  });
}

step('another program holds the file, and the app that was there goes on', async () => {
  await install(TODAY, '/S');
  const holds = spawn('powershell', ['-NoProfile', '-Command', `$is = [IO.File]::Open('${PROGRAM}', 'Open', 'Read', 'Read'); 'held'; Start-Sleep 300`]);
  try {
    await once(holds.stdout, 'data');
    const next = opened();
    assert.notEqual(await begin(NEW, [...UPDATE, '--force-run']).ended, 0);
    only(known(), '1.0.6');
    signedIn(await next, TODAYS);
  } finally {
    holds.kill();
  }
  await stop();
  await install(NEW, ...UPDATE);
  only(known(), '2.0.0');
  await takeOff();
});

step('there is hardly any room', async () => {
  // A small disk for the app and for what an installer needs in the meantime.
  const disk = `${tmpdir()}\\small.vhdx`, place = 'Z:\\Zekktris', TEMP = 'Z:\\temp';
  const diskpart = (...lines) => {
    writeFileSync(`${tmpdir()}\\disk.txt`, [`select vdisk file="${disk}"`, ...lines].join('\r\n'));
    powershell(`diskpart /s '${tmpdir()}\\disk.txt'`);
  };
  powershell(`'create vdisk file="${disk}" maximum=1200 type=expandable' | diskpart`);
  diskpart('attach vdisk', 'create partition primary', 'format fs=ntfs quick', 'assign letter=Z');
  mkdirSync(TEMP);
  const seen = [];
  try {
    for (const [name, file, version] of BEFORE) {
      for (const room of [0.2, 1, 2, 4, 6, 8, 12]) {
        if (!known(place).version.startsWith(version)) await install(file, '/S', `/D=${place}`);
        powershell(`fsutil file createnew Z:\\full ((Get-PSDrive Z).Free - ${room * 1e6})`);
        const code = await begin(NEW, UPDATE, { TEMP, TMP: TEMP }).ended;
        const is = await opens(place);
        rmSync('Z:\\full');
        seen.push(`over ${name}, room for ${room} MB: it ends with ${code}, and ${is}`);
        console.log(seen.at(-1));
      }
      await install(NEW, '/S');
      only(known(place), '2.0.0', place);
    }
    allOpen(seen);
  } finally {
    await takeOff(place).catch((error) => console.log(`${error}`));
    diskpart('detach vdisk');
  }
});

step('the part of Windows that shows the pages is missing, and nobody can fetch it', async () => {
  await install(TODAY, '/S');
  takeWebViewAway();
  // Here Microsoft's installer asks for it.
  playing('zekktris.com', 'msedge.api.cdp.microsoft.com');
  let next = opened(300_000);
  assert.equal(await begin(NEW, [...UPDATE, '--force-run']).ended, 3);
  only(known(), '1.0.6');
  signedIn(await next, TODAYS);
  await stop();
  playing('zekktris.com');
  next = opened(300_000);
  await install(NEW, ...UPDATE, '--force-run');
  only(known(), '2.0.0');
  signedIn(await next, OURS);
});
