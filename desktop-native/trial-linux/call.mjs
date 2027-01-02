// An encrypted call between the bare window and Chrome, over a real server: sound, camera and screen in both directions, and
// what somebody is asked before their screen is shared. Microphones and cameras are made up, the screen is that of desk.sh:
//   bash trial-linux/desk.sh x11 node tests/whole.mjs node --test trial-linux/call.mjs
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { HANDS, SEEN, WAYLAND, find, open, run, screen, somethingThatMoves, touch, traffic, until, wait, window } from './desktop.mjs';
import { click, encryptedChat, inside, loudness, press, seen, signIn } from './people.mjs';

const { ZK_SERVER: SERVER, ZK_APP: IN_APP, ZK_CHROME: IN_CHROME, ZK_TRACKS, ZK_DESK } = process.env;
const password = readFileSync(process.env.ZK_PASSWORD, 'utf8').trim();
const { chrome } = await import(process.env.ZK_CHROME_MODULE);
const HIDDEN = 60_000;
const name = (what) => `${ZK_DESK}-${what}`;

const folder = mkdtempSync(join(tmpdir(), 'zk-trial-'));
/** A made-up camera and a made-up microphone. Somebody counts into that, without an end, each time another person: two
 *  microphones with the same sound would be an echo to each other, and the page takes echoes away. */
const devices = (who) => {
  const file = join(folder, `${who}.wav`);
  run('ffmpeg', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `flite=text='one two three four five six seven eight nine ten':voice=${who}`, '-ar', 48000, '-ac', 1, file);
  return ['--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${file}`];
};

let app, browser, other, chat, moves;
const start = async () => {
  app = await open(SERVER, folder, { given: devices('slt') });
  assert.ok(!app.ended, `it ended at once: ${JSON.stringify(app.ended)}`);
  await until('the website', () => app.eval(`document.readyState === 'complete'`));
  await wait(3_000);
};

before(async () => {
  chat = await encryptedChat(SERVER, IN_APP, password);
  moves = await somethingThatMoves();
  browser = await chrome([...devices('rms'), '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--window-size=1200,800']);
  other = await browser.tab(`${SERVER}/login`, { context: await browser.context(), newWindow: true });
});
after(async () => {
  await app?.kill?.();
  await browser?.close();
  moves?.kill();
  rmSync(folder, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
});
afterEach((t) => void screen(name(`after ${t.name}`.replace(/[^a-z0-9]+/gi, '-').slice(0, 60))));

test('whoever signed in stays signed in, after the end of the window and after the end of its power', { timeout: 120_000 }, async (t) => {
  await start();
  await signIn(app, IN_APP, password);
  await wait(3_000);
  t.diagnostic(`closed with its button: ${JSON.stringify(await app.close())}`);
  await start();
  assert.ok(await inside(app), 'after it was closed');
  await wait(35_000);
  await app.kill();
  await start();
  assert.ok(await inside(app), 'after it was killed');
});

test('both open their encrypted chat', { timeout: 120_000 }, async () => {
  await signIn(other, IN_CHROME, password);
  await app.listen();
  for (const page of [app, other]) await chat.openIn(page);
  await wait(1_000);
});

test('the call is taken, and both hear each other', { timeout: 90_000 }, async (t) => {
  await click(other, '/^start (a )?call/i');
  await click(app, '/^accept/i');
  for (const [who, page] of [['Chrome', other], ['the window', app]]) {
    t.diagnostic(`${who} hears ${(await until(`a sound in ${who}`, async () => { const loud = await loudness(page); return loud > 0.01 && loud; }, 30_000)).toFixed(2)}`);
  }
  t.diagnostic(JSON.stringify(await traffic(app)));
});

/** Nobody shows or watches anything any more. */
async function over(from, to, words) {
  await click(to, '/^stop viewing$/i');
  await click(from, words);
  await wait(1_000);
}

for (const [who, from, to] of [['the window', () => app, () => other], ['Chrome', () => other, () => app]]) {
  test(`the camera of ${who} is seen by the other one`, { timeout: 60_000 }, async (t) => {
    await click(from(), '/^turn on camera/i');
    await click(to(), '/^view .*webcam/i');
    t.diagnostic(JSON.stringify(await seen(to())));
    t.diagnostic(JSON.stringify((await traffic(app)).filter((it) => it.size)));
    await to().picture(join(SEEN, `${name(`camera-of-${who.replace(' ', '-')}`)}.png`));
    await over(from(), to(), '/^turn off camera/i');
  });
}

test('the screen of Chrome is seen in the window', { timeout: 60_000 }, async (t) => {
  await click(other, '/^share screen/i');
  await click(app, '/^view .*stream/i');
  t.diagnostic(JSON.stringify(await seen(app)));
  t.diagnostic(JSON.stringify((await traffic(app)).filter((it) => it.size)));
  await app.picture(join(SEEN, `${name('screen-of-Chrome')}.png`));
  await over(other, app, '/^stop sharing/i');
});

/** Somebody in the window wants to share, and does `choose` when they are asked. Says what Chrome gets to see. */
async function share(t, what, choose, like) {
  await click(app, '/^share screen/i');
  await wait(2_500);
  try {
    await choose();
  } catch (why) {
    // The desktop's list may still be open, and Chromium's behind it. The next test wants neither.
    for (let n = 0; n < 2; n++, await wait(1_000)) HANDS.press('Escape');
    throw why;
  }
  await click(other, '/^view .*stream/i');
  const film = await seen(other, like);
  t.diagnostic(`Chrome sees ${JSON.stringify(film)}`);
  t.diagnostic(JSON.stringify((await traffic(app)).filter((it) => it.size)));
  t.diagnostic(await app.eval(`JSON.stringify([...document.querySelectorAll('video')].map((v) => v.srcObject?.getVideoTracks()[0]).filter((track) => track?.getSettings().displaySurface).map((track) => [track.label, track.getSettings()]))`));
  await other.picture(join(SEEN, `${name(`shared-${what}`)}.png`));
  await over(app, other, '/^stop sharing/i');
}
const square = ({ width, height }) => Math.abs(width / height - 1) < 0.15;
const wide = ({ width, height }) => Math.abs(width / height - 16 / 9) < 0.1;

/** What the desktop itself asks on Wayland, where a program can't look at the screen without it. The older kind asks nothing. */
async function askedByTheDesktop(what, choice) {
  if (!WAYLAND) return;
  await touch(choice);
  await wait(1_000);
  screen(name(`asked-for-${what}`));
  // Its button "Share" stands as far from the title on the right as "Cancel" does on the left.
  const [[cancel], [title]] = [find(/^Cancel$/), find(/^Share Screen$/)];
  HANDS.touch(2 * title.x - cancel.x, title.y);
  await wait(2_000);
}

/** Chooses in Chromium's own list: what stands there, or on Wayland what the desktop's list has, which then comes up first. */
async function fromTheList(what, kind, choice) {
  screen(name(`list-for-${what}`));
  await touch(kind, 0);
  await wait(1_500);
  await askedByTheDesktop(what, choice);
  // A window's name stands above the window, too, and that is further down.
  if (!WAYLAND) await touch(choice, 0);
  await wait(1_000);
  screen(name(`list-for-${what}-chosen`));
  HANDS.press('Return'); // the blue button "Share"
}

test('whoever says no to the list shares nothing', { timeout: 60_000 }, async () => {
  await click(app, '/^share screen/i');
  await wait(2_500);
  HANDS.press('Escape');
  await wait(1_500);
  assert.equal(await press(other, '/^view .*stream/i'), false);
  assert.ok((await loudness(other)) > 0.01, 'the call goes on');
});

test('one window is chosen from the list, and only that one is shared', { timeout: 150_000 }, (t) =>
  share(t, 'a-window', () => fromTheList('a-window', /^Window$/, /Something that/), square));

test('a whole screen is chosen from the list, and shared', { timeout: 150_000 }, (t) =>
  share(t, 'a-screen', () => fromTheList('a-screen', /^Entire Screen$/i, WAYLAND ? /MetaVendor/ : /Entire screen$/), wide));

/** Instead of showing a list, Chromium takes what the page names. So the list could be one of ours, or the desktop's. */
async function byName(id) {
  writeFileSync(join(folder, 'named-screen'), '');
  await app.eval(`void (navigator.mediaDevices.getDisplayMedia = () =>
    navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: '${id}' } } }))`);
}

test('one window is named by the page or by the desktop, and only that one is shared', { timeout: 120_000 }, async (t) => {
  // On Wayland a program knows no windows: it can only say that it wants one.
  await byName(WAYLAND ? 'window:0:0' : `window:${window(moves.pid)}:0`);
  await share(t, 'a-window-by-name', () => askedByTheDesktop('a-window-by-name', /Something that/), square);
});

test('the call goes on while the window is hidden', { timeout: 90_000 + HIDDEN }, async (t) => {
  await click(app, '/^turn on camera/i');
  await click(other, '/^view .*webcam/i');
  const film = await seen(other);
  t.diagnostic(`shown: sound ${(await loudness(other)).toFixed(2)}, pictures in 1.5 s: ${film.pictures}`);
  await app.eval(`void (window.ticks = 0, setInterval(() => window.ticks++, 100))`);
  HANDS.hide(app.pid);
  await wait(1_000);
  screen(name('hidden'));
  const before = await app.eval('window.ticks');
  // Nobody asks the window anything in the meantime: that alone could keep it going.
  for (const end = Date.now() + HIDDEN; Date.now() < end; await wait(10_000)) {
    const [loud, film] = [await loudness(other), await seen(other)];
    assert.ok(loud > 0.01);
    t.diagnostic(`hidden: sound ${loud.toFixed(2)}, pictures in 1.5 s: ${film.pictures}`);
  }
  t.diagnostic(`a clock of ten a second made ${(await app.eval('window.ticks')) - before} ticks in about ${HIDDEN / 1000} s`);
  assert.ok((await loudness(app)) > 0.01);
});

test('the server passes on nothing it could read', () => {
  const tracks = execSync(ZK_TRACKS).toString().trim().split('\n');
  assert.ok(tracks.length >= 3, tracks.join('\n'));
  for (const track of tracks) assert.match(track, /GCM/, track);
});
