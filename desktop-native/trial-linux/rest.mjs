// What the window needs while nobody does anything: memory and processor, shown and hidden, with the website signed in. Next to
// it Chrome with the same page. And whom it talks to by itself.
//   bash trial-linux/desk.sh x11 node tests/whole.mjs node --test trial-linux/rest.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { HANDS, family, open, run, screen, until, wait } from './desktop.mjs';
import { inside, signIn } from './people.mjs';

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

/** Their memory in MB. What several of them share counts once. Chromium's locked-in processes show it only to the administrator. */
const memory = (pids) => {
  const about = run('sudo', 'sh', '-c', `cat ${pids.map((pid) => `/proc/${pid}/smaps_rollup`).join(' ')} 2>/dev/null || true`);
  return [...about.matchAll(/^Pss:\s+(\d+) kB/gm)].reduce((sum, [, kb]) => sum + +kb, 0) / 1024;
};

async function measure(t, what, pid) {
  const pids = family(pid), before = busy(pids);
  await wait(REST * 1000);
  const now = family(pid);
  t.diagnostic(`${what}: ${memory(now).toFixed(0)} MB in ${now.length} processes, ${(((busy(now) - before) / REST) * 100).toFixed(1)} % of one processor`);
}

const folder = mkdtempSync(join(tmpdir(), 'zk-rest-'));
const paper = (name) => `--log-net-log=${join(folder, name)}`;
/** Whom a window has looked for on the net, and what it asked others for, by what Chromium itself wrote down about it. */
function net(t, name) {
  const text = readFileSync(join(folder, name), 'utf8');
  const all = (like) => [...new Set([...text.matchAll(like)].map(([, it]) => it))].sort();
  const names = all(/"host":"(?:\w+:\/\/)?([^":/]+)/g), asked = all(/"url":"(https?:\/\/(?!localhost)[^"?]+)/g);
  t.diagnostic(`it looked for these names: ${names.join(', ')}`);
  for (const address of asked) t.diagnostic(`   it asked for ${address.slice(0, 160)}`);
  return names;
}

/** What turns off the services that Google offers in Chrome, for a program that is no browser: its updates, signing in
 *  there, help with forms, its search and what belongs to it, its clock, and the looks into lists of bad sites and of stolen
 *  passwords. Nothing turns off that it asks once a day who is signed in at Google. So it asks at a door that Chromium itself
 *  never opens: number 1. */
const QUIET = {
  given: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--allow-browser-signin=false',
    '--disable-features=AutofillServerCommunication,PreconnectToSearch,AimEnabled,NetworkTimeServiceQuerying', '--gaia-url=http://localhost:1',
  ],
  settings: { credentials_enable_service: false, profile: { password_manager_leak_detection: false }, safebrowsing: { enabled: false } },
};
let app, other;
after(async () => {
  await app?.kill?.();
  other?.kill();
});

/** Somebody signs in, leaves the window alone for a while, and hides it. */
async function rest(t) {
  await signIn(app, MAIL, password);
  await wait(30_000);
  screen('rest');
  await measure(t, 'shown', app.pid);
  HANDS.hide(app.pid);
  await wait(5_000);
  await measure(t, 'hidden', app.pid);
  await app.close();
}

test('the window at rest', { timeout: 300_000 }, async (t) => {
  app = await open(SERVER, join(folder, 'window'), { given: [paper('window.json')] });
  await rest(t);
  net(t, 'window.json');
});

test('without the services of Google it talks to nobody but its server', { timeout: 300_000 }, async (t) => {
  const home = join(folder, 'quiet', 'Default');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'Preferences'), JSON.stringify(QUIET.settings));
  app = await open(SERVER, join(folder, 'quiet'), { given: [...QUIET.given, paper('quiet.json')] });
  await rest(t);
  assert.deepEqual(net(t, 'quiet.json'), ['localhost']);
});

test('Chrome at rest with the same page', { timeout: 300_000 }, async (t) => {
  const given = [`--user-data-dir=${join(folder, 'chrome')}`, '--remote-debugging-port=9444', '--no-first-run', '--no-default-browser-check', '--password-store=basic', `--app=${SERVER}`, '--window-size=1200,800'];
  other = spawn(CHROME, given, { stdio: 'ignore' });
  const page = await until('the page in Chrome', async () => (await (await fetch('http://127.0.0.1:9444/json/list')).json()).find(({ type }) => type === 'page'));
  const line = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((yes, no) => Object.assign(line, { onopen: yes, onerror: no }));
  let last = 0;
  const ask = (expression) => new Promise((done) => {
    const id = ++last;
    line.addEventListener('message', ({ data }) => { const said = JSON.parse(data); if (said.id === id) done(said.result?.result?.value); });
    line.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
  });
  await signIn({ eval: ask }, MAIL, password);
  await until('inside', () => inside({ eval: ask }));
  await wait(30_000);
  screen('rest-of-chrome');
  await measure(t, 'Chrome, shown', other.pid);
});
