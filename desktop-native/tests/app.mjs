// The app, driven by a script: `const app = start()`. On the Mac it is the one from tests/build.sh, on Windows and Linux the one
// from `cargo build --features stand-in`, or the one that `ZK_PROGRAM` names.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const WINDOWS = process.platform === 'win32';
export const LINUX = process.platform === 'linux';
/** There the tests run beside somebody who works. On the others they have a computer of their own, and use its mouse and keys. */
export const MAC = process.platform === 'darwin';
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const BUILT = { win32: 'debug/zekktris-desktop.exe', linux: 'debug/zekktris-desktop', darwin: 'Test.app/Contents/MacOS/zekktris-desktop' };
export const PROGRAM = process.env.ZK_PROGRAM ?? here(`../target/${BUILT[process.platform]}`);
const ID = process.env.ZK_TEST_ID ?? 'test.zekktris.desktop';
const DATA = {
  win32: process.env.LOCALAPPDATA,
  linux: process.env.XDG_DATA_HOME || `${homedir()}/.local/share`,
  darwin: `${homedir()}/Library/Application Support`,
};
export const FOLDER = `${DATA[process.platform]}/${ID}`;
/** Mouse, keys and screen of a computer with Linux. */
export const linux = LINUX ? await import('./hands.mjs') : undefined;
/** With Wayland a program doesn't know where its windows are. */
export const WAYLAND = !!linux?.WAYLAND;
const SETTINGS = `${FOLDER}/zekktris-desktop.json`;
// The app works without the keychain. If WebKit still wanted to use it, macOS would ask whoever sits at this Mac.
const WITHOUT_KEYCHAIN = '(version 1)(allow default)(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))';

export const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** Asks again and again until the answer is something. A page that has just gone never answers. */
export async function until(what, look, ms = 15_000) {
  for (const end = Date.now() + ms; ; await wait(100)) {
    const it = await Promise.race([Promise.resolve().then(look).catch(() => undefined), wait(5_000)]);
    if (it) return it;
    if (Date.now() > end) throw new Error(`it never came to this: ${what}`);
  }
}

/** What the app finds when it starts. Text is written as it is, also when it makes no sense. */
export function settings(of) {
  mkdirSync(FOLDER, { recursive: true });
  writeFileSync(SETTINGS, typeof of === 'string' ? of : JSON.stringify(of));
}
export const written = () => JSON.parse(readFileSync(SETTINGS, 'utf8'));
export const logged = () => readFileSync(`${FOLDER}/log.txt`, 'utf8');
/** Whether the app has stored this. */
export const stored = (name) => existsSync(`${FOLDER}/${name}`);
/**
 * On Windows the browser lets go of its files a moment after the app has ended. Not with the retries of `rmSync`: they
 * hold up everything here, also the made-up servers, and the browser kept its files for as long as they went on.
 */
export const forget = (folder = FOLDER) => until(`${folder} is gone`, () => (rmSync(folder, { recursive: true, force: true }), true));

/** What is on the screen of a computer that runs tests only. `ZK_SEEN` is the folder for it. */
export function screen(name) {
  if (MAC || !process.env.ZK_SEEN) return;
  const file = `${process.env.ZK_SEEN}/${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}.png`;
  if (LINUX) return linux.HANDS.picture(file);
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', here('screen.ps1'), file]);
}

/** The colour of one dot on the screen of Windows or Linux. */
export const colourAt = linux?.colourAt ?? ((x, y) =>
  execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Drawing
    $dot = New-Object Drawing.Bitmap 1, 1
    [Drawing.Graphics]::FromImage($dot).CopyFromScreen(${Math.round(x)}, ${Math.round(y)}, 0, 0, $dot.Size)
    '#{0:x6}' -f ($dot.GetPixel(0, 0).ToArgb() -band 0xffffff)`]).toString().trim());

/** Somebody who looks at the screen and uses its mouse: see hand.ps1 and hands.mjs. On Windows the servers here go on
 *  meanwhile. */
export const hand = async (...what) =>
  LINUX ? linux.ORDERS[what[0]](...what.slice(1)) : promisify(execFile)('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', here('hand.ps1'), ...what.map(String)]).then(
    ({ stdout }) => stdout.trim(),
    (error) => { throw new Error(`nobody could ${what.join(' ')}: ${error.stdout} ${error.stderr}`); },
  );

/** What the browser of Windows says when the program is gone before it has put everything away. Nothing is lost by that. */
const LATE = /^.*Failed to unregister class Chrome_WidgetWin_0.*$\r?\n?/gm;

export const SHUTS_DOWN = 'the computer shuts down';

export const start = (...given) => startAt(PROGRAM, given);

/** `free`: without the sandbox. Only for pages that store no keys, because then the keychain can be reached. */
export function startAt(path, given, { env = {}, free = !MAC } = {}) {
  const [command, ...before] = free ? [path] : ['/usr/bin/sandbox-exec', '-p', WITHOUT_KEYCHAIN, path];
  const program = spawn(command, [...before, ...given], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  const waiting = new Map();
  const app = { program, orders: [], complaints: '', ended: false };
  let last = 0;

  createInterface({ input: program.stdout }).on('line', (line) => {
    const said = JSON.parse(line);
    if (said.order) app.orders.push(said.order);
    const asked = waiting.get(said.id);
    waiting.delete(said.id);
    if ('bad' in said) asked?.no(new Error(said.bad));
    else asked?.yes(said.is);
  });
  program.stderr.on('data', (data) => (app.complaints += `${data}`.replace(LATE, '')));
  const ended = () => new Error(`the app has ended: ${JSON.stringify(app.ended)}. Its last words: ${app.complaints.slice(-2_000)}`);
  const gone = new Promise((done) =>
    program.on('exit', async (code, signal) => {
      // What it said last is still on its way.
      await wait(100);
      app.ended = { code, signal };
      for (const { no } of waiting.values()) no(ended());
      done(app.ended);
    }),
  );

  const tell = (what) =>
    new Promise((yes, no) => {
      if (app.ended) return no(ended());
      const id = ++last;
      waiting.set(id, { yes, no });
      const late = () => waiting.delete(id) && no(new Error(`no answer to ${JSON.stringify(what).slice(0, 120)}`));
      setTimeout(late, 20_000).unref();
      program.stdin.write(`${JSON.stringify({ id, ...what })}\n`);
    });

  /** Runs in the website, or in the window where somebody chooses a server. */
  app.js = (js) => tell({ js });
  app.servers = (js) => tell({ js, in: 'servers' });
  app.look = () => tell({ do: 'look' });
  /** On Windows a dialog that is just coming up may not hear it, so somebody presses until it is gone. */
  app.press = async (button) => {
    if (!WINDOWS) return tell({ press: button });
    await until(`the button ${button}`, () => tell({ press: button }));
    return until(`the end of ${button}`, async () => (await wait(200), !(await tell({ press: button }))));
  };
  app.write = (text) => tell({ write: text });
  app.link = (link) => tell({ link });
  /**
   * A real click and a real key, unlike what a script in the page can make up. The place is under the bar that the page has
   * on Windows, and still inside the tiny window on the Mac.
   */
  app.click = (x = 60, y = 45) => tell({ click: [x, y] });
  app.key = (letter) => tell({ key: letter });
  /** A click on a notification. The system never shows one in a test. */
  app.clicked = (key) => tell({ clicked: key });
  /** What happens to the computer: "locked", "unlocked", "asleep" or "awake". The real one isn't looked at in a test. */
  app.computer = (what) => tell({ computer: what });
  /** What its menu offers comes as orders: `Menu(…)`. On the Mac nothing of it is shown. */
  app.rightClick = (x = 60, y = 45, where) => tell({ click: [x, y], right: true, in: where });
  /** The page gets the room of a real window. Only a corner of it is on the screen. */
  app.size = (width, height, where) => tell({ size: [width, height], in: where });
  /** A picture is on the clipboard. That one belongs to the test app alone. */
  app.copied = (png) => tell({ copied: png });
  /** Drags files over the middle of the page. Called again they move on. `app.do('let go')` drops them. */
  app.drag = (files) => tell({ drag: files });
  /** What somebody will choose when they are asked next. `null`: they change their mind. */
  app.files = (files) => tell({ files });
  app.place = (place) => tell({ place });
  app.do = (what) => tell({ do: what });
  /** An entry of the tray, or else of the menu bar. `false`: there is none, or it is grey. */
  app.choose = (title) => tell({ choose: title });
  app.canChoose = (title) => tell({ 'can choose': title });
  /** By an entry of the tray or of the menu bar, or because the computer shuts down. It may be gone before it answers. */
  app.quit = (way) => {
    (way === SHUTS_DOWN ? hand('shut', 'down', program.pid) : app.choose(way)).catch(() => {});
    return until('the end', () => app.ended);
  };
  app.picture = (to, where) => tell({ picture: to, in: where });
  /** `what`: "tray", "dock" or "bar". */
  app.pictureOf = (what, to, where) => tell({ picture: to, of: what, in: where });
  /** What it did and said last, for whoever reads why a test has failed. */
  app.story = () => `\n${app.orders.slice(-12).join('\n')}\n${app.complaints}${app.ended ? `\nIt has ended: ${JSON.stringify(app.ended)}` : ''}`;
  app.saw = (what) => app.orders.some((order) => (what instanceof RegExp ? what.test(order) : order === what));
  app.gone = gone;
  if (LINUX) usesHands(app);
  /** One that hangs is stopped, so that none is left behind on this computer. */
  app.end = () => {
    program.stdin.end();
    const late = setTimeout(() => program.kill('SIGKILL'), 10_000);
    return gone.finally(() => clearTimeout(late));
  };
  return app;
}

/** On Linux mouse and keys aren't the app's: a script moves them for the whole computer. */
function usesHands(app) {
  const { look } = app, { HANDS, where } = linux, { pid } = app.program;
  // Every order brings the app to the front first.
  const at = async (x, y, small) => {
    const its = small ? (await look()).small : (await look(), [0, 0]);
    const [left, top] = where(pid);
    return [Math.round(left + its[0] + x), Math.round(top + its[1] + y)];
  };
  app.click = async (x = 60, y = 45, small) => HANDS.press(...(await at(x, y, small)));
  app.rightClick = async (x = 60, y = 45, small) => HANDS.press(...(await at(x, y, small)), 'right');
  app.key = async (keys) => (await look(), HANDS.keys(keys));
  if (WAYLAND) {
    app.look = async () => {
      const it = await look();
      return it && { ...it, at: it.visible && !it.minimized ? where(pid).slice(0, 2) : null };
    };
  }
}
