// What the tests of the window have in common: two made-up servers, and one start of the app for each test.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecure } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { LINUX, WINDOWS, forget, hand, screen, settings, start, until, wait } from './app.mjs';

/** By the names the website has for them. */
const THEME = '<style>:root { --c-bg-0: 10 15 28; --accent: #3dd7ec; --accent-2: #9d7bff }</style>';

/** A made-up server. `pages`: what it answers, by path. Without an entry: a small page. `asked`: who wanted what. */
export async function server(host = '127.0.0.1') {
  const it = { asked: [], pages: {}, open: new Set() };
  const http = createServer((request, answer) => {
    it.asked.push({ at: Date.now(), path: request.url, headers: request.headers, cookie: request.headers.cookie ?? '', agent: request.headers['user-agent'] });
    const page = it.pages[request.url.split('?')[0]] ?? it.pages['*'];
    if (page) return page(request, answer);
    if (request.url === '/api/v1/instance/info') return json(answer, { software: 'zekktris' });
    html(answer, `<title>At home</title>${THEME}<h1>${request.url}</h1>`);
  });
  http.on('connection', (socket) => it.open.add(socket.on('close', () => it.open.delete(socket))));
  it.listen = () => new Promise((done) => (http.listening ? done() : http.listen(it.port ?? 0, host, done)));
  it.stop = () => new Promise((done) => (http.close(done), it.open.forEach((socket) => socket.destroy())));
  await it.listen();
  it.port = http.address().port;
  it.origin = `http://${host}:${it.port}`;
  it.wanted = (path) => it.asked.filter((a) => a.path === path).length;
  return it;
}
export const html = (answer, body) => answer.writeHead(200, { 'content-type': 'text/html' }).end(body);
const json = (answer, body) => answer.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));

export const scratch = mkdtempSync(join(tmpdir(), 'zk-window-'));
export let home, elsewhere;
before(async () => {
  home = await server();
  elsewhere = await server();
});
after(async () => {
  await Promise.all([home.stop(), elsewhere.stop()]);
  rmSync(scratch, { recursive: true });
  await forget();
});

/** One with https, and a certificate that nobody vouches for. `asked`: how often somebody wanted something all the same. */
export async function unproven() {
  const [key, cert] = ['key.pem', 'cert.pem'].map((name) => join(scratch, name));
  execFileSync(WINDOWS ? 'openssl' : '/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const it = createSecure({ key: readFileSync(key), cert: readFileSync(cert) }, (_, answer) => (it.asked++, html(answer, 'let in')));
  // After a test that failed it holds nobody up.
  it.unref();
  it.asked = 0;
  await new Promise((done) => it.listen(0, '127.0.0.1', done));
  it.origin = `https://127.0.0.1:${it.address().port}`;
  return it;
}

/** Whether the window shows a page of the app's own. */
export const NOTICE = LINUX ? `location.protocol === 'data:'` : `location.href === 'about:blank'`;

/** When the first three fail the app doesn't work at all, and the others would only take their time. */
let good = 0, bad = 0;

/**
 * One start of the app, at the made-up server. It ends with the test, also when that fails. `given`: what it is started
 * with. `of`: its settings. `first`: done before it starts; then the test doesn't wait for the page.
 */
export function app(name, run, { given = [], of = {}, first } = {}) {
  test(name, { timeout: 120_000 }, async (t) => {
    if (!good && bad === 3) return t.skip();
    home.pages = {};
    elsewhere.pages = {};
    home.asked.length = elsewhere.asked.length = 0;
    // The one before may have failed while it was away.
    await home.listen();
    await forget();
    settings({ serverUrl: home.origin, ...of });
    await first?.();
    const app = start(...given), began = Date.now();
    try {
      if (!first) await opens(app, began);
      await run(app);
      assert.equal(app.complaints, '');
      assert.equal((await app.end()).signal, null, 'it hangs at the end');
      good++;
    } catch (error) {
      bad++;
      const asked = home.asked.map(({ at, path }) => `${path} after ${at - began} ms`);
      console.log(`"${name}":\n${app.orders.map((order) => order.slice(0, 150)).join('\n')}\nThe server was asked for: ${asked.join(', ') || 'nothing'}`);
      error.message += app.story();
      screen(`failed ${name}`);
      throw error;
    } finally {
      await app.end();
    }
  });
}
/** The first page. Now and then the browser of Windows takes half a minute for it, and that says nothing about a test. */
async function opens(app, began) {
  await at(app, '/', 45_000);
  const time = Date.now() - began;
  if (time > 8_000) console.log(`the first page took ${time} ms, and the server was asked after ${home.asked[0].at - began} ms`);
}
export const at = (app, path, ms) =>
  until(`the page ${path}`, () => app.js(`document.readyState === 'complete' && location.href === ${JSON.stringify(home.origin + path)}`), ms);
export const question = (app) => until('a question', async () => (await app.look()).question);

/** Opens the window in which somebody chooses a server. Gives a function that types an address there. */
export async function servers(app) {
  await app.js('window.zekktris.openServerPicker()');
  await until('the server window', () => app.servers('!!document.querySelector("input")'));
  return (to) => app.servers(`(() => { const i = document.querySelector('input'); i.value = ${JSON.stringify(to)}; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#connect').click(); })()`);
}

export const powershell = (command) => execFileSync('powershell', ['-NoProfile', '-Command', command]).toString().trim();
export const keys = (what) => powershell(`Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.SendKeys]::SendWait('${what}')`);

export const TASKBAR = 'Shell_TrayWnd';
/** Whether the screen shows something with this name right now. */
export const there = (window, name) => hand('find', window, name, '-Seconds', '1').catch(() => null);
/** The Windows of a server keeps back whatever could disturb, notifications too. */
export async function beDisturbed() {
  if (!(await there(TASKBAR, 'Do not disturb on'))) return;
  await hand('click', TASKBAR, '^Notifications');
  await hand('click', 'Experience Host', '^Do Not Disturb$');
  await wait(700);
  keys('{ESC}');
  await wait(700);
}

/** The number of the page's process. Without one, a signal would go to all that belongs to this test, and to who runs it. */
export const processOf = (app) => until("the page's process", async () => (await app.look()).process);
/** Ends the page's process, as the system does when it has no memory left. */
export async function crash(app) {
  const page = await processOf(app);
  if (!WINDOWS) return process.kill(page, 'SIGKILL');
  // There the app knows only the browser, which has one for the page and one in reserve. Both at once: otherwise the page
  // would be in the second one by the time that ends.
  const all = powershell(`(Get-CimInstance Win32_Process -Filter "ParentProcessId=${page}" | Where-Object CommandLine -like '*--type=renderer*').ProcessId`);
  for (const one of all.split(/\s+/)) process.kill(Number(one));
}
