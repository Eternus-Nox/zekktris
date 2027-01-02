// The app for Windows as people get it, without the door through which the other tests drive it. Its icon beside the clock, its
// notifications and the browser's list of what can be shared are real here, and so is the mouse that uses them.
// Build it first: cargo build --release
//   node --test tests/built.mjs
// It stores things where everybody's own Zekktris does. So it stops at once on a computer where somebody uses one. And it is
// only for a computer that nobody needs afterwards: it changes the screen and the browser's entries, and locks it at the end.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { colourAt, forget, hand, screen, until, wait } from './app.mjs';
import { TASKBAR, beDisturbed, html, keys, powershell, server, there } from './made-up.mjs';

const PROGRAM = fileURLToPath(new URL('../target/release/zekktris-desktop.exe', import.meta.url));
const FOLDER = `${process.env.LOCALAPPDATA}/com.zekktris.desktop`;
const BOUNDS = { x: 40, y: 40, width: 900, height: 640 };

const start = (...given) => spawn(PROGRAM, given, { stdio: 'ignore' });
const end = (program) => new Promise((done) => program.on('exit', done));
const logged = () => readFileSync(`${FOLDER}/log.txt`, 'utf8');

/** Left, top, width and height, out of what the hand says. */
const at = (line) => line.match(/ at (-?\d+),(-?\d+),(\d+),(\d+)/).slice(1).map(Number);
const inFront = async (app) => Number(await hand('front')) === app.program.pid;
/** Its window, whatever it is called right now. */
const OWN = '^Window Class ';
/** Those that somebody can see: one without a name is never drawn. */
const windows = async (app) =>
  (await hand('windows')).split(/\r?\n/).filter((line) => line.startsWith(`${app.program.pid} `) && !/^\d+ \w+ ""/.test(line));

/** A page that does what it is told: this app has no door for a test. */
function obedient(home) {
  const orders = [];
  let asks, runs;
  const next = () => {
    if (!asks || runs || !orders.length) return;
    runs = orders.shift();
    asks.end(runs.script);
    asks = null;
  };
  home.pages['/'] = (_, answer) => html(answer, `<title>At home</title>
    <body style="margin:0;background:#0e1422;color:#dfe6f5;font:16px system-ui;display:grid;place-items:center;height:100vh">The website of a made-up server
    <script>
      addEventListener('popstate', () => fetch('/went' + location.pathname));
      (async () => {
        for (;;) {
          const script = await (await fetch('/next')).text();
          const is = await Promise.resolve().then(() => (0, eval)(script)).catch((error) => String(error));
          await fetch('/said', { method: 'POST', body: JSON.stringify(is ?? null) });
        }
      })();
    </script>`);
  home.pages['/next'] = (_, answer) => {
    asks = answer;
    next();
  };
  home.pages['/said'] = async (request, answer) => {
    let said = '';
    for await (const part of request) said += part;
    answer.end();
    const { done } = runs;
    runs = null;
    done(JSON.parse(said));
    next();
  };
  return (script) => new Promise((done) => {
    orders.push({ script, done });
    next();
  });
}

const writes = (home) => {
  mkdirSync(FOLDER, { recursive: true });
  writeFileSync(`${FOLDER}/zekktris-desktop.json`, JSON.stringify({ serverUrl: home.origin, windowBounds: BOUNDS }));
};

before(() => assert.ok(!existsSync(FOLDER), 'somebody uses Zekktris on this computer'));

/** In peace. Otherwise the icon stays beside the clock until the mouse comes by, and the next test finds that one. */
async function leave(program) {
  if (program.exitCode !== null) return;
  const ended = end(program);
  await hand('leave');
  await Promise.race([ended, wait(5_000)]);
  program.kill();
}

/** One start of the app. `run` gets its page (`js`), its program and its server. */
function app(name, run, ...given) {
  test(name, { timeout: 180_000 }, async () => {
    const home = await server();
    const js = obedient(home);
    writes(home);
    const began = Date.now();
    const program = start(...given);
    try {
      await js('1');
      console.log(`"${name}": the page spoke ${Date.now() - began} ms after the start`);
      // No person has started it, and then Windows 10 leaves it behind.
      if (!given.includes('--hidden')) await hand('press', BOUNDS.x + 300, BOUNDS.y + 16);
      await run({ home, js, program, ended: end(program) });
    } catch (error) {
      screen(`failed ${name}`);
      console.log(`"${name}": ${error.message}\n${logged()}`);
      throw error;
    } finally {
      await leave(program);
      await home.stop();
      await forget(FOLDER);
    }
  });
}

test('a double click brings it to the front, and its page gets the keys', { timeout: 60_000 }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'zk-start-'));
  copyFileSync(PROGRAM, join(folder, 'Zekktris.exe'));
  const home = await server();
  const js = obedient(home);
  writes(home);
  spawn('explorer', [folder]);
  try {
    const [x, y, width, height] = at(await hand('find', 'CabinetWClass', '^Zekktris([.]exe)?$'));
    await hand('press', x + width / 2, y + height / 2, 'twice');
    await until('the page', () => home.wanted('/next'));
    const program = powershell('(Get-Process Zekktris).Id');
    assert.match(program, /^\d+$/);
    await until('it is in front', async () => (await hand('front')) === program);
    assert.ok(await js('document.hasFocus()'));
    screen('after a double click');
  } catch (error) {
    screen('failed after a double click');
    throw error;
  } finally {
    await hand('leave');
    powershell(`(New-Object -ComObject Shell.Application).Windows() | ForEach-Object { $_.Quit() }; Wait-Process Zekktris -Timeout 10 -ErrorAction SilentlyContinue; exit 0`);
    await home.stop();
    await forget(FOLDER);
    await forget(folder);
  }
});

// ── The icon beside the clock ──

/** The button of the window has more words behind a line. */
const ICON = '^Zekktris(?! -)';
const MENU = '^#32768';
/** Windows keeps a new icon behind this small arrow. Its name has changed with Windows 11. */
const ARROW = 'Hidden Icons|Chevron';
/** What the right mouse button opens above the taskbar. */
const LIST = 'Jump List|CoreWindow|Popup|Xaml';
/** Gives the window that the icon is in. */
async function icon() {
  if (await there(TASKBAR, ICON)) return TASKBAR;
  if (!(await there('Overflow', ICON))) await hand('click', TASKBAR, ARROW);
  await hand('find', 'Overflow', ICON);
  await hand('sweep', 'Overflow', ICON);
  await wait(500);
  return 'Overflow';
}

app('the icon beside the clock leads back to the window, and its menu ends the app', async (app) => {
  await app.js(`document.title = '(3) At home'`);
  await until('it is in front', () => inFront(app));
  await wait(500);
  screen('the app as people get it');

  // Closed it goes on, and only the icon is left.
  keys('%{F4}');
  await until('the window is hidden', async () => !(await windows(app)).length);
  assert.equal(await app.js('40 + 2'), 42);
  const place = await icon();
  screen('the icon beside the clock');
  assert.match(await hand('click', place, ICON), /3 unread/);
  await until('the window is back', () => inFront(app));

  const [x, , wide] = at(await hand('click', await icon(), ICON, 'right'));
  await hand('find', MENU, 'Quit');
  screen('the menu of the icon');
  const menu = await hand('list', MENU);
  const [left, , width] = at(menu), mouse = x + wide / 2;
  assert.ok(left > mouse - 5 || left + width < mouse + 5, `the menu lies beside the mouse: ${left}, ${width}, ${mouse}`);
  const entries = [...menu.matchAll(/^MenuItem "(.*)" .*?( On)?\r?$/gm)].map(([, name, ticked]) => name + (ticked ?? ''));
  assert.deepEqual(entries, ['Open Zekktris', 'Reload', `Change server… (127.0.0.1:${app.home.port})`, 'Start on login', 'Close to tray On', 'Quit']);
  // Whoever leaves it open stops nothing.
  assert.equal(await app.js('40 + 2'), 42);
  await hand('click', MENU, 'Quit');
  assert.equal(await app.ended, 0);
  await hand('click', TASKBAR, ARROW).catch(() => {});
  assert.equal(await there('Overflow', ICON), null, 'the icon is gone');
  keys('{ESC}');
});

app('the button in the taskbar opens the window too', async (app) => {
  await until('it is in front', () => inFront(app));
  await hand('press', BOUNDS.x + BOUNDS.width - 115, BOUNDS.y + 16);
  await until('it is put away', async () => !(await inFront(app)));
  await hand('click', TASKBAR, '^(Zekktris|At home).* - ', 'right');
  await hand('find', LIST, '^Open Zekktris$');
  await wait(500);
  screen('the menu in the taskbar');
  await hand('click', LIST, '^Open Zekktris$');
  await until('it is back', () => inFront(app));
});

app('the log opens in the editor of Windows', async () => {
  await hand('click', await icon(), ICON, 'right');
  await hand('click', MENU, '^Change server');
  await hand('click', OWN, '^Open the log$');
  await hand('find', '^Notepad', 'log');
  await wait(500);
  screen('the log');
  powershell('Stop-Process -Name notepad; exit 0');
});

// ── Notifications ──

const NOTE = 'notification';

app('a notification comes up, and a click on it brings the window', async (app) => {
  assert.deepEqual(await windows(app), [], 'it starts hidden');
  await beDisturbed();
  const notify = (title, more) => app.js(`void (() => {
    const note = (window.notes ??= {})[${JSON.stringify(title)}] = new Notification(${JSON.stringify(title)}, ${JSON.stringify(more)});
    note.onclick = () => fetch('/clicked/' + encodeURIComponent(note.title ?? ${JSON.stringify(title)}));
  })()`);
  await app.js(`void (() => {
    const red = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
    Object.assign(red.getContext('2d'), { fillStyle: '#ff0000' }).fillRect(0, 0, 256, 256);
    zekktris.setAppIcon({ window: red.toDataURL(), tray: red.toDataURL() });
  })()`);
  await wait(500);
  await notify('Sam', { body: 'hello <b>there</b> & "you"', tag: '7' });
  const [x, y] = at(await hand('find', NOTE, '^Sam$'));
  await wait(1_000);
  screen('a notification');
  // The picture of the website's theme stands before the name.
  assert.equal(colourAt(x - 30, y + 20), '#ff0000');
  await hand('find', NOTE, '^hello <b>there</b> & "you"$');
  await hand('click', NOTE, '^Sam$');
  await until('the page hears it', () => app.home.wanted('/clicked/Sam'));
  await until('the window is in front', () => inFront(app));
  screen('after the click on it');

  await notify('Incoming call', { body: 'Sam', requireInteraction: true });
  await hand('find', NOTE, '^Incoming call$');
  // Others go after five seconds.
  await wait(9_000);
  await hand('find', NOTE, '^Incoming call$', '-Seconds', '1');
  screen('a notification that stays');
  await app.js(`notes['Incoming call'].close()`);
  await until('it is taken back', () => hand('find', NOTE, '^Incoming call$', '-Seconds', '1').then(() => false, () => true));
}, '--hidden');

// ── What can be shared ──

/** A page with one large button that asks for the screen. `answers`: what came of it. */
const SHARES = `void (() => {
  document.body.innerHTML = '<button style="position:fixed;inset:0;width:100%;height:100%;font:32px system-ui">Show my screen</button>';
  Object.assign(window, { asked: 0, answers: [] });
  document.querySelector('button').onclick = () => ++asked && navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }).then((stream) => answers.push(stream), (error) => answers.push(String(error)));
})()`;
const BUTTON = [BOUNDS.x + 200, BOUNDS.y + 300];
const answer = (app, count) => until('an answer', async () => (await app.js('answers.length')) >= count && app.js('String(answers.at(-1))'));

app('the browser asks what to share, and a change of mind is no fault', async (app) => {
  await app.js(SHARES);
  await until('it is in front', () => inFront(app));
  await hand('press', ...BUTTON);
  await hand('find', OWN, '^Cancel$');
  await wait(2_000);
  screen('what to share');
  keys('{ESC}');
  assert.match(await answer(app, 1), /NotAllowedError/);
  await until('the window has its name again', async () => /"At home"/.test(await windows(app)));
});

app('the list of what can be shared has room in the smallest window', async (app) => {
  await app.js(SHARES);
  await until('it is in front', () => inFront(app));
  await hand('pull', BOUNDS.x + BOUNDS.width + 3, BOUNDS.y + BOUNDS.height + 3, BOUNDS.x + 300, BOUNDS.y + 300);
  await wait(500);
  const [, width, height] = String(await windows(app)).match(/ at \d+,\d+,(\d+),(\d+)/).map(Number);
  assert.ok(width < 520 && height < 600, `${width} x ${height}`);
  await hand('press', ...BUTTON);
  await hand('find', OWN, '^Cancel$');
  await wait(1_500);
  screen('what to share in the smallest window');
  for (const part of ['^Window$', '^Entire Screen$', '^Share$', '^Cancel$']) {
    const [x, y, wide, high] = at(await hand('find', OWN, part));
    assert.ok(x >= BOUNDS.x && y >= BOUNDS.y && x + wide < BOUNDS.x + width && y + high < BOUNDS.y + height, `${part} ${x} ${y}`);
  }
  await hand('click', OWN, '^Cancel$');
  assert.match(await answer(app, 1), /NotAllowedError/);
});

/** What is shared, and how large the pictures are that arrive. */
const SHARED = `(async () => {
  const video = Object.assign(document.createElement('video'), { srcObject: answers.at(-1), muted: true });
  await video.play();
  const tracks = video.srcObject.getTracks().map((track) => track.kind + ' ' + track.readyState);
  return [video.srcObject.getVideoTracks()[0].getSettings().displaySurface, video.videoWidth, video.videoHeight, ...tracks];
})()`;

for (const [what, name, itsSound] of [['monitor', '^Entire screen$', 'system audio$'], ['window', '^Character Map$', 'app audio']]) {
  app(`a ${what} is shared with its sound`, async (app) => {
    const other = spawn('charmap.exe');
    try {
      await hand('find', 'Character Map$', '^Character Map$');
      // The other one has come up in front.
      await hand('click', await icon(), ICON);
      await until('it is in front', () => inFront(app));
      await app.js(SHARES);
      await hand('press', ...BUTTON);
      await hand('find', OWN, '^Cancel$');
      // The window that asks isn't in the list, also when the website gives it another name meanwhile.
      await app.js(`document.title = '(3) At home'`);
      await wait(1_500);
      const offered = (await hand('list', OWN)).match(/(?<=").*(?=" \(DesktopMediaSourceView\))/g);
      assert.ok(offered.includes('Character Map') && !offered.some((one) => one.includes('At home')), offered.join());
      if (what === 'monitor') await hand('click', OWN, '^Entire Screen$');
      await wait(1_000);
      await hand('click', OWN, name);
      // An older engine has sound for a whole screen only, and says so.
      const silent = await there(OWN, 'share a screen instead');
      if (!silent) await hand('click', OWN, itsSound, 'toggle');
      await hand('click', OWN, '^Share( with Audio)?$');
      assert.match(await answer(app, 1), /MediaStream/);
      await until('it has the name', async () => /"\(3\) At home"/.test(await windows(app)));
      const [surface, width, height, ...tracks] = await app.js(SHARED);
      assert.deepEqual([surface, ...tracks], [what, ...(silent ? [] : ['audio live']), 'video live']);
      assert.ok(width > 200 && height > 200, `${width} x ${height}`);
      await wait(1_000);
      screen(`a shared ${what}`);
    } finally {
      other.kill();
    }
  });
}

// The browser takes a picture of every window in its list, about once a second. Both would wait for each other for ever if
// the list were closed while it takes one of ours. So ours isn't in it.
app('the list of what can be shared can be closed at any time', async (app) => {
  await app.js(SHARES);
  await until('it is in front', () => inFront(app));
  await hand('again', ...BUTTON, 20);
  // Now and then the list comes up only after the key, and then the next click lands on it.
  await until('an answer each time', async () => {
    const [asked, answers] = await app.js('[asked, answers.length]');
    console.log(`${answers} answers to ${asked} questions`);
    return asked === answers || void keys('{ESC}');
  });
  keys('%{F4}');
  await until('the window is hidden', async () => !(await windows(app)).length);
});

// ── Links, and another server ──

test('the app opens its window and takes a link', { timeout: 60_000 }, async () => {
  const [home, other] = [await server(), await server()];
  obedient(home);
  const opens = async (server) => {
    const began = Date.now();
    await until('the page', () => server.wanted('/'));
    console.log(`it asked the server ${Date.now() - began} ms after its start`);
  };
  writes(home);
  let first = start();
  try {
    await opens(home);
    await wait(2_000);
    console.log(powershell(`Get-Process zekktris-desktop, msedgewebview2 | ForEach-Object { '{0,-18} {1,6:N1} MB of its own' -f $_.Name, ($_.PrivateMemorySize64 / 1MB) }`));
    assert.equal(await end(start('zekktris://channel/5')), 0);
    await until('the place', () => home.wanted('/went/channel/5'));
    assert.equal(first.exitCode, null, 'it goes on');
    // With another server the browser gets other switches, and the one from before is still there for a moment.
    first.kill();
    writes(other);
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

// ── Another screen, another taskbar ──

app('where everything is larger, the icons are drawn anew', async (app) => {
  await app.js(`document.title = '(3) At home'`);
  // Otherwise there is no room for it. Only the Windows of a server knows this command.
  powershell('Set-DisplayResolution -Width 1920 -Height 1080 -Force');
  try {
    await hand('scale', 2);
    const where = async () => at(String(await windows(app)));
    await until('the window has grown', async () => /^1[34]\d\d$/.test((await where())[2]));
    await wait(2_000);
    await icon();
    screen('at 150 percent');
    keys('{ESC}');
    // So has its bar.
    const [x, y, width, height] = await where();
    await hand('pull', x + 600, y + 36, x + 700, y + 66);
    await wait(500);
    assert.deepEqual(await where(), [x + 100, y + 30, width, height]);
    await hand('press', x + 100 + width - 110, y + 30 + 24);
    await until('it is large', async () => (await where())[2] >= 1920);
  } finally {
    await hand('scale', 0);
  }
});

app('the icon comes back when the taskbar is new', async () => {
  await icon();
  keys('{ESC}');
  powershell('Stop-Process -Name explorer -Force; Start-Sleep 4; if (-not (Get-Process explorer -ErrorAction SilentlyContinue)) { "it stays away"; Start-Process explorer }');
  await until('the taskbar', () => there(TASKBAR, ARROW), 60_000);
  await until('the icon', icon, 20_000);
  screen('the icon in a new taskbar');
  keys('{ESC}');
});

app('for now: the label in the taskbar while the list is open', async (app) => {
  const labels = (is) => powershell(`Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced' TaskbarGlomLevel ${is}; Stop-Process -Name explorer -Force; Start-Sleep 4; if (-not (Get-Process explorer -ErrorAction SilentlyContinue)) { Start-Process explorer }`);
  const bar = async () => (await hand('list', TASKBAR)).split(/\r?\n/).filter((line) => /^Button/.test(line)).join('\n');
  for (const is of [2, 0]) {
    labels(is);
    await until('the taskbar', () => there(TASKBAR, ARROW), 60_000);
    await wait(3_000);
    await hand('press', BOUNDS.x + 300, BOUNDS.y + 16);
    await wait(1_500);
    screen(`label ${is} before`);
    await app.js(SHARES);
    await wait(500);
    await hand('press', ...BUTTON);
    await hand('find', OWN, '^Cancel$');
    await wait(1_500);
    console.log(`LABEL ${is}, the list is open:\n${await bar()}`);
    await hand('sweep', TASKBAR, '^(Zekktris|At home|zekktris)');
    await wait(1_500);
    screen(`label ${is} while the list is open`);
    await hand('click', OWN, '^Cancel$');
    await wait(1_500);
    screen(`label ${is} after`);
  }
});

// ── The engine ──

const UPDATES = 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate';
const ENGINE = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
app('it hears of a newer engine', async (app) => {
  const own = powershell(`(Get-ItemProperty '${UPDATES}\\Clients\\${ENGINE}').pv`);
  const folder = powershell(`(Get-ItemProperty '${UPDATES}\\ClientState\\${ENGINE}').EBWebView`);
  const newer = own.replace(/^\d+/, (number) => Number(number) + 1);
  const link = folder.replace(own, newer);
  const is = (version, folder) => powershell(`Set-ItemProperty '${UPDATES}\\ClientState\\${ENGINE}' EBWebView '${folder}'; Set-ItemProperty '${UPDATES}\\Clients\\${ENGINE}' pv '${version}'`);
  powershell(`New-Item -ItemType Junction -Path '${link}' -Target '${folder}'`);
  try {
    is(newer, link);
    await until('the log says so', () => logged().includes('there is a newer engine'));
  } finally {
    is(own, folder);
    powershell(`[IO.Directory]::Delete('${link}')`);
  }
});

// ── The lock. Nothing can be seen after this ──

app('it hears that the computer is locked', async (app) => {
  await app.js(`void (window.heard = [], zekktris.onOnScreenChange((is) => heard.push('seen ' + is)), zekktris.onIdleStateChange((is) => heard.push('alone ' + is)))`);
  powershell('rundll32.exe user32.dll,LockWorkStation');
  await until('the log says so', () => logged().includes('the computer is locked'));
  assert.deepEqual(await app.js('heard'), ['seen false', 'alone true']);
});
