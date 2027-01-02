// The real window on this Mac, with a made-up server behind it. Build it first: bash tests/build.sh
//   node --test tests/window.mjs
// Nobody sees or hears anything of it: the window is as small as a stamp and nearly invisible, microphone and camera are
// made up, and what would open in the browser is only written down.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { forget, settings, start, until, wait, written } from './app.mjs';

// ── A made-up server ──

/** `pages`: what it answers, by path. Without an entry: a small page. `asked`: who wanted what. */
async function server(port = 0) {
  const it = { asked: [], pages: {}, open: new Set() };
  const http = createServer((request, answer) => {
    it.asked.push({ path: request.url, cookie: request.headers.cookie ?? '', agent: request.headers['user-agent'] });
    const page = it.pages[request.url.split('?')[0]] ?? it.pages['*'];
    if (page) return page(request, answer);
    if (request.url === '/api/v1/instance/info') return json(answer, { software: 'zekktris' });
    html(answer, `<title>At home</title><h1>${request.url}</h1>`);
  });
  http.on('connection', (socket) => it.open.add(socket.on('close', () => it.open.delete(socket))));
  it.listen = () => new Promise((done) => http.listen(it.port ?? port, '127.0.0.1', done));
  it.stop = () => new Promise((done) => (http.close(done), it.open.forEach((socket) => socket.destroy())));
  await it.listen();
  it.port = http.address().port;
  it.origin = `http://127.0.0.1:${it.port}`;
  it.wanted = (path) => it.asked.filter((a) => a.path === path).length;
  return it;
}
const html = (answer, body) => answer.writeHead(200, { 'content-type': 'text/html' }).end(body);
const json = (answer, body) => answer.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));

const scratch = mkdtempSync(join(tmpdir(), 'zk-window-'));
let home, elsewhere;
before(async () => {
  home = await server();
  elsewhere = await server();
});
after(async () => {
  await Promise.all([home.stop(), elsewhere.stop()]);
  rmSync(scratch, { recursive: true });
  forget();
});

/**
 * One start of the app, at the made-up server. It ends with the test, also when that fails. `given`: what it is started
 * with. `of`: its settings. `first`: done before it starts; then the test doesn't wait for the page.
 */
function app(name, run, { given = [], of = {}, first } = {}) {
  test(name, { timeout: 120_000 }, async () => {
    home.pages = {};
    elsewhere.pages = {};
    home.asked.length = 0;
    forget();
    settings({ serverUrl: home.origin, ...of });
    await first?.();
    const app = start(...given);
    try {
      if (!first) await at(app, '/');
      await run(app);
      assert.equal(app.complaints, '');
    } catch (error) {
      error.message += `\n${app.orders.slice(-12).join('\n')}\n${app.complaints}`;
      throw error;
    } finally {
      await app.end();
    }
  });
}
/** The same computer under another name. */
const named = (server) => server.origin.replace('127.0.0.1', 'localhost');
const at = (app, path) =>
  until(`the page ${path}`, () => app.js(`document.readyState === 'complete' && location.href === ${JSON.stringify(home.origin + path)}`));
const question = (app) => until('a question', async () => (await app.look()).question);

// ── What a page gets ──

app('the website finds the app, and the server knows it by its name', async (app) => {
  const names = await app.js('Object.keys(window.zekktris)');
  assert.equal(names.length, 10);
  assert.match(home.asked[0].agent, /^Mozilla\/5\.0 \(Macintosh;.* Version\/\d+\.\d+ Safari\/[\d.]+ zekktris-desktop\/\d+\.\d+\.\d+$/);
  assert.deepEqual(await app.js('window.zekktris.getServer()'), { url: home.origin, host: home.origin.slice(7), isDefault: false });
  assert.equal(await app.js('window.zekktris.getOnScreen()'), true);
  assert.equal(await app.js(`'PublicKeyCredential' in window || 'PushManager' in window`), false);
});

app('a frame finds nothing of the app, whoever it belongs to, and nobody listens to it', async (app) => {
  const look = `<script>
    let sent = 'no way';
    try { webkit.messageHandlers.zekktris.postMessage('{"ask":"servers"}'); sent = 'sent'; } catch {}
    parent.postMessage({ name: NAME, app: typeof window.zekktris, sent }, '*');
  </script>`;
  home.pages['/frame'] = (_, answer) => html(answer, look.replace('NAME', '"own"'));
  elsewhere.pages['/frame'] = (_, answer) => html(answer, look.replace('NAME', '"other"'));
  const frames = await app.js(`new Promise((done) => {
    const heard = [];
    onmessage = (e) => { heard.push(e.data); if (heard.length === 4) setTimeout(() => done(heard), 500); };
    const add = (more) => document.body.append(Object.assign(document.createElement('iframe'), more));
    add({ src: '/frame' });
    add({ src: '${elsewhere.origin}/frame' });
    add({ srcdoc: ${JSON.stringify(look.replace('NAME', '"written"')).replaceAll('</', '<\\/')} });
    add({ sandbox: 'allow-scripts', src: '/frame?sandbox' });
  })`);
  assert.deepEqual(frames.map((f) => f.app), ['undefined', 'undefined', 'undefined', 'undefined']);
  // They could speak, but the app looks at who does.
  assert.ok(frames.every((f) => f.sent === 'sent'), JSON.stringify(frames));
  assert.ok(!app.saw(/^ServerWindow/));
  await app.js('window.zekktris.openServerPicker()');
  await until('the server window', () => app.saw('ServerWindow(None)'));
});

app('only the server\'s own page gets the microphone and the camera', async (app) => {
  const ask = `navigator.mediaDevices.getUserMedia({ audio: true, video: true }).then((s) => s.getTracks().map((t) => t.kind + ' ' + t.label).sort().join(), (e) => e.name)`;
  assert.match(await app.js(ask), /^audio Mock audio device 1,video Mock video device 1$/);
  const page = `<script>${ask}.then((got) => parent.postMessage(got, '*'))</script>`;
  for (const server of [home, elsewhere]) server.pages['/listens'] = (_, answer) => html(answer, page);
  for (const server of [home, elsewhere]) {
    const got = await app.js(`new Promise((done) => {
      onmessage = (e) => done(e.data);
      document.body.append(Object.assign(document.createElement('iframe'), { allow: 'microphone *; camera *', src: '${server.origin}/listens' }));
    })`);
    assert.equal(got, 'NotAllowedError');
  }
});

app('a page can hand a key to a worker, as in an encrypted call', async (app) => {
  home.pages['/worker.js'] = (_, answer) =>
    answer.writeHead(200, { 'content-type': 'text/javascript' }).end(`onmessage = async (e) => {
      const text = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: e.data.iv }, e.data.key, e.data.text);
      postMessage(new TextDecoder().decode(text));
    }`);
  const read = await app.js(`(async () => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const text = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode('a secret'));
    const worker = new Worker('/worker.js');
    const answer = new Promise((done) => { worker.onmessage = (e) => done(e.data); worker.onmessageerror = () => done('lost'); });
    worker.postMessage({ key, iv, text });
    return answer;
  })()`);
  assert.equal(read, 'a secret');
});

// ── Questions ──

app('confirm, alert and prompt ask, and the page goes on with the answer', async (app) => {
  let answer = app.js(`confirm('Delete the event? This cannot be undone.')`);
  let [texts, buttons] = await question(app);
  assert.deepEqual(texts.sort(), ['Delete the event?', 'This cannot be undone.']);
  assert.deepEqual(buttons.sort(), ['Cancel', 'OK']);
  await app.press('OK');
  assert.equal(await answer, true);

  answer = app.js(`confirm('Again?')`);
  await question(app);
  await app.press('Cancel');
  assert.equal(await answer, false);

  answer = app.js(`alert('Done.')`);
  assert.deepEqual((await question(app))[1], ['OK']);
  await app.press('OK');
  assert.equal(await answer, null);

  answer = app.js(`prompt('A name?', 'Sam')`);
  await question(app);
  await app.press('OK');
  assert.equal(await answer, 'Sam');

  answer = app.js(`prompt('A name?')`);
  await question(app);
  await app.write('Kim');
  await app.press('OK');
  assert.equal(await answer, 'Kim');

  answer = app.js(`prompt('A name?')`);
  await question(app);
  await app.press('Cancel');
  assert.equal(await answer, null);
  await until('no question any more', async () => !(await app.look()).question);
});

app('a frame can\'t ask anything in the name of the server', async (app) => {
  for (const server of [home, elsewhere]) {
    server.pages['/asks'] = (_, answer) => html(answer, `<script>parent.postMessage([confirm('Your password?'), prompt('Your password?')], '*')</script>`);
    const got = await app.js(`new Promise((done) => {
      onmessage = (e) => done(e.data);
      document.body.append(Object.assign(document.createElement('iframe'), { src: '${server.origin}/asks' }));
    })`);
    assert.deepEqual(got, [false, null]);
    assert.equal((await app.look()).question, null);
  }
});

app('a page that dies while it asks leaves no question behind', async (app) => {
  const answer = app.js(`confirm('Still there?')`).catch(() => 'gone');
  await question(app);
  process.kill((await app.look()).process, 'SIGKILL');
  assert.equal(await answer, 'gone');
  await at(app, '/');
  await until('no question any more', async () => !(await app.look()).question);
});

// ── Files ──

const choose = `new Promise((done) => {
  const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true });
  input.onchange = () => Promise.all([...input.files].map(async (f) => f.name + ': ' + (await f.text()))).then(done);
  input.oncancel = () => done('cancelled');
  input.click();
})`;

app('files can be chosen, or not', async (app) => {
  const files = ['a.txt', 'b.txt'].map((name) => join(scratch, name));
  files.forEach((file) => writeFileSync(file, `inside ${file.slice(-5)}`));
  await app.files(files);
  assert.deepEqual(await app.js(choose), ['a.txt: inside a.txt', 'b.txt: inside b.txt']);
  await app.files(null);
  assert.equal(await app.js(choose), 'cancelled');
});

/** Saves `address` to `place`. Gives what the page was told of it. */
const save = (address, more = '') => `new Promise((done) => {
  const heard = [];
  const stop = window.zekktris.onDownloadProgress((p) => { heard.push(p); if (p.state !== 'progressing') { stop(); done(heard); } });
  const link = Object.assign(document.createElement('a'), { href: ${JSON.stringify(address)} });
  ${more}
  document.body.append(link);
  link.click();
})`;
const SIZE = 3_000_000;
/** In pieces, so that there is something to see of it. `whole`: the last piece comes too. */
const slowly = (whole, length = true) => async (_, answer) => {
  answer.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-disposition': 'attachment; filename="report.bin"',
    ...(length && { 'content-length': SIZE }),
  });
  for (let n = 0; n < 10; n++) {
    await wait(120);
    if (n === 5 && !whole) return answer.destroy();
    answer.write(Buffer.alloc(SIZE / 10, n));
  }
  answer.end();
};

app('a file is saved with progress, and takes its place when it is whole', async (app) => {
  home.pages['/file'] = slowly(true);
  const place = join(scratch, 'saved.bin');
  writeFileSync(place, 'the old one');
  await app.place(place);
  const saving = app.js(save('/file'));
  await until('the first progress', () => app.saw(/^Bar\(Part/));
  assert.equal(readFileSync(place, 'utf8'), 'the old one');
  const heard = await saving;
  const sizes = heard.map((p) => p.received);
  assert.ok(heard.length >= 3 && heard.length <= 9, `it heard ${heard.length} times`);
  assert.ok(sizes[1] > 0 && sizes[1] < SIZE && sizes.at(-1) === SIZE, sizes.join());
  assert.deepEqual(sizes, sizes.toSorted((a, b) => a - b));
  assert.deepEqual(heard.at(-1), { id: heard[0].id, filename: 'report.bin', state: 'completed', received: SIZE, total: SIZE });
  const file = readFileSync(place);
  assert.ok(file.length === SIZE && file[0] === 0 && file[SIZE - 1] === 9);
  // WebKit marks it as coming from the web, so macOS looks at it before it runs as a program.
  assert.match(execFileSync('xattr', ['-p', 'com.apple.quarantine', place]).toString(), /^[0-9a-f]{3}[13579bdf];/);
  await until('no bar any more', () => app.orders.at(-1) === 'Bar(None)');
  assert.equal(await app.js('location.pathname'), '/');
});

app('a file without a size is saved too', async (app) => {
  home.pages['/file'] = slowly(true, false);
  await app.place(join(scratch, 'unknown.bin'));
  // The way the website offers a file in a chat.
  const heard = await app.js(save('/file', `Object.assign(link, { target: '_blank', rel: 'noopener noreferrer', download: '' });`));
  assert.equal(heard[0].total, 0);
  assert.equal(heard.at(-1).state, 'completed');
  assert.ok(app.saw('Bar(Unknown)'));
  assert.equal(readFileSync(join(scratch, 'unknown.bin')).length, SIZE);
});

app('a file that breaks off, or that nobody wants, leaves nothing behind', async (app) => {
  home.pages['/file'] = slowly(false);
  const place = join(scratch, 'broken.bin');
  await app.place(place);
  assert.equal((await app.js(save('/file'))).at(-1).state, 'interrupted');
  await app.place(null);
  assert.equal((await app.js(save('/file'))).at(-1).state, 'cancelled');
  assert.deepEqual(readdirSync(scratch).filter((name) => name.includes('broken')), []);
  assert.equal(await app.js('location.pathname'), '/');
});

app('a file the page made itself is saved', async (app) => {
  await app.place(join(scratch, 'made.txt'));
  const heard = await app.js(save('', `link.href = URL.createObjectURL(new Blob(['a secret'])); link.download = 'made.txt';`));
  assert.equal(heard.at(-1).state, 'completed');
  assert.equal(heard[0].filename, 'made.txt');
  assert.equal(readFileSync(join(scratch, 'made.txt'), 'utf8'), 'a secret');
});

app('another server\'s file is the browser\'s', async (app) => {
  await app.js(`(() => { document.body.innerHTML = '<a href="${elsewhere.origin}/file" download>x</a>'; document.querySelector('a').click(); })()`);
  await until('the browser', () => app.saw(`Outside("${elsewhere.origin}/file")`));
  assert.equal(elsewhere.wanted('/file'), 0);
});

// ── Where a page may go ──

/** What would have opened in the browser. */
const outside = (app) => app.orders.flatMap((order) => /^Outside\("(.*)"\)$/.exec(order)?.[1] ?? []);

app('other addresses open in the browser, and the website stays', async (app) => {
  const click = (html) => app.js(`(() => { document.body.innerHTML = ${JSON.stringify(html)}; document.querySelector('a').click(); })()`);
  await app.js('window.stays = 1');
  await click('<a href="https://example.com/a">x</a>');
  await click('<a href="https://example.com/b" target="_blank">x</a>');
  await click(`<a href="${home.origin}/c" target="_blank">x</a>`);
  await click('<a href="mailto:sam@example.com">x</a>');
  await app.js(`void (location.href = 'https://example.com/d')`);
  const expected = ['https://example.com/a', 'https://example.com/b', `${home.origin}/c`, 'mailto:sam@example.com', 'https://example.com/d'];
  await until('the browser', () => outside(app).length === expected.length);
  assert.deepEqual(outside(app), expected);
  assert.equal(await app.js('window.stays'), 1);
});

app('a script opens the browser only after a click', async (app) => {
  home.pages['/opens'] = (_, answer) => html(answer, `
    <button style="position:fixed;inset:0;width:100%" onclick="window.open('https://example.com/clicked', '_blank', 'noopener')">x</button>
    <script>window.open('https://example.com/alone'); setTimeout(() => window.open('https://example.com/later'), 200);</script>`);
  await app.js(`void (location.href = '/opens')`);
  await at(app, '/opens');
  await wait(500);
  await app.click();
  await until('the browser', () => outside(app).length);
  assert.deepEqual(outside(app), ['https://example.com/clicked']);
});

app('a frame sends nobody anywhere, until somebody clicks in it', async (app) => {
  elsewhere.pages['/sends'] = (_, answer) => html(answer, `
    <a href="https://example.com/link" target="_blank" style="position:fixed;inset:0">x</a>
    <a href="https://example.com/top" target="_top">x</a>
    <script>
      for (const a of document.querySelectorAll('a')) a.click();
      window.open('https://example.com/open');
      for (const to of ['https://example.com/location', '${home.origin}/taken'])
        setTimeout(() => { try { top.location.href = to; } catch {} }, 100);
      setTimeout(() => parent.postMessage('done', '*'), 600);
    </script>`);
  home.pages['/framed'] = (_, answer) => html(answer, `
    <script>onmessage = (e) => (window.heard = e.data)</script>
    <iframe src="${elsewhere.origin}/sends" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe>`);
  await app.js(`void (location.href = '/framed')`);
  await until('the frame', () => app.js(`window.heard === 'done'`));
  assert.deepEqual(outside(app), []);
  await app.click();
  await until('the browser', () => outside(app).length);
  assert.deepEqual(outside(app), ['https://example.com/link']);
  assert.equal(await app.js('location.pathname'), '/framed');
});

app('nothing on this computer opens, and no other program', async (app) => {
  await app.js('window.stays = 1');
  const local = join(scratch, 'page.html');
  writeFileSync(local, 'x');
  for (const address of [`file://${local}`, 'about:blank', 'data:text/html,x', 'ssh://example.com', 'zekktris://channel/1', 'javascript:void(document.title="ran")']) {
    await app.js(`void (location.href = ${JSON.stringify(address)})`);
    await app.js(`void window.open(${JSON.stringify(address)})`);
  }
  await app.js(`void (location.href = URL.createObjectURL(new Blob(['<h1>x</h1>'], { type: 'text/html' })))`);
  await wait(500);
  assert.equal(await app.js('window.stays'), 1);
  assert.equal(await app.js('location.href'), `${home.origin}/`);
  assert.deepEqual(app.orders.filter((o) => /^(Outside|Notice|ServerWindow)/.test(o)), []);
});

// ── Links ──

app('a link opens in the website without loading it again', async (app) => {
  await app.js(`(window.stays = 1, addEventListener('popstate', () => (window.went = location.pathname)))`);
  await app.link('zekktris://channel/397?x=1');
  await until('the place', () => app.js(`window.went === '/channel/397'`));
  assert.equal(await app.js('window.stays'), 1);
  assert.equal(home.wanted('/channel/397'), 0);
});

app('a link that starts the app is where it begins', async (app) => {
  await at(app, '/channel/7');
  assert.equal(home.wanted('/'), 0);
}, { given: ['zekktris://channel/7'], first: () => {} });

app('a second start hands over its link and ends', async (app) => {
  await app.do('close');
  await until('a hidden window', async () => !(await app.look()).visible);
  const second = start('zekktris://channel/9');
  assert.deepEqual(await second.gone, { code: 0, signal: null });
  await until('the place', () => app.js(`location.pathname === '/channel/9'`));
  assert.equal((await app.look()).visible, true);
  const third = start();
  assert.deepEqual(await third.gone, { code: 0, signal: null });
  assert.ok((await app.look()).visible);
});

// ── When something goes wrong ──

app('a server that can\'t be reached is tried again until it is there', async (app) => {
  const words = await until('the notice', () => app.js(`location.href === 'about:blank' && document.body.innerText`));
  assert.match(words, /reach/);
  assert.equal(await app.js('typeof window.zekktris'), 'undefined');
  assert.match(await app.js(`document.querySelector('a').href`), new RegExp(`^${home.origin}/$`));
  await home.listen();
  await at(app, '/');
}, { first: () => home.stop() });

app('"Try now" tries now', async (app) => {
  home.pages['/'] = (_, answer) => answer.writeHead(503).end();
  await app.js('void location.reload()');
  await wait(500);
  // The page from before is still there, so nothing is said.
  assert.equal(await app.js('location.href'), `${home.origin}/`);
  process.kill((await app.look()).process, 'SIGKILL');
  await until('the notice', () => app.js(`location.href === 'about:blank' && /busy|503|answer/i.test(document.body.innerText)`));
  home.pages = {};
  await app.js(`document.querySelector('a').click()`);
  await until('the page', () => app.js(`location.href === '${home.origin}/'`), 4_000);
});

app('a page whose process is gone comes back where it was, but not forever', async (app) => {
  await app.js(`history.pushState(null, '', '/channel/5')`);
  process.kill((await app.look()).process, 'SIGKILL');
  await at(app, '/channel/5');
  process.kill((await app.look()).process, 'SIGKILL');
  await until('the notice', () => app.js(`location.href === 'about:blank' && document.body.innerText`));
  assert.equal(await app.js(`document.querySelector('a').href`), `${home.origin}/`);
});

app('a page that hangs is loaded again after a while', async (app) => {
  const stop = async () => {
    const { process: page } = await app.look();
    process.kill(page, 'SIGSTOP');
    await app.key('a');
    return page;
  };
  // For a few seconds: nothing happens.
  const page = await stop();
  await wait(6_000);
  process.kill(page, 'SIGCONT');
  await app.js('1');
  const since = Date.now();
  await stop();
  await until('the end of it', () => app.saw('EndPage'), 60_000);
  assert.ok(Date.now() - since >= 45_000, `${Date.now() - since} ms`);
  await at(app, '/');
  assert.notEqual((await app.look()).process, page);
});

app('settings that were only half written are the built-in ones', async (app) => {
  await until('the start', () => app.saw('Show'));
  // Nothing is asked of zekktris.com: a test talks to nobody but this computer.
  assert.ok(app.saw('Open("https://zekktris.com/")'));
  assert.equal(home.asked.length, 0);
}, { first: () => settings(`{"serverUrl":"${home.origin}","windowBou`) });

// ── The server ──

/** The server at home sends everybody to another address. */
const moves = (to) => () => {
  home.pages['*'] = (request, answer) => answer.writeHead(302, { location: to() + request.url }).end();
};

app('a server that has moved is followed, and the app starts again', async (app) => {
  await until('a check', () => app.saw(`Check("${elsewhere.origin}")`));
  await app.gone;
  assert.ok(app.saw('StartAgain'));
  assert.equal(written().serverUrl, elsewhere.origin);
}, { first: moves(() => elsewhere.origin) });

app('a server that sends the app to another one asks first', async (app) => {
  const other = named(elsewhere);
  await until('the server window', () => app.servers('!!window.zekktrisServer'));
  assert.equal((await app.look()).visible, false);
  const words = await app.servers('document.body.innerText');
  assert.ok(words.includes(other.slice(7)), words);
  await app.do('close servers');
  await app.gone;
  assert.equal(written().serverUrl, home.origin);
}, { first: moves(() => named(elsewhere)) });

app('another server can be chosen', async (app) => {
  await app.js('window.zekktris.openServerPicker()');
  await until('the server window', () => app.servers('!!document.querySelector("input")'));
  const connect = (to) => app.servers(`(() => { const i = document.querySelector('input'); i.value = ${JSON.stringify(to)}; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#connect').click(); })()`);
  elsewhere.pages['*'] = (_, answer) => answer.writeHead(404).end();
  await connect(elsewhere.origin);
  await until('the reason', () => app.servers(`/isn't a Zekktris server/.test(document.body.innerText)`));
  elsewhere.pages = {};
  await connect(elsewhere.origin);
  await app.gone;
  assert.equal(written().serverUrl, elsewhere.origin);
  assert.ok(app.saw('StartAgain'));
});

// ── The window ──

app('closing hides it, and a click in the Dock brings it back', async (app) => {
  await app.js(`(window.heard = [], window.zekktris.onOnScreenChange((is) => window.heard.push(is)))`);
  await app.do('close');
  await until('a hidden window', async () => !(await app.look()).visible);
  await app.do('reopen');
  await until('the window', async () => (await app.look()).visible);
  assert.deepEqual(await until('both', () => app.js('window.heard.length === 2 && window.heard')), [false, true]);
});

app('it opens at its old place, and stays hidden when it starts at login', async (app) => {
  const look = await app.look();
  assert.deepEqual([look.at, look.size, look.visible], [[140, 90], [700, 650], false]);
  await wait(1_500);
  // Nobody moved it, so nothing is written.
  assert.ok(!app.saw('Save'));
}, { given: ['--hidden'], of: { windowBounds: { x: 140, y: 90, width: 700, height: 650 } } });

app('a place on a screen that is gone is the middle of this one', async (app) => {
  const { at, size, screens } = await app.look();
  assert.deepEqual(size, [700, 650]);
  // While the screens are asleep nobody knows them, and the window stays where it was.
  if (screens) assert.ok(at[0] > 0 && at[0] < 3_000 && at[1] > 0 && at[1] < 2_000, at.join());
  else assert.deepEqual(at, [9_000, 9_000]);
}, { given: ['--hidden'], of: { windowBounds: { x: 9_000, y: 9_000, width: 700, height: 650 } } });

app('what the website keeps is there after a new start', async (app) => {
  home.pages['/in'] = (_, answer) => answer.writeHead(200, { 'set-cookie': 'session=yes; Max-Age=600; HttpOnly; SameSite=Lax; Path=/' }).end();
  await app.js(`fetch('/in').then(() => localStorage.setItem('kept', 'yes'))`);
  await wait(500);
  await app.end();
  const again = start();
  try {
    await until('the page', () => again.js(`localStorage.getItem('kept') === 'yes'`));
    assert.equal(home.asked.at(-1).cookie, 'session=yes');
    await again.js('localStorage.clear()');
  } finally {
    await again.end();
  }
});
