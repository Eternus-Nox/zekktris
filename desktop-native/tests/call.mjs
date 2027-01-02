// An encrypted call between the app and Chrome, over a real server: sound, camera and screen in both directions. All
// devices are made up, in both. Build the app first: bash tests/build.sh
//
//   ZK_SERVER=http://localhost:5550      with calls set up
//   ZK_APP=sam@example.com               somebody without a second factor, signed in in the app
//   ZK_CHROME=kim@example.com            somebody else, signed in in Chrome
//   ZK_PASSWORD=/path/of/a/file          with the password of both; their chat is encrypted with it too
//   ZK_CHROME_MODULE=/path/of/a/module   its chrome(arguments) starts a browser: { tab(address, { context }), context(), close() }
//   ZK_CODE='a command'                  prints the code, if the second one has a second factor
//   ZK_TRACKS='a command'                prints each track of the calls on the server and how it is encrypted
//   ZK_HIDDEN=150                        for how many seconds the window is closed during the call, otherwise 60
//   ZK_ONE_BY_ONE=1                      if the website offers somebody's picture only while one shows and watches none
//   ZK_SEEN=/path/of/a/folder            for pictures of what each of them sees
//
//   node --test tests/call.mjs
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { screen, settings, start, until, wait } from './app.mjs';

const { ZK_SERVER: SERVER, ZK_APP: IN_APP, ZK_CHROME: IN_CHROME, ZK_CODE, ZK_TRACKS, ZK_HIDDEN = '60', ZK_ONE_BY_ONE: ONE_BY_ONE, ZK_SEEN } = process.env;
const password = readFileSync(process.env.ZK_PASSWORD, 'utf8').trim();
const { chrome } = await import(process.env.ZK_CHROME_MODULE);

// ── What a person does, in either of the two ──

/** `eval` is Chrome's word for it, `js` the app's. */
const js = (page, script) => (page.js ?? page.eval)(script);

const write = (field, text) => `(() => {
  const field = ${field};
  if (!field) return false;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(text)});
  return field.dispatchEvent(new Event('input', { bubbles: true }));
})()`;

/** Clicks the first button that says this, if there is one. */
const press = (page, words) => js(page, `(() => {
  const says = (e) => [e.getAttribute('aria-label'), e.title, e.textContent].some((text) => text && ${words}.test(text.trim()));
  const button = [...document.querySelectorAll('button, [role=button], a')].find((e) => e.offsetParent !== null && says(e));
  button?.click();
  return !!button;
})()`);
const click = (page, what, words) => until(`a button for ${what}`, () => press(page, words));

const inside = (page) => js(page, `!/login/.test(location.pathname) && document.readyState === 'complete'`);

async function signIn(page, mail) {
  await until('the page to sign in', () => js(page, `!!document.querySelector('input[type=password]')`));
  await js(page, write(`[...document.querySelectorAll('input')].find((i) => !['password', 'checkbox'].includes(i.type))`, mail));
  await js(page, write(`document.querySelector('input[type=password]')`, password));
  await js(page, `document.querySelector('form').requestSubmit()`);
  await wait(1_500);
  for (let tries = 0; ZK_CODE && !(await inside(page)) && tries < 2; tries++) {
    // A code is good once.
    if (tries) await wait(30_500 - (Date.now() % 30_000));
    await js(page, write(`document.querySelector('input[autocomplete="one-time-code"]')`, execSync(ZK_CODE).toString().trim()));
    await click(page, 'the code', '/^verify$/i');
    await wait(1_500);
  }
  await until(`${mail} inside`, () => inside(page));
}

/** How loud it is, 0 to 1, of what the other one's microphone sends. */
const loudness = (page) => js(page, `(async () => {
  const sound = [...document.querySelectorAll('audio')].find((a) => a.srcObject?.getAudioTracks().some((t) => t.readyState === 'live' && !t.muted));
  if (!sound) return 0;
  const context = new AudioContext(), ear = context.createAnalyser(), wave = new Float32Array(2048);
  context.createMediaStreamSource(sound.srcObject).connect(ear);
  let most = 0;
  for (let n = 0; n < 20; n++) {
    await new Promise((done) => setTimeout(done, 60));
    ear.getFloatTimeDomainData(wave);
    for (const x of wave) most = Math.max(most, Math.abs(x));
  }
  await context.close();
  return most;
})()`);

/** Every film of the other one on the page: how many pictures came in a second and a half, and how many colours they have. */
const films = (page) => js(page, `Promise.all([...document.querySelectorAll('video')].map(async (video) => {
  const from = video.srcObject?.getVideoTracks()[0]?.getSettings() ?? {};
  // One's own film comes from a device or a screen, and says which.
  if (!video.videoWidth || from.groupId || from.displaySurface) return [];
  let pictures = 0, goesOn = true;
  const next = () => (pictures++, goesOn && video.requestVideoFrameCallback(next));
  video.requestVideoFrameCallback(next);
  await new Promise((done) => setTimeout(done, 1500));
  goesOn = false;
  const canvas = Object.assign(document.createElement('canvas'), { width: 32, height: 18 }), paper = canvas.getContext('2d');
  paper.drawImage(video, 0, 0, 32, 18);
  const colours = new Set();
  const { data } = paper.getImageData(0, 0, 32, 18);
  for (let n = 0; n < data.length; n += 4) colours.add([data[n] >> 5, data[n + 1] >> 5, data[n + 2] >> 5].join());
  return { size: video.videoWidth + 'x' + video.videoHeight, pictures, colours: colours.size };
})).then((all) => all.flat())`);

const picture = (page, name) => ZK_SEEN && page.picture?.(join(ZK_SEEN, `${name}-in-${page === app ? 'the-app' : 'chrome'}.png`));

/** Waits until so many films of the other one run on the page. */
const seen = (page, count) =>
  until(`${count} films of the other one`, async () => {
    const all = (await films(page)).filter((film) => film.pictures > 3 && film.colours > 2);
    return all.length >= count && all;
  }, 25_000);

// ── Both of them, and their chat ──

const api = async (method, path, body, token) => {
  const headers = { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) };
  const answer = await fetch(`${SERVER}/api/v1${path}`, { method, headers, body: body && JSON.stringify(body) });
  assert.ok(answer.ok, `${method} ${path}: ${answer.status}`);
  return answer.json().catch(() => null);
};

/** The chat of the two, and its key. It is encrypted from here on, if it wasn't before. */
async function encryptedChat() {
  const { accessToken: token } = await api('POST', '/auth/login', { email: IN_APP, password });
  const chats = await api('GET', '/users/@me/channels', undefined, token);
  const name = IN_CHROME.split('@')[0];
  const between = (chats.channels ?? chats).filter((c) => c.recipients?.length === 1 || c.type === 'dm');
  const chat = between.find((c) => c.recipients?.some((r) => r.username?.startsWith(name)));
  assert.ok(chat, 'the two have a chat already');
  const salt = chat.e2eeSalt ?? randomBytes(16).toString('base64');
  const key = pbkdf2Sync(password, Buffer.from(salt, 'base64'), 250_000, 32, 'sha256');
  const proof = (of) => createHash('sha256').update(Buffer.concat([key, Buffer.from(of)])).digest('base64');
  if (!chat.e2eeSalt) {
    await api('PUT', `/users/@me/channels/${chat.id}/e2ee-enable`, { salt, verifier: proof('zkE2EE/verify-v2'), purgeProof: proof('zkE2EE/purge-v1') }, token);
  }
  return { id: chat.id, key: key.toString('base64'), token };
}

/** Who is in the call, as the server sees it. */
const inIt = async () => (await api('GET', `/channels/${chat.id}/voice/states`, undefined, chat.token)).voiceStates;

/** Out of the call, both of them. An earlier one may not be over yet, if its test was broken off. */
async function hangUp() {
  for (const page of [app, other]) await press(page, '/^(leave call|hang up)/i');
  await until('the end of the call', async () => (await inIt()).length === 0);
}

const scratch = mkdtempSync(join(tmpdir(), 'zk-call-'));
let app, browser, other, chat;
before(async () => {
  chat = await encryptedChat();
  settings({ serverUrl: SERVER });
  app = start();
  browser = await chrome(['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--window-size=1200,800']);
  other = await browser.tab(`${SERVER}/login`, { context: await browser.context(), newWindow: true });
});
after(async () => {
  await hangUp().catch(() => {});
  await app?.end();
  await browser?.close();
  rmSync(scratch, { recursive: true });
});

afterEach((t) => screen(`call ${t.name}`));

test('whoever signed in once stays signed in after a new start', { timeout: 90_000 }, async () => {
  await until('the website', () => js(app, `document.readyState === 'complete'`));
  await wait(2_000);
  if (!(await inside(app))) await signIn(app, IN_APP);
  await wait(1_000);
  await app.end();
  app = start();
  await until('the website', () => js(app, `document.readyState === 'complete'`));
  await wait(3_000);
  assert.ok(await inside(app));
});

test('both open their encrypted chat', { timeout: 120_000 }, async () => {
  await signIn(other, IN_CHROME);
  for (const page of [app, other]) {
    await js(page, `localStorage.setItem('zekktris.e2ee.shared.${chat.id}.v2', ${JSON.stringify(chat.key)})`);
    await js(page, `void (location.href = '/channels/@me/${chat.id}')`);
    await wait(500);
    await until('the chat', () => js(page, `/${chat.id}/.test(location.pathname) && !!document.querySelector('textarea, [contenteditable=true]')`));
  }
  // Otherwise there is no room for a message.
  await app.size(1200, 800);
  await wait(1_000);
  await hangUp();
});

const ONCE = async () => {
  const note = `(() => {
    if (window.told) return told.length = 0;
    const began = performance.now(), say = (what) => told.push(Math.round(performance.now() - began) + ' ' + what);
    window.told = [];
    const [fetches, confirms, Socket] = [window.fetch, window.confirm, WebSocket];
    window.confirm = (text) => { const yes = confirms(text); say('confirm ' + yes); return yes; };
    window.fetch = async (what, how) => {
      const id = (how?.method ?? 'GET') + ' ' + String(what?.url ?? what).replace(/^.*[/]v1/, '');
      try { const answer = await fetches(what, how); say(id + ' ' + answer.status); return answer; }
      catch (error) { say(id + ' ' + error); throw error; }
    };
    new MutationObserver(() => say(document.querySelectorAll('[aria-label="Delete message"]').length + ' messages of mine')).observe(document.body, { childList: true, subtree: true });
  })()`;
  for (const page of [app, other]) await js(page, `void ${note}`);
  const name = `note ${Date.now()}.txt`, sent = join(scratch, name), saved = join(scratch, 'saved.txt');
  const inChat = (page) => js(page, `document.body.innerText.includes(${JSON.stringify(name)})`);
  writeFileSync(sent, 'written by the test');
  await app.files([sent]);
  await click(app, 'choosing a file', '/^attach$/i');
  await until('the chosen file', () => inChat(app));
  await click(app, 'sending it', '/^send message$/i');
  await until('the file on the other side', () => inChat(other));
  await app.place(saved);
  await click(app, 'the file', `/${name}/`);
  await until('the saved file', () => readFileSync(saved, 'utf8') === 'written by the test');
  // The buttons of a message are only to be seen while the mouse is over it. The page waits in this click.
  const clicked = js(app, `[...document.querySelectorAll('[aria-label="Delete message"]')].at(-1).click()`);
  assert.deepEqual((await until('the question', async () => (await app.look()).question))[0], ['Delete this message?']);
  await app.press('OK');
  await clicked;
  try {
    for (const page of [app, other]) await until('the file to go', async () => !(await inChat(page)));
  } catch (error) {
    const look = async () => { for (const page of [app, other]) console.log(page === app ? 'the app' : 'Chrome', await inChat(page), (await js(page, 'told')).filter((it, n, all) => it.replace(/^\d+/, '') !== all[n - 1]?.replace(/^\d+/, '')).join('\n  ')); };
    await look();
    await wait(25_000);
    console.log('and 25 s later');
    await look();
    throw error;
  }
};
test('a file is chosen, sent and saved, and a question comes before its end', { timeout: 120_000 }, ONCE);
for (let n = 2; n <= (process.env.ZK_TIMES ?? 0); n++) test(`and again ${n}`, { timeout: 120_000 }, ONCE);

test('the call is taken, and both hear each other', { timeout: 90_000 }, async () => {
  await click(other, 'a call', '/^start (a )?call/i');
  await click(app, 'taking it', '/^accept/i');
  for (const page of [other, app]) assert.ok(await until('a sound', async () => (await loudness(page)) > 0.01, 25_000));
});

/** Nobody shows or watches anything any more. */
async function over(from, to, words) {
  await click(to, 'looking away', '/^stop viewing$/i');
  await click(from, 'the end of it', words);
}

test('both see each other', { timeout: 120_000 }, async (t) => {
  for (const [from, to] of [[app, other], [other, app]]) {
    await click(from, 'the camera', '/^turn on camera/i');
    await click(to, 'the other one\'s camera', '/^view .*webcam/i');
    t.diagnostic(JSON.stringify(await seen(to, 1)));
    await picture(to, 'camera');
    if (ONE_BY_ONE) await over(from, to, '/^turn off camera/i');
  }
});

test('both share their screen', { timeout: 120_000 }, async (t) => {
  for (const [from, to] of [[app, other], [other, app]]) {
    await click(from, 'sharing', '/^share screen/i');
    await click(to, 'the shared screen', '/^view .*stream/i');
    t.diagnostic(JSON.stringify(await seen(to, ONE_BY_ONE ? 1 : 2)));
    await picture(to, 'screen');
    if (ONE_BY_ONE) await over(from, to, '/^stop sharing/i');
  }
});

/** Camera and screen of the app, for a website where both other buttons go with the first click. */
async function showBoth() {
  await click(app, 'the camera', '/^turn on camera/i');
  await click(app, 'sharing', '/^share screen/i');
  await until('both buttons', () => js(other, `(() => {
    const both = [...document.querySelectorAll('button')].filter((button) => /^view .*(webcam|stream)/i.test(button.title));
    if (both.length === 2) for (const button of both) button.click();
    return both.length === 2;
  })()`));
}

test('a link and a closed window leave the call alone', { timeout: 90_000 + ZK_HIDDEN * 1000 }, async (t) => {
  if (ONE_BY_ONE) await showBoth();
  await js(app, `void (window.sameAsBefore = true)`);
  app.link(`zekktris://channels/@me/${chat.id}`);
  await wait(1_000);
  app.do('close');
  await until('the window to go', async () => !(await app.look()).visible);
  await picture(other, 'both-while-the-window-is-closed');
  // Nobody talks to the app in the meantime: that alone would keep it going. What it sends arrives in Chrome.
  for (const end = Date.now() + ZK_HIDDEN * 1000; Date.now() < end; await wait(10_000)) {
    const [sound, [camera, screen]] = [await loudness(other), await seen(other, 2)];
    assert.ok(sound > 0.01);
    t.diagnostic(`sound ${sound.toFixed(2)}, pictures in 1.5 s: ${camera.pictures} and ${screen.pictures}`);
  }
  assert.ok(await js(app, `window.sameAsBefore`), 'the page is still the same one');
  assert.ok((await loudness(app)) > 0.01);
  if (!ONE_BY_ONE) t.diagnostic(JSON.stringify(await seen(app, 2)));
  app.do('reopen');
  await until('the window to come back', async () => (await app.look()).visible);
});

test('the server passes on nothing it could read', { skip: !ZK_TRACKS }, () => {
  const tracks = execSync(ZK_TRACKS).toString().trim().split('\n');
  // A microphone, a camera and a screen of each, or only the microphone of one.
  assert.ok(tracks.length >= (ONE_BY_ONE ? 4 : 6), tracks.join('\n'));
  for (const track of tracks) assert.match(track, /GCM/, track);
});

test('who quits is out of the call at once', { skip: !ZK_TRACKS, timeout: 60_000 }, async (t) => {
  // Zekktris keeps the place for a while, in case that only the line has broken. The call itself has to know better.
  const inTheCall = () => new Set(execSync(ZK_TRACKS).toString().trim().split('\n').map((track) => track.split(' ')[0])).size;
  assert.equal(inTheCall(), 2);
  const began = Date.now();
  await app.quit('Quit');
  await until('nobody but the other one', () => inTheCall() === 1, 5_000);
  t.diagnostic(`after ${Date.now() - began} ms`);
});
