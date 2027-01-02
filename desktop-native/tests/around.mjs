// What is around the window on a Mac: the menu bar, the tray, the title bar and the icons. Nobody sees any of it while the
// tests run. Build it first: bash tests/build.sh
//   node --test tests/around.mjs
// `ZK_SEEN` is a folder for the pictures, for whoever wants to look at them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { until, written } from './app.mjs';
import { app, at, home, html, scratch } from './made-up.mjs';

const pictures = process.env.ZK_SEEN ?? scratch;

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

  assert.equal(await app.choose(`Change server… (${host})`), true);
  await until('the server window', async () => (await app.look()).servers);
});

app('"Quit" in the tray ends it', async (app) => {
  await app.choose('Quit');
  assert.deepEqual(await app.gone, { code: 0, signal: null });
});

app('"Quit" in the menu bar ends it too, and what somebody has set is kept', async (app) => {
  await app.key('Cmd+=');
  await until('it is larger', () => app.saw(/^Zoom/));
  app.choose('Quit Zekktris').catch(() => {});
  assert.deepEqual(await app.gone, { code: 0, signal: null });
  assert.equal(written().zoomLevel, 0.5);
});

app('the keys of the menu bar work, and each press counts once', async (app) => {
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

app('a page hears a key first, and can keep it', async (app) => {
  await app.js(`void addEventListener('keydown', (e) => { if (e.metaKey && e.key === 'r') { e.preventDefault(); window.kept = true; } })`);
  const loaded = home.wanted('/');
  await app.key('Cmd+r');
  await until('the page keeps it', () => app.js('window.kept'));
  await new Promise((done) => setTimeout(done, 500));
  assert.equal(home.wanted('/'), loaded);
});

app('text can be selected, copied and written with the keys of every Mac program', async (app) => {
  home.pages['/text'] = (_, answer) => html(answer, '<title>Text</title><input value="some words">');
  await app.js(`void (location.href = '/text')`);
  await at(app, '/text');
  await app.js(`void (() => { const it = document.querySelector('input'); it.focus(); it.setSelectionRange(3, 3); })()`);
  await app.key('Cmd+a');
  await until('all of it is selected', () => app.js(`(({ selectionStart: a, selectionEnd: b }) => b - a === 10)(document.querySelector('input'))`));
  // Not done: this Mac has one clipboard, and it isn't ours.
  for (const entry of ['Cut', 'Copy', 'Paste', 'Paste and Match Style']) {
    await until(`"${entry}" can be chosen`, () => app.canChoose(entry));
  }
  await app.key('x');
  await until('the key has written', () => app.js(`document.querySelector('input').value === 'x'`));
  // macOS names in the menu what would be undone.
  await until('there is something to undo', () => app.canChoose('Undo Typing'));
  await app.key('Cmd+z');
  await until('it is undone', () => app.js(`document.querySelector('input').value === 'some words'`));
  await app.key('Cmd+Shift+Z');
  await until('and done again', () => app.js(`document.querySelector('input').value === 'x'`));
});

app('the window has the title of the page, and the number of what is unread', async (app) => {
  await app.js(`void (document.title = '(3) #general · Zekktris')`);
  await until('the title', async () => (await app.look()).title === '(3) #general · Zekktris');
  assert.ok(app.saw('Unread(3)'));
  await app.pictureOf('tray', join(pictures, 'tray-unread.png'));
  await app.js(`void (document.title = '#general · Zekktris')`);
  await until('nothing is unread', () => app.saw('Unread(0)'));
});

app('the menu bar has what every Mac program has', async (app) => {
  const [program, edit, view, window] = await app.do('menu bar');
  assert.deepEqual(program, [
    'About Zekktris', '-', 'Change Server…', '-', 'Hide Zekktris', 'Hide Others', 'Show All', '-', 'Quit Zekktris',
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

app('a wrong word gets a red line and stays as it is', async (app) => {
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
  for (const what of ['locked', 'unlocked', 'asleep', 'awake']) await app.computer(what);
  await app.do('close');
  const changes = ['seen false', 'alone true', 'seen true', 'alone false', 'seen false', 'alone true', 'seen true', 'alone false', 'seen false'];
  await until('the last change', () => app.js(`heard.length >= ${changes.length}`));
  assert.deepEqual(await app.js('heard'), changes);
});

app('in a call this Mac doesn\'t fall asleep', async (app) => {
  const awake = () => execFileSync('pmset', ['-g', 'assertions'], { encoding: 'utf8' }).includes(`pid ${app.program.pid}(`);
  assert.equal(awake(), false);
  await app.js('zekktris.setCallActive(true)');
  await until('it stays awake', awake);
  // The page is gone without a word, and the call with it.
  await app.js('location.reload()');
  await until('it may sleep again', () => !awake());
});

// Only a window that stays hidden has its bar in a test.
app('the bar has the theme\'s colour, and the round buttons work', async (app) => {
  // As the website does it: first the colour, then the icon in the same theme.
  const theme = (bar, accent) => app.js(`(() => {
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
  await app.pictureOf('bar', join(pictures, 'bar-first.png'));
  await theme('#000000', '#ff8a3d');
  await until('the bar is black', () => app.saw('Colour(Colour(0, 0, 0))'));
  for (const what of ['bar', 'dock', 'tray']) await app.pictureOf(what, join(pictures, `${what}-theme.png`));
  await until('the colour is kept for the next start', () => written().barColour === '#000000');

  await app.do('reopen');
  await until('it is shown', async () => (await app.look()).visible);
  for (const entry of ['Minimize', 'Enter Full Screen']) await until(entry, () => app.canChoose(entry));
  await app.choose('Close');
  await until('it is hidden', async () => !(await app.look()).visible);
}, { given: ['--hidden'], of: { windowBounds: { width: 900, height: 600 } } });
