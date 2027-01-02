// Only to find out what Windows and its browser do. It goes again when that is known.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { forget, settings, start, wait } from './app.mjs';
import { server } from './made-up.mjs';

const home = await server();
const SIZE = 3_000_000;
const all = Buffer.alloc(SIZE, 7);
let began = Date.now();
const say = (what) => console.log(`${String(Date.now() - began).padStart(6)}  ${what}`);
const head = (more) => ({ 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.bin"', ...more });
/** Breaks off after half of it. `ranges`: it can go on from there. */
const broken = (ranges) => async (request, answer) => {
  const from = Number(/^bytes=(\d+)-/.exec(request.headers.range)?.[1] ?? 0);
  say(`asked, range ${request.headers.range}`);
  answer.writeHead(from ? 206 : 200, head({ 'content-length': SIZE - from, ...(ranges && { 'accept-ranges': 'bytes', etag: '"1"' }), ...(from && { 'content-range': `bytes ${from}-${SIZE - 1}/${SIZE}` }) }));
  if (from) return answer.end(all.subarray(from));
  for (let n = 0; n < 5; n++) {
    answer.write(all.subarray(n * 300_000, (n + 1) * 300_000));
    await wait(120);
  }
  answer.destroy();
};
home.pages['/ranges'] = broken(true);
home.pages['/none'] = broken(false);
home.pages['/small'] = (_, answer) => (say('asked'), answer.writeHead(200, head()).end('new'));
home.pages['/known'] = (_, answer) => (say('asked'), answer.writeHead(200, head({ 'content-length': 3 })).end('new'));
home.pages['/slow'] = async (_, answer) => {
  say('asked');
  answer.writeHead(200, head({ 'content-length': SIZE }));
  answer.flushHeaders();
  await wait(4_000);
  answer.end(all);
};

const scratch = mkdtempSync(join(tmpdir(), 'zk-probe-'));
const place = join(scratch, 'place.bin');
const click = (path) => `void Object.assign(document.createElement('a'), { href: '${path}' }).click()`;

/** Starts the app, clicks on the file, and `again`: a second time, after what it waits for. */
async function save(name, path, ms, again) {
  console.log(`\n── ${name}`);
  rmSync(place, { force: true });
  await forget();
  settings({ serverUrl: home.origin });
  const app = start();
  for (let n = 0; n < 50 && !app.saw('Show'); n++) await wait(100);
  await wait(1_000);
  createInterface({ input: app.program.stdout }).on('line', (line) => {
    const { order } = JSON.parse(line);
    if (/^(File|State|Tell|Right)/.test(order)) say(order.slice(0, 700));
  });
  began = Date.now();
  await app.place(place);
  await app.js(click(path));
  if (again) {
    await again();
    say('the second click');
    await app.place(join(scratch, 'other.bin'));
    await app.js(click(path));
  }
  await wait(ms);
  await app.end();
}

const there = async () => {
  while (!existsSync(place)) await wait(5);
};
await save('the line breaks, and it goes on from there', '/ranges', 3_000);
await save('the line breaks, and it begins again', '/none', 9_000);
await save('a second time as soon as the first is there, size unknown', '/small', 3_000, there);
await save('a second time as soon as the first is there, size known', '/known', 3_000, there);
await save('a second time while nothing has come yet', '/slow', 7_000, () => wait(1_500));
process.exit(0);
