// The real window, with a made-up server behind it. Build it first: bash tests/build.sh
//   node --test tests/window.mjs
// On a Mac nobody sees or hears anything of it: the window is as small as a stamp and nearly invisible, microphone and
// camera are made up, and what would open in the browser is only written down. On Windows and Linux the window is a real
// one, and the mouse and the keys are too: run it on a computer that nobody needs in the meantime.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LINUX, MAC, SHUTS_DOWN, WAYLAND, WINDOWS, settings, start, until, wait, written } from './app.mjs';
import { NOTICE, app, at, crash, elsewhere, home, html, processOf, question, scratch, servers, unproven } from './made-up.mjs';

/** How a page speaks to the app, if it may. On Linux there is nothing that a page could find. */
const SPEAKS = WINDOWS ? 'chrome.webview' : 'webkit.messageHandlers.zekktris';
/** The tray's way out, and the system's. The Mac's has an entry in the menu bar for it. */
const ENDS = MAC ? ['Quit', 'Quit Zekktris'] : ['Quit', SHUTS_DOWN];
/** Who stands in a frame. Chromium doesn't tell the server's own frames from its page: they belong together. */
const strangers = () => (MAC ? [home, elsewhere] : [elsewhere]);

// ── What a page gets ──

app('the website finds the app, and the server knows it by its name', async (app) => {
  const names = await app.js('Object.keys(window.zekktris)');
  assert.equal(names.length, 10);
  const agent = {
    win32: /^Mozilla\/5\.0 \(Windows NT .* Chrome\/[\d.]+ Safari\/[\d.]+ Edg\/[\d.]+ zekktris-desktop\/\d+\.\d+\.\d+$/,
    linux: /^Mozilla\/5\.0 \(X11; Linux x86_64\) .* Chrome\/\d+\.0\.0\.0 zekktris-desktop\/\d+\.\d+\.\d+ Safari\/[\d.]+$/,
    darwin: /^Mozilla\/5\.0 \(Macintosh;.* Version\/\d+\.\d+ Safari\/[\d.]+ zekktris-desktop\/\d+\.\d+\.\d+$/,
  };
  assert.match(home.asked[0].agent, agent[process.platform]);
  assert.deepEqual(await app.js('window.zekktris.getServer()'), { url: home.origin, host: home.origin.slice(7), isDefault: false });
  assert.equal(await app.js('window.zekktris.getOnScreen()'), true);
  assert.equal(await app.js(`'PushManager' in window`), false);
  // On a Mac only the system's own browser may use passkeys.
  assert.equal(await app.js(`'PublicKeyCredential' in window`), !MAC);
});

app('a frame finds nothing of the app, whoever it belongs to, and nobody listens to it', async (app) => {
  const look = `<script>
    let sent = 'no way';
    try { ${SPEAKS}.postMessage('{"ask":"servers"}'); sent = 'sent'; } catch {}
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
  assert.ok(frames.every((f) => f.sent === (LINUX ? 'no way' : 'sent')), JSON.stringify(frames));
  assert.ok(!app.saw(/^ServerWindow/));
  await app.js('window.zekktris.openServerPicker()');
  await until('the server window', () => app.saw('ServerWindow(None)'));
});

app('only the server\'s own page gets the microphone and the camera', async (app) => {
  const ask = `navigator.mediaDevices.getUserMedia({ audio: true, video: true }).then((s) => s.getTracks().map((t) => t.kind + ' ' + t.label).sort().join(), (e) => e.name)`;
  const made_up = MAC ? /^audio Mock audio device 1,video Mock video device 1$/ : /^audio Fake [^,]+,video fake_device_0$/;
  assert.match(await app.js(ask), made_up);
  const page = `<script>${ask}.then((got) => parent.postMessage(got, '*'))</script>`;
  // On Windows a page can lend its rights to a frame, as in every browser. The website never does.
  const lent = WINDOWS ? '' : 'microphone *; camera *';
  for (const server of strangers()) {
    server.pages['/listens'] = (_, answer) => html(answer, page);
    const got = await app.js(`new Promise((done) => {
      onmessage = (e) => done(e.data);
      document.body.append(Object.assign(document.createElement('iframe'), { allow: '${lent}', src: '${server.origin}/listens' }));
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

app('a sound plays before anybody has clicked, as when a call comes in', async (app) => {
  // The head of a WAV file, and a fifth of a second of nothing.
  const head = Buffer.from('524946466406000057415645666d74201000000001000100401f0000401f0000010008006461746140060000', 'hex');
  const silence = `data:audio/wav;base64,${Buffer.concat([head, Buffer.alloc(1600, 128)]).toString('base64')}`;
  // The page does it by itself: what the app runs in it counts as a click.
  home.pages['/rings'] = (_, answer) => html(answer, `<script>
    const sound = new AudioContext();
    const late = new Promise((done) => setTimeout(done, 2000));
    window.plays = Promise.all([
      new Audio('${silence}').play().then(() => 'plays', (error) => error.name),
      Promise.race([sound.resume(), late]).then(() => sound.state),
    ]);
  </script>`);
  await app.js(`void (location.href = '/rings')`);
  await at(app, '/rings');
  assert.deepEqual(await app.js('window.plays'), ['plays', 'running']);
});

app('confirm and alert ask, and the page goes on with the answer', async (app) => {
  let answer = app.js(`confirm('Delete the event? This cannot be undone.')`);
  let [texts, buttons] = await question(app);
  // On a Mac the question stands above the rest.
  assert.equal(texts.sort().join(' '), 'Delete the event? This cannot be undone.');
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
  await until('no question any more', async () => !(await app.look()).question);
});

app('prompt asks for a text, where there is a dialog for it', async (app) => {
  let answer = app.js(`prompt('A name?', 'Sam')`);
  // The website never asks for one, and only the Mac has such a dialog.
  if (!MAC) return assert.equal(await answer, null);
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
  for (const server of strangers()) {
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
  await crash(app);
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
/** In pieces, so that there is something to see of it. `whole`: the last piece comes too. `pause`: before each of them. */
const slowly = (whole, { length = true, pause = 120 } = {}) => async (_, answer) => {
  answer.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-disposition': 'attachment; filename="report.bin"',
    ...(length && { 'content-length': SIZE }),
  });
  for (let n = 0; n < 10 && !answer.destroyed; n++) {
    await wait(pause);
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
  assert.ok(sizes.some((size) => size > 0 && size < SIZE) && sizes.at(-1) === SIZE, sizes.join());
  assert.deepEqual(sizes, sizes.toSorted((a, b) => a - b));
  assert.deepEqual(heard.at(-1), { id: heard[0].id, filename: 'report.bin', state: 'completed', received: SIZE, total: SIZE });
  const file = readFileSync(place);
  assert.ok(file.length === SIZE && file[0] === 0 && file[SIZE - 1] === 9);
  // The engine marks it as coming from the web, so the system looks at it before it runs as a program. On Linux none does.
  if (WINDOWS) assert.match(readFileSync(`${place}:Zone.Identifier`, 'utf8'), /ZoneId=3/);
  if (MAC) assert.match(execFileSync('xattr', ['-p', 'com.apple.quarantine', place]).toString(), /^[0-9a-f]{3}[13579bdf];/);
  await until('no bar any more', () => app.orders.at(-1) === 'Bar(None)');
  assert.equal(await app.js('location.pathname'), '/');
});

app('a file without a size is saved too', async (app) => {
  home.pages['/file'] = slowly(true, { length: false });
  await app.place(join(scratch, 'unknown.bin'));
  // The way the website offers a file in a chat.
  const heard = await app.js(save('/file', `Object.assign(link, { target: '_blank', rel: 'noopener noreferrer', download: '' });`));
  assert.equal(heard[0].total, 0);
  assert.equal(heard.at(-1).state, 'completed');
  assert.ok(app.saw('Bar(Unknown)'));
  assert.equal(readFileSync(join(scratch, 'unknown.bin')).length, SIZE);
});

for (const way of ENDS) app(`"${way}" in the middle of a file leaves nothing of it behind`, async (app) => {
  const name = `${way} ${process.pid}.bin`;
  const before = readdirSync(scratch);
  home.pages['/file'] = slowly(true, { pause: 2_000 });
  await app.place(join(scratch, name));
  await app.js(`void Object.assign(document.createElement('a'), { href: '/file', download: '' }).click()`);
  // On Windows and Linux it grows where it will lie, under another name.
  const growing = () => MAC
    ? readdirSync(join(tmpdir(), 'TemporaryItems'), { recursive: true }).filter((path) => path.endsWith(name))
    : readdirSync(scratch).filter((it) => !before.includes(it));
  await until('the file to grow', () => growing().length === 1);
  await app.quit(way);
  // On Windows the browser clears up, and it ends a moment after the app.
  if (WINDOWS) await until('nothing is left', () => !growing().length);
  assert.deepEqual([growing(), readdirSync(scratch).includes(name)], [[], false]);
});

app('a file that breaks off, or that nobody wants, leaves nothing behind', async (app) => {
  home.pages['/file'] = slowly(false);
  const place = join(scratch, 'broken.bin');
  await app.place(place);
  assert.equal((await app.js(save('/file'))).at(-1).state, 'interrupted');
  await app.place(null);
  assert.equal((await app.js(save('/file'))).at(-1).state, 'cancelled');
  assert.deepEqual(readdirSync(scratch).filter((name) => /broken|download/i.test(name)), []);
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
  assert.equal(elsewhere.wanted('/file'), 0, JSON.stringify(elsewhere.asked));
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
    <button style="position:fixed;inset:0;width:100%;height:100%" onclick="window.open('https://example.com/clicked', '_blank', 'noopener')">x</button>
    <script>
      window.open('https://example.com/alone');
      setTimeout(() => window.open('https://example.com/later'), 200);
      // One after another: nobody could use the computer any more.
      let times = 0;
      const again = setInterval(() => (location.href = ++times % 2 ? 'https://example.com/' + times : 'mailto:sam@example.com'), 20);
      setTimeout(() => (clearInterval(again), fetch('/opened')), 500);
    </script>`);
  await app.js(`void (location.href = '/opens')`);
  // Whoever asks the page something clicks in it, as far as the page can tell. So it says by itself how far it is.
  await until('the end of it', () => home.wanted('/opened'));
  await app.click();
  await until('the browser', () => outside(app).length);
  assert.deepEqual(outside(app), ['https://example.com/clicked']);
});

app('what the app tells a page is no click', async (app) => {
  home.pages['/waits'] = (_, answer) => html(answer, `<script>
    addEventListener('zekktris-desktop', (e) => {
      if (e.detail.word !== 'onScreen') return;
      window.open('https://example.com/told');
      fetch('/told');
    });
    addEventListener('load', () => fetch('/ready'));
  </script>`);
  await app.js(`void (location.href = '/waits')`);
  await until('the page', () => home.wanted('/ready'));
  await app.do('close');
  await until('the news that nobody sees it', () => home.wanted('/told') === 1);
  await app.do('reopen');
  await until('the news that somebody does', () => home.wanted('/told') === 2);
  await wait(300);
  assert.deepEqual(outside(app), []);
});

app('a frame sends nobody anywhere, until somebody clicks in it', async (app) => {
  // Chromium lets a frame move the window to another page of the same server, and doesn't say who it was.
  const away = ['https://example.com/location', ...(MAC ? [`${home.origin}/taken`] : [])];
  elsewhere.pages['/sends'] = (_, answer) => html(answer, `
    <a href="https://example.com/link" target="_blank" style="position:fixed;inset:0;right:50%">x</a>
    <a href="https://example.com/top" target="_top" style="position:fixed;inset:0;left:50%">x</a>
    <script>
      for (const a of document.querySelectorAll('a')) a.click();
      window.open('https://example.com/open');
      for (const to of ${JSON.stringify(away)})
        setTimeout(() => { try { top.location.href = to; } catch {} }, 100);
      setTimeout(() => parent.postMessage('done', '*'), 600);
    </script>`);
  home.pages['/framed'] = (_, answer) => html(answer, `
    <script>onmessage = (e) => (window.heard = e.data)</script>
    <iframe src="${elsewhere.origin}/sends" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe>`);
  await app.js(`void (location.href = '/framed')`);
  await until('the frame', () => app.js(`window.heard === 'done'`));
  assert.deepEqual(outside(app), []);
  const { size: [width, height] } = await app.look();
  await app.click(width / 4, height / 2);
  await until('the browser', () => outside(app).length);
  await app.click(width * 3 / 4, height / 2);
  await until('the browser again', () => outside(app).length > 1);
  assert.deepEqual(outside(app), ['https://example.com/link', 'https://example.com/top']);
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
  const words = await until('the notice', () => app.js(`${NOTICE} && document.body.innerText`));
  assert.match(words, /reach/);
  assert.equal(await app.js('typeof window.zekktris'), 'undefined');
  assert.match(await app.js(`document.querySelector('a').href`), new RegExp(`^${home.origin}/$`));
  await home.listen();
  await at(app, '/');
}, { first: () => home.stop() });

app('a port that no browser uses is named, and not an empty window', async (app) => {
  const notice = () => app.js(`document.body.innerText.includes('127.0.0.1:10080') && document.body.innerText`);
  const words = await until('the notice', notice);
  assert.match(words, /port/);
  assert.doesNotMatch(words, /by itself/);
  await app.js(`void document.querySelector('a').click()`);
  await wait(500);
  assert.ok(await notice(), 'it stays');
}, { of: { serverUrl: 'http://127.0.0.1:10080' }, first: () => {} });

const says = (app, words, ms) => until(`the notice ${words}`, () => app.js(`${words}.test(document.body.innerText)`), ms);

app('a server without https says so when it should have it', async (app) => {
  await says(app, /No secure connection to 127\.0\.0\.1:/);
}, { first: () => settings({ serverUrl: home.origin.replace('http:', 'https:') }) });

let stranger;
app('a server whose certificate nobody vouches for stays shut', async (app) => {
  // Now and then Windows takes its time.
  await says(app, /can't prove who it is/, 60_000);
  stranger.close();
  assert.equal(stranger.asked, 0, 'it was told nothing');
}, { first: async () => settings({ serverUrl: (stranger = await unproven()).origin }) });

app('where a server can\'t be reached another one can be chosen', async (app) => {
  await until('the notice', () => app.js(`/^Can't reach/.test(document.querySelector('h1')?.textContent)`));
  await app.size(900, 600);
  if (process.env.ZK_SEEN) await app.picture(`${process.env.ZK_SEEN}/cant-reach.png`);
  await app.js(`[...document.querySelectorAll('a')].find((a) => a.textContent === 'Choose another server').click()`);
  await until('the window for it', async () => (await app.look()).servers);
  await until('the server it uses now', () => app.servers(`document.getElementById('current')?.textContent === '127.0.0.1:1111'`));
}, { first: () => settings({ serverUrl: 'http://127.0.0.1:1111' }) });

app('"Try now" tries now', async (app) => {
  home.pages['/'] = (_, answer) => answer.writeHead(503).end();
  await app.js('void location.reload()');
  // On a Mac the page from before is still there, so nothing is said.
  if (MAC) {
    await wait(500);
    assert.equal(await app.js('location.href'), `${home.origin}/`);
    await crash(app);
  }
  await until('the notice', () => app.js(`${NOTICE} && /busy|503|answer/i.test(document.body.innerText)`));
  home.pages = {};
  await app.js(`document.querySelector('a').click()`);
  await until('the page', () => app.js(`location.href === '${home.origin}/'`), 4_000);
});

app('a page whose process is gone comes back where it was, but not forever', async (app) => {
  await app.js(`history.pushState(null, '', '/channel/5')`);
  await crash(app);
  await at(app, '/channel/5');
  await crash(app);
  // It stays for some seconds only, and a page that is gone answers nobody.
  await until('the notice', () => app.saw(/^Notice/));
  await until('the notice', () => app.js(`${NOTICE} && document.body.innerText`));
  assert.equal(await app.js(`document.querySelector('a').href`), `${home.origin}/`);
});

app('a page that hangs is loaded again after a while', async (app) => {
  const page = await processOf(app);
  const stop = async (ms) => {
    // Node can't stop another program on Windows for a while, but a page can keep itself busy.
    if (WINDOWS) await app.js(`void setTimeout(() => { for (const end = Date.now() + ${ms}; Date.now() < end; ); }, 100)`);
    else process.kill(page, 'SIGSTOP');
    await wait(200);
    await app.key('a');
  };
  // For a few seconds: nothing happens.
  await stop(6_000);
  await wait(6_000);
  if (!WINDOWS) process.kill(page, 'SIGCONT');
  await app.js('window.stays = 1');
  const since = Date.now();
  await stop(600_000);
  // Chromium notices it only when somebody does something, and it waits for some seconds itself.
  if (!MAC) await app.click();
  await until('the end of it', () => app.saw('EndPage'), 75_000);
  assert.ok(Date.now() - since >= 45_000, `${Date.now() - since} ms`);
  await at(app, '/');
  assert.equal(await app.js('window.stays'), null);
});

app('settings that were only half written are the built-in ones', async (app) => {
  await until('the start', () => app.saw('Show'));
  // Nothing is asked of zekktris.com: a test talks to nobody but this computer.
  assert.ok(app.saw('Open("https://zekktris.com/")'));
  assert.equal(home.asked.length, 0);
}, { first: () => settings(`{"serverUrl":"${home.origin}","windowBou`) });

// ── The server ──

/** The same computer under another name. */
const named = (server) => server.origin.replace('127.0.0.1', 'localhost');
/** The server at home sends everybody to another address. */
const moves = (to) => () => {
  home.pages['*'] = (request, answer) => answer.writeHead(302, { location: to() + request.url }).end();
};

app('a server that has moved is followed, and the app starts again', async (app) => {
  await until('a check', () => app.saw(`Check("${elsewhere.origin}")`));
  await app.gone;
  assert.ok(app.saw('StartAgain { hidden: false }'));
  assert.equal(written().serverUrl, elsewhere.origin);
}, { first: moves(() => elsewhere.origin) });

app('a server that moves while the app runs is followed when the page is loaded again', async (app) => {
  moves(() => elsewhere.origin)();
  await app.js('void location.reload()');
  await until('a check', () => app.saw(`Check("${elsewhere.origin}")`));
  await app.gone;
  assert.ok(app.saw('StartAgain { hidden: false }'));
  assert.equal(written().serverUrl, elsewhere.origin);
});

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
  const connect = await servers(app);
  elsewhere.pages['*'] = (_, answer) => answer.writeHead(404).end();
  await connect(elsewhere.origin);
  await until('the reason', () => app.servers(`/isn't a Zekktris server/.test(document.body.innerText)`));
  elsewhere.pages = {};
  await connect(elsewhere.origin);
  await app.gone;
  assert.equal(written().serverUrl, elsewhere.origin);
  assert.ok(app.saw('StartAgain { hidden: false }'));
});

// ── The window ──

app('closing hides it, and a click on its icon brings it back', async (app) => {
  await app.js(`(window.heard = [], window.zekktris.onOnScreenChange((is) => window.heard.push(is)))`);
  await app.do('close');
  await until('a hidden window', async () => !(await app.look()).visible);
  await until('the first word', () => app.js('window.heard.length'));
  await app.do('reopen');
  await until('the window', async () => (await app.look()).visible);
  assert.deepEqual(await until('both', () => app.js('window.heard.length === 2 && window.heard')), [false, true]);
});

const heard = [];
app('hidden, the page works on and hears what arrives', async () => {
  await until('the first message', () => heard.length);
  // Nobody talks to the app in the meantime: that alone would wake the page. WebKit stops one that is hidden after six
  // seconds, if nobody tells it not to.
  await wait(13_000);
  const [first, ...later] = heard.slice(-6);
  assert.ok(heard.length >= 12, `it answered ${heard.length} of 14 messages`);
  assert.ok(later.every((message) => message.late < 1_000), JSON.stringify(later));
  // Ten a second, if the computer has nothing else to do.
  assert.ok(later.at(-1).ticks - first.ticks >= 35, JSON.stringify([first, ...later]));
}, {
  given: ['--hidden'],
  first() {
    home.pages['/'] = (_, answer) => html(answer, `<script>
      let ticks = 0;
      setInterval(() => ticks++, 100);
      new EventSource('/news').onmessage = (e) => fetch('/heard?' + e.data + '&' + ticks);
    </script>`);
    home.pages['/news'] = (request, answer) => {
      answer.writeHead(200, { 'content-type': 'text/event-stream' });
      const news = setInterval(() => answer.write(`data: ${Date.now()}\n\n`), 1_000);
      request.socket.on('close', () => clearInterval(news));
    };
    home.pages['/heard'] = (request, answer) => {
      const [sent, ticks] = request.url.split('?')[1].split('&').map(Number);
      heard.push({ late: Date.now() - sent, ticks });
      answer.end();
    };
  },
});

app('it opens at its old place, and stays hidden when it starts at login', async (app) => {
  const look = await app.look();
  // With Wayland only the desktop knows where a window is, and puts it somewhere itself.
  assert.deepEqual([look.at, look.size, look.visible], [WAYLAND ? null : [140, 90], [700, 650], false]);
  await wait(1_500);
  // Nobody moved it, so nothing is written.
  assert.ok(!app.saw('Save'));
}, { given: ['--hidden'], of: { windowBounds: { x: 140, y: 90, width: 700, height: 650 } } });

app('a place on a screen that is gone is the middle of this one', async (app) => {
  const { at, size, screens } = await app.look();
  assert.deepEqual(size, [700, 650]);
  // While the screens are asleep nobody knows them, and the window stays where it was.
  if (WAYLAND) assert.equal(at, null);
  else if (screens) assert.ok(at[0] > 0 && at[0] < 3_000 && at[1] > 0 && at[1] < 2_000, at.join());
  else assert.deepEqual(at, [9_000, 9_000]);
}, { given: ['--hidden'], of: { windowBounds: { x: 9_000, y: 9_000, width: 700, height: 650 } } });

for (const way of ENDS) app(`the page hears of "${way}" and has a last word, as in a browser`, async (app) => {
  home.pages['/bye'] = (_, answer) => answer.end();
  await app.js(`void addEventListener('pagehide', () => navigator.sendBeacon('/bye'))`);
  // It waits for the answer, and the app doesn't.
  app.js(`confirm('Really?')`).catch(() => {});
  await question(app);
  await app.quit(way);
  await until('its last word', () => home.wanted('/bye') === 1);
});

for (const way of ENDS) app(`what the website has just stored is there at the next start, after "${way}"`, async (app) => {
  home.pages['/in'] = (_, answer) => answer.writeHead(200, { 'set-cookie': 'session=yes; Max-Age=600; HttpOnly; SameSite=Lax; Path=/' }).end();
  // So much isn't written by chance before the end. Once the answer is here, all of it has left the page.
  await app.js(`(localStorage.setItem('kept', 'x'.repeat(1_000_000)), fetch('/in').then(() => true))`);
  await app.quit(way);
  const again = start();
  try {
    await at(again, '/');
    assert.equal(await again.js(`localStorage.getItem('kept')?.length`), 1_000_000);
    assert.equal(home.asked.at(-1).cookie, 'session=yes');
    await again.js('localStorage.clear()');
  } finally {
    await again.end();
  }
});

app('without a network the website is there as it was stored', async (app) => {
  home.pages['/sw.js'] = (_, answer) =>
    answer.writeHead(200, { 'content-type': 'text/javascript' }).end(`
      oninstall = (e) => e.waitUntil(caches.open('shell').then((kept) => kept.add('/')));
      onfetch = (e) => e.respondWith(fetch(e.request).catch(() => caches.match('/')));
    `);
  await app.js(`navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => true)`);
  await app.end();
  await home.stop();
  const again = start();
  try {
    await until('the stored page', () => again.js(`location.href === '${home.origin}/' && document.querySelector('h1').innerText === '/'`));
    assert.ok(!again.saw(/^Notice/));
    await again.js(`navigator.serviceWorker.getRegistration().then((worker) => worker.unregister()).then(() => caches.delete('shell'))`);
  } finally {
    await again.end();
    await home.listen();
  }
});
