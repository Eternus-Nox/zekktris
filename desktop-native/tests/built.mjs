// The app for Windows as people get it, without the door through which the other tests drive it. Its icon beside the clock, its
// notifications and the browser's list of what can be shared are real here, and so is the mouse that uses them.
// Build it first: cargo build --release
//   node --test tests/built.mjs
// It stores things where everybody's own Zekktris does. So it stops at once on a computer where somebody uses one.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { forget, hand, screen, until, wait } from './app.mjs';
import { html, powershell, server } from './made-up.mjs';

const PROGRAM = fileURLToPath(new URL('../target/release/zekktris-desktop.exe', import.meta.url));
const FOLDER = `${process.env.LOCALAPPDATA}/com.zekktris.desktop`;
const BOUNDS = { x: 40, y: 40, width: 900, height: 640 };

const start = (...given) => spawn(PROGRAM, given, { stdio: 'ignore' });
const end = (program) => new Promise((done) => program.on('exit', done));
const logged = () => readFileSync(`${FOLDER}/log.txt`, 'utf8');

const keys = (what) => powershell(`Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.SendKeys]::SendWait('${what}')`);
const inFront = async (app) => Number(await hand('front')) === app.program.pid;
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

/** One start of the app. `run` gets its page (`js`), its program and its server. */
function app(name, run, ...given) {
  test(name, { timeout: 180_000 }, async () => {
    const home = await server();
    const js = obedient(home);
    writes(home);
    const began = Date.now();
    const program = start(...given);
    const it = { home, js, program, ended: end(program) };
    const slow = setTimeout(() => {
      screen(`slow ${name}`);
      console.log(powershell(`Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe' or Name='zekktris-desktop.exe'" | Sort-Object CreationDate | ForEach-Object { '{0} of {1} {2:HH:mm:ss.fff} {3}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate, ($_.CommandLine -replace '^.*--type=', '--type=').PadRight(90).Substring(0, 90) }`));
    }, 7_000);
    try {
      await js('1');
      clearTimeout(slow);
      console.log(`"${name}": it asked the server ${home.asked[0].at - began} ms after its start, and the page spoke after ${Date.now() - began} ms`);
      await run(it);
    } catch (error) {
      screen(`failed ${name}`);
      console.log(`"${name}":\n${logged()}`);
      throw error;
    } finally {
      program.kill();
      await home.stop();
      await forget(FOLDER);
    }
  });
}

// ── The icon beside the clock ──

const TASKBAR = 'Shell_TrayWnd';
/** The button of the window has more words behind a line. */
const ICON = '^Zekktris(?! -)';
const MENU = '^#32768';
const there = (window, name) => hand('find', window, name, '-Seconds', '1').catch(() => null);
/** Gives the window that the icon is in: Windows keeps a new one behind a small arrow. */
async function icon() {
  if (await there(TASKBAR, ICON)) return TASKBAR;
  if (!(await there('Overflow', ICON))) await hand('click', TASKBAR, 'Hidden Icons');
  await hand('find', 'Overflow', ICON);
  await wait(500);
  return 'Overflow';
}

app('the icon beside the clock leads back to the window, and its menu ends the app', async (app) => {
  console.log(await hand('list', TASKBAR));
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
  console.log(await hand('click', place, ICON));
  await until('the window is back', () => inFront(app));

  await hand('click', await icon(), ICON, 'right');
  await hand('find', MENU, 'Quit');
  screen('the menu of the icon');
  console.log(await hand('list', MENU));
  // Whoever leaves it open stops nothing.
  assert.equal(await app.js('40 + 2'), 42);
  await hand('click', MENU, 'Quit');
  assert.equal(await app.ended, 0);
  await hand('click', TASKBAR, 'Hidden Icons').catch(() => {});
  assert.equal(await there('Overflow', ICON), null, 'the icon is gone');
  keys('{ESC}');
});

// ── Notifications ──

const NOTE = 'notification';
/** The Windows of a server keeps back whatever could disturb. */
async function beDisturbed() {
  const bell = await hand('find', TASKBAR, '^Notifications');
  if (!/disturb on/i.test(bell)) return;
  await hand('click', TASKBAR, '^Notifications');
  await wait(1_500);
  console.log(await hand('list', 'Experience Host'));
  await hand('click', 'Experience Host', '^Do Not Disturb$', '-Seconds', '3').catch(async (error) => {
    console.log(String(error));
    await hand('press', 983, 389);
  });
  await wait(700);
  keys('{ESC}');
  await wait(700);
}

app('a notification comes up, and a click on it brings the window', async (app) => {
  assert.deepEqual(await windows(app), [], 'it starts hidden');
  await beDisturbed();
  const notify = (title, more) => app.js(`void (() => {
    const note = (window.notes ??= {})[${JSON.stringify(title)}] = new Notification(${JSON.stringify(title)}, ${JSON.stringify(more)});
    note.onclick = () => fetch('/clicked/' + encodeURIComponent(note.title ?? ${JSON.stringify(title)}));
  })()`);
  await notify('Sam', { body: 'hello <b>there</b> & "you"', tag: '7' });
  console.log(await hand('find', NOTE, '^Sam$'));
  screen('a notification');
  console.log(await hand('list', NOTE));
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

/** A page with one large button. `through`: what is asked for the screen. `answers`: what came of it. */
const SHARES = `void (() => {
  document.body.innerHTML = '<button style="position:fixed;inset:0;width:100%;height:100%;font:32px system-ui">Show my screen</button><iframe style="position:fixed;width:1px;height:1px"></iframe>';
  Object.assign(window, { answers: [], through: navigator.mediaDevices });
  document.querySelector('button').onclick = () => through.getDisplayMedia({ video: true, audio: true }).then((stream) => answers.push(stream), (error) => answers.push(String(error)));
})()`;
const BUTTON = [BOUNDS.x + 200, BOUNDS.y + 300];
const answer = (app, count) => until('an answer', async () => (await app.js('answers.length')) >= count && app.js('String(answers.at(-1))'));

app('the browser asks what to share, and a change of mind is no fault', async (app) => {
  await app.js(SHARES);
  await until('it is in front', () => inFront(app));
  // While it asks the window stays out of every picture. The page of a frame can ask without the app, so this one is seen.
  await app.js(`void (through = document.querySelector('iframe').contentWindow.navigator.mediaDevices)`);
  await hand('press', ...BUTTON);
  await wait(4_000);
  screen('what to share');
  console.log(await hand('windows'));
  console.log(await hand('list', 'At home'));
  keys('{ESC}');
  console.log(await answer(app, 1));

  await app.js('void (through = navigator.mediaDevices)');
  await hand('press', ...BUTTON);
  await wait(3_000);
  screen('a picture while it asks');
  keys('{ESC}');
  console.log(await answer(app, 2));
  await wait(500);
  screen('after a change of mind');
});

/** What came of it, and how large the pictures are that arrive. */
const SHOWN = `(async () => {
  const is = answers.at(-1);
  if (!(is instanceof MediaStream)) return String(is);
  const video = Object.assign(document.createElement('video'), { srcObject: is, muted: true });
  await video.play();
  return [is.getTracks().map((track) => [track.kind, track.label, track.readyState, track.getSettings().displaySurface]), video.videoWidth, video.videoHeight];
})()`;

for (const [what, name, sound] of [['a screen', '^Entire screen$'], ['a window', '^Character Map$'], ['a screen with its sound', '^Entire screen$', 'system audio$'], ['a window with its sound', '^Character Map$', 'app audio']]) {
  app(`${what} is shared through the browser's own list`, async (app) => {
    const other = spawn('charmap.exe');
    try {
      await hand('find', '^Character Map|Character Map$', 'Character Map');
      await hand('click', await icon(), ICON);
      await until('it is in front', () => inFront(app));
      await app.js(SHARES);
      if (sound) await app.js(`void (through = document.querySelector('iframe').contentWindow.navigator.mediaDevices)`);
      await hand('press', ...BUTTON);
      await hand('find', 'At home', '^Cancel$');
      await wait(1_500);
      if (/screen/.test(what)) await hand('click', 'At home', '^Entire Screen$');
      await wait(1_000);
      console.log(await hand('click', 'At home', name));
      if (sound) console.log(await hand('click', 'At home', sound, 'toggle'));
      await wait(1_500);
      if (sound) console.log(await hand('windows'), '\n', (await hand('list', 'At home')).split(/\r?\n/).filter((line) => !/^(Pane|Image) ""/.test(line)).join('\n'));
      screen(`${what} is chosen`);
      await hand('click', 'At home', '^Share$');
      await answer(app, 1);
      console.log(JSON.stringify(await app.js(SHOWN)));
      await wait(1_000);
      screen(`${what} is shared`);
    } finally {
      other.kill();
    }
  });
}

app('what this browser can play and send', async (app) => {
  console.log(JSON.stringify(await app.js(`({
    plays: Object.fromEntries(['video/mp4; codecs="avc1.64001f,mp4a.40.2"', 'video/mp4; codecs="hvc1.1.6.L93.B0"', 'video/webm; codecs="vp9,opus"', 'audio/mp4; codecs="mp4a.40.2"', 'audio/mpeg'].map((kind) => [kind, [document.createElement('video').canPlayType(kind), MediaSource.isTypeSupported(kind)]])),
    sends: [...new Set(RTCRtpSender.getCapabilities('video').codecs.map((codec) => codec.mimeType))],
  })`)));
});

// The browser takes a picture of every window for its list, about once a second. Both wait for each other for ever when it
// is closed while it takes one of ours. So ours stays out of it.
app('the list of what can be shared can be closed at any time', async (app) => {
  await app.js(SHARES);
  await until('it is in front', () => inFront(app));
  await hand('again', ...BUTTON, 30);
  await answer(app, 30);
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
  console.log(powershell('try { Get-DisplayResolution; Set-DisplayResolution -Width 1920 -Height 1080 -Force; Get-DisplayResolution } catch { "$_" }'));
  try {
    console.log(await hand('scale', 2));
    await wait(3_000);
    screen('at 150 percent');
    await icon();
    screen('the icon at 150 percent');
    console.log((await windows(app)).join('\n'));
    keys('{ESC}');
  } finally {
    await hand('scale', 0);
  }
});

app('the icon comes back when the taskbar is new', async () => {
  await icon();
  keys('{ESC}');
  powershell('Stop-Process -Name explorer -Force; Start-Sleep 4; if (-not (Get-Process explorer -ErrorAction SilentlyContinue)) { "it stays away"; Start-Process explorer }');
  await until('the taskbar', () => there(TASKBAR, 'Hidden Icons'), 60_000);
  await until('the icon', icon, 20_000);
  screen('the icon in a new taskbar');
  keys('{ESC}');
});

// ── The engine ──

const UPDATES = 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate';
const ENGINE = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
app('it hears of a newer engine', async (app) => {
  console.log(powershell(`foreach ($part in 'Clients', 'ClientState') { Get-ItemProperty "${UPDATES}\\$part\\${ENGINE}" | Format-List -Property * -Force | Out-String -Width 200 }`));
  const own = powershell(`(Get-ItemProperty '${UPDATES}\\Clients\\${ENGINE}').pv`);
  const folder = powershell(`(Get-ItemProperty '${UPDATES}\\ClientState\\${ENGINE}').EBWebView`);
  const newer = own.replace(/^\d+/, (number) => Number(number) + 1);
  const is = (version, folder) => powershell(`Set-ItemProperty '${UPDATES}\\ClientState\\${ENGINE}' EBWebView '${folder}'; Set-ItemProperty '${UPDATES}\\Clients\\${ENGINE}' pv '${version}'`);
  try {
    powershell(`New-Item -ItemType Junction -Path '${folder.replace(own, newer)}' -Target '${folder}'`);
    is(newer, folder.replace(own, newer));
    await until('the log says so', () => logged().includes('there is a newer engine'), 90_000);
  } finally {
    is(own, folder);
  }
});

for (const time of [1, 2, 3]) {
  app(`a hidden start (${time})`, async (app) => {
    assert.deepEqual(await windows(app), []);
  }, '--hidden');
}

// ── The lock. Nothing can be seen after this ──

app('it hears that the computer is locked', async (app) => {
  await app.js(`void (window.heard = [], zekktris.onOnScreenChange((is) => heard.push('seen ' + is)), zekktris.onIdleStateChange((is) => heard.push('alone ' + is)))`);
  powershell('rundll32.exe user32.dll,LockWorkStation');
  await until('the log says so', () => logged().includes('the computer is locked'));
  assert.deepEqual(await app.js('heard'), ['seen false', 'alone true']);
});
