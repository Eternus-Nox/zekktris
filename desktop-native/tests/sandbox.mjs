// Zekktris locks its pages into a box (Chromium's sandbox). On a system like Ubuntu that only works for programs it knows, and
// somebody tells it once: what they see then, what is written down for it, and what nobody can write there.
// It changes the settings of the computer, so it is for one that only runs tests. `ZK_PROGRAM` is the packed app.
//   bash tests/desk.sh x11 node --test tests/sandbox.mjs
import assert from 'node:assert/strict';
import { copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { PROGRAM, forget, linux, screen, settings, startAt, until, wait } from './app.mjs';
import { processOf, server } from './made-up.mjs';

const { HANDS, run, shown, where } = linux;
const RULES = '/etc/apparmor.d', RULE = `${RULES}/zekktris-${process.getuid()}`;
const onlyKnownOnesMay = (yes) => run('sudo', 'sysctl', '-w', `kernel.apparmor_restrict_unprivileged_userns=${yes ? 1 : 0}`);
/** What `pkexec` gets told when it asks whether this person may. Nobody types a password here. */
const administratorSays = (answer) => {
  writeFileSync('/tmp/zk-rule', `polkit.addRule((action) => (action.id === 'org.freedesktop.policykit.exec' ? polkit.Result.${answer} : undefined));\n`);
  run('sudo', 'install', '--mode=644', '/tmp/zk-rule', '/etc/polkit-1/rules.d/00-zekktris-test.rules');
};
const known = () => (existsSync(RULE) ? readFileSync(RULE, 'utf8') : null);
const forgetIt = () => known() && run('sudo', 'sh', '-c', `apparmor_parser --remove ${RULE}; rm ${RULE}`);

const folder = mkdtempSync(join(homedir(), 'zk-sandbox-'));
/** Puts the app into a folder of this person, as somebody does who has loaded it. */
function put(...path) {
  const file = join(folder, ...path);
  mkdirSync(dirname(file), { recursive: true });
  copyFileSync(PROGRAM, file);
  chmodSync(file, 0o755);
  return file;
}

let home, app;
const start = (file, env) => (app = startAt(file, [], { env }));
before(async () => {
  home = await server();
  onlyKnownOnesMay(true);
});
after(async () => {
  onlyKnownOnesMay(false);
  forgetIt();
  await home.stop();
  rmSync(folder, { recursive: true });
});
afterEach(async (t) => {
  screen(`sandbox ${t.name}`);
  await app?.end();
  home.asked.length = 0;
  await forget();
});

const itRuns = () => until('the website', () => home.wanted('/') && app.js(`document.readyState === 'complete'`), 30_000);
/** The page is in a box, by what the system itself says about its process. */
async function isLockedIn() {
  const page = await processOf(app);
  const state = readFileSync(`/proc/${page}/status`, 'utf8');
  assert.match(state, /^Seccomp:\s*2$/m);
  assert.ok(/^NSpid:\s*(.+)$/m.exec(state)[1].split('\t').length > 1);
}
/** The buttons of its window stand in a row at the bottom, the first one on the right. What is written on them is too little
 *  for a program that reads the screen. */
const press = (nth = 1) => {
  const [left, top, width, height] = where(app.program.pid);
  HANDS.press(left + width + 20 - nth * 80, top + height - 50);
};
/** "Quit" is the second one where the window can set something up, and otherwise the only one. */
const quits = async (nth = 1) => {
  press(nth);
  assert.deepEqual(await until('the end', () => app.ended), { code: 1, signal: null });
  assert.equal(home.asked.length, 0, 'it has loaded nothing');
};
const setsUp = async () => {
  await shown(/^Zekktris has to be set up once/);
  press();
};
/** The line in the window is marked from the beginning, so that the middle button of the mouse pastes it. */
const forTheTerminal = () => run('xclip', '-o', '-selection', 'primary');
const test_ = (name, run) => test(name, { timeout: 120_000 }, async () => {
  settings({ serverUrl: home.origin });
  await run();
});

test_('where the system doesn\'t know it, Zekktris says so and loads nothing', async () => {
  start(put('Zekktris.AppImage'));
  await shown(/^Zekktris has to be set up once/);
  screen('sandbox it has to be set up');
  await shown(/administrator's password/);
  await quits(2);
});

test_('"Set up" tells the system about exactly this file, and Zekktris starts', async () => {
  administratorSays('YES');
  const file = start(put('Zekktris.AppImage')).program.spawnfile;
  await setsUp();
  await itRuns();
  await isLockedIn();
  assert.ok(known().includes(`profile zekktris-${process.getuid()} "${file}" flags=(unconfined) {\n  userns,\n}\n`), known());
  assert.equal(run('stat', '-c', '%U %a', RULE).trim(), 'root 644');
});

test_('from then on it starts at once, also when an update has taken its place', async () => {
  start(put('Zekktris.AppImage'));
  await itRuns();
  await isLockedIn();
  await app.end();
  home.asked.length = 0;
  const file = put('new', 'Zekktris.AppImage'), place = join(folder, 'Zekktris.AppImage');
  renameSync(file, place);
  start(place);
  await itRuns();
});

test_('somebody who moves it is asked once more, and the old place is forgotten', async () => {
  const file = put('My Apps (new)', 'Zekktris 2.AppImage');
  start(file);
  await setsUp();
  await itRuns();
  await isLockedIn();
  assert.ok(known().includes(`"${file}"`));
  assert.deepEqual(readdirSync(RULES).filter((name) => /zekktris/.test(name)), [`zekktris-${process.getuid()}`]);
  forgetIt();
});

test_('whoever says no gets the line for a terminal, and that line works', async () => {
  administratorSays('NO');
  const file = put('Zekktris.AppImage');
  start(file);
  await setsUp();
  await shown(/^Zekktris isn.t set up yet/);
  screen('sandbox somebody said no');
  assert.equal(known(), null);
  const line = forTheTerminal();
  assert.equal(line, `sudo '${file}' --set-up-sandbox`);
  await quits();
  // The program in there runs without a screen, and without the person's own settings.
  run('bash', '-c', line);
  assert.ok(known().includes(`"${file}"`));
  start(file);
  await itRuns();
  await app.end();
  forgetIt();
});

test_('where the system can\'t ask, there is the line for a terminal at once', async () => {
  const without = mkdtempSync(join(tmpdir(), 'zk-path-'));
  for (const name of ['sh', 'fusermount3', 'fusermount', 'mount', 'umount']) run('sh', '-c', `ln -s "$(command -v ${name})" '${without}' || true`);
  start(put('Zekktris.AppImage'), { PATH: without });
  await shown(/^You can also tell it in a terminal/);
  assert.match(forTheTerminal(), /^sudo '/);
  await quits();
});

test_('a file whose path means something to the system, or that others can change, is put elsewhere first', async () => {
  administratorSays('YES');
  for (const odd of ['a*', 'a{b,c}', 'a"b', 'a\nb']) {
    const file = put(odd, 'Zekktris.AppImage');
    start(file);
    await shown(/^Put Zekktris into another folder first/);
    await quits();
    // Nor by the way around the window.
    assert.throws(() => run('sudo', file, '--set-up-sandbox'));
  }
  const open = put('open', 'Zekktris.AppImage');
  chmodSync(dirname(open), 0o777);
  start(open);
  await shown(/^Put Zekktris into another folder first/);
  await quits();
  assert.throws(() => run('sudo', open, '--set-up-sandbox'));
  assert.equal(known(), null);
});
