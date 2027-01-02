// The app for Windows as people get it, without the door through which the other tests drive it. Its icon beside the clock, its
// notifications and the browser's list of what can be shared are real here, and so is the mouse that uses them.
// Build it first: cargo build --release
//   node --test tests/built.mjs
// It stores things where everybody's own Zekktris does. So it stops at once on a computer where somebody uses one.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { forget, screen, until, wait } from './app.mjs';
import { html, powershell, server } from './made-up.mjs';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const PROGRAM = here('../target/release/zekktris-desktop.exe');
const FOLDER = `${process.env.LOCALAPPDATA}/com.zekktris.desktop`;
const BOUNDS = { x: 40, y: 40, width: 900, height: 640 };

const start = (...given) => spawn(PROGRAM, given, { stdio: 'ignore' });
const end = (program) => new Promise((done) => program.on('exit', done));
const logged = () => readFileSync(`${FOLDER}/log.txt`, 'utf8');

/** See hand.ps1. The servers here go on while it looks. */
const hand = (...what) =>
  promisify(execFile)('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', here('hand.ps1'), ...what]).then(
    ({ stdout }) => stdout.trim(),
    (error) => { throw new Error(`nobody could ${what.join(' ')}: ${error.stdout} ${error.stderr}`); },
  );
const keys = (what) => powershell(`Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.SendKeys]::SendWait('${what}')`);
const inFront = async (app) => Number(await hand('front')) === app.program.pid;
/** Zero while the window is hidden. */
const window = (app) => Number(powershell(`(Get-Process -Id ${app.program.pid}).MainWindowHandle`));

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
    const program = start(...given);
    const it = { home, js, program, ended: end(program) };
    try {
      await js('1');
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
/** Windows keeps a new icon behind a small arrow. */
async function icon(button = 'left') {
  const visible = await hand('find', TASKBAR, '^Zekktris', '-Seconds', '1').catch(() => null);
  if (!visible) await hand('click', TASKBAR, 'Hidden Icons');
  await wait(700);
  screen('the icon beside the clock');
  return hand('click', visible ? TASKBAR : 'Overflow', '^Zekktris', button);
}
const MENU = '^#32768';

app('the icon beside the clock leads back to the window, and its menu ends the app', async (app) => {
  console.log(await hand('list', TASKBAR));
  await app.js(`document.title = '(3) At home'`);
  await until('it is in front', () => inFront(app));
  await wait(500);
  screen('the app as people get it');

  // Closed it goes on, and only the icon is left.
  keys('%{F4}');
  await until('the window is hidden', () => window(app) === 0);
  assert.equal(await app.js('40 + 2'), 42);
  console.log(await icon());
  await until('the window is back', () => inFront(app));

  await icon('right');
  await hand('find', MENU, 'Quit');
  screen('the menu of the icon');
  console.log(await hand('list', MENU));
  // Whoever leaves it open stops nothing.
  assert.equal(await app.js('40 + 2'), 42);
  await hand('click', MENU, 'Quit');
  assert.equal(await app.ended, 0);
  assert.equal(await hand('find', TASKBAR, '^Zekktris', '-Seconds', '1').catch(() => 'gone'), 'gone');
});

// ── Notifications ──

const NOTE = 'notification';

app('a notification comes up, and a click on it brings the window', async (app) => {
  assert.equal(window(app), 0, 'it starts hidden');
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

app('the browser asks what to share, and a change of mind is no fault', async (app) => {
  await app.js(`void (() => {
    window.asked = [];
    document.body.innerHTML = '<button style="position:fixed;inset:0;width:100%;height:100%;font:32px system-ui">Share</button>';
    document.querySelector('button').onclick = () => navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }).then(
      (stream) => asked.push(stream.getTracks().map((track) => [track.kind, track.label, track.getSettings()])),
      (error) => asked.push(String(error)));
  })()`);
  console.log(await app.js('navigator.mediaDevices.getSupportedConstraints()'));
  await until('it is in front', () => inFront(app));
  const click = () => powershell(`Add-Type -Namespace Hand -Name User -MemberDefinition '
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint what, int x, int y, int data, IntPtr more);'
    [void][Hand.User]::SetCursorPos(${BOUNDS.x + 200}, ${BOUNDS.y + 200}); [Hand.User]::mouse_event(2, 0, 0, 0, 0); [Hand.User]::mouse_event(4, 0, 0, 0, 0)`);
  click();
  await wait(4_000);
  screen('what to share');
  console.log(await hand('list', 'hare'));
  keys('{ESC}');
  console.log(await until('an answer', async () => (await app.js('asked')).at(-1)));
  screen('after a change of mind');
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

// ── The engine ──

const ENGINE = 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
app('it hears of a newer engine', async (app) => {
  const own = powershell(`(Get-ItemProperty '${ENGINE}').pv`);
  const newer = own.replace(/^\d+/, (number) => Number(number) + 1);
  const is = (version) => powershell(`Set-ItemProperty '${ENGINE}' pv '${version}'`);
  try {
    is(newer);
    await until('the log says so', () => logged().includes('there is a newer engine'), 60_000);
  } finally {
    is(own);
  }
});

// ── The lock. Nothing can be seen after this ──

app('it hears that the computer is locked', async (app) => {
  await app.js(`void (window.heard = [], zekktris.onOnScreenChange((is) => heard.push('seen ' + is)), zekktris.onIdleStateChange((is) => heard.push('alone ' + is)))`);
  powershell('rundll32.exe user32.dll,LockWorkStation');
  await until('the log says so', () => logged().includes('the computer is locked'));
  assert.deepEqual(await app.js('heard'), ['seen false', 'alone true']);
});
