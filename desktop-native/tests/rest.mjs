// What the app needs on Linux while nobody does anything: memory and processor, shown and hidden, with the website signed in.
// Next to it the same page in Chrome. And whom it talks to by itself.
//   bash tests/desk.sh x11 node tests/whole.mjs node --test tests/rest.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { forget, linux, screen, settings, startAt, PROGRAM, until, wait } from './app.mjs';

const { ZK_SERVER: SERVER, ZK_APP: MAIL, ZK_CHROME_PROGRAM: CHROME } = process.env;
const password = readFileSync(process.env.ZK_PASSWORD, 'utf8').trim();
const REST = 60;

/** Processor time of these processes so far, in seconds. The clock of Linux has a hundred ticks a second. */
const busy = (pids) => pids.reduce((sum, pid) => {
  try {
    const [user, system] = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ').slice(11, 13);
    return sum + (+user + +system) / 100;
  } catch {
    return sum;
  }
}, 0);

/** Their memory in MB. What several of them share counts once. Those that are locked in show it only to the administrator. */
function memory(pids) {
  const about = linux.run('sudo', 'sh', '-c', `cat ${pids.map((pid) => `/proc/${pid}/smaps_rollup`).join(' ')} 2>/dev/null || true`);
  return [...about.matchAll(/^Pss:\s+(\d+) kB/gm)].reduce((sum, [, kb]) => sum + +kb, 0) / 1024;
}

async function measure(t, what, pid) {
  const pids = linux.family(pid), before = busy(pids);
  await wait(REST * 1000);
  const now = linux.family(pid);
  t.diagnostic(`${what}: ${memory(now).toFixed(0)} MB in ${now.length} processes, ${(((busy(now) - before) / REST) * 100).toFixed(1)} % of one processor`);
}

const SIGN_IN = `(async () => {
  const write = (field, text) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  write([...document.querySelectorAll('input')].find((i) => !['password', 'checkbox'].includes(i.type)), ${JSON.stringify(MAIL)});
  write(document.querySelector('input[type=password]'), ${JSON.stringify(password)});
  document.querySelector('form').requestSubmit();
})()`;
async function signIn(js) {
  await until('the page to sign in', () => js(`!!document.querySelector('input[type=password]')`));
  await js(SIGN_IN);
  await until('the inside', () => js(`!/login/.test(location.pathname) && !document.querySelector('input[type=password]')`));
}

const folder = mkdtempSync(join(tmpdir(), 'zk-rest-')), paper = join(folder, 'net.json');
let app, other;
after(async () => {
  await app?.end();
  other?.kill();
});

test('the app at rest talks to nobody but its own server', { timeout: 300_000 }, async (t) => {
  await forget();
  settings({ serverUrl: SERVER });
  // Chromium writes down there whom it looks for on the net, and what it asks them for.
  app = startAt(PROGRAM, [], { env: { ZK_SWITCHES: `log-net-log=${paper}` } });
  await signIn(app.js);
  await wait(30_000);
  screen('the app at rest');
  await measure(t, 'shown', app.program.pid);
  app.do('close');
  await wait(5_000);
  await measure(t, 'hidden', app.program.pid);
  await app.end();
  const text = readFileSync(paper, 'utf8'), all = (like) => [...new Set([...text.matchAll(like)].map(([, it]) => it))].sort();
  for (const address of all(/"url":"(https?:\/\/(?!localhost)[^"?]+)/g)) t.diagnostic(`it asked for ${address.slice(0, 160)}`);
  assert.deepEqual(all(/"host":"(?:\w+:\/\/)?([^":/]+)/g), ['localhost']);
});

test('Chrome at rest with the same page', { timeout: 300_000 }, async (t) => {
  const given = [`--user-data-dir=${join(folder, 'chrome')}`, '--remote-debugging-port=9444', '--no-first-run', '--no-default-browser-check', '--password-store=basic', `--app=${SERVER}`, '--window-size=1280,800'];
  other = spawn(CHROME, given, { stdio: 'ignore' });
  const page = await until('the page in Chrome', async () => (await (await fetch('http://127.0.0.1:9444/json/list')).json()).find(({ type }) => type === 'page'));
  const line = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((yes, no) => Object.assign(line, { onopen: yes, onerror: no }));
  let last = 0;
  await signIn((expression) => new Promise((done) => {
    const id = ++last;
    line.addEventListener('message', ({ data }) => { const said = JSON.parse(data); if (said.id === id) done(said.result?.result?.value); });
    line.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
  }));
  await wait(30_000);
  await measure(t, 'Chrome, shown', other.pid);
});
