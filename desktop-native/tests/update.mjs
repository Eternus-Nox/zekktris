// A whole update, as it happens to people: 2.0.0 runs and finds 2.0.1, which takes its place and runs. Both are the app from
// tests/build.sh, the second one only says another version. On the Mac only so far. Build it first: bash tests/build.sh
//   node --test tests/update.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { forget, logged, settings, start, startAt, stored, until, wait, written } from './app.mjs';
import { at, home, html, question, scratch } from './made-up.mjs';

const BUILT = fileURLToPath(new URL('../target/Test.app', import.meta.url));
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const key = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
const run = (command, ...given) => execFileSync(command, given, { encoding: 'utf8' });

let next;
before(() => {
  const app = join(scratch, 'next', 'Zekktris.app');
  mkdirSync(dirname(app));
  run('ditto', BUILT, app);
  run('plutil', '-replace', 'CFBundleShortVersionString', '-string', '2.0.1', join(app, 'Contents/Info.plist'));
  run('codesign', '--force', '--sign', '-', app);
  run('ditto', '-c', '-k', '--keepParent', app, `${app}.zip`);
  next = readFileSync(`${app}.zip`);
});

/** What the server has for the apps: 2.0.1, signed by us. */
function offer() {
  const mac = { file: 'Zekktris-2.0.1.zip', size: next.length, sha256: createHash('sha256').update(next).digest('hex') };
  const text = JSON.stringify({ version: '2.0.1', share: 100, mac });
  const signature = sign(null, Buffer.from(`Zekktris desktop update\n${text}`), privateKey).toString('hex');
  home.pages['/updates/desktop.json'] = (_, answer) => answer.end(JSON.stringify({ signature, text }));
  home.pages['/updates/Zekktris-2.0.1.zip'] = (_, answer) => answer.end(next);
}

const version = (place) => run('plutil', '-extract', 'CFBundleShortVersionString', 'raw', join(place, 'Contents/Info.plist')).trim();

/** `it` gets the place of an app 2.0.0, which somebody has given another name, and `start` to start that. */
function update(name, it) {
  test(name, { timeout: 120_000 }, async () => {
    const place = join(realpathSync(scratch), name.replace(/[^a-z]+/gi, '-'), 'My Zekktris.app');
    const program = join(place, 'Contents/MacOS/zekktris-desktop');
    mkdirSync(dirname(place));
    run('ditto', BUILT, place);
    // The page says whether somebody can see it, also in the new one, which no script can ask.
    const says = `const say = (is) => void fetch('/seen?' + is); zekktris.getOnScreen().then(say); zekktris.onOnScreenChange(say);`;
    home.pages = { '/': (_, answer) => html(answer, `<script>${says}</script>`) };
    home.asked.length = 0;
    offer();
    await forget();
    settings({ serverUrl: home.origin });
    const apps = [];
    const start = (...given) => {
      // From a sandbox macOS passes nothing on to a program that it is asked to start, not even how it is started.
      apps.push(startAt(program, given, { env: { ZK_UPDATES: `${home.origin}/updates/ ${key}` }, free: true }));
      return apps.at(-1);
    };
    try {
      await it({ place, start });
    } catch (error) {
      error.message += apps.map((app) => `\n${app.orders.slice(-12).join('\n')}\n${app.complaints}`).join('\n--');
      throw error;
    } finally {
      for (const app of apps) await app.end();
      // The new one has no script, so it ends by itself after some seconds.
      const runs = () => run('ps', '-axo', 'command').includes(`\n${dirname(place)}/`);
      await until('every app has ended', () => !runs(), 30_000);
    }
  });
}

// After another server was chosen, and after an update.
for (const given of ['--again', '--updated']) {
  test(`with ${given} it waits until the other one has ended`, { timeout: 60_000 }, async () => {
    home.pages = { '/': (_, answer) => html(answer, '') };
    home.asked.length = 0;
    await forget();
    settings({ serverUrl: home.origin });
    const first = start();
    await at(first, '/');
    const second = start(given);
    try {
      await wait(1_500);
      assert.deepEqual([first.ended, second.ended, home.wanted('/')], [false, false, 1]);
      await first.end();
      await at(second, '/');
      assert.equal(second.complaints, '');
    } finally {
      await first.end();
      await second.end();
    }
  });
}

/** The old one has ended. The new one runs in its place, and has deleted it. */
async function changed(app, place) {
  assert.deepEqual(await until('the old one has ended', () => app.ended, 30_000), { code: 0, signal: null });
  assert.equal(app.complaints, '');
  assert.equal(version(place), '2.0.1');
  await until('the old one is gone', () => readdirSync(dirname(place)).length === 1);
}

update('somebody asks for it in the menu and agrees', async ({ place, start }) => {
  const app = start();
  await at(app, '/');
  assert.equal(await app.choose('Check for updates…'), true);
  assert.deepEqual(await question(app), [['Restart Zekktris now?', 'Version 2.0.1 is ready.'], ['Cancel', 'OK']]);
  assert.ok((await app.do('tray')).includes('Restart for version 2.0.1…'));
  await until('its window is there', () => home.wanted('/seen?true') > 0);
  const seen = home.wanted('/seen?true');
  await app.press('OK');
  await changed(app, place);
  await until('the new one shows its window', () => home.wanted('/seen?true') > seen);
});

update('closed, and with nobody there, it restarts by itself and stays closed', async ({ place, start }) => {
  const app = start();
  await at(app, '/');
  await app.choose('Check for updates…');
  await question(app);
  await app.press('Cancel');
  await app.do('close');
  const loaded = home.wanted('/');
  const seen = home.wanted('/seen?true');
  await app.computer('locked');
  await changed(app, place);
  await until('the new one opens its page', () => home.wanted('/') > loaded);
  await wait(2_000);
  assert.equal(home.wanted('/seen?true'), seen);
});

update('whoever says "Cancel" gets it at the next start, and a link leads on', async ({ place, start }) => {
  const first = start();
  await at(first, '/');
  await first.choose('Check for updates…');
  await question(first);
  await first.press('Cancel');
  await first.end();
  assert.equal(version(place), '2.0.0');

  const second = start('zekktris://invite/aB3');
  await changed(second, place);
  assert.ok(!second.saw(/^MakeWindow/), 'it never had a window');
  await until('the new one goes where the link leads', () => home.wanted('/invite/aB3') === 1);
});

update('a link that comes in the middle of it leads on in the new one', async ({ place, start }) => {
  const app = start();
  await at(app, '/');
  await app.choose('Check for updates…');
  await question(app);
  await app.press('OK');
  await until('it is at it', () => app.saw(/^Take\(/));
  await app.link('zekktris://invite/aB3');
  await changed(app, place);
  await until('the new one goes where the link leads', () => home.wanted('/invite/aB3') === 1);
});

update('moved and renamed while it runs, it is exchanged where it lies now', async ({ place, start }) => {
  const app = start();
  await at(app, '/');
  const now = join(dirname(place), 'Applications', 'Zekktris.app');
  mkdirSync(dirname(now));
  renameSync(place, now);
  await app.choose('Check for updates…');
  await question(app);
  const loaded = home.wanted('/');
  await app.press('OK');
  await changed(app, now);
  await until('the new one opens its page', () => home.wanted('/') > loaded);
});

update('a server that says nothing holds the window up for a moment only', async ({ start }) => {
  const first = start();
  await at(first, '/');
  await first.choose('Check for updates…');
  await question(first);
  await first.press('Cancel');
  await first.end();

  home.asked.length = 0;
  home.pages['/updates/desktop.json'] = () => {};
  const second = start();
  const begun = Date.now();
  await until('it asks whether the newer version still counts', () => home.wanted('/updates/desktop.json') > 0);
  await until('its window', () => second.saw(/^MakeWindow/));
  const waited = Date.now() - begun;
  assert.ok(waited > 2_500 && waited < 5_000, `${waited} ms`);
  // It waits, and has nothing to do: all it has used is what every start takes.
  const [minutes, seconds] = run('ps', '-o', 'cputime=', '-p', String(second.program.pid)).trim().split(':').map(Number);
  assert.ok(minutes * 60 + seconds < 1, `${minutes}:${seconds}`);
  await at(second, '/');
});

update('where it may not be written it stays as it is and says so', async ({ place, start }) => {
  chmodSync(dirname(place), 0o500);
  const app = start();
  await at(app, '/');
  await app.choose('Check for updates…');
  await question(app);
  await app.press('OK');
  const text = "Version 2.0.1 couldn't be installed.";
  await until('it says so', async () => (await question(app))[0][0] === text);
  assert.match(logged(), / it couldn't take over: Permission denied/);
  await app.press('OK');
  // The next time it is fetched anew. It may have been the file.
  assert.ok((await app.do('tray')).includes('Check for updates…') && !stored('update'));
  assert.equal(version(place), '2.0.0');
  assert.equal(written().update.times, 1);
  chmodSync(dirname(place), 0o700);
});
