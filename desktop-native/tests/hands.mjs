// Somebody in front of a Linux computer that runs tests only (desk.sh): looks at its screen, and has a hand on its mouse and
// one on its keys. On the older kind of screen (X11) xdotool moves them. With Wayland only the desktop itself can, and GNOME
// does what a script says if it was started for that.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

export const WAYLAND = !!process.env.WAYLAND_DISPLAY;
/** The screen, and how much of it a large window gets. GNOME keeps its own bar above. */
export const SCREEN = [1600, 900];
export const LARGE = WAYLAND ? [0, 32, 1600, 868] : [0, 0, 1600, 900];
const rest = (ms) => new Promise((done) => setTimeout(done, ms));
export const run = (command, ...given) => execFileSync(command, given.map(String), { encoding: 'utf8', maxBuffer: 1 << 26 });

/** The names that the tests have for keys, in those of Linux. */
const NAMES = {
  Ctrl: 'Control_L', Alt: 'Alt_L', Shift: 'Shift_L', Win: 'Super_L', Esc: 'Escape', Enter: 'Return', Space: 'space', ' ': 'space',
  Plus: 'equal', Minus: 'minus', '.': 'period', '/': 'slash', '-': 'minus', _: 'underscore', ':': 'colon',
};
function named(keys) {
  const all = keys.split('+');
  return all.map((key) => NAMES[key] ?? (all.length > 1 && key.length === 1 ? key.toLowerCase() : key));
}
/** From one place to the other, first in small steps: a program counts a pull only from a few dots on. */
const way = (from, to) => [1, 2, 3, 4, ...Array.from({ length: 12 }, (_, n) => Math.round(4 + ((Math.abs(to - from) - 4) * (n + 1)) / 12))]
  .map((by) => from + Math.sign(to - from) * Math.min(by, Math.abs(to - from)));
const between = (x, y, toX, toY) => way(x, toX).map((left, n) => [left, way(y, toY)[n]]);

const onX11 = {
  picture: (file) => run('import', '-window', 'root', file),
  press: (x, y, how) => run('xdotool', 'mousemove', x, y, 'sleep', '0.2', 'click', ...(how === 'twice' ? ['--repeat', 2, '--delay', 100] : []), how === 'right' ? 3 : 1),
  pull: (x, y, toX, toY) =>
    run('xdotool', 'mousemove', x, y, 'sleep', '0.3', 'mousedown', 1, 'sleep', '0.2', ...between(x, y, toX, toY).flatMap((at) => ['mousemove', ...at, 'sleep', '0.03']), 'sleep', '0.3', 'mouseup', 1),
  keys: (keys) => run('xdotool', 'key', named(keys).join('+')),
  type: (text) => run('xdotool', 'type', '--delay', 20, text),
  front: () => Number(run('xdotool', 'getactivewindow', 'getwindowpid')),
  /** Where every window of a program is that can be seen, and how large. */
  windows: (pid) => run('wmctrl', '-l', '-p').trim().split('\n').map((row) => row.split(/\s+/)).filter(([, , owner]) => +owner === pid)
    .map(([id]) => ({ id, place: run('xdotool', 'getwindowgeometry', '--shell', id).match(/(?<==)-?\d+/g).slice(1, 5).map(Number) })),
  close: ({ id }) => run('wmctrl', '-i', '-c', id),
  copy: (file) => run('sh', '-c', `xclip -selection clipboard -target image/png -in '${file}' > /dev/null 2>&1`),
};

/** GNOME runs a script and gives back what it answers. */
export function gnome(script) {
  const line = `(async () => { ${script} })()`.replace(/\s+/g, ' ');
  const said = run('gdbus', 'call', '--session', '--dest', 'org.gnome.Shell', '--object-path', '/org/gnome/Shell', '--method', 'org.gnome.Shell.Eval', line);
  if (!said.startsWith('(true')) throw new Error(`GNOME says ${said}`);
  return JSON.parse(/["'](.*)["']/s.exec(said)?.[1].replaceAll('\\"', '"').replaceAll('\\\\', '\\') || 'null');
}
const BY_HAND = `const { Clutter, GLib } = imports.gi, now = () => GLib.get_monotonic_time();
  const rest = (ms) => new Promise((done) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => (done(), GLib.SOURCE_REMOVE)));
  const device = (kind) => Clutter.get_default_backend().get_default_seat().create_virtual_device(Clutter.InputDeviceType[kind]);
  const mouse = (global.zkMouse ??= device('POINTER_DEVICE')), board = (global.zkBoard ??= device('KEYBOARD_DEVICE'));
  const move = (x, y) => mouse.notify_absolute_motion(now(), x, y);
  const button = (state, which = 'PRIMARY') => mouse.notify_button(now(), Clutter['BUTTON_' + which], Clutter.ButtonState[state]);`;
/** Its windows, without what it opens for a moment, such as a menu. */
const ITS = (pid) => `const its = global.get_window_actors().map((it) => it.meta_window).filter((it) => it.get_pid() === ${pid} && [0, 3, 4].includes(it.get_window_type()));`;

const onGnome = {
  picture: (file) => run('gdbus', 'call', '--session', '--dest', 'org.gnome.Shell.Screenshot', '--object-path', '/org/gnome/Shell/Screenshot', '--method', 'org.gnome.Shell.Screenshot.Screenshot', 'false', 'false', file),
  press: (x, y, how) => gnome(`${BY_HAND} move(${x}, ${y}); await rest(200);
    for (let n = 0; n < ${how === 'twice' ? 2 : 1}; n++) { button('PRESSED', '${how === 'right' ? 'SECONDARY' : 'PRIMARY'}'); await rest(50); button('RELEASED', '${how === 'right' ? 'SECONDARY' : 'PRIMARY'}'); await rest(50); }`),
  pull: (x, y, toX, toY) => gnome(`${BY_HAND} move(${x}, ${y}); await rest(300); button('PRESSED'); await rest(200);
    for (const [x, y] of ${JSON.stringify(between(x, y, toX, toY))}) { move(x, y); await rest(30); }
    await rest(300); button('RELEASED');`),
  keys: (keys) => gnome(`${BY_HAND} const keys = ${JSON.stringify(named(keys)).replaceAll('"', "'")}.map((name) => Clutter['KEY_' + name]);
    for (const key of keys) { board.notify_keyval(now(), key, Clutter.KeyState.PRESSED); await rest(20); }
    for (const key of keys.reverse()) { board.notify_keyval(now(), key, Clutter.KeyState.RELEASED); await rest(20); }`),
  type: (text) => { for (const letter of text) onGnome.keys(letter); },
  front: () => gnome('return global.display.focus_window?.get_pid() ?? 0;'),
  windows: (pid) => gnome(`${ITS(pid)} return its.map((it) => { const { x, y, width, height } = it.get_frame_rect(); return { id: it.get_id(), place: [x, y, width, height] }; });`),
  close: ({ id }) => gnome(`global.get_window_actors().map((it) => it.meta_window).find((it) => it.get_id() === ${id}).delete(global.get_current_time());`),
  copy: (file) => gnome(`const { Gio, GLib, St } = imports.gi; const [, bytes] = Gio.File.new_for_path('${file}').load_contents(null);
    St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', GLib.Bytes.new(bytes));`),
  /** Only the desktop can put a window somewhere. */
  put: ({ id }, x, y) => gnome(`global.get_window_actors().map((it) => it.meta_window).find((it) => it.get_id() === ${id}).move_frame(true, ${x}, ${y});`),
};

export const HANDS = WAYLAND ? onGnome : onX11;

const area = ({ place: [, , width, height] }) => width * height;
/** The window of this program, or the largest if it has several. */
export function windowOf(pid) {
  const [it] = HANDS.windows(pid).sort((a, b) => area(b) - area(a));
  if (!it) throw new Error(`no window of ${pid} can be seen`);
  return it;
}
export const where = (pid) => windowOf(pid).place;

/** Another program with a window of 400 x 400 dots, until it is killed. Something moves in it: of a screen on which nothing
 *  does no pictures are sent. */
export async function another(title = 'Another window') {
  const given = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=400x400:rate=30', '-window_title', title, '-left', 1180, '-top', 460];
  const it = spawn('ffplay', given.map(String), { stdio: 'ignore', env: { ...process.env, SDL_VIDEODRIVER: WAYLAND ? 'wayland' : 'x11' } });
  for (let tries = 0; tries < 100 && !HANDS.windows(it.pid).length; tries++) await rest(100);
  const [left, top, width, height] = where(it.pid);
  return Object.assign(it, { middle: [left + Math.round(width / 2), top + Math.round(height / 2)] });
}

/** What the hands on Windows understand (hand.ps1), as far as it makes sense here. */
export const ORDERS = {
  press: HANDS.press, pull: HANDS.pull, keys: HANDS.keys, front: HANDS.front, copy: HANDS.copy,
  shut: (_down, pid) => process.kill(pid, 'SIGTERM'),
};

export const colourAt = (x, y) => {
  HANDS.picture('/tmp/zk-colour.png');
  return `#${run('convert', '/tmp/zk-colour.png', '-format', `%[hex:u.p{${Math.round(x)},${Math.round(y)}}]`, 'info:').slice(0, 6).toLowerCase()}`;
};

// ── Reading what stands on the screen ──

const NOW = '/tmp/zk-now.png';
/** No single way finds every text. Dark letters on something bright are read best, so for the others the picture is turned
 *  round. And whoever is told how large the dots are misses some buttons and finds other texts. All four at once, and each
 *  with one thread: with more they only wait for each other. Small letters are read better when they are larger. */
const READS = `cd "$(mktemp -d)"
  convert ${NOW} -crop ${SCREEN.join('x')}+0+0 +repage -colorspace Gray -resize 200% dark.png
  convert dark.png -negate bright.png
  for of in dark bright; do
    tesseract $of.png $of-1 --dpi 192 --psm 11 tsv &
    tesseract $of.png $of-2 --psm 11 tsv &
  done 2> /dev/null
  wait
  for way in dark-1 dark-2 bright-1 bright-2; do cat $way.tsv; echo ----; done
  rm -rf "$PWD"`;

/** Every text on the first screen and where its middle is, as each of the ways has read it. */
function read() {
  HANDS.picture(NOW);
  const env = { ...process.env, OMP_THREAD_LIMIT: '1' };
  return execFileSync('bash', ['-c', READS], { encoding: 'utf8', env }).split('----\n').map(textsOf);
}

/** Words next to each other are one text if not much more than a space is between them. */
function textsOf(table) {
  const rows = table.split('\n').slice(1).map((row) => row.split('\t'));
  const words = rows.filter(([,,,,,,,,,, sure, word]) => word?.trim() && sure >= 20)
    .map(([,,,,,, left, top, wide, tall,, text]) => ({ text, left: +left, right: +left + +wide, y: +top + tall / 2, tall: +tall }));
  const texts = [];
  for (const word of words.sort((a, b) => a.left - b.left)) {
    const beside = (it) => Math.abs(it.y - word.y) < Math.max(it.tall, word.tall) / 2 && Math.abs(word.left - it.right) < 40;
    const it = texts.find(beside);
    if (it) Object.assign(it, { right: word.right, text: `${it.text} ${word.text}` });
    else texts.push(word);
  }
  return texts.map(({ text, left, right, y }) => ({ text, x: Math.round((left + right) / 4), y: Math.round(y / 2) }));
}

/** Every place where a text like this stands, from the top down. */
const among = (ways, like) => (ways.map((texts) => texts.filter(({ text }) => like.test(text))).find((some) => some.length) ?? []).sort((a, b) => a.y - b.y);
export const find = (like) => among(read(), like);

/** Waits for a text on the screen. Of several it takes the first, or the last one. */
export async function shown(like, { ms = 15_000, last = false } = {}) {
  for (const end = Date.now() + ms; ; await rest(300)) {
    // On a busy computer reading takes seconds. So there is always one more look after the time is over.
    const late = Date.now() > end, ways = read(), it = among(ways, like).at(last ? -1 : 0);
    if (it) return it;
    if (late) throw new Error(`${like} never stood on the screen, only:\n${ways.map((texts) => texts.map(({ text }) => text).join(' | ')).join('\n')}`);
  }
}
export async function touch(like, how) {
  const { x, y } = await shown(like, how);
  HANDS.press(x, y);
}

/** Somebody has just asked for a screen or a window, and now chooses one: on X11 in the app's own list. With Wayland that
 *  only asks for the kind, and then GNOME shows its list. */
export async function shares(what = 'screen', title = 'Another window') {
  await shown(/^Entire screen/);
  await rest(500);
  if (!WAYLAND) return touch(what === 'screen' ? /^Entire screen/ : new RegExp(`^${title}`));
  await touch(what === 'screen' ? /^Entire screen/ : /^One window/);
  // The first of its two screens is the one that is read here. Its name is that of the maker.
  await touch(what === 'screen' ? /MetaVendor/ : new RegExp(title), { last: true });
  await rest(1_000);
  // Its button "Share" stands as far from the title on the right as "Cancel" does on the left.
  const [cancel, heading] = [await shown(/^Cancel$/), await shown(/^Share Screen$/)];
  HANDS.press(2 * heading.x - cancel.x, heading.y);
}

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

/** Processor time of these processes so far, in seconds. The clock of Linux has a hundred ticks a second. */
export const busy = (pids) => pids.reduce((sum, pid) => {
  try {
    const [user, system] = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ').slice(11, 13);
    return sum + (+user + +system) / 100;
  } catch {
    return sum;
  }
}, 0);

/** Their memory in MB. What several of them share counts once. Those that are locked in show it only to the administrator. */
export function memory(pids) {
  const about = run('sudo', 'sh', '-c', `cat ${pids.map((pid) => `/proc/${pid}/smaps_rollup`).join(' ')} 2>/dev/null || true`);
  return [...about.matchAll(/^Pss:\s+(\d+) kB/gm)].reduce((sum, [, kb]) => sum + +kb, 0) / 1024;
}
