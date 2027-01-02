// An encrypted call between the bare window and Chrome, over a real server: sound, camera and screen in both directions, and
// what somebody is asked before their screen is shared. Microphones and cameras are made up, the screen is that of desk.sh:
//   bash trial-linux/desk.sh x11 node tests/whole.mjs node --test trial-linux/call.mjs
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { SEEN, WAYLAND, key, open, run, screen, somethingThatMoves, touch, traffic, until, wait, waylandKey, window } from './desktop.mjs';
import { click, encryptedChat, inside, loudness, press, seen, signIn } from './people.mjs';

const { ZK_SERVER: SERVER, ZK_APP: IN_APP, ZK_CHROME: IN_CHROME, ZK_TRACKS, ZK_CHOICE } = process.env;
const password = readFileSync(process.env.ZK_PASSWORD, 'utf8').trim();
const { chrome } = await import(process.env.ZK_CHROME_MODULE);
const HIDDEN = 60_000;
const name = (what) => `${WAYLAND ? 'wayland' : 'x11'}-${what}`;
const given = ['--use-fake-device-for-media-stream'];

const folder = mkdtempSync(join(tmpdir(), 'zk-trial-'));
let app, browser, other, chat, moves;
const start = async () => {
  app = await open(SERVER, folder, { given });
  assert.ok(!app.ended, `it ended at once: ${JSON.stringify(app.ended)}`);
  await until('the website', () => app.eval(`document.readyState === 'complete'`));
  await wait(3_000);
};

before(async () => {
  chat = await encryptedChat(SERVER, IN_APP, password);
  moves = await somethingThatMoves();
  browser = await chrome([...given, '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--window-size=1200,800']);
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
  screen(name(`list-for-${what}`));
  await choose();
  await click(other, '/^view .*stream/i');
  const film = await seen(other, like);
  t.diagnostic(`${what}: ${JSON.stringify(film)}`);
  t.diagnostic(JSON.stringify((await traffic(app)).filter((it) => it.size)));
  t.diagnostic(await app.eval(`JSON.stringify([...document.querySelectorAll('video')].map((v) => v.srcObject?.getVideoTracks()[0]).filter((track) => track?.getSettings().displaySurface).map((track) => [track.label, track.getSettings()]))`));
  await other.picture(join(SEEN, `${name(`screen-of-the-window-${what}`)}.png`));
  await over(app, other, '/^stop sharing/i');
}
const square = ({ width, height }) => Math.abs(width / height - 1) < 0.15;
const wide = ({ width, height }) => Math.abs(width / height - 16 / 9) < 0.1;

test('whoever says no to the list shares nothing', { timeout: 60_000, skip: WAYLAND }, async () => {
  await click(app, '/^share screen/i');
  await wait(2_500);
  key('Escape');
  await wait(1_500);
  assert.equal(await press(other, '/^view .*stream/i'), false);
  assert.ok((await loudness(other)) > 0.01, 'the call goes on');
});

test('one window is chosen from the list, and only that one is shared', { timeout: 90_000, skip: WAYLAND }, (t) =>
  share(t, 'a-window', async () => {
    await touch(/^Window$/);
    await touch(/^Something that moves$/);
    screen(name('list-with-a-window-chosen'));
    await touch(/^Share$/);
  }, square));

test('the whole screen is chosen from the list, and shared', { timeout: 90_000, skip: WAYLAND }, (t) =>
  share(t, 'the-screen', async () => {
    await touch(/^Entire Screen$/i);
    await wait(1_000);
    screen(name('list-with-the-screen'));
    await touch(/^(Entire screen|Screen 1)$/i);
    await touch(/^Share$/);
  }, wide));

test('what Chromium shows on a Wayland desktop', { timeout: 60_000, skip: !WAYLAND }, async (t) => {
  writeFileSync(ZK_CHOICE, 'HEADLESS-2\n');
  await click(app, '/^share screen/i');
  for (const step of ['first', 'second', 'third']) {
    await wait(3_000);
    screen(name(`list-${step}`));
    t.diagnostic(`${step}: the desktop was asked ${existsSync(`${ZK_CHOICE}.asked`) ? readFileSync(`${ZK_CHOICE}.asked`, 'utf8').length / 6 : 0} times`);
    waylandKey('-M', 'ctrl', '-k', 'Tab', '-m', 'ctrl');
  }
  waylandKey('-k', 'Escape');
  rmSync(`${ZK_CHOICE}.asked`, { force: true });
});

/** Instead of showing a list, Chromium takes what the page names. So the list could be one of ours, or the desktop's. */
async function byName(id) {
  writeFileSync(join(folder, 'named-screen'), '');
  await app.eval(`void (navigator.mediaDevices.getDisplayMedia = () =>
    navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: '${id}' } } }))`);
}

test('one window is named by the page, and only that one is shared', { timeout: 90_000, skip: WAYLAND }, async (t) => {
  await byName(`window:${window(moves.pid)}:0`);
  await share(t, 'a-window-by-its-name', () => {}, square);
});

test('the desktop shows its own list, and what was chosen there is shared', { timeout: 90_000, skip: !WAYLAND }, async (t) => {
  writeFileSync(ZK_CHOICE, 'HEADLESS-2\n');
  await byName('screen:0:0');
  await share(t, 'a-screen-by-the-desktops-list', () => {}, square);
  assert.equal(readFileSync(`${ZK_CHOICE}.asked`, 'utf8'), 'asked\n', 'the desktop asked once');
});

test('the call goes on while the window is hidden', { timeout: 90_000 + HIDDEN }, async (t) => {
  await click(app, '/^turn on camera/i');
  await click(other, '/^view .*webcam/i');
  await seen(other);
  await app.eval(`void (window.ticks = 0, setInterval(() => window.ticks++, 100))`);
  if (WAYLAND) run('swaymsg', `[pid=${app.pid}] move scratchpad`);
  else run('xdotool', 'windowminimize', window(app.pid));
  await wait(1_000);
  screen(name('hidden'));
  const before = await app.eval('window.ticks');
  // Nobody asks the window anything in the meantime: that alone could keep it going.
  for (const end = Date.now() + HIDDEN; Date.now() < end; await wait(10_000)) {
    const [loud, film] = [await loudness(other), await seen(other)];
    assert.ok(loud > 0.01);
    t.diagnostic(`sound ${loud.toFixed(2)}, pictures in 1.5 s: ${film.pictures}`);
  }
  t.diagnostic(`a clock of ten a second made ${(await app.eval('window.ticks')) - before} ticks in about ${HIDDEN / 1000} s`);
  assert.ok((await loudness(app)) > 0.01);
});

test('the server passes on nothing it could read', () => {
  const tracks = execSync(ZK_TRACKS).toString().trim().split('\n');
  assert.ok(tracks.length >= 3, tracks.join('\n'));
  for (const track of tracks) assert.match(track, /GCM/, track);
});
