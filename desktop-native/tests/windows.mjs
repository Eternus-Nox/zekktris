// What only Windows has: keys that a browser would take for itself, its dialogs, its full screen, and a server at home
// without https. Build the app first: cargo build --features stand-in
//   node --test tests/windows.mjs
// The mouse and the keys are real: run it on a computer that nobody needs in the meantime.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PROGRAM, colourAt, screen, settings, until, wait, written } from './app.mjs';
import { app, at, crash, home, powershell, question, scratch, server, servers, unproven } from './made-up.mjs';

// ── Keys ──

app('Ctrl+R loads the website again, and F5 only where it isn\'t there', async (app) => {
  await app.js(`void (window.keys = [], addEventListener('keydown', (e) => keys.push(e.key)))`);
  await app.key('F5');
  await until('the page hears F5', async () => String(await app.js('keys')) === 'F5');
  await app.key('Ctrl+R');
  await until('the page again', () => home.wanted('/') === 2);
  await at(app, '/');
  await home.stop();
  await app.key('Ctrl+R');
  await until('the notice', () => app.js(`/^Can't reach/.test(document.querySelector('h1')?.textContent)`));
  await home.listen();
  // It would also try again by itself, but later.
  await app.key('F5');
  await until('the website', () => home.wanted('/') === 3, 2_000);
});

app('Alt and F10 open no menu that would take the next letter', async (app) => {
  await app.js(`void (document.body.innerHTML = '<textarea style="position:fixed;inset:32px 0 0;width:100%"></textarea>', document.querySelector('textarea').focus())`);
  for (const key of ['Alt', 'F10', 'Alt']) {
    await app.key(key);
    await wait(300);
    await app.key('a');
    await wait(300);
  }
  await until('three letters', async () => (await app.js(`document.querySelector('textarea').value`)) === 'aaa');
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
  await app.key('Ctrl+R');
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
  await app.js(`void (window.keys = [], addEventListener('keydown', (e) => e.key.length > 1 || keys.push(e.key)))`);
  for (const letter of 'MW') {
    await app.key(`Ctrl+Shift+${letter}`);
    await until(`the page hears ${letter}`, async () => (await app.js('keys.at(-1)')) === letter);
  }
  const { minimized, visible } = await app.look();
  assert.deepEqual([minimized, visible], [false, true], 'with Shift they are the page\'s');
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

/** What the menu at this place offers, by the browser's own names. "-" is a line. */
async function offered(app, x, y, where) {
  app.orders.length = 0;
  await app.rightClick(x, y, where);
  await until('a menu', () => app.saw(/^Offers/));
  // Until it can be seen.
  await wait(500);
  return app.orders.find((order) => /^Offers/.test(order)).slice('Offers('.length, -1);
}
const put = (app, html) => app.js(`void (document.body.innerHTML = ${JSON.stringify(html)})`);

app('the right mouse button offers what belongs to text, and nothing else', async (app) => {
  await put(app, '<a href="/x" style="position:fixed;inset:32px 0 0">a link</a>');
  assert.equal(await offered(app), '');
  await put(app, `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=" style="position:fixed;inset:32px 0 0;width:100%;height:100%">`);
  assert.equal(await offered(app), '');
  await put(app, '<textarea autofocus spellcheck="true" style="position:fixed;inset:32px 0 0;width:100%">a word or two</textarea>');
  await app.js(`void document.querySelector('textarea').select()`);
  assert.equal(await offered(app, 40, 44), 'cut copy paste - selectAll');
  screen('the menu');
  await app.key('Esc');
  // A text to read: of it all is selected, too.
  await put(app, '<p style="position:fixed;left:20px;top:50px;font-size:40px">read <b>this</b></p>');
  await app.js(`void getSelection().selectAllChildren(document.querySelector('b'))`);
  assert.match(await offered(app, 130, 110), /^copy (all|selectAll)$/);
  screen('the menu of a text');
  for (const key of ['Down', 'Down', 'Enter']) await app.key(key);
  await until('all of it', () => app.js(`getSelection().toString().trim() === 'read this'`));
});

app('whoever was typing goes on typing, whatever came in between', async (app) => {
  await put(app, '<textarea style="position:fixed;inset:32px 0 0;width:100%"></textarea>');
  await app.js(`document.querySelector('textarea').focus()`);
  const letters = [...'abcdefgh'];
  const goesOn = async (after) => {
    await until(`the page has the keyboard after ${after}`, () => app.js('document.hasFocus()'), 5_000);
    const letter = letters.shift();
    await app.key(letter);
    await until(`a letter after ${after}`, () => app.js(`document.querySelector('textarea').value.endsWith('${letter}')`), 5_000);
  };
  const asked = async (script, key) => {
    await app.js(`void setTimeout(() => ${script})`);
    await until('it asks', async () => (await app.look()).question);
    // It hears no key before it is in front.
    await wait(500);
    await app.key(key);
    await until('the answer', async () => !(await app.look()).question);
  };
  await goesOn('the start');
  await asked(`confirm('Really?')`, 'Esc');
  await goesOn('a no');
  await asked(`confirm('Really?')`, 'Enter');
  await goesOn('a yes');
  await asked(`alert('So it is')`, 'Enter');
  await goesOn('a message');
  await servers(app);
  await app.key('Alt+F4');
  await until('the window for the server is closed', async () => !(await app.look()).servers);
  await goesOn('the window for the server');
  await app.key('F11');
  await until('it fills the screen', async () => (await app.look())['fills the screen']);
  await goesOn('the full screen');
  await app.click(300, 16);
  await goesOn('a click on the bar');
});

async function write(app, text) {
  await app.size(760, 420);
  await put(app, '<textarea style="position:fixed;inset:32px 0 0;width:100%;font-size:40px;color:#000;background:#fff"></textarea>');
  await app.js(`document.querySelector('textarea').focus()`);
  for (const key of text) await app.key(key);
}
/** Opens the menu of a word with a red line. The browser looks words up when something changes, and at first it can't yet. */
const wrong = (app) => until('a menu with better words', async () => {
  await app.js(`document.querySelector('textarea').setSelectionRange(99, 99)`);
  await app.key(' ');
  await wait(1_000);
  if (/^spellcheck/.test(await offered(app, 120, 62))) return true;
  await app.key('Esc');
});

app('a wrong word gets a red line, and the right mouse button knows a better one', async (app) => {
  await write(app, 'a wrongg word ');
  await wrong(app);
  screen('the menu for a wrong word');
  // The first entry is chosen already.
  await app.key('Enter');
  await until('the right word', () => app.js(`/^a wrong word +$/.test(document.querySelector('textarea').value)`));
});

app('a word that somebody puts into the dictionary is right from then on', async (app) => {
  // In the folder of a language, or in one for all of them.
  const dictionary = '"$env:APPDATA\\Microsoft\\Spelling\\*\\default.dic"';
  await write(app, 'a wrongg word ');
  await wrong(app);
  // Behind the only better word.
  await app.key('Down');
  await app.key('Enter');
  try {
    await until('Windows knows it', () => powershell(`Get-Content ${dictionary}`).includes('wrongg'));
    // The browser hears of it a little later than Windows, and never asks twice about the same text.
    for (const end of ['one', 'two', 'three', 'four']) {
      await write(app, `a wrongg ${end} `);
      await wait(3_000);
      screen('a word that is right from now on');
      const offers = await offered(app, 120, 62);
      await app.key('Esc');
      if (!/spellcheck/.test(offers)) break;
      assert.notEqual(end, 'four', `it is still wrong: ${offers}`);
    }
  } finally {
    // It belongs to whoever uses this computer. Now and then something else is reading it just then.
    await until('the word is out again', () => {
      powershell(`foreach ($one in Get-Item ${dictionary}) { (Get-Content $one) -ne 'wrongg' | Set-Content $one -Encoding Unicode }`);
      return !powershell(`Get-Content ${dictionary}`).includes('wrongg');
    });
  }
});

app('in the window for the server it offers no browser either', async (app) => {
  await servers(app);
  await wait(500);
  const on = async (what) =>
    offered(app, ...(await app.servers(`(({ x, y, width, height }) => [x + width / 2, y + height / 2])(document.querySelector('${what}').getBoundingClientRect())`)), 'servers');
  assert.equal(await on('h1'), '');
  assert.match(await on('input'), /paste/);
  await app.key('Esc');
});

app('the window for the server stays when the page behind it is loaded again', async (app) => {
  await servers(app);
  const before = home.wanted('/');
  await app.js('location.reload()');
  await until('the page again', () => home.wanted('/') === before + 1);
  await wait(500);
  assert.ok((await app.look()).servers);
});

app('the page that says what is wrong stays there while the app tries again', async (app) => {
  const corner = await until('the button to try', () => app.js(`(({ left, top }) => [left + 20, top + 6])(document.querySelector('a').getBoundingClientRect())`), 30_000);
  await wait(500);
  const [x, y] = (await app.look()).at.map((side, n) => side + corner[n]);
  const colour = colourAt(x, y), before = app.orders.length;
  let since, longest = 0;
  for (const end = Date.now() + 12_000; Date.now() < end; await wait(30)) {
    if (colourAt(x, y) === colour) since = undefined;
    else longest = Math.max(longest, Date.now() - (since ??= Date.now()));
  }
  assert.ok(app.orders.slice(before).some((order) => order.startsWith('Open(')), 'it has tried again');
  // It blinks. But to look what is wrong takes two seconds there, and for those it mustn't be away.
  assert.equal(colour, '#3dd7ec');
  assert.ok(longest < 1_000, `it was away for ${longest} ms`);
}, { first: () => settings({ serverUrl: 'https://127.0.0.1:1111' }) });

// ── The system's own dialogs ──

const small = (_, answer) =>
  answer.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.bin"' }).end('new');
/** The page saves a file by itself: nobody has really clicked. */
const SAVE = `void Object.assign(document.createElement('a'), { href: '/file' }).click()`;
/** The numbers of the files the page has heard of. */
const files = (app) => [...new Set(app.orders.flatMap((order) => /^Tell\(Download \{ id: (\d+)/.exec(order)?.[1] ?? []))];

app('the system asks where a file goes, and again before it replaces one', async (app) => {
  home.pages['/file'] = small;
  const place = join(scratch, 'chosen.bin');
  await app.js(SAVE);
  await question(app);
  await wait(1_000);
  screen('save as');
  assert.ok(await app.write(place));
  await wait(500);
  screen('save as, with another place');
  assert.ok(await app.press('&Save'));
  await until('the file', () => existsSync(place) && readFileSync(place, 'utf8') === 'new');

  writeFileSync(place, 'old');
  await app.js(SAVE);
  await question(app);
  await wait(1_000);
  await app.write(place);
  await wait(500);
  await app.press('&Save');
  await until('the question whether to replace it', async () => (await app.look()).question?.[1].includes('&Yes'));
  screen('save as, a second time');
  assert.equal(readFileSync(place, 'utf8'), 'old');
  // Once for the question, once for the dialog.
  for (let n = 0; n < 5 && (await app.look()).question; n++) await app.do('cancel').then(() => wait(500));
  assert.equal(readFileSync(place, 'utf8'), 'old');
});

app('the same file twice is two files', async (app) => {
  home.pages['/file'] = small;
  for (const place of ['first.bin', 'second.bin'].map((name) => join(scratch, name))) {
    await app.place(place);
    await app.js(SAVE);
    // Not a moment longer: the browser calls a file finished only when Windows has looked at it.
    for (const end = Date.now() + 10_000; !existsSync(place) && Date.now() < end; ) await wait(5);
    assert.equal(readFileSync(place, 'utf8'), 'new');
  }
  assert.deepEqual(files(app), ['1', '2']);
});

const SIZE = 3_000_000;
const WHOLE = Buffer.from(Array.from({ length: SIZE }, (_, n) => n % 251));
/** A server whose line breaks half way, once `ready` is over. Whoever asks for the rest gets it. */
const breaks = (ranges, ready = () => {}) => async (request, answer) => {
  ranges.push(request.headers.range);
  const from = Number(/^bytes=(\d+)-/.exec(request.headers.range)?.[1] ?? 0);
  answer.writeHead(from ? 206 : 200, {
    'content-type': 'application/octet-stream',
    'content-disposition': 'attachment; filename="report.bin"',
    'content-length': SIZE - from,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    etag: '"1"',
    ...(from && { 'content-range': `bytes ${from}-${SIZE - 1}/${SIZE}` }),
  });
  if (from) return answer.end(WHOLE.subarray(from));
  for (let n = 0; n < 5; n++) {
    answer.write(WHOLE.subarray(n * 300_000, (n + 1) * 300_000));
    await wait(120);
  }
  await ready();
  answer.destroy();
};

app('a file goes on when the line breaks, and nobody is asked a second time', async (app) => {
  const ranges = [];
  home.pages['/file'] = breaks(ranges);
  const place = join(scratch, 'goes on.bin');
  await app.place(place);
  await app.js(SAVE);
  await until('all of it', () => app.saw(/^Tell\(Download .*Completed/));
  assert.ok(readFileSync(place).equals(WHOLE));
  console.log(`it was asked for ${ranges.length} times: ${ranges.join(', ')}`);
  assert.ok(ranges.length > 1);
  assert.deepEqual(files(app), ['1']);
  // Because of this mark Windows warns before it starts a program from the internet.
  assert.match(powershell(`Get-Content -LiteralPath '${place}' -Stream Zone.Identifier`), /ZoneId=3/);
});

/** Saves both files at once, until half of each is there. Gives the places, and what makes both lines break. */
async function both(app, ...paths) {
  let breakOff;
  const ready = new Promise((done) => (breakOff = done));
  const places = ['this one.bin', 'that one.bin'].map((name) => join(scratch, name));
  for (const [n, path] of paths.entries()) {
    home.pages[path] = breaks([], () => ready);
    await app.place(places[n]);
    await app.js(SAVE.replace('/file', path));
    await until('the next', () => files(app).length === n + 1);
  }
  await wait(1_500);
  return [places, breakOff];
}
const ended = (app, n, how) => app.saw(new RegExp(`^Tell\\(Download \\{ id: ${n}, .*${how}`));

app('the same file twice, and both lines break at once: neither takes the place of the other', async (app) => {
  const [places, breakOff] = await both(app, '/file', '/file');
  breakOff();
  for (const n of [1, 2]) await until(`the end of ${n}`, () => ended(app, n, 'Interrupted'));
  await until('nothing is left of them', () => !places.some(existsSync));
  assert.equal((await app.look()).question, null);
});

// Now and then the browser forgets one of them. Nothing can be done about that, but nobody waits for it for ever.
app('two files, and both lines break at once: each one goes on or is given up', async (app) => {
  const [places, breakOff] = await both(app, '/file', '/other');
  breakOff();
  for (const n of [1, 2]) await until(`the end of ${n}`, () => ended(app, n, '(Completed|Interrupted)'), 75_000);
  const whole = [1, 2].filter((n) => ended(app, n, 'Completed'));
  console.log(`${whole.length} of 2 have gone on`);
  assert.ok(whole.length);
  for (const [n, place] of places.entries()) {
    if (whole.includes(n + 1)) assert.ok(readFileSync(place).equals(WHOLE));
    else await until('nothing is left of it', () => !existsSync(place));
  }
});

app('a file of which nothing more comes is given up after a minute', async (app) => {
  home.pages['/file'] = (_, answer) => answer
    .writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.bin"', 'content-length': SIZE })
    .write(WHOLE.subarray(0, 300_000));
  const place = join(scratch, 'never whole.bin');
  await app.place(place);
  await app.js(SAVE);
  await until('the first bytes', () => app.saw(/received: 300000,.*Progressing/));
  const since = Date.now();
  await until('the end', () => app.saw(/^Tell\(Download .*Interrupted/), 80_000);
  assert.ok(Date.now() - since > 55_000);
  await until('nothing is left of it', () => !existsSync(place));
});

app('a question that waits for its turn goes with its page', async (app) => {
  home.pages['/file'] = small;
  await app.js(SAVE);
  await question(app);
  await app.js(`void setTimeout(() => confirm('Is anybody there?'), 50)`);
  await wait(500);
  await crash(app);
  await until('the page again', () => app.saw('Reload'));
  await at(app, '/');
  await wait(1_500);
  assert.equal((await app.look()).question, null);
});

// ── The browser behind the page ──

app('a browser that has ended comes back with the page', async (app) => {
  await app.js(`history.pushState(null, '', '/channel/5')`);
  // The app hears of it a moment later.
  await wait(300);
  const { process: browser } = await app.look();
  process.kill(browser);
  await until('another browser', async () => ![0, browser].includes((await app.look()).process));
  await at(app, '/channel/5');
  // It is as useful as the first one.
  assert.equal(await app.js('typeof window.zekktris'), 'object');
  await app.key('Ctrl+R');
  await until('a reload', () => home.wanted('/channel/5') === 2);
});

const own = Object.values(networkInterfaces()).flat().find((it) => it.family === 'IPv4' && !it.internal)?.address;
let at_home;
app('a server at home without https can encrypt and call', async (app) => {
  try {
    const has = await until('the page', () => app.js(`location.href === '${at_home.origin}/' && [isSecureContext, !!crypto.subtle, !!navigator.mediaDevices?.getDisplayMedia]`), 45_000);
    assert.deepEqual(has, [true, true, true]);
    const ask = `navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => s.getTracks().length, (e) => e.name)`;
    assert.equal(await app.js(ask), 1);
  } finally {
    await at_home.stop();
  }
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
  powershell(`(Get-Process -Id ${app.program.pid}).CloseMainWindow()`);
  assert.deepEqual(await until('its end', () => app.ended), { code: 1, signal: null });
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

app('for now: a word in the dictionary', async (app) => {
  const dictionary = '"$env:APPDATA\\Microsoft\\Spelling\\*\\default.dic"';
  await write(app, 'a wrongg word ');
  await wrong(app);
  await app.key('Down');
  await app.key('Enter');
  const says = [], began = Date.now();
  const look = async (what) => {
    await wait(2_000);
    const offers = await offered(app, 120, 62);
    await app.key('Esc');
    says.push(`${what} ${/spellcheck/.test(offers) ? 'WRONG' : 'right'}`);
  };
  const type = async (text) => {
    await app.js(`document.querySelector('textarea').setSelectionRange(999, 999)`);
    for (const key of text) await app.key(key);
  };
  try {
    await until('Windows knows it', () => powershell(`Get-Content ${dictionary}`).includes('wrongg'));
    says.push(`in the file after ${Date.now() - began} ms`);
    await look('at once');
    await type('so ');
    await look('typed on');
    await type('and on ');
    await look('and on');
    await write(app, 'i wrongg you ');
    await look('a new field');
    await write(app, 'a wrongg man ');
    await look('another one');
    powershell(`foreach ($one in Get-Item ${dictionary}) { [IO.File]::WriteAllBytes($one.FullName, [IO.File]::ReadAllBytes($one.FullName)) }; exit 0`);
    await write(app, 'i wrongg him ');
    await look('the file written again');
    execFileSync('powershell', ['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('dictionary.ps1', import.meta.url)), 'add', 'wrongg']);
    await write(app, 'i wrongg her ');
    await look('the same word again');
    await write(app, 'i wrongg you ');
    await look('the first field again');
  } finally {
    says.push(`lines with it: ${powershell(`(Get-Content ${dictionary}) -eq 'wrongg' | Measure-Object | ForEach-Object Count`)}`);
    await until('the word is out again', () => {
      powershell(`foreach ($one in Get-Item ${dictionary}) { (Get-Content $one) -ne 'wrongg' | Set-Content $one -Encoding Unicode }`);
      return !powershell(`Get-Content ${dictionary}`).includes('wrongg');
    });
    console.log(`LEARN ${process.env.ZK_LEARN}: ${says.join(', ')}`);
  }
});
