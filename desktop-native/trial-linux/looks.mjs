// What the bare window looks like on a desktop, with the frame it gets there and without one. An app that draws its own bar
// needs the second: it has to start like that, to stand there without an edge, and to get smaller when somebody pulls at its
// side. The pictures are in `ZK_SEEN`.
//   bash trial-linux/desk.sh gnome node --test trial-linux/looks.mjs
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HANDS, open, run, screen, wait } from './desktop.mjs';

const PAGE = 'data:text/html,<title>Looks</title><body style="margin: 0; background: teal">';
const picture = (what) => screen(`looks-${process.env.ZK_DESK}-${what}`);
const colour = (file, x, y) => run('convert', file, '-format', `%[pixel:p{${x},${y}}]`, 'info:');
const size = (it) => it.eval('[innerWidth, innerHeight]');

/** Opens the window and says how large it is, and which colour the screen has right beside it. */
async function look(t, what, given) {
  const it = await open(PAGE, mkdtempSync(join(tmpdir(), 'zk-looks-')), { given });
  assert.ok(!it.ended, `it ended at once: ${JSON.stringify(it.ended)} ${it.said().slice(0, 600)}`);
  await wait(2_000);
  const [x, y, width, height] = HANDS.where(it.pid), side = [x + width, y + Math.round(height / 2)], file = picture(what);
  t.diagnostic(`at ${x}, ${y}: ${width} x ${height}, its page ${(await size(it)).join(' x ')}`);
  t.diagnostic(`the screen is ${colour(file, side[0] + 8, side[1])} right beside it and ${colour(file, 1590, 890)} further away`);
  return { it, side };
}

test('with the frame it gets', { timeout: 60_000 }, async (t) => {
  const { it } = await look(t, 'with-a-frame', []);
  await it.close();
});

test('without a frame', { timeout: 60_000 }, async (t) => {
  const { it, side: [x, y] } = await look(t, 'without-a-frame', ['--no-frame']);
  const [before] = await size(it);
  HANDS.pull(x - 1, y, -200);
  await wait(1_500);
  const [after] = await size(it);
  picture('without-a-frame-pulled');
  t.diagnostic(`its page is ${before} wide, and ${after} after somebody pulled its right side 200 to the left`);
  await it.close();
  assert.ok(before - after > 100);
});
