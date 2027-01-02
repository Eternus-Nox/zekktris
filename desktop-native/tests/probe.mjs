// Only to find out what the browser on Windows does with a file that breaks off. It goes again when that is known.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { forget, settings, start, wait } from './app.mjs';
import { at, scratch, server } from './made-up.mjs';

const home = await server();
const place = join(scratch, 'broken.bin');

/** The first 1.5 MB come, and then the line is cut. `after`: what the server does when it is asked again. */
async function breaks(name, length, after, seconds) {
  const began = Date.now(), time = () => `${((Date.now() - began) / 1000).toFixed(1)}`.padStart(5);
  await forget();
  settings({ serverUrl: home.origin });
  let times = 0;
  home.pages = {
    '/file': async (request, answer) => {
      console.log(`${time()} asked ${++times} ${JSON.stringify({ range: request.headers.range, 'if-range': request.headers['if-range'] })}`);
      if (times > 1 && after === 'refuses') return request.socket.destroy();
      if (times > 1 && after === 'not found') return answer.writeHead(404).end('no');
      answer.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.bin"', ...(length && { 'content-length': 3_000_000 }) });
      for (let n = 0; n < 5; n++) {
        await wait(120);
        answer.write(Buffer.alloc(300_000, n));
      }
      await wait(120);
      answer.destroy();
    },
  };
  console.log(`\n── ${name}`);
  const app = start();
  for (let n = 0; n < 50 && !app.saw('Show'); n++) await wait(100);
  await wait(1_000);
  await app.place(place);
  await app.js(`void Object.assign(document.createElement('a'), { href: '/file' }).click()`);
  let seen = app.orders.length;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(50)) {
    for (; seen < app.orders.length; seen++) if (!/^(Tell|Bar|LookAt)/.test(app.orders[seen])) console.log(`${time()} ${app.orders[seen].slice(0, 200)}`);
    await app.place(place);
  }
  console.log(readdirSync(scratch).join(' '), '|', app.complaints);
  await app.end();
}

await breaks('the same again and again', true, 'again', 40);
await breaks('without a length', false, 'again', 15);
await breaks('refuses', true, 'refuses', 40);
await breaks('not found', true, 'not found', 20);
process.exit();
