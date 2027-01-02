// The file that people get for Linux takes the place of the app they have today: that one brings it by its own updates,
// they stay signed in, and today's app can take its place again.
//   ZK_TODAY=<the file of today's app> ZK_NEW=<a folder> bash tests/desk.sh x11 node --test tests/arrive.mjs
// In the folder lies what goes onto the server: our file (Zekktris.AppImage), and what examples/feed.rs has written for it.
// Only for a computer that nobody needs afterwards, by somebody who may become its administrator. It stops at once where
// somebody uses Zekktris.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { linux, screen, until, wait } from './app.mjs';
import { html } from './made-up.mjs';

const { HANDS, WAYLAND, run, shown, where } = linux;
const { ZK_TODAY: TODAY, ZK_NEW: NEWS } = process.env;
const NEW = join(NEWS, 'Zekktris.AppImage');
const config = (path) => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), path);
const data = (path) => join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), path);
const OLD_DATA = config('zekktris-desktop'), DATA = data('com.zekktris.desktop');
const KEPT = 'what the website stores: ü';
const logged = () => (existsSync(`${DATA}/log.txt`) ? readFileSync(`${DATA}/log.txt`, 'utf8') : '');

const apps = mkdtempSync(join(homedir(), 'zk-apps-')), PLACE = join(apps, 'Zekktris.AppImage');
/** Somebody puts a file where they have their Zekktris. */
function put(file) {
  rmSync(PLACE, { force: true });
  copyFileSync(file, PLACE);
  chmodSync(PLACE, 0o755);
}
const isOurs = () => statSync(PLACE).size === statSync(NEW).size;

/** The apps that run out of this file, each by its first process. None is a child of this test: one starts the other. What they
 *  tell about themselves is no help, because the app of today writes over it. But both lie in a folder of this name. */
function running() {
  const those = readdirSync('/proc').filter((it) => /^\d+$/.test(it)).flatMap((pid) => {
    try {
      if (!/\/\.mount_Zekktr[^/]*\/zekktris-desktop/.test(readlinkSync(`/proc/${pid}/exe`))) return [];
      return [{ pid: +pid, parent: +/^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))[1] }];
    } catch {
      return [];
    }
  });
  return those.filter(({ parent }) => !those.some(({ pid }) => pid === parent)).map(({ pid }) => pid);
}
const start = (...given) => spawn(PLACE, given, { stdio: 'ignore', detached: true }).unref();
const gone = (ms = 20_000) => until('none runs', () => !running().length, ms);
async function stop() {
  for (const pid of running()) process.kill(pid, 'SIGTERM');
  await gone();
}

// ── A website that signs somebody in once, and hears what it finds at every later start ──

const PROOF = `${tmpdir()}/made-up`;
const found = [], asked = [];
/** The oldest system that the newer version is for. Otherwise what the news say. */
let oldest;
let site;

/** The app of today knows one address only. So this computer, and no other one, finds the made-up website there. */
before(async () => {
  assert.deepEqual([existsSync(DATA), existsSync(OLD_DATA)], [false, false], 'somebody uses Zekktris here');
  run('openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', 2, '-subj', '/CN=zekktris.com', '-addext', 'subjectAltName=DNS:zekktris.com', '-keyout', `${PROOF}.key`, '-out', `${PROOF}.pem`);
  // Where Chromium looks for whom this person trusts.
  const trusted = join(homedir(), '.pki/nssdb');
  mkdirSync(trusted, { recursive: true });
  run('certutil', '-d', `sql:${trusted}`, '-A', '-t', 'C,,', '-n', 'made-up', '-i', `${PROOF}.pem`);
  site = createServer({ key: readFileSync(`${PROOF}.key`), cert: readFileSync(`${PROOF}.pem`) }, async (request, answer) => {
    const path = request.url.split('?')[0];
    if (path === '/found') {
      let said = '';
      for await (const part of request) said += part;
      const cookie = request.headers.cookie ?? '';
      // As the real one: no script can read it, and it lasts.
      if (!cookie) answer.setHeader('set-cookie', 'session=made-up; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000');
      answer.end();
      return found.push({ cookie, ...JSON.parse(said) });
    }
    const [, name] = /^\/desktop\/updates\/([\w.-]+)$/.exec(path) ?? [];
    if (name && existsSync(join(NEWS, name))) {
      asked.push(name);
      const file = readFileSync(join(NEWS, name));
      if (name !== 'latest-linux.yml' || !oldest) return answer.end(file);
      return answer.end(String(file).replace(/(?<=^minimumSystemVersion: ).*/m, oldest));
    }
    if (path === '/api/v1/instance/info') return answer.writeHead(200, { 'content-type': 'application/json' }).end('{"software":"zekktris"}');
    if (/\./.test(path)) return answer.writeHead(404).end();
    html(answer, `<meta charset="utf-8"><title>At home</title>
      <body style="margin:0;background:#0e1422;color:#dfe6f5;font:16px system-ui;display:grid;place-items:center;height:100vh">A made-up website
      <script>
        const kept = localStorage.getItem('kept');
        localStorage.setItem('kept', kept ?? '${KEPT}');
        fetch('/found', { method: 'POST', body: JSON.stringify({ kept, agent: navigator.userAgent, size: [innerWidth, innerHeight] }) });
      </script>`);
  });
  run('sudo', 'sysctl', '-w', 'net.ipv4.ip_unprivileged_port_start=443');
  await new Promise((done) => site.listen(443, '127.0.0.1', done));
  run('sudo', 'sh', '-c', 'echo "127.0.0.1 zekktris.com" >> /etc/hosts');
});
after(async () => {
  await stop().catch(() => {});
  run('sudo', 'sed', '-i', '/ zekktris.com$/d', '/etc/hosts');
  site?.closeAllConnections();
  site?.close();
});

/** What the website finds the next time that it is opened. Ask for it before that happens. */
const opened = (within = 60_000) => {
  const before = found.length, it = until('the website is open', () => found[before], within);
  it.catch(() => {});
  return it;
};
function signedIn(is, browser) {
  assert.match(is.agent, browser);
  assert.deepEqual([is.cookie, is.kept], ['session=made-up', KEPT], 'they are signed in as before');
}
const TODAYS = /Electron/, OURS = /^(?!.*Electron).*Chrome\/\S+ zekktris-desktop\/2/;

const step = (name, run) => test(name, { timeout: 300_000 }, async () => {
  const began = logged().length;
  try {
    await run();
  } catch (error) {
    screen(`failed ${name}`);
    console.log(`${running()}\n${logged().slice(began)}\nfound: ${JSON.stringify(found)}`);
    throw error;
  }
});
/** Somebody closes its window, and because they have chosen so, that ends it. */
const close = () => HANDS.close(linux.windowOf(running()[0]));
/** Under the news of today's app two buttons share the whole width: "Restart now" and "Later". Who presses one and sees that
 *  nothing happens presses it once more, and takes the keys in the end. */
async function answer(half, key) {
  await shown(/been downloaded/, { ms: 60_000 });
  const itsWindows = () => HANDS.windows(running()[0]).map(({ place }) => place).sort((a, b) => a[2] - b[2]);
  const before = itsWindows().length;
  for (let tries = 1; tries <= 3; tries++) {
    const [left, top, width, height] = itsWindows()[0];
    HANDS.press(Math.round(left + width * half), top + height - 17);
    await wait(2_000);
    if (itsWindows().length < before) return;
    console.log(`pressed for the ${tries}. time at ${Math.round(left + width * half)}, ${top + height - 17}: ${JSON.stringify(itsWindows())}, in front: ${HANDS.front()}`);
  }
  HANDS.keys(key);
}

// ── What people do ──

step('somebody has the app of today and is signed in, and it brings the new one', async () => {
  put(TODAY);
  mkdirSync(OLD_DATA, { recursive: true });
  writeFileSync(`${OLD_DATA}/zekktris-desktop.json`, JSON.stringify({ closeToTray: false, windowBounds: { x: 40, y: 40, width: 1000, height: 600 } }));
  const first = opened(), second = first.then(() => opened(120_000));
  second.catch(() => {});
  start();
  const is = await first;
  assert.match(is.agent, TODAYS);
  assert.deepEqual(is.size, [1000, 600]);
  await shown(/been downloaded/, { ms: 60_000 });
  screen('the app of today has an update');
  // The browser writes down after half a minute who is signed in.
  await wait(35_000);
  await answer(1 / 4, 'Enter');
  signedIn(await second, OURS);
  assert.ok(isOurs());
  await until('only ours runs', () => running().length && found.at(-1).agent.match(OURS));
  await wait(2_000);
  screen('the new app in its place');
  assert.match(logged(), /sign-in yes, settings yes/);
  assert.deepEqual(where(running()[0]).slice(WAYLAND ? 2 : 0), WAYLAND ? [1000, 600] : [40, 40, 1000, 600]);
});

step('the menu of all programs has one Zekktris, and it is this one', async () => {
  const entry = readFileSync(data('applications/com.zekktris.desktop.desktop'), 'utf8');
  assert.ok(entry.includes(`\nExec="${PLACE}" %u\n`), entry);
  const before = running();
  start();
  await wait(3_000);
  assert.deepEqual(running(), before, 'a second start leads to the one that runs');
});

step('the app of today takes its place again, with everything that was there', async () => {
  await stop();
  put(TODAY);
  const next = opened();
  start();
  signedIn(await next, TODAYS);
});

step('"Later" puts the new one into its place when the app of today ends', async () => {
  await answer(3 / 4, 'Esc');
  await wait(1_000);
  await close();
  await gone(40_000);
  assert.ok(isOurs());
  const next = opened();
  start();
  signedIn(await next, OURS);
});

// So a release can be kept from systems on which it wouldn't even start.
step('the app of today leaves a newer one alone that is not for its system', async () => {
  await stop();
  put(TODAY);
  oldest = '99.0.0';
  asked.length = 0;
  start();
  await until('it has looked for a newer one', () => asked.includes('latest-linux.yml'), 30_000);
  await wait(5_000);
  assert.ok(!asked.includes('Zekktris.AppImage'), asked.join());
});
