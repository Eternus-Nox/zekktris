// The bare window of the trial (`ZK_TRIAL` is its program), driven by a script, and the desktop of desk.sh around it. What a
// page is asked goes through Chromium's own way in for developers. What a person does goes over the screen: read what
// stands there, put the mouse on it, click.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { until, wait } from '../tests/app.mjs';

export { until, wait };
export const WAYLAND = !!process.env.WAYLAND_DISPLAY;
export const SEEN = process.env.ZK_SEEN;
export const run = (command, ...given) => execFileSync(command, given, { encoding: 'utf8', maxBuffer: 1 << 26 });

const freePort = () =>
  new Promise((done) => {
    const door = createServer().listen(0, '127.0.0.1', () => {
      const { port } = door.address();
      door.close(() => done(port));
    });
  });

/** Keeps every connection a page makes for its calls, so that it can be asked later what goes over it. */
const KEEPS_CALLS = `window.zkCalls = [];
  window.RTCPeerConnection = class extends RTCPeerConnection { constructor(...given) { super(...given); zkCalls.push(this); } };`;

let opened = 0;

/** Starts the window. `folder` is where it keeps things; whoever takes the same one again continues there. */
export async function open(address, folder, { given = [], env = {}, program = process.env.ZK_TRIAL } = {}) {
  const port = await freePort(), says = join(SEEN, `window-${process.pid}-${++opened}`), from = Date.now();
  const paper = openSync(`${says}.txt`, 'w');
  const it = spawn(program, [address, `--remote-debugging-port=${port}`, `--log-file=${says}.log`, ...given], { env: { ...process.env, ZK_FOLDER: folder, ...env }, stdio: ['ignore', paper, paper] });
  /** What Chromium itself has said since it was started. */
  const said = () => [`${says}.txt`, `${says}.log`].filter((file) => existsSync(file)).map((file) => readFileSync(file, 'utf8')).join('\n');
  let ended;
  const gone = new Promise((done) => it.on('exit', (code, signal) => done((ended = { code, signal }))));
  const page = await until('the page in the window', async () => {
    if (ended) return ended;
    const all = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return all.find(({ type }) => type === 'page');
  }, 40_000);
  if (ended) return { ended, said };
  const ms = Date.now() - from;

  const line = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((yes, no) => Object.assign(line, { onopen: yes, onerror: no }));
  const waiting = new Map();
  line.onmessage = ({ data }) => {
    const { id, result, error, method, params } = JSON.parse(data);
    if (method) return note(method, params);
    const asked = waiting.get(id);
    waiting.delete(id);
    if (error) asked.no(new Error(error.message));
    else asked.yes(result);
  };
  line.onclose = () => { for (const { no } of waiting.values()) no(new Error('the window is gone')); };
  let last = 0;
  const tell = (method, params = {}) =>
    new Promise((yes, no) => {
      waiting.set(++last, { yes, no });
      line.send(JSON.stringify({ id: last, method, params }));
    });
  for (const part of ['Page', 'Runtime', 'Log']) await tell(`${part}.enable`);

  return {
    pid: it.pid,
    /** How long it took until there was a page. */
    ms,
    gone,
    said,
    tell,
    /** As from the developer tools. It waits for a promise, and counts as a click. */
    async eval(expression) {
      const { result, exceptionDetails: wrong } = await tell('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (wrong) throw new Error(wrong.exception?.description ?? wrong.text);
      return result.value;
    },
    async picture(file) {
      const { data } = await tell('Page.captureScreenshot');
      writeFileSync(file, Buffer.from(data, 'base64'));
    },
    /** From here on `traffic` knows what goes over the page's calls. The page starts again for it. */
    async listen() {
      await tell('Page.addScriptToEvaluateOnNewDocument', { source: KEEPS_CALLS });
      await tell('Page.reload');
      await until('the page again', () => this.eval(`!!window.zkCalls && document.readyState === 'complete'`));
    },
    /** As a person does it, with the button of the window. */
    async close() {
      HANDS.close(it.pid);
      return Promise.race([gone, wait(20_000).then(() => 'still there after 20 s')]);
    },
    kill: () => (it.kill('SIGKILL'), gone),
  };
}

/** What a page writes for its developers. Most of it is nothing, but it is the first place to look if something fails. */
function note(method, params) {
  const text = { 'Runtime.consoleAPICalled': () => params.args.map((it) => it.value ?? it.description).join(' '), 'Runtime.exceptionThrown': () => params.exceptionDetails.exception?.description ?? params.exceptionDetails.text, 'Log.entryAdded': () => `${params.entry.text} ${params.entry.url ?? ''}` }[method];
  if (text) appendFileSync(join(SEEN, 'page-says.txt'), `${new Date().toISOString().slice(11, 19)} ${text()}\n`);
}

/** What a page sends and gets in its calls: with which codec, which program does the work, and how large it is. */
export const traffic = (page) => page.eval(`(async () => {
  const all = [];
  for (const call of window.zkCalls ?? []) {
    if (call.connectionState !== 'connected') continue;
    const about = await call.getStats();
    for (const it of about.values()) {
      if (!/^(out|in)bound-rtp$/.test(it.type) || !(it.bytesSent || it.bytesReceived)) continue;
      const { mimeType, sdpFmtpLine } = about.get(it.codecId) ?? {};
      all.push({ [it.type === 'outbound-rtp' ? 'sends' : 'gets']: mimeType, how: sdpFmtpLine, by: it.encoderImplementation ?? it.decoderImplementation,
        size: it.frameWidth && it.frameWidth + 'x' + it.frameHeight, perSecond: it.framesPerSecond, bytes: it.bytesSent ?? it.bytesReceived });
    }
  }
  return all;
})()`);

// ── A person in front of the screen ──

/** The window of a program on an old kind of screen: the one of its windows that has a name. */
export const window = (pid) => run('xdotool', 'search', '--all', '--onlyvisible', '--pid', String(pid), '--name', '.').trim().split('\n').at(-1);

const onX11 = {
  picture: (file) => run('import', '-window', 'root', file),
  touch: (x, y) => run('xdotool', 'mousemove', String(x), String(y), 'sleep', '0.2', 'click', '1'),
  escape: () => run('xdotool', 'key', 'Escape'),
  close: (pid) => run('wmctrl', '-i', '-c', window(pid)),
  hide: (pid) => run('xdotool', 'windowminimize', window(pid)),
};

/** GNOME does what a script says, if desk.sh has started it. */
function gnome(script) {
  const line = `(async () => { ${script} })()`.replace(/\s+/g, ' ');
  const said = run('gdbus', 'call', '--session', '--dest', 'org.gnome.Shell', '--object-path', '/org/gnome/Shell', '--method', 'org.gnome.Shell.Eval', line);
  if (!said.startsWith('(true')) throw new Error(`GNOME says ${said}`);
}
const DEVICES = `const { Clutter, GLib } = imports.gi, now = () => GLib.get_monotonic_time();
  const rest = (ms) => new Promise((done) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => (done(), GLib.SOURCE_REMOVE)));
  const device = (kind) => Clutter.get_default_backend().get_default_seat().create_virtual_device(Clutter.InputDeviceType[kind]);
  const mouse = (global.zkMouse ??= device('POINTER_DEVICE')), keys = (global.zkKeys ??= device('KEYBOARD_DEVICE'));`;
const windowOfGnome = (pid) => `const window = global.get_window_actors().map((it) => it.meta_window).find((it) => it.get_pid() === ${pid} && it.get_title());`;

const onGnome = {
  picture: (file) => run('gdbus', 'call', '--session', '--dest', 'org.gnome.Shell.Screenshot', '--object-path', '/org/gnome/Shell/Screenshot', '--method', 'org.gnome.Shell.Screenshot.Screenshot', 'false', 'false', file),
  touch: (x, y) => gnome(`${DEVICES} mouse.notify_absolute_motion(now(), ${x}, ${y}); await rest(200);
    mouse.notify_button(now(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED); await rest(50);
    mouse.notify_button(now(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);`),
  escape: () => gnome(`${DEVICES} keys.notify_keyval(now(), Clutter.KEY_Escape, Clutter.KeyState.PRESSED); await rest(50);
    keys.notify_keyval(now(), Clutter.KEY_Escape, Clutter.KeyState.RELEASED);`),
  close: (pid) => gnome(`${windowOfGnome(pid)} window.delete(global.get_current_time());`),
  hide: (pid) => gnome(`${windowOfGnome(pid)} window.minimize();`),
  /** Puts a window onto the second screen, the square one. */
  aside: (pid) => gnome(`${windowOfGnome(pid)} window.move_to_monitor(1);`),
};
export const HANDS = WAYLAND ? onGnome : onX11;

/** What is on the screen, as a picture in `ZK_SEEN`. */
export function screen(name) {
  const file = join(SEEN, `${name}.png`);
  HANDS.picture(file);
  return file;
}

/** Every text on the first screen, and where its middle is. Words that stand close to each other are one text. */
function read() {
  const large = '/tmp/zk-large.png', [width, height] = [1600, 900];
  // Small letters are read better when they are larger, and white ones on a dark button only if the picture is turned
  // around. So there are two pictures, one below the other.
  run('convert', screen('now'), '-crop', `${width}x${height}+0+0`, '+repage', '-colorspace', 'Gray', '-resize', '200%', '(', '+clone', '-negate', ')', '-append', large);
  const rows = run('tesseract', large, '-', '--psm', '11', 'tsv').split('\n').slice(1).map((row) => row.split('\t'));
  const texts = [];
  for (const [, page, block, part, row, , left, top, wide, tall, sure, word] of rows) {
    if (!word?.trim() || sure < 20) continue;
    const line = [page, block, part, row].join(), last = texts.at(-1), right = +left + +wide;
    if (last?.line === line && left - last.right < tall) Object.assign(last, { right, text: `${last.text} ${word}` });
    else texts.push({ line, left: +left, right, text: word, y: ((+top + tall / 2) / 2) % height });
  }
  return texts.map(({ text, left, right, y }) => ({ text, x: (left + right) / 4, y }));
}

/** Every place on the screen where a text like this stands, from the top down. */
const find = (like) => read().filter(({ text }) => like.test(text)).sort((a, b) => a.y - b.y);

/** Looks for a text like this until it is there, and clicks on it: on the lowest one, or on the one `which` says. */
export async function touch(like, which = -1) {
  const { x, y } = await until(`${like} on the screen`, () => find(like).at(which), 25_000);
  HANDS.touch(Math.round(x), Math.round(y));
}

/** Something that moves: of a screen on which nothing does no pictures are sent. It is square, and very colourful. */
export async function somethingThatMoves() {
  const given = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=400x400:rate=30', '-window_title', 'Something that moves', '-left', '1180', '-top', '460'];
  const it = spawn('ffplay', given, { stdio: 'ignore', env: { ...process.env, SDL_VIDEODRIVER: WAYLAND ? 'wayland' : 'x11' } });
  await until('something that moves', () => (WAYLAND ? (onGnome.aside(it.pid), true) : window(it.pid)));
  return it;
}

// ── What the whole program needs ──

/** All processes of a program that was started with this number, itself included. */
export function family(pid) {
  const parents = readdirSync('/proc').filter((it) => /^\d+$/.test(it)).flatMap((it) => {
    try {
      // The name stands in brackets and may have any sign in it. Behind it come the state and the parent.
      return [[+it, +readFileSync(`/proc/${it}/stat`, 'utf8').split(') ').at(-1).split(' ')[1]]];
    } catch {
      return [];
    }
  });
  const all = new Set([pid]);
  for (let before = 0; before !== all.size; ) {
    before = all.size;
    for (const [child, parent] of parents) if (all.has(parent)) all.add(child);
  }
  return [...all];
}
