// Only to find out how the browser on Windows names what goes wrong. It goes again when that is known.
import { createServer } from 'node:net';
import { forget, settings, start, wait } from './app.mjs';
import { html, server, unproven } from './made-up.mjs';

const home = await server();
const stranger = await unproven();
const silent = createServer((socket) => socket.once('data', () => socket.destroy()));
await new Promise((done) => silent.listen(0, '127.0.0.1', done));
const port = await server();
port.port = 10080;

async function probe(name, serverUrl, more) {
  await forget();
  settings({ serverUrl });
  const app = start();
  await wait(4_000);
  await more?.(app).catch((error) => console.log(error.message));
  const words = await app.js('document.body.innerText').catch((error) => error.message);
  console.log(`\n── ${name}\n${words}\n${app.orders.map((order) => order.slice(0, 120)).join('\n')}\n${app.complaints}`);
  await app.end();
}

await probe('nobody listens', 'http://127.0.0.1:1');
await probe('a port no browser uses, and nobody there', 'http://127.0.0.1:10080');
await port.stop();
await port.listen();
await probe('a port no browser uses, and a server there', 'http://127.0.0.1:10080');
await probe('https where there is none', home.origin.replace('http:', 'https:'));
await probe('a certificate of its own', stranger.origin);
await probe('no answer', `http://127.0.0.1:${silent.address().port}`);
home.pages['/'] = (_, answer) => answer.writeHead(503).end();
await probe('busy', home.origin);
home.pages['/'] = (_, answer) => answer.writeHead(200, { 'content-type': 'application/zip' }).end('x');
await probe('a file where the website should be', home.origin);
home.pages['/'] = (_, answer) => html(answer, 'here');
await probe('gone when it is loaded again', home.origin, async (app) => {
  await home.stop();
  await app.key('F5');
  await wait(3_000);
});
await home.listen();
await probe('the browser ends, and then the page', home.origin, async (app) => {
  const look = await app.look();
  console.log(JSON.stringify(look));
  process.kill(look.process);
  await wait(3_000);
  console.log(JSON.stringify(await app.look()));
});
process.exit();
