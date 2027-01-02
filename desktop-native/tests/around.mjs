// What is around the window: the menus, the tray, the title bar, notifications and the icons. On a Mac nobody sees any of it
// while the tests run. Build it first: bash tests/build.sh, or elsewhere: cargo build --features stand-in
//   node --test tests/around.mjs
// `ZK_SEEN` is a folder for the pictures, for whoever wants to look at them.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LINUX, MAC, WINDOWS, colourAt, hand, logged, screen, settings, until, wait, written } from './app.mjs';
import { app, at, home, html, powershell, scratch } from './made-up.mjs';

const pictures = process.env.ZK_SEEN ?? scratch;
/** For what only a Mac has. The rest of the others is in windows.mjs and linux.mjs. */
const onAMac = MAC ? app : () => {};
/** The key that goes with a letter in every program. */
const MAIN = MAC ? 'Cmd' : 'Ctrl';

/** The colour of the window's bar on the screen of Windows and Linux. */
async function barColour(app) {
  const { at: [x, y], size: [width] } = await app.look();
  return colourAt(x + width / 2, y + 12);
}

/** Everything in this folder, by hand from its window onto the page. */
async function dragOutOf(folder, app) {
  execFile('explorer.exe', [folder]);
  await hand('find', 'CabinetWClass', '^a(.txt)?$');
  const itsWindow = `$shell = (New-Object -ComObject Shell.Application).Windows() | Where-Object { $_.Document.Folder.Title -eq '${basename(folder)}' }`;
  // Beside the app's own one, and with everything in it chosen.
  powershell(`${itsWindow}
    $shell.Left = 500; $shell.Top = 0; $shell.Width = 500; $shell.Height = 500
    $shell.Document.Folder.Items() | ForEach-Object { $shell.Document.SelectItem($_, 1) }`);
  await app.look();
  screen('before the drag');
  console.log(await hand('drag', 'CabinetWClass', '^a(.txt)?$', 240, 250));
  await until('the page to notice', () => app.js('heard.length > 1'));
  powershell(`${itsWindow}; $shell.Quit()`);
}

/** Puts a picture on the clipboard, as another program does. */
async function copyAPicture(app) {
  const icon = fileURLToPath(new URL('../pack/icon.png', import.meta.url));
  if (LINUX) return hand('copy', icon);
  if (WINDOWS) {
    return powershell(`Add-Type -AssemblyName System.Windows.Forms, System.Drawing
      [Windows.Forms.Clipboard]::SetImage([Drawing.Image]::FromFile('${icon}'))`);
  }
  const picture = join(scratch, 'copied.png');
  await app.pictureOf('dock', picture);
  assert.equal(await app.copied(picture), true);
}

/** How many dots of a picture are red. In the file one dot follows the other, with four bytes for each. */
function reds(file) {
  const bytes = readFileSync(file);
  let count = 0;
  for (let n = 8; n + 3 < bytes.length; n += 4) count += bytes[n] > 200 && bytes[n + 1] < 120 && bytes[n + 2] < 120;
  return count;
}

app('the tray has the entries people know, and ticks what is on', async (app) => {
  const host = home.origin.slice(7);
  const lines = (login, close) => [
    'Open Zekktris', 'Reload', `Change server… (${host})`, '-', `${login}Start on login`, `${close}Close to tray`, '-', 'Quit',
  ];
  assert.deepEqual(await app.do('tray'), lines('', '✓ '));

  assert.equal(await app.choose('Close to tray'), true);
  await until('the tick is gone', async () => (await app.do('tray'))[5] === 'Close to tray');
  assert.equal(await app.choose('Start on login'), true);
  await until('the tick is there', async () => (await app.do('tray'))[4] === '✓ Start on login');
  assert.deepEqual([written().closeToTray, written().openAtLogin], [false, true]);
  // Elsewhere this is real, and it would outlast the test.
  await app.choose('Start on login');
  await until('the tick is gone', async () => (await app.do('tray'))[4] === 'Start on login');

  assert.equal(await app.choose(`Change server… (${host})`), true);
  await until('the server window', async () => (await app.look()).servers);
});

app('"Quit" in the tray ends it', async (app) => {
  assert.deepEqual(await app.quit('Quit'), { code: 0, signal: null });
  assert.equal(logged().match(/ ends$/gm).length, 1);
});

onAMac('"Quit" in the menu bar ends it too, and what somebody has set is kept', async (app) => {
  await app.key('Cmd+=');
  await until('it is larger', () => app.saw(/^Zoom/));
  assert.deepEqual(await app.quit('Quit Zekktris'), { code: 0, signal: null });
  assert.equal(written().zoomLevel, 0.5);
  assert.equal(logged().match(/ ends$/gm).length, 1);
});

onAMac('the keys of the menu bar work, and each press counts once', async (app) => {
  const zooms = () => app.orders.filter((order) => /^Zoom/.test(order)).length;
  // "+" alone, with Shift as on an American keyboard, and without it.
  let times = 0;
  for (const key of ['Cmd++', 'Cmd+Shift++', 'Cmd+=', 'Cmd+-', 'Cmd+0']) {
    await app.key(key);
    times += 1;
    await until(`${key} does something`, () => zooms() >= times);
    // Time for a second one that nobody wanted.
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(zooms(), times, key);
  }
  const loaded = home.wanted('/');
  await app.key('Cmd+r');
  await until('it is loaded again', () => home.wanted('/') === loaded + 1);
});

onAMac('a page hears a key first, and can keep it', async (app) => {
  await app.js(`void addEventListener('keydown', (e) => { if (e.metaKey && e.key === 'r') { e.preventDefault(); window.kept = true; } })`);
  const loaded = home.wanted('/');
  await app.key('Cmd+r');
  await until('the page keeps it', () => app.js('window.kept'));
  await new Promise((done) => setTimeout(done, 500));
  assert.equal(home.wanted('/'), loaded);
});

app('text can be selected, copied and written with the keys of every other program', async (app) => {
  home.pages['/text'] = (_, answer) => html(answer, '<title>Text</title><input value="some words">');
  await app.js(`void (location.href = '/text')`);
  await at(app, '/text');
  const reads = (what, text) => until(what, () => app.js(`document.querySelector('input').value === '${text}'`));
  const selected = (count) => until(`${count} letters are selected`, () =>
    app.js(`(({ selectionStart: a, selectionEnd: b }) => b - a === ${count})(document.querySelector('input'))`));
  await app.js(`void (() => { const it = document.querySelector('input'); it.focus(); it.setSelectionRange(3, 3); })()`);
  await app.key(`${MAIN}+a`);
  await selected(10);
  for (const entry of MAC ? ['Cut', 'Copy', 'Paste', 'Paste and Match Style'] : []) {
    await until(`"${entry}" can be chosen`, () => app.canChoose(entry));
  }
  await app.key(`${MAIN}+c`);
  await app.key('x');
  await reads('the key has written', 'x');
  // macOS names in the menu what would be undone.
  if (MAC) await until('there is something to undo', () => app.canChoose('Undo Typing'));
  await app.key(`${MAIN}+z`);
  await reads('it is undone', 'some words');
  await app.key(`${MAIN}+Shift+Z`);
  await reads('and done again', 'x');

  await app.key(`${MAIN}+v`);
  await reads('what was copied is written', 'xsome words');
  await app.key(`${MAIN}+a`);
  await selected(11);
  await app.key(`${MAIN}+x`);
  await reads('it is cut out', '');
  if (MAC) await app.choose('Paste');
  else await app.key('Ctrl+v');
  await reads('and back again', 'xsome words');
});

app('what was copied elsewhere reaches the page when somebody pastes it, and not before', async (app) => {
  await copyAPicture(app);
  await app.size(600, 400);
  await app.js(`void (() => {
    window.heard = [];
    document.body.innerHTML = '<textarea></textarea><button style="position: fixed; inset: 50%">Copy</button>';
    document.querySelector('textarea').focus();
    document.querySelector('button').onclick = () => navigator.clipboard.writeText('a link').then(() => (document.title = 'copied'));
    addEventListener('paste', (e) => heard.push(...[...e.clipboardData.files].map((file) => file.type)));
    // What a test says counts as a click. A second later it doesn't any more.
    setTimeout(() => navigator.clipboard.read().then(() => heard.push('read'), (e) => heard.push(e.name)), 1500);
  })()`);
  await until('the page has tried', () => app.js('heard.length'));
  assert.deepEqual(await app.js('heard.splice(0)'), ['NotAllowedError']);

  await app.key(`${MAIN}+v`);
  await until('the picture', () => app.js('heard.length'));
  assert.deepEqual(await app.js('heard.splice(0)'), ['image/png']);

  // A button of the page copies, and that is what is pasted next. The page isn't asked meanwhile: a script of a test
  // would take the click away from it.
  await app.click(305, 205);
  await until('it is copied', () => app.saw('Title("copied")'));
  await app.js(`void document.querySelector('textarea').focus()`);
  await app.key(`${MAIN}+v`);
  await until('it is written', () => app.js(`document.querySelector('textarea').value === 'a link'`));
});

// ── The right mouse button ──

/** What its menu offers at this place, by WebKit's own names. Empty: it has none. */
async function offered(app, x, y, where) {
  app.orders.length = 0;
  await app.rightClick(x, y, where);
  await wait(600);
  return app.orders.flatMap((order) => /^Menu\((.*)\)$/.exec(order)?.[1] ?? []);
}
const FILLS = 'style="position:fixed;inset:0;width:100%;height:100%;border:0"';
const put = (app, html) => app.js(`void (document.body.innerHTML = ${JSON.stringify(html)})`);

onAMac('the right mouse button has a menu for text, and for nothing else', async (app) => {
  home.pages['/frame'] = (_, answer) => html(answer, 'words in a frame');
  for (const thing of [`<div ${FILLS}></div>`, `<a href="/x" ${FILLS}>a link</a>`, `<img src="/icon.svg" ${FILLS}>`, `<iframe src="/frame" ${FILLS}></iframe>`]) {
    await put(app, thing);
    await until('a frame with a page in it', () => app.js(`!window[0] || window[0].document.body?.innerText === 'words in a frame'`));
    assert.deepEqual(await offered(app), [], thing);
  }
  await put(app, `<textarea ${FILLS}>a word</textarea>`);
  const writing = await offered(app, 40, 12);
  assert.ok(['Copy', 'Paste', 'SpellingMenu'].every((one) => writing.includes(one)), writing.join());
  // On a Mac the right button also selects the word it hits.
  await put(app, '<p style="margin:0">something</p>');
  const reading = await offered(app, 20, 8);
  assert.ok(reading.includes('Copy') && !reading.includes('Paste'), reading.join());
  assert.deepEqual([...writing, ...reading].filter((one) => /Reload|Back|Open|Download|Inspect/.test(one)), []);
});

onAMac('the app\'s own pages have no menu of a browser either', async (app) => {
  await until('the notice', () => app.js(`/^Can't reach/.test(document.querySelector('h1')?.textContent)`));
  assert.deepEqual(await offered(app, 3, 3), []);
  await app.js(`[...document.querySelectorAll('a')].find((a) => a.textContent === 'Choose another server').click()`);
  await until('the window for another server', () => app.servers(`!!document.getElementById('address')`));
  await app.size(460, 440, 'servers');
  const middle = (of) => app.servers(`(({ x, y, width, height }) => [x + width / 2, y + height / 2])(document.querySelector('${of}').getBoundingClientRect())`);
  assert.deepEqual(await offered(app, 3, 3, 'servers'), []);
  assert.deepEqual(await offered(app, ...(await middle('#cancel')), 'servers'), []);
  assert.ok((await offered(app, ...(await middle('#address')), 'servers')).includes('Paste'));
}, { first: () => settings({ serverUrl: 'http://127.0.0.1:1111' }) });

onAMac('the developer tools are there for whoever asks for them at the start', async (app) => {
  await put(app, '<p style="margin:0">something</p>');
  assert.ok((await offered(app, 20, 8)).includes('InspectElement'));
}, { given: ['--devtools'] });

app('the window has the title of the page, and the number of what is unread', async (app) => {
  await app.js(`void (document.title = '(3) #general · Zekktris')`);
  await until('the title', async () => (await app.look()).title === '(3) #general · Zekktris');
  assert.ok(app.saw('Unread(3)'));
  if (MAC) await app.pictureOf('tray', join(pictures, 'tray-unread.png'));
  await wait(500);
  screen('three unread');
  await app.js(`void (document.title = '#general · Zekktris')`);
  await until('nothing is unread', () => app.saw('Unread(0)'));
});

onAMac('the menu bar has what every Mac program has', async (app) => {
  const [program, edit, view, window] = await app.do('menu bar');
  assert.deepEqual(program, [
    'About Zekktris', 'Check for Updates…', '-', 'Change Server…', '-', 'Hide Zekktris', 'Hide Others', 'Show All', '-',
    'Quit Zekktris',
  ]);
  assert.deepEqual(edit.slice(0, 8), ['Undo', 'Redo', '-', 'Cut', 'Copy', 'Paste', 'Paste and Match Style', 'Select All']);
  assert.deepEqual(view, ['Reload', '-', 'Actual Size', 'Zoom In', 'Zoom Out', '-', 'Enter Full Screen']);
  assert.deepEqual(window.slice(0, 6), ['Minimize', 'Zoom', 'Close', '-', 'Open Zekktris', 'Bring All to Front']);
  await app.choose('Change Server…');
  await until('the server window', async () => (await app.look()).servers);
});

app('a notification comes while the window is hidden, and a click on it leads back', async (app) => {
  await app.js(`void (() => {
    const note = new Notification('Sam', { body: 'hello', tag: '7' });
    note.onclick = () => { note.close(); window.clicked = true; };
  })()`);
  await until('it is shown', () => app.saw('Notify(Note { key: "tag 7", title: "Sam", body: "hello", stays: false })'));
  await app.clicked('tag 7');
  await until('the page hears it', () => app.js('window.clicked === true'));
  assert.equal((await app.look()).visible, true);
  await until('it is gone', () => app.saw('TakeBack("tag 7")'));
}, { given: ['--hidden'] });

app('two files that come at once are asked for one after the other, and after a question', async (app) => {
  let bring;
  const brought = new Promise((done) => (bring = done));
  home.pages['/file'] = async (_, answer) => (await brought, answer.writeHead(200, { 'content-disposition': 'attachment' }).end('x'));
  await app.js(`void zekktris.onDownloadProgress((p) => p.state === 'cancelled' && (window.over ??= []).push(p.id))`);
  for (const n of [1, 2]) {
    await app.js(`void Object.assign(document.createElement('a'), { href: '/file?${n}', download: '' }).click()`);
    // WebKit forgets a link when the next one is clicked before it has thought about the first.
    await until('the wish', () => home.wanted(`/file?${n}`));
  }
  await app.js(`void setTimeout(() => alert('One moment'), 50)`);
  await until('the question', async () => (await app.look()).question?.[0].includes('One moment'));
  bring();
  await wait(1_000);
  await app.press('OK');
  // These panels are the system's own. Nobody wants the files, but each panel has to come.
  const cancel = LINUX ? () => wait(1_000).then(() => hand('keys', 'Esc')) : () => app.do('cancel');
  await until('the end of both', async () => (await cancel(), (await app.js('window.over'))?.length === 2));
  assert.equal(new Set(await app.js('window.over')).size, 2);
});

app('files that somebody drops on the page reach it, and open nothing else', async (app) => {
  const folder = join(scratch, 'things');
  mkdirSync(folder);
  const files = ['a.txt', 'b.txt'].map((name) => join(folder, name));
  for (const file of files) writeFileSync(file, `this is ${basename(file)}`);
  await app.size(480, 400);
  await app.js(`void (() => {
    window.heard = [];
    document.body.style.height = '100vh';
    addEventListener('dragover', (e) => (heard.push('over'), window.takes && e.preventDefault()));
    addEventListener('drop', async (e) => {
      e.preventDefault();
      for (const file of [...e.dataTransfer.files]) heard.push(await file.text());
    });
  })()`);
  const drop = async () => {
    if (WINDOWS) return dragOutOf(folder, app);
    if (LINUX) return app.drag(files);
    await app.drag(files);
    await until('the page to notice', async () => (await app.drag(files), app.js('heard.length > 1')));
    await app.do('let go');
  };
  await drop();
  await app.js(`void (window.takes = true, heard.length = 0)`);
  await drop();
  await until('both files', () => app.js('heard.length >= 3 && heard.at(-1) !== "over"'));
  assert.deepEqual(await app.js(`heard.filter((it) => it !== 'over')`), ['this is a.txt', 'this is b.txt']);
  assert.equal(await app.js('location.pathname'), '/');
}, { of: { windowBounds: { x: 0, y: 0, width: 480, height: 400 } } });

app('the log says what happened, and names nobody', async (app) => {
  await app.js(`void (document.title = 'Sam wrote to you')`);
  await app.js(`void new Notification('Sam', { body: 'Hello there' })`);
  await app.js(`void zekktris.setCallActive(true)`);
  app.link('zekktris://channel/77');
  home.pages['/'] = (_, answer) => answer.writeHead(503).end();
  await app.computer('locked');
  await app.js('location.reload()');
  // Where the website was there may be a page that says what is wrong, and that has no button for it.
  await app.choose(`Change server… (127.0.0.1:${home.port})`);
  await until('the server window', () => app.servers(`!!document.getElementById('log')`));
  if (process.env.ZK_SEEN && MAC) await app.picture(join(pictures, 'servers.tiff'), 'servers');
  await app.servers(`document.getElementById('log').click()`);
  await until('it opens', () => app.saw('OpenLog'));
  const log = logged();
  const lines = log.trim().split('\n');
  for (const line of lines) assert.match(line, /^20\d\d-\d\d-\d\d \d\d:\d\d:\d\d \S/);
  assert.match(lines[0], /Zekktris \d+\.\d+\.\d+ starts: (macOS .*, WebKit \d|Windows build \d+, WebView2 \d|.+ with (X11|Wayland), Chromium \d)/);
  for (const step of ['the website is open', 'a call begins', 'opened with a link', 'the computer is locked']) assert.ok(log.includes(step), log);
  assert.doesNotMatch(log, /Sam|Hello|127\.0\.0\.1|channel|77/);
});

onAMac('a wrong word gets a red line and stays as it is', async (app) => {
  await app.size(700, 500);
  await app.js(`void (document.body.innerHTML = '<textarea style="width: 600px; font-size: 40px; color: #000; background: #fff; caret-color: #000"></textarea>')`);
  await app.js(`document.querySelector('textarea').focus()`);
  for (const key of 'a wrongg word ') await app.key(key);
  const file = join(pictures, 'spelling.tiff');
  await until('the line', async () => {
    await app.picture(file);
    return reds(file) > 50;
  });
  assert.equal(await app.js(`document.querySelector('textarea').value`), 'a wrongg word ');
});

app('the website hears when nobody can see the window', async (app) => {
  await app.js(`void (() => {
    window.heard = [];
    zekktris.onOnScreenChange((is) => heard.push('seen ' + is));
    zekktris.onIdleStateChange((is) => heard.push('alone ' + is));
  })()`);
  const hears = async (what, ...changes) => {
    await until(what, () => app.js(`heard.length >= ${changes.length}`));
    assert.deepEqual(await app.js('heard.splice(0)'), changes);
  };
  // By this word the website decides whether a message makes a sound and a notification.
  const reads = (what, is) => until(what, async () => (await app.js('document.hasFocus()')) === is);
  await reads('somebody reads', true);
  for (const what of ['locked', 'unlocked', 'asleep', 'awake']) await app.computer(what);
  const locked = ['seen false', 'alone true', 'seen true', 'alone false'];
  await hears('the computer', ...locked, ...locked);
  await app.do('close');
  await hears('the window is closed', 'seen false');
  await reads('nobody reads', false);
  await app.do('reopen');
  await hears('it is back', 'seen true');
  await reads('somebody reads again', true);
  if (MAC) await app.do('hide all');
  else await app.key('Ctrl+M');
  await hears('the whole app is away', 'seen false');
  await app.do('reopen');
  await hears('and back', 'seen true');
});

// On Linux Chromium sees to it by itself, in a real call (call.mjs).
(LINUX ? () => {} : app)('in a call this computer doesn\'t fall asleep', async (app) => {
  const awake = WINDOWS
    ? () => /zekktris-desktop\.exe\s+A call is on/.test(powershell('powercfg /requests'))
    : () => execFileSync('pmset', ['-g', 'assertions'], { encoding: 'utf8' }).includes(`pid ${app.program.pid}(`);
  assert.equal(awake(), false);
  await app.js('zekktris.setCallActive(true)');
  await until('it stays awake', awake);
  // The page is gone without a word, and the call with it.
  await app.js('location.reload()');
  await until('it may sleep again', () => !awake());
});

// On a Mac only a window that stays hidden has its bar in a test.
app('the bar and the icons have the colours of the theme', async (app) => {
  // As the website does it: first the colour, then the icon in the same theme.
  const theme = (bar, accent) => app.js(`(() => {
    const { style } = document.documentElement;
    style.setProperty('--c-bg-0', '${bar}'.match(/[0-9a-f]{2}/g).map((part) => parseInt(part, 16)).join(' '));
    for (const name of ['--accent', '--accent-2']) style.setProperty(name, '${accent}');
    document.head.querySelector('meta')?.remove();
    document.head.append(Object.assign(document.createElement('meta'), { name: 'theme-color', content: '${bar}' }));
    const canvas = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
    const draw = canvas.getContext('2d');
    draw.roundRect(0, 0, 256, 256, 58);
    draw.fillStyle = '${bar}';
    draw.fill();
    draw.fillStyle = '${accent}';
    draw.fillRect(64, 64, 128, 128);
    window.zekktris.setAppIcon({ window: canvas.toDataURL('image/png') });
    document.title = '(3) #general · Zekktris';
  })()`);
  if (MAC) await app.pictureOf('bar', join(pictures, 'bar-first.png'));
  await theme('#000000', '#ff8a3d');
  await until('the bar is black', () => app.saw('Theme(Theme { bar: Colour(0, 0, 0), accents: [Colour(255, 138, 61), Colour(255, 138, 61)] })'));
  await until('the colours are kept for the next start', () => written().barColour === '#000000' && written().accentColours[1] === '#ff8a3d');
  if (!MAC) {
    await app.do('reopen');
    for (const [bar, accent] of [['#000000', '#ff8a3d'], ['#40205a', '#7be0c3']]) {
      await theme(bar, accent);
      await until(`the bar has the colour ${bar}`, async () => (await barColour(app)) === bar);
      screen(`a theme with ${bar}`);
    }
    return;
  }

  for (const what of ['bar', 'dock', 'tray']) await app.pictureOf(what, join(pictures, `${what}-theme.png`));
  // And the round buttons work.
  await app.do('reopen');
  await until('it is shown', async () => (await app.look()).visible);
  for (const entry of ['Minimize', 'Enter Full Screen']) await until(entry, () => app.canChoose(entry));
  await app.choose('Close');
  await until('it is hidden', async () => !(await app.look()).visible);
}, { given: ['--hidden'], of: { windowBounds: { width: 900, height: 600 } } });
