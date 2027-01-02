// The app for Windows as people get it, without the door through which the other tests drive it: it opens its window, takes a
// link from a second start, and goes on. Build it first: cargo build --release
//   node --test tests/built.mjs
// It stores things where everybody's own Zekktris does. So it stops at once on a computer where somebody uses one.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { forget, screen, until, wait } from './app.mjs';
import { html, server } from './made-up.mjs';

const PROGRAM = fileURLToPath(new URL('../target/release/zekktris-desktop.exe', import.meta.url));
const FOLDER = `${process.env.LOCALAPPDATA}/com.zekktris.desktop`;

const start = (...given) => spawn(PROGRAM, given, { stdio: 'ignore' });
const end = (program) => new Promise((done) => program.on('exit', done));

test('the app opens its window and takes a link', { timeout: 60_000 }, async () => {
  assert.ok(!existsSync(FOLDER), 'somebody uses Zekktris on this computer');
  const home = await server();
  home.pages['/'] = (_, answer) => html(answer, `<title>(3) At home</title><body style="margin:0;background:#0e1422;color:#dfe6f5;font:16px system-ui">
    <p style="padding:24px">The website of a made-up server</p>
    <script>addEventListener('popstate', () => fetch('/went' + location.pathname))</script>`);
  const at = (server) => writeFileSync(`${FOLDER}/zekktris-desktop.json`, JSON.stringify({ serverUrl: server.origin }));
  const opens = async (server) => {
    const began = Date.now();
    await until('the page', () => server.wanted('/'));
    console.log(`it asked the server ${Date.now() - began} ms after its start`);
  };
  mkdirSync(FOLDER);
  at(home);
  let first = start();
  const other = await server();
  try {
    await opens(home);
    await wait(2_000);
    screen('the app as people get it');
    console.log(execFileSync('powershell', ['-NoProfile', '-Command', `Get-Process zekktris-desktop, msedgewebview2 | ForEach-Object { '{0,-18} {1,6:N1} MB of its own' -f $_.Name, ($_.PrivateMemorySize64 / 1MB) }`]).toString());
    assert.equal(await end(start('zekktris://channel/5')), 0);
    await until('the place', () => home.wanted('/went/channel/5'));
    assert.equal(first.exitCode, null, 'it goes on');
    // With another server the browser gets other switches, and the one from before is still there for a moment.
    first.kill();
    at(other);
    first = start();
    await opens(other);
  } finally {
    first.kill();
    await Promise.all([home.stop(), other.stop()]);
    const since = Date.now();
    await forget(FOLDER);
    console.log(`the browser was gone ${Date.now() - since} ms after the app`);
  }
});
