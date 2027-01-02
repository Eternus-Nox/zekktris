// What the bare window looks like on a desktop, with the frame it gets there and without one. An app that draws its own bar
// needs the second: it has to start like that, to stand there without an edge, and to get smaller when somebody pulls at its
// side. The pictures are in `ZK_SEEN`.
//   bash trial-linux/desk.sh gnome node --test trial-linux/looks.mjs
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HANDS, WAYLAND, open, run, screen, wait } from './desktop.mjs';

const PAGE = 'data:text/html,<title>Looks</title><body style="margin: 0; background: teal">';
const picture = (what) => screen(`looks-${process.env.ZK_DESK}-${what}`);
const colour = (file, x, y) => run('convert', file, '-format', `%[pixel:p{${x},${y}}]`, 'info:');
const size = (it) => it.eval('[innerWidth, innerHeight]');

/** Opens the window and says how large it is, and which colour the screen has right beside it. */
async function look(t, what, given) {
  // On Wayland this makes the program write down everything that it and the desktop say to each other.
  const it = await open(PAGE, mkdtempSync(join(tmpdir(), 'zk-looks-')), { given, env: { WAYLAND_DEBUG: 'client' } });
  assert.ok(!it.ended, `it ended at once: ${JSON.stringify(it.ended)} ${it.said().slice(0, 600)}`);
  await wait(2_000);
  const [x, y, width, height] = HANDS.where(it.pid), side = [x + width, y + Math.round(height / 2)], file = picture(what);
  t.diagnostic(`at ${x}, ${y}: ${width} x ${height}, its page ${(await size(it)).join(' x ')}`);
  t.diagnostic(`the screen is ${colour(file, side[0] + 8, side[1])} right beside it and ${colour(file, 1590, 890)} further away`);
  return { it, side };
}

/** Somebody pulls at the right side. Says how much wider the page is afterwards. */
async function pull(t, it, [x, y], by) {
  const [before] = await size(it);
  HANDS.pull(x, y, by);
  await wait(1_500);
  const [after] = await size(it);
  t.diagnostic(`its page is ${before} wide, and ${after} after somebody pulled its right side by ${by}`);
  const about = /(resize|set_min_size|set_max_size|xdg_toplevel\S*configure|pointer\S*(enter|button))\(/;
  if (after === before) for (const line of it.said().split('\n').filter((line) => about.test(line)).slice(0, 40)) t.diagnostic(line);
  return after - before;
}

test('with the frame it gets', { timeout: 60_000 }, async (t) => {
  const { it, side: [x, y] } = await look(t, 'with-a-frame', []);
  // On Wayland the frame is Chromium's own, and one takes hold of it a little outside. On X11 it is the desktop's.
  if (WAYLAND) await pull(t, it, [x + 4, y], -200);
  await it.close();
});

test('without a frame', { timeout: 60_000 }, async (t) => {
  const { it, side: [x, y] } = await look(t, 'without-a-frame', ['--no-frame']);
  const wider = await pull(t, it, [x - 1, y], 100), narrower = await pull(t, it, [x - 1 + wider, y], -300);
  picture('without-a-frame-pulled');
  await it.close();
  assert.ok(wider > 50 && narrower < -200, `${wider} and ${narrower}`);
});
