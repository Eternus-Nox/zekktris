// What only Windows has: keys that a browser would take for itself, its dialogs, its full screen, and a server at home
// without https. Build the app first: cargo build --features stand-in
//   node --test tests/windows.mjs
// The mouse and the keys are real: run it on a computer that nobody needs in the meantime.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PROGRAM, screen, settings, until, wait, written } from './app.mjs';
import { app, at, home, powershell, question, scratch, server, servers, unproven } from './made-up.mjs';

// ── Keys ──

app('F5 and Ctrl+R load the website again', async (app) => {
  for (const key of ['F5', 'Ctrl+R']) {
    const before = home.wanted('/');
    await app.key(key);
    await until(`the page again after ${key}`, () => home.wanted('/') === before + 1);
    await at(app, '/');
  }
});

app('the page grows and shrinks with its keys, and stays so', async (app) => {
  const scale = () => app.js('devicePixelRatio');
  const normal = await scale();
  const after = async (key, is) => {
    await app.key(key);
    await until(`the size after ${key}`, async () => Math.abs((await scale()) / normal - is) < 0.02);
  };
  await after('Ctrl+Plus', 1.2 ** 0.5);
  await after('Ctrl+Plus', 1.2);
  await until('the settings', () => written().zoomLevel === 1);
  await app.key('F5');
  await wait(500);
  await at(app, '/');
  assert.ok((await scale()) > normal, 'also after it was loaded again');
  await after('Ctrl+0', 1);
  await after('Ctrl+Minus', 1.2 ** -0.5);
});

const fills = async (app) => {
  const [wide, high] = await app.js('[screen.width, screen.height]');
  const { size } = await app.look();
  return size[0] === wide && size[1] === high;
};

app('F11 fills the screen, and gives it back', async (app) => {
  const before = await app.look();
  await app.key('F11');
  await until('the whole screen', () => fills(app));
  screen('full screen');
  await app.key('F11');
  await until('the window', async () => !(await fills(app)));
  const after = await app.look();
  assert.deepEqual([after.at, after.size], [before.at, before.size]);
});

app('a video fills the screen, and Esc gives it back', async (app) => {
  const before = await app.look();
  await app.js('document.documentElement.requestFullscreen().then(() => true)');
  await until('the whole screen', () => fills(app));
  await app.key('Esc');
  await until('the window', async () => !(await fills(app)));
  assert.equal(await app.js('document.fullscreenElement'), null);
  assert.deepEqual((await app.look()).size, before.size);
});

app('Ctrl+M puts the window away, and Ctrl+W hides it', async (app) => {
  await app.key('Ctrl+M');
  await until('a small one', async () => (await app.look()).minimized);
  await app.do('reopen');
  await until('the window', async () => !(await app.look()).minimized);
  await app.key('Ctrl+W');
  await until('a hidden one', async () => !(await app.look()).visible);
});

app('every other key is the page\'s, also those that a browser takes', async (app) => {
  await app.js(`void addEventListener('keydown', (e) => (window.keys ??= []).push((e.ctrlKey ? 'Ctrl+' : '') + e.key))`);
  const all = ['a', 'Ctrl+F', 'Ctrl+G', 'Ctrl+J', 'Ctrl+K', 'Ctrl+P', 'Ctrl+S', 'Ctrl+U', 'F3', 'F7', 'F12'];
  for (const key of all) await app.key(key);
  const heard = () => app.js(`(window.keys ?? []).filter((key) => !/Control|Unidentified/.test(key))`);
  await until('the last key', async () => (await heard()).includes('F12'));
  assert.deepEqual((await heard()).map((key) => key.toLowerCase()), all.map((key) => key.toLowerCase()));
  await wait(500);
  screen('after the keys of a browser');
  assert.equal((await app.look()).question, null);
});

// ── The right mouse button ──

app('the right mouse button offers what belongs to text, and nothing else', async (app) => {
  const offered = () => app.orders.flatMap((order) => /^Menu\((.*): true\)$/.exec(order)?.[1] ?? []).sort();
  const put = (html) => app.js(`void (document.body.innerHTML = ${JSON.stringify(html)})`);
  await put('<a href="/x" style="position:fixed;inset:0">a link</a>');
  await app.rightClick();
  await until('a menu', () => app.saw(/^Menu/));
  assert.deepEqual(offered(), []);
  await put('<textarea autofocus spellcheck="true" style="position:fixed;inset:0;width:100%">a wrod or two</textarea>');
  await app.js(`void document.querySelector('textarea').select()`);
  await app.rightClick(40, 12);
  await until('a menu', () => offered().length);
  await wait(500);
  screen('the menu');
  assert.deepEqual(offered(), ['copy', 'cut', 'paste', 'selectAll']);
  await app.key('Esc');
  // There is something to take back.
  app.orders.length = 0;
  await app.click(40, 12);
  await app.key('x');
  await app.rightClick(40, 12);
  await until('a menu', () => offered().length);
  await wait(500);
  console.log(app.orders.filter((order) => order.startsWith('Menu')).join(' '));
  assert.ok(offered().includes('undo'), offered().join());
  await app.key('Esc');
});

// ── The system's own dialogs ──

app('the system asks where a file goes, and again before it replaces one', async (app) => {
  home.pages['/file'] = (_, answer) =>
    answer.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.bin"' }).end('new');
  const place = join(scratch, 'chosen.bin');
  const save = () => app.js(`void Object.assign(document.createElement('a'), { href: '/file' }).click()`);
  await save();
  await question(app);
  await wait(1_000);
  screen('save as');
  assert.ok(await app.write(place));
  assert.ok(await app.press('&Save'));
  await until('the file', () => existsSync(place) && readFileSync(place, 'utf8') === 'new');

  writeFileSync(place, 'old');
  await save();
  await question(app);
  await wait(1_000);
  await app.write(place);
  await app.press('&Save');
  await wait(1_000);
  screen('save as, a second time');
  assert.equal(readFileSync(place, 'utf8'), 'old');
  // Once for the question, once for the dialog.
  for (let n = 0; n < 5 && (await app.look()).question; n++) await app.do('cancel').then(() => wait(500));
  assert.equal(readFileSync(place, 'utf8'), 'old');
});

// ── The browser behind the page ──

app('a browser that has ended comes back with the page', async (app) => {
  await app.js(`history.pushState(null, '', '/channel/5')`);
  const { process: browser } = await app.look();
  process.kill(browser);
  await until('another browser', async () => ![0, browser].includes((await app.look()).process));
  await at(app, '/channel/5');
  // It is as useful as the first one.
  assert.equal(await app.js('typeof window.zekktris'), 'object');
  await app.key('F5');
  await until('a reload', () => home.wanted('/channel/5') === 2);
});

const own = Object.values(networkInterfaces()).flat().find((it) => it.family === 'IPv4' && !it.internal)?.address;
let at_home;
app('a server at home without https can encrypt and call', async (app) => {
  const has = await until('the page', () => app.js(`location.href === '${at_home.origin}/' && [isSecureContext, !!crypto.subtle, !!navigator.mediaDevices?.getDisplayMedia]`));
  assert.deepEqual(has, [true, true, true]);
  const ask = `navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => s.getTracks().length, (e) => e.name)`;
  assert.equal(await app.js(ask), 1);
  await at_home.stop();
}, {
  first: async () => {
    at_home = await server(own);
    process.env.ZK_HERE = own;
    settings({ serverUrl: at_home.origin });
  },
});

app('an address that can\'t be used says why', async (app) => {
  const connect = await servers(app);
  const stranger = await unproven();
  for (const [address, why] of [
    [home.origin.replace('http:', 'https:'), /doesn't use HTTPS/],
    [stranger.origin, /certificate isn't valid/],
    ['http://127.0.0.1:1', /Couldn't reach/],
  ]) {
    await connect(address);
    await until(`${why}`, () => app.servers(`${why}.test(document.body.innerText)`));
  }
  stranger.close();
  assert.equal(stranger.asked, 0, 'it was told nothing');
});

// ── What it looks like ──

app('the window, the question, the server window and the page without a server', async (app) => {
  await app.js(`void (document.body.innerHTML = '<style>body{margin:0;background:#0e1422;color:#dfe6f5;font:16px system-ui;display:grid;place-items:center;height:100vh}</style><p>The website of a made-up server</p>')`);
  await wait(500);
  screen('the window');
  const answer = app.js(`confirm('Delete this message? This cannot be undone.')`);
  await question(app);
  await wait(500);
  screen('a question');
  await app.press('Cancel');
  await answer;
  await servers(app);
  await wait(500);
  screen('the server window');
  await app.do('close servers');
  await home.stop();
  await app.js('void location.reload()');
  await until('the notice', () => app.js(`/reach/.test(document.body.innerText)`));
  await wait(500);
  screen('no server');
  await home.listen();
});

const INSTEAD = 'WEBVIEW2_BROWSER_EXECUTABLE_FOLDER';
app('without the web view it says what is missing', async (app) => {
  delete process.env[INSTEAD];
  await wait(4_000);
  screen('no web view');
  assert.equal(app.ended, false, 'somebody has to read it first');
  app.program.kill();
}, {
  first: () => void (process.env[INSTEAD] = join(scratch, 'nothing')),
});

// ── The file itself ──

test('the program says what it is', () => {
  const version = /^version = "(.*)"$/m.exec(readFileSync(new URL('../Cargo.toml', import.meta.url), 'utf8'))[1];
  const about = JSON.parse(powershell(`(Get-Item '${PROGRAM}').VersionInfo | Select-Object FileDescription, ProductName, ProductVersion, FileVersion, CompanyName, FileVersionRaw | ConvertTo-Json`));
  assert.deepEqual([about.FileDescription, about.ProductName, about.CompanyName], ['Zekktris', 'Zekktris', 'Zekktris']);
  assert.deepEqual([about.ProductVersion, about.FileVersion], [version, version]);
  assert.deepEqual([about.FileVersionRaw.Major, about.FileVersionRaw.Minor, about.FileVersionRaw.Build].join('.'), version);
});
