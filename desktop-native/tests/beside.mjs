// The app of Electron and this one at the same moments, on the same screen, one after the other. The pictures lie in
// `ZK_SEEN/beside`: that of Electron on the left, ours on the right. And some numbers of both.
//   ZK_ELECTRON=<Electron's program> bash tests/desk.sh x11 node tests/whole.mjs node --test tests/beside.mjs
// The Electron app is the one in `desktop`, after `npm ci` and `npm run build`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { forget, linux, settings, start, until, wait } from './app.mjs';
import { page } from './chrome.mjs';

const { HANDS, WAYLAND, another, family, find, memory, run, shares, shown, touch, windowOf } = linux;
const { ZK_SERVER: SERVER, ZK_APP: SAM, ZK_CHROME: KIM, ZK_ELECTRON, ZK_SEEN } = process.env;
const password = readFileSync(process.env.ZK_PASSWORD, 'utf8').trim();
const DESKTOP = fileURLToPath(new URL('../../desktop', import.meta.url));
const SEEN = join(ZK_SEEN, 'beside');
const PLACE = { x: 100, y: 60, width: 1280, height: 800 };
const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'zekktris-desktop');
mkdirSync(SEEN, { recursive: true });

// ── The two of them ──

const ELECTRON = {
  name: 'electron',
  async open(serverUrl) {
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'zekktris-desktop.json'), JSON.stringify({ serverUrl, windowBounds: PLACE }));
    const given = [DESKTOP, '--remote-debugging-port=9445', '--use-fake-device-for-media-stream'];
    const program = spawn(ZK_ELECTRON, given, { stdio: 'ignore' });
    const main = await page(9445, ({ url }) => !url.startsWith('devtools'));
    return { pid: program.pid, js: main.eval, end: () => new Promise((done) => (program.on('exit', done), program.kill())) };
  },
};
const OURS = {
  name: 'ours',
  async open(serverUrl) {
    await forget();
    settings({ serverUrl, windowBounds: PLACE });
    const app = start();
    return { pid: app.program.pid, js: app.js, end: app.end };
  },
};

// ── What they look at ──

const api = async (method, path, body, token) => {
  const form = body instanceof FormData;
  const headers = { ...(!form && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) };
  const answer = await fetch(`${SERVER}/api/v1${path}`, { method, headers, body: form ? body : body && JSON.stringify(body) });
  assert.ok(answer.ok, `${method} ${path}: ${answer.status}`);
  return answer.json().catch(() => null);
};
const token = async (email) => (await api('POST', '/auth/login', { email, password })).accessToken;
const [sam, kim] = [await token(SAM), await token(KIM)];
const chats = await api('GET', '/users/@me/channels', undefined, sam);
const chat = (chats.channels ?? chats)[0].id;
const says = (who, content) => api('POST', `/channels/${chat}/messages`, { content }, who);
{
  await says(kim, 'Good morning! Look at https://example.com/a-page and say what you think.');
  const form = new FormData();
  form.append('payload_json', JSON.stringify({ content: 'And this is the view from here.' }));
  const file = '/tmp/zk-view.png';
  run('convert', '-size', '900x600', 'gradient:#ffb26b-#274690', file);
  form.append('files[0]', new Blob([readFileSync(file)], { type: 'image/png' }), 'view.png');
  await api('POST', `/channels/${chat}/messages`, form, kim);
  await says(sam, 'How beautiful.');
}

const write = (field, text) => `(() => {
  const field = ${field};
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(text)});
  return field.dispatchEvent(new Event('input', { bubbles: true }));
})()`;
const inside = `!/login/.test(location.pathname) && document.readyState === 'complete' && !document.querySelector('input[type=password]')`;
const press = (words) => `(() => {
  const says = (e) => [e.getAttribute('aria-label'), e.title, e.textContent].some((text) => text && ${words}.test(text.trim()));
  const button = [...document.querySelectorAll('button, [role=button], a')].find((e) => e.offsetParent !== null && says(e));
  button?.click();
  return !!button;
})()`;

/** Goes through all of it once. What doesn't work out is written down, and the rest goes on. */
async function walk(which, t) {
  const wrong = [], began = Date.now();
  let it = await which.open(SERVER);
  const see = (name) => HANDS.picture(join(SEEN, `${which.name}-${name}.png`));
  const moment = async (name, what) => {
    try {
      await what();
      await wait(700);
      see(name);
    } catch (error) {
      see(`${name}-went-wrong`);
      wrong.push(`${name}: ${error.message.split('\n')[0]}`);
    }
  };
  /** The middle of something in the page, on the screen. */
  const middle = async (of) => {
    const [x, y] = await it.js(`(({ x, y, width, height }) => [x + width / 2, y + height / 2])((${of}).getBoundingClientRect())`);
    const [left, top] = windowOf(it.pid).place;
    return [Math.round(left + x), Math.round(top + y)];
  };
  const hit = async (of, how) => HANDS.press(...(await middle(of)), how);
  const esc = async () => (HANDS.keys('Esc'), wait(400));
  const goTo = async (path) => {
    await it.js(`void (location.href = '${path}')`);
    await wait(500);
    await until(path, () => it.js(`location.pathname === '${path}' && ${inside}`));
    await wait(1_500);
  };
  const box = `document.querySelector('textarea, [contenteditable=true]')`;

  await moment('01-sign-in', async () => {
    await until('the page to sign in', () => it.js(`!!document.querySelector('input[type=password]')`), 30_000);
    t.diagnostic(`${which.name}: the page is there ${Date.now() - began} ms after the start`);
    if (WAYLAND) HANDS.put(windowOf(it.pid), PLACE.x, PLACE.y);
    await wait(2_000);
  });
  await moment('02-signed-in', async () => {
    await it.js(write(`[...document.querySelectorAll('input')].find((i) => !['password', 'checkbox'].includes(i.type))`, SAM));
    await it.js(write(`document.querySelector('input[type=password]')`, password));
    await it.js(`document.querySelector('form').requestSubmit()`);
    await until('the inside', () => it.js(inside));
    await wait(3_000);
  });
  t.diagnostic(`${which.name}: ${memory(family(it.pid)).toFixed(0)} MB in ${family(it.pid).length} processes, signed in`);
  await moment('03-a-chat', () => goTo(`/channels/@me/${chat}`));
  await moment('04-right-click-on-a-message', async () => hit(`[...document.querySelectorAll('p, span, div')].filter((e) => /^How beautiful/.test(e.textContent)).at(-1)`, 'right'));
  await esc();
  await moment('05-right-click-in-the-text-box', async () => {
    await hit(box);
    HANDS.type('hello there');
    await wait(500);
    HANDS.keys('Ctrl+a');
    await hit(box, 'right');
  });
  await esc();
  HANDS.keys('Backspace');
  await moment('06-right-click-on-a-link', () => hit(`document.querySelector('a[href*="example.com"]')`, 'right'));
  await esc();
  const photo = `[...document.querySelectorAll('img')].find((e) => e.getBoundingClientRect().width > 150)`;
  await moment('07-right-click-on-a-picture', () => hit(photo, 'right'));
  await esc();
  await moment('08-a-picture-over-everything', () => hit(photo));
  await esc();
  await moment('09-larger', async () => (HANDS.keys('Ctrl+Plus'), await wait(300), HANDS.keys('Ctrl+Plus')));
  HANDS.keys('Ctrl+0');
  await wait(500);
  const bar = () => windowOf(it.pid).place;
  await moment('10-maximized', async () => HANDS.press(bar()[0] + 600, bar()[1] + 16, 'twice'));
  t.diagnostic(`${which.name}: maximized it is at ${bar()}`);
  HANDS.press(bar()[0] + 600, bar()[1] + 16, 'twice');
  await wait(700);
  await moment('11-right-click-on-the-bar', async () => HANDS.press(bar()[0] + 600, bar()[1] + 16, 'right'));
  await esc();
  {
    const from = bar();
    HANDS.pull(from[0] + 600, from[1] + 16, from[0] + 750, from[1] + 66);
    await wait(700);
    const to = bar();
    t.diagnostic(`${which.name}: the mouse went 150, 50 with the bar, and the window ${to[0] - from[0]}, ${to[1] - from[1]}`);
    HANDS.pull(to[0] + to[2] - 2, to[1] + 400, to[0] + to[2] - 102, to[1] + 400);
    await wait(700);
    t.diagnostic(`${which.name}: pulled at its right side by 100 it is ${to[2] - bar()[2]} smaller`);
  }
  for (const [n, theme] of [[12, 'default'], [14, 'crimson-oled'], [16, 'amethyst']]) {
    await moment(`${n}-the-theme-${theme}`, async () => {
      await it.js(`void (localStorage.setItem('zk-theme', '${theme}'), location.reload())`);
      await wait(1_000);
      await until('the page', () => it.js(inside));
      await wait(2_500);
    });
    const other = await another();
    await moment(`${n + 1}-the-theme-${theme}-behind-another-window`, async () => (HANDS.press(...other.middle), await wait(700)));
    other.kill();
    await wait(700);
  }
  await it.js(`void (localStorage.setItem('zk-theme', 'default'), location.reload())`);
  await wait(1_000);
  await until('the page', () => it.js(inside));
  await moment('20-the-window-for-the-server', async () => (await it.js(`window.zekktris.openServerPicker()`), await wait(1_500)));
  await esc();
  await wait(500);
  await moment('21-a-question', async () => {
    it.js(`void setTimeout(() => [...document.querySelectorAll('[aria-label="Delete message"]')].at(-1).click(), 100)`);
    await wait(1_500);
  });
  await esc();
  await moment('22-the-whole-screen', async () => (HANDS.keys('F11'), await wait(1_000)));
  HANDS.keys('F11');
  await wait(1_000);
  let key;
  await moment('23-a-passkey', async () => {
    key = it.js(`PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then((has) => Promise.race([
      navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32), rpId: 'localhost', userVerification: 'required', timeout: 6000 } }).then(() => 'a key', (error) => error.name),
      new Promise((done) => setTimeout(done, 10000, 'no answer')),
    ]).then((end) => 'it has one of its own: ' + has + ', asked for one: ' + end))`);
    key.catch(() => {});
    await wait(2_500);
  });
  t.diagnostic(`${which.name}: a passkey: ${await key.catch((error) => error.message)}`);
  await moment('24-a-call', async () => {
    await until('a button for a call', () => it.js(press('/^start (a )?call/i')));
    await wait(4_000);
  });
  await moment('25-what-to-share', async () => {
    await until('a button for it', () => it.js(press('/^share screen/i')));
    await wait(3_000);
  });
  await esc();
  await esc();
  await it.js(press('/^(leave call|hang up)/i'));
  await wait(1_500);
  await moment('26-a-notification', async () => {
    if (WAYLAND) run('gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'true');
    HANDS.close(windowOf(it.pid));
    await wait(1_500);
    await says(kim, `Are you there? (${which.name})`);
    await shown(/Are you there/);
  });
  if (WAYLAND) {
    await moment('27-beside-the-clock', async () => {
      const place = linux.gnome(`const it = Object.entries(Main.panel.statusArea).find(([name]) => name.startsWith('appindicator'))[1];
        const [x, y] = it.get_transformed_position(), [wide, high] = it.get_transformed_size(); return [x + wide / 2, y + high / 2];`);
      HANDS.press(...place, 'right');
    });
    await esc();
    run('gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'false');
  }
  await wait(20_000);
  t.diagnostic(`${which.name}: ${memory(family(it.pid)).toFixed(0)} MB, hidden`);
  await it.end();
  it = await which.open('http://localhost:9');
  await moment('30-no-connection', async () => (await wait(5_000), WAYLAND && HANDS.put(windowOf(it.pid), PLACE.x, PLACE.y)));
  await it.end();
  return wrong;
}

test('both go the same way', { timeout: 900_000 }, async (t) => {
  const wrong = [];
  for (const which of [ELECTRON, OURS]) wrong.push(...(await walk(which, t)).map((what) => `${which.name}: ${what}`));
  const names = run('ls', SEEN).split('\n').map((file) => /^ours-(\d.*)\.png$/.exec(file)?.[1]).filter(Boolean);
  for (const name of names) {
    const [theirs, ours] = ['electron', 'ours'].map((who) => join(SEEN, `${who}-${name}.png`));
    try {
      const [x, y, wide, high] = [0, 0, 1600, 900];
      const both = [theirs, ours].flatMap((file) => ['(', file, '-crop', `${wide}x${high}+${x}+${y}`, '+repage', ')']);
      // How much of the screen has another colour. Small steps don't count: letters are drawn a little differently each time.
      const other = run('convert', ...both, '-fuzz', '6%', '-compose', 'ChangeMask', '-composite', '-channel', 'A', '-separate', '-format', '%[fx:mean*100]', 'info:');
      t.diagnostic(`${name}: ${Math.min(+other, 100 - +other).toFixed(2)} % of the screen is different`);
      run('convert', ...both, '+append', join(SEEN, `both-${name}.png`));
      run('rm', theirs, ours);
    } catch (error) {
      wrong.push(`${name} has no pair`);
    }
  }
  assert.deepEqual(wrong, []);
});
