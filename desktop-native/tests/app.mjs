// The app from tests/build.sh, driven by a script: `const app = start()`.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';

const PROGRAM = new URL('../target/Test.app/Contents/MacOS/zekktris-desktop', import.meta.url).pathname;
const FOLDER = `${homedir()}/Library/Application Support/test.zekktris.desktop`;
const SETTINGS = `${FOLDER}/zekktris-desktop.json`;
// The app works without the keychain. If WebKit still wanted to use it, macOS would ask whoever sits at this Mac.
const WITHOUT_KEYCHAIN = '(version 1)(allow default)(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))';

export const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** Asks again and again until the answer is something. */
export async function until(what, look, ms = 15_000) {
  for (const end = Date.now() + ms; ; await wait(100)) {
    const it = await Promise.resolve().then(look).catch(() => undefined);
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
export const forget = () => rmSync(FOLDER, { recursive: true, force: true });

export function start(...given) {
  const program = spawn('/usr/bin/sandbox-exec', ['-p', WITHOUT_KEYCHAIN, PROGRAM, ...given], { stdio: ['pipe', 'pipe', 'pipe'] });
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
  program.stderr.on('data', (data) => (app.complaints += data));
  const gone = new Promise((done) =>
    program.on('exit', (code, signal) => {
      app.ended = { code, signal };
      for (const { no } of waiting.values()) no(new Error('the app has ended'));
      done(app.ended);
    }),
  );

  const tell = (what) =>
    new Promise((yes, no) => {
      if (app.ended) return no(new Error('the app has ended'));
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
  app.press = (button) => tell({ press: button });
  app.write = (text) => tell({ write: text });
  app.link = (link) => tell({ link });
  /** A real click and a real key, unlike what a script in the page can make up. */
  app.click = (x = 60, y = 30) => tell({ click: [x, y] });
  app.key = (letter) => tell({ key: letter });
  /** What somebody will choose when they are asked next. `null`: they change their mind. */
  app.files = (files) => tell({ files });
  app.place = (place) => tell({ place });
  app.do = (what) => tell({ do: what });
  app.picture = (to, where) => tell({ picture: to, in: where });
  app.saw = (what) => app.orders.some((order) => (what instanceof RegExp ? what.test(order) : order === what));
  app.gone = gone;
  app.end = () => {
    program.stdin.end();
    return gone;
  };
  return app;
}
