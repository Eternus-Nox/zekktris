// What the tests of the window have in common: two made-up servers, and one start of the app for each test.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { forget, screen, settings, start, until } from './app.mjs';

/** A made-up server. `pages`: what it answers, by path. Without an entry: a small page. `asked`: who wanted what. */
export async function server(host = '127.0.0.1') {
  const it = { asked: [], pages: {}, open: new Set() };
  const http = createServer((request, answer) => {
    it.asked.push({ path: request.url, cookie: request.headers.cookie ?? '', agent: request.headers['user-agent'] });
    const page = it.pages[request.url.split('?')[0]] ?? it.pages['*'];
    if (page) return page(request, answer);
    if (request.url === '/api/v1/instance/info') return json(answer, { software: 'zekktris' });
    html(answer, `<title>At home</title><h1>${request.url}</h1>`);
  });
  http.on('connection', (socket) => it.open.add(socket.on('close', () => it.open.delete(socket))));
  it.listen = () => new Promise((done) => http.listen(it.port ?? 0, host, done));
  it.stop = () => new Promise((done) => (http.close(done), it.open.forEach((socket) => socket.destroy())));
  await it.listen();
  it.port = http.address().port;
  it.origin = `http://${host}:${it.port}`;
  it.wanted = (path) => it.asked.filter((a) => a.path === path).length;
  return it;
}
export const html = (answer, body) => answer.writeHead(200, { 'content-type': 'text/html' }).end(body);
const json = (answer, body) => answer.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));

export const scratch = mkdtempSync(join(tmpdir(), 'zk-window-'));
export let home, elsewhere;
before(async () => {
  home = await server();
  elsewhere = await server();
});
after(async () => {
  await Promise.all([home.stop(), elsewhere.stop()]);
  rmSync(scratch, { recursive: true });
  forget();
});

/** When the first three fail the app doesn't work at all, and the others would only take their time. */
let good = 0, bad = 0;

/**
 * One start of the app, at the made-up server. It ends with the test, also when that fails. `given`: what it is started
 * with. `of`: its settings. `first`: done before it starts; then the test doesn't wait for the page.
 */
export function app(name, run, { given = [], of = {}, first } = {}) {
  test(name, { timeout: 120_000 }, async (t) => {
    if (!good && bad === 3) return t.skip();
    home.pages = {};
    elsewhere.pages = {};
    home.asked.length = 0;
    forget();
    settings({ serverUrl: home.origin, ...of });
    await first?.();
    const app = start(...given);
    try {
      if (!first) await at(app, '/');
      await run(app);
      assert.equal(app.complaints, '');
      good++;
    } catch (error) {
      bad++;
      error.message += `\n${app.orders.slice(-12).join('\n')}\n${app.complaints}`;
      screen(`failed ${name}`);
      throw error;
    } finally {
      await app.end();
    }
  });
}
export const at = (app, path) =>
  until(`the page ${path}`, () => app.js(`document.readyState === 'complete' && location.href === ${JSON.stringify(home.origin + path)}`));
export const question = (app) => until('a question', async () => (await app.look()).question);
