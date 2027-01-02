// Whether Chromium can lock in its processes that show pages (its sandbox), on a computer where every program may do so, and
// on one like Ubuntu's, where a program has to be known for it: once from a folder (`ZK_TRIAL`) and once from the packed
// file (`ZK_PACKED`). It changes that setting of the computer, so it is for one that only runs tests.
//   bash trial-linux/desk.sh x11 node --test trial-linux/sandbox.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { family, open, run, until } from './desktop.mjs';

const { ZK_TRIAL: FOLDER, ZK_PACKED: PACKED, CEF_PATH: CHROMIUM } = process.env;
const everybodyMay = (yes) => run('sudo', 'sysctl', '-w', `kernel.apparmor_restrict_unprivileged_userns=${yes ? 0 : 1}`);
after(() => everybodyMay(true));

/** Starts the window and says how well its pages are locked in, or why it doesn't start. */
async function look(t, what, program, given = []) {
  const it = await open('chrome://sandbox', mkdtempSync(join(tmpdir(), 'zk-sandbox-')), { program, given });
  if (it.ended) {
    t.diagnostic(`${what}: it doesn't start, ${JSON.stringify(it.ended)}. It says: ${it.said().split('\n').find((line) => /sandbox/i.test(line))?.slice(0, 400)}`);
    return 'nothing';
  }
  const says = await until('the page about it', () => it.eval(`document.body.innerText.includes('andboxed') && document.body.innerText`));
  t.diagnostic(`${what}, a page after ${it.ms} ms: ${says.replace(/\s*\n\s*/g, ' | ').replaceAll('\t', ' ')}`);
  for (const pid of family(it.pid)) {
    const kind = /--type=([\w-]+)/.exec(readFileSync(`/proc/${pid}/cmdline`, 'utf8'))?.[1] ?? 'first';
    const state = readFileSync(`/proc/${pid}/status`, 'utf8');
    t.diagnostic(`   ${kind}: seccomp ${/^Seccomp:\s*(\d)/m.exec(state)[1]}, process spaces ${/^NSpid:\s*(.+)/m.exec(state)[1].split('\t').length}`);
  }
  await it.close();
  return /Layer 1 Sandbox\s+(\w+)/.exec(says)?.[1];
}

test('where every program may', { timeout: 120_000 }, async (t) => {
  everybodyMay(true);
  assert.equal(await look(t, 'from a folder', FOLDER), 'Namespace');
  assert.equal(await look(t, 'packed', PACKED), 'Namespace');
  t.diagnostic(run('sh', '-c', 'mount | grep -i appimage || true'));
});

test('where only known programs may', { timeout: 120_000 }, async (t) => {
  everybodyMay(false);
  assert.equal(await look(t, 'from a folder', FOLDER), 'nothing');
  assert.equal(await look(t, 'packed', PACKED), 'nothing');
});

test('where the packed file was made known once, by an administrator', { timeout: 120_000 }, async (t) => {
  const rule = join(mkdtempSync(join(tmpdir(), 'zk-rule-')), 'zekktris-trial');
  writeFileSync(rule, `abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile zekktris-trial ${realpathSync(PACKED)} flags=(unconfined) {\n  userns,\n}\n`);
  run('sudo', 'apparmor_parser', '--replace', rule);
  const how = await look(t, 'packed and known', PACKED);
  run('sudo', 'apparmor_parser', '--remove', rule);
  assert.equal(how, 'Namespace');
});

test('where Chromium\'s own helper belongs to the administrator, as an installed package can have it', { timeout: 120_000 }, async (t) => {
  run('sudo', 'install', '--owner=root', '--group=root', '--mode=4755', join(CHROMIUM, 'chrome-sandbox'), dirname(FOLDER));
  assert.equal(await look(t, 'from a folder with the helper', FOLDER), 'SUID');
});
