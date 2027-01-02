// What the two people of the trial's call do on the website, in the bare window or in Chrome, and what each of them hears and
// sees of the other. Taken from tests/call.mjs, which is for the app.
import assert from 'node:assert/strict';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { until, wait } from './desktop.mjs';

const write = (field, text) => `(() => {
  const field = ${field};
  if (!field) return false;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(text)});
  return field.dispatchEvent(new Event('input', { bubbles: true }));
})()`;

/** Clicks the first button that says this, if there is one. */
export const press = (page, words) => page.eval(`(() => {
  const says = (e) => [e.getAttribute('aria-label'), e.title, e.textContent].some((text) => text && ${words}.test(text.trim()));
  const button = [...document.querySelectorAll('button, [role=button], a')].find((e) => e.offsetParent !== null && says(e));
  button?.click();
  return !!button;
})()`);
export const click = (page, words) => until(`a button that says ${words}`, () => press(page, words));

export const inside = (page) => page.eval(`!/login/.test(location.pathname) && document.readyState === 'complete' && !document.querySelector('input[type=password]')`);

export async function signIn(page, mail, password) {
  await until('the page to sign in', () => page.eval(`!!document.querySelector('input[type=password]')`));
  await page.eval(write(`[...document.querySelectorAll('input')].find((i) => !['password', 'checkbox'].includes(i.type))`, mail));
  await page.eval(write(`document.querySelector('input[type=password]')`, password));
  await page.eval(`document.querySelector('form').requestSubmit()`);
  await wait(1_500);
  await until(`${mail} inside`, () => inside(page));
}

/** How loud it is, 0 to 1, of what the other one's microphone sends. */
export const loudness = (page) => page.eval(`(async () => {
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
const films = (page) => page.eval(`Promise.all([...document.querySelectorAll('video')].map(async (video) => {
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
  return { width: video.videoWidth, height: video.videoHeight, pictures, colours: colours.size };
})).then((all) => all.flat())`);

/** Waits until a film of the other one runs on the page, and says what it is like. */
export const seen = (page, like = () => true) =>
  until('a film of the other one', async () => (await films(page)).find((film) => film.pictures > 3 && film.colours > 2 && like(film)), 30_000);

const api = (server) => async (method, path, body, token) => {
  const headers = { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) };
  const answer = await fetch(`${server}/api/v1${path}`, { method, headers, body: body && JSON.stringify(body) });
  assert.ok(answer.ok, `${method} ${path}: ${answer.status}`);
  return answer.json().catch(() => null);
};

/** The chat of the two, its key, and who is in its call. It is encrypted from here on, if it wasn't before. */
export async function encryptedChat(server, mail, password) {
  const ask = api(server);
  const { accessToken: token } = await ask('POST', '/auth/login', { email: mail, password });
  const chats = await ask('GET', '/users/@me/channels', undefined, token);
  const chat = (chats.channels ?? chats)[0];
  const salt = chat.e2eeSalt ?? randomBytes(16).toString('base64');
  const key = pbkdf2Sync(password, Buffer.from(salt, 'base64'), 250_000, 32, 'sha256');
  const proof = (of) => createHash('sha256').update(Buffer.concat([key, Buffer.from(of)])).digest('base64');
  if (!chat.e2eeSalt) {
    await ask('PUT', `/users/@me/channels/${chat.id}/e2ee-enable`, { salt, verifier: proof('zkE2EE/verify-v2'), purgeProof: proof('zkE2EE/purge-v1') }, token);
  }
  return {
    async openIn(page) {
      await page.eval(`localStorage.setItem('zekktris.e2ee.shared.${chat.id}.v2', ${JSON.stringify(key.toString('base64'))})`);
      await page.eval(`void (location.href = '/channels/@me/${chat.id}')`);
      await wait(500);
      await until('the chat', () => page.eval(`/${chat.id}/.test(location.pathname) && !!document.querySelector('textarea, [contenteditable=true]')`));
    },
    inTheCall: async () => (await ask('GET', `/channels/${chat.id}/voice/states`, undefined, token)).voiceStates.length,
  };
}
