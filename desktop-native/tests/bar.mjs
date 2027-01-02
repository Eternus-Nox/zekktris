// The bar at the top of the window, where the page draws it: the mouse can do with it what it can do with one of the
// system's. Build the app first: cargo build --features stand-in
//   node --test tests/bar.mjs
// The mouse is real, and the screen gets another size: run it on a computer that nobody needs in the meantime.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before } from 'node:test';
import { LINUX, WAYLAND, WINDOWS, colourAt, hand, linux, screen, settings, until, wait, written } from './app.mjs';
import { app, at, home, html, powershell, servers } from './made-up.mjs';

// There has to be room around the window, and nothing of its colours may come from Windows. Only the Windows of a server
// knows the first command.
const LIGHT = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';
if (WINDOWS) before(() => powershell(`Set-DisplayResolution -Width 1920 -Height 1080 -Force
  Set-ItemProperty '${LIGHT}' AppsUseLightTheme 1; Set-ItemProperty '${LIGHT}' SystemUsesLightTheme 1`));
/** What a large window gets of the screen: all but the taskbar, or the bar of GNOME. The taskbar is higher since Windows 11. */
let ROOM = linux?.LARGE;
if (WINDOWS) before(() => {
  ROOM = powershell(`Start-Sleep 2; Add-Type -AssemblyName System.Windows.Forms
    $room = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea; $room.X, $room.Y, $room.Width, $room.Height -join ','`).split(',').map(Number);
});
if (WINDOWS) after(() => powershell('Set-DisplayResolution -Width 1024 -Height 768 -Force'));

const PLACE = [300, 100, 900, 700];
const [x, y, width, height] = PLACE;
const SCREEN = [0, 0, ...(linux?.SCREEN ?? [1920, 1080])];
/** With Wayland nobody but the desktop can put a window somewhere. */
const put = async (app) => WAYLAND && linux.HANDS.put(linux.windowOf(app.program.pid), x, y);
const bar = (name, run, more = {}) =>
  app(name, async (app) => (await put(app), run(app)), { ...more, of: { windowBounds: { x, y, width, height }, ...more.of } });
/** What only one of them has. */
const onWindows = WINDOWS ? bar : () => {};
const onGnome = WAYLAND ? bar : () => {};

const where = async (app) => (({ at, size }) => [...at, ...size])(await app.look());
/** The window gets to this place, and stays there. `line`: so many dots may be missing at each edge. */
async function isAt(app, place, what, line = 0) {
  const isThere = async () => (await where(app)).every((at, n) => Math.abs(at - place[n]) <= 2 * line);
  await until(`${what}: ${place}`, isThere).catch(async (error) => {
    throw new Error(`${error.message}, but to ${await where(app)}`);
  });
  await wait(300);
  assert.ok(await isThere(), `${what}: ${await where(app)}`);
}

/** Of a window at `PLACE`, `right` and `down` from its corner. */
const press = (right, down, how) => hand('press', x + right, y + down, ...(how ? [how] : []));
const pull = ([right, down], [byRight, byDown]) => hand('pull', x + right, y + down, x + right + byRight, y + down + byDown);
/** In the bar, away from everything else in it. */
const MIDDLE = [450, 16];
/** Where Windows puts a window at an edge, it draws the line around it inside of that place. */
const LINE = 1;
const button = (app, name, where = 'js') =>
  app[where](`(({ x, y, width, height }) => [x + width / 2, y + height / 2])(document.querySelector('#zk-frame-bar .${name}').getBoundingClientRect())`);
const clicks = async (app, name) => app.click(...(await button(app, name)));
const middle = (app) => app.js(`document.querySelector('#zk-frame-bar .maximize').title`);

bar('its buttons put the window away, make it large and small, and close it', async (app) => {
  await app.js(`void (document.body.innerHTML = '<textarea></textarea>', document.querySelector('textarea').focus())`);
  assert.deepEqual(await where(app), PLACE);
  screen('the bar');

  await clicks(app, 'maximize');
  await isAt(app, ROOM, 'all of the screen but the taskbar');
  assert.equal(await middle(app), 'Restore');
  screen('the bar of a large window');
  await clicks(app, 'maximize');
  await isAt(app, PLACE, 'as before');
  assert.equal(await middle(app), 'Maximize');
  // Whoever was writing goes on.
  await app.key('a');
  await until('the letter', () => app.js(`document.querySelector('textarea').value === 'a'`));

  await clicks(app, 'minimize');
  await until('a small one', async () => (await app.look()).minimized);
  await app.do('reopen');
  await isAt(app, PLACE, 'back again');
  await clicks(app, 'close');
  await until('a hidden one', async () => !(await app.look()).visible);
});

bar('a button that somebody has used is as before when the window comes back', async (app) => {
  const empty = colourAt(x + MIDDLE[0], y + MIDDLE[1]);
  for (const [name, edge] of [['minimize', 132], ['close', 40]]) {
    await clicks(app, name);
    await until('it is away', async () => (({ visible, minimized }) => !visible || minimized)(await app.look()));
    // The mouse leaves while there is no window.
    await hand('press', x + 20, y + height + 20);
    await app.do('reopen');
    await isAt(app, PLACE, 'back again');
    await wait(500);
    assert.equal(colourAt(x + width - edge, y + 8), empty, name);
  }
});

bar('the window goes with the bar, and its place is remembered', async (app) => {
  await pull(MIDDLE, [120, 60]);
  // On X11 it begins to move only when the mouse has moved a little.
  await isAt(app, [x + 120, y + 60, width, height], 'moved', LINUX && !WAYLAND ? 8 : 0);
  if (WAYLAND) return;
  const [nowX, nowY] = await where(app);
  await until('the settings', () => written().windowBounds.x === nowX);
  assert.deepEqual(written().windowBounds, { x: nowX, y: nowY, width, height });
});

bar('a double click on the bar makes the window large, and small again', async (app) => {
  for (let time = 0; time < 4; time++) {
    await press(...MIDDLE, 'twice');
    await isAt(app, ROOM, 'large');
    assert.equal(await middle(app), 'Restore');
    await hand('press', 450, ROOM[1] + 16, 'twice');
    await isAt(app, PLACE, 'as before');
  }
});

onWindows('the right mouse button opens the menu of every window', async (app) => {
  const opened = async (...at) => {
    await hand('press', ...at, 'right');
    await hand('find', '^#32768', 'Close');
    const lines = (await hand('list', '^#32768')).split(/\r?\n/).filter((line) => line.startsWith('MenuItem'));
    return lines.map((line) => line.match(/"([A-Z][a-z]+)/)[1] + (line.endsWith('greyed') ? ' (no)' : '')).join(', ');
  };
  // What it offers fits the window, also after it was another size.
  for (let time = 0; time < 2; time++) {
    assert.equal(await opened(x + MIDDLE[0], y + MIDDLE[1]), 'Restore (no), Move, Size, Minimize, Maximize, Close');
    screen('the menu of the window');
    await hand('click', '^#32768', 'Maximize');
    await isAt(app, ROOM, 'large');
    assert.equal(await opened(960, 16), 'Restore, Move (no), Size (no), Minimize, Maximize (no), Close');
    await hand('click', '^#32768', 'Restore');
    await isAt(app, PLACE, 'as before');
  }
});

(LINUX ? bar : () => {})('the right mouse button opens the menu of every window', async (app) => {
  await press(...MIDDLE, 'right');
  await wait(700);
  screen('the menu of the window');
  const entries = linux.find(/Close|Maximi[sz]e|Move|Resize/);
  assert.ok(entries.length >= 3, JSON.stringify(entries));
  const { x: atX, y: atY } = entries.find(({ text }) => /Maximi[sz]e/.test(text));
  await hand('press', atX, atY);
  await isAt(app, ROOM, 'large');
});

(WAYLAND ? () => {} : bar)('the keys open the menu of the window too', async (app) => {
  for (const [letter, place] of [['x', ROOM], ['r', PLACE]]) {
    await app.key('Alt+Space');
    await wait(500);
    await app.key(letter);
    await isAt(app, place, letter);
  }
});

onGnome('the window snaps to the edges of the screen', async (app) => {
  await hand('pull', x + MIDDLE[0], y + MIDDLE[1], 0, 500);
  await isAt(app, [0, 32, 800, 868], 'the left half');
  screen('the left half');
  // From there it comes back as it was.
  await hand('pull', 400, 48, 900, 400);
  await until('its own size', async () => String((await where(app)).slice(2)) === String([width, height]));
  await app.key('Win+Up');
  await isAt(app, ROOM, 'large');
  // A large one comes off when it is pulled down, and stays under the mouse.
  await hand('pull', 800, 48, 800, 400);
  await until('its own size again', async () => String((await where(app)).slice(2)) === String([width, height]));
  const [left, top] = await where(app);
  assert.ok(left < 800 && left + width > 800 && top > 350 && top < 400, `${left} ${top}`);
  await app.key('Win+Left');
  await isAt(app, [0, 32, 800, 868], 'the left half by its key');
});

onWindows('the window snaps to the edges of the screen', async (app) => {
  const to = (toX, toY) => hand('pull', x + MIDDLE[0], y + MIDDLE[1], toX, toY);
  await to(0, 500);
  const LEFT = [0, 0, 960, ROOM[3]];
  await isAt(app, LEFT, 'the left half', LINE);
  screen('the left half');
  await app.key('Esc');
  // From there it comes back as it was.
  await hand('pull', 450, 16, 1000, 300);
  await until('its own size', async () => String((await where(app)).slice(2)) === String([width, height]));
  await app.key('Win+Up');
  await isAt(app, ROOM, 'large');
  // A large one comes off when it is pulled down, and stays under the mouse.
  await hand('pull', 960, 16, 960, 400);
  await until('its own size again', async () => String((await where(app)).slice(2)) === String([width, height]));
  const [left, top] = await where(app);
  assert.ok(left < 960 && left + width > 960 && top > 350 && top < 400, `${left} ${top}`);
  await app.key('Win+Left');
  await isAt(app, LEFT, 'the left half by its key', LINE);
});

// Left, right and below the edges lie outside of what can be seen. Above, the page has to help. On Linux all of them are
// inside, and Chromium sees to them.
bar('the window can be taken by every edge and every corner', async (app) => {
  const out = LINUX ? -2 : 3;
  const across = { left: -out, middle: 200, right: width + out };
  const down = { top: 2, middle: 200, bottom: height + out };
  const corner = { left: 4, right: width - 4 };
  const by = [30, 20];
  const wrong = [];
  for (const [vertical, atY] of Object.entries(down)) {
    for (const [horizontal, outside] of Object.entries(across)) {
      if (vertical === 'middle' && horizontal === 'middle') continue;
      const atX = vertical === 'top' ? (corner[horizontal] ?? outside) : outside;
      const is = [...PLACE];
      if (horizontal === 'left') (is[0] += by[0]), (is[2] -= by[0]);
      if (horizontal === 'right') is[2] += by[0];
      if (vertical === 'top') (is[1] += by[1]), (is[3] -= by[1]);
      if (vertical === 'bottom') is[3] += by[1];
      await pull([atX, atY], by);
      await wait(300);
      const now = await where(app);
      if (String(now) !== String(is)) wrong.push(`${vertical} ${horizontal}: ${now} and not ${is}`);
      // And back.
      await hand('pull', x + atX + by[0], y + atY + by[1], x + atX, y + atY);
      await wait(300);
      const back = await where(app);
      if (String(back) !== String(PLACE)) wrong.push(`${vertical} ${horizontal}, back: ${back}`);
      await app.size(width, height);
    }
  }
  assert.deepEqual(wrong, []);
});

bar('a short click on the upper edge leaves the window alone', async (app) => {
  for (let time = 0; time < 5; time++) await press(200, 2);
  await hand('press', x + 200, y + 400);
  assert.deepEqual(await where(app), PLACE);
});

bar('the window has a smallest size', async (app) => {
  await pull(LINUX ? [width - 2, height - 2] : [width + 3, height + 3], [-700, -500]);
  await isAt(app, [x, y, 480, 560], 'the smallest');
  screen('the smallest window');
});

bar('in the full screen the bar stays, and its middle button leads out', async (app) => {
  await app.key('F11');
  await isAt(app, SCREEN, 'the whole screen');
  assert.equal(await middle(app), 'Restore');
  await clicks(app, 'maximize');
  await isAt(app, PLACE, 'as before');

  // A video lies over the bar.
  await app.js(`document.body.appendChild(document.createElement('video')).requestFullscreen().then(() => true)`);
  await isAt(app, SCREEN, 'the whole screen for the video');
  assert.equal(await app.js(`document.elementFromPoint(800, 16).localName`), 'video');
  await app.key('Esc');
  await isAt(app, PLACE, 'as before the video');
});

// ── Its colours ──

const DARK = { serverUrl: 'http://127.0.0.1:1111', barColour: '#40205a', accentColours: ['#ff8a3d', '#ffd13d'] };

bar('the app\'s own pages have the bar too, in the last colours of the website', async (app) => {
  await until('the notice', () => app.js(`/^Can't reach/.test(document.querySelector('h1')?.textContent)`));
  assert.equal(colourAt(x + MIDDLE[0], y + 12), '#40205a');
  screen('the bar without a connection');
  await pull(MIDDLE, [50, 50]);
  await isAt(app, [x + 50, y + 50, width, height], 'moved', LINUX && !WAYLAND ? 8 : 0);
  const big = await where(app);

  await app.js(`[...document.querySelectorAll('a')].find((a) => a.textContent === 'Choose another server').click()`);
  await until('the window for another server', () => app.servers(`!!document.getElementById('address')`));
  await wait(500);
  screen('the window for the server');
  const names = `[...document.querySelectorAll('#zk-frame-bar button')].map((button) => button.title)`;
  assert.deepEqual(await app.servers(names), ['Close']);
  // It lies in front of the middle of the big one, which waits.
  const [left, top] = [big[0] + (width - 460) / 2, big[1] + (height - 472) / 2];
  if (LINUX) assert.deepEqual((await app.look()).small, [(width - 460) / 2, (height - 472) / 2, 460, 472]);
  assert.equal(colourAt(left + 200, top + 12), '#40205a');
  await hand('press', big[0] + 20, big[1] + 300);
  await clicks(app, 'maximize');
  assert.deepEqual(await where(app), big);
  await hand('press', left + 460 - 23, top + 16);
  await until('it is closed', async () => !(await app.look()).servers);
  await clicks(app, 'maximize');
  await isAt(app, ROOM, 'the big one goes on');
}, { first: () => settings({ ...DARK, windowBounds: { x, y, width, height } }) });

bar('no rule of a page keeps the bar away, and its own colours count', async (app) => {
  home.pages['/strict'] = (_, answer) => {
    answer.setHeader('content-security-policy', `default-src 'self'`);
    html(answer, '<link rel="stylesheet" href="/theme.css"><h1>strict</h1>');
  };
  home.pages['/theme.css'] = (_, answer) => answer.writeHead(200, { 'content-type': 'text/css' }).end(':root { --c-bg-0: 0 64 0; --accent: #fff }');
  await app.js(`location.href = '/strict'`);
  await at(app, '/strict');
  await wait(500);
  assert.equal(colourAt(x + MIDDLE[0], y + 12), '#004000');
  const style = await app.js(`(({ height, position }) => [height, position])(getComputedStyle(document.getElementById('zk-frame-bar')))`);
  assert.deepEqual(style, ['32px', 'fixed']);
  assert.equal(await app.js(`document.body.getBoundingClientRect().top`), 32);
});

bar('while another window is in front the bar keeps its colours', async (app) => {
  await app.js(`document.documentElement.style.setProperty('--c-bg-0', '64 32 90')`);
  await wait(300);
  const other = LINUX ? await linux.another() : spawn('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Windows.Forms
    $form = New-Object Windows.Forms.Form -Property @{ Text = 'Another window'; StartPosition = 'Manual'; Left = 700; Top = 300; Width = 700; Height = 300 }
    $form.Add_Shown({ $form.Activate() }); $form.ShowDialog()`], { stdio: 'ignore' });
  try {
    if (WINDOWS) await hand('find', 'Another window', 'Another window');
    // Windows 10 leaves it behind this one, which ends at 1200.
    await hand('press', ...(other.middle ?? [1300, 450]));
    await until('another one is in front', async () => Number(await hand('front')) !== app.program.pid);
    await wait(500);
    screen('another window is in front');
    assert.equal(colourAt(x + MIDDLE[0], y + 12), '#40205a');
  } finally {
    other.kill();
  }
});

onWindows('whoever needs strong contrasts gets the colours of Windows', async (app) => {
  await hand('contrast');
  try {
    await until('the page knows', () => app.js(`matchMedia('(forced-colors: active)').matches`));
    await wait(1_500);
    screen('strong contrasts');
    // All of it has one colour then, the one somebody has chosen in the settings of Windows.
    assert.equal(colourAt(x + MIDDLE[0], y + 12), colourAt(x + MIDDLE[0], y + 300));
    assert.notEqual(colourAt(x + MIDDLE[0], y + 12), '#0a0f1c');
  } finally {
    await hand('contrast', 'off');
    await wait(1_000);
  }
});
