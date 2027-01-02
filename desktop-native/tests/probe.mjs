// Only to find out what the browser on Windows does. It goes again when that is known.
import { forget, settings, start, wait } from './app.mjs';
import { html, server } from './made-up.mjs';

const home = await server();
const elsewhere = await server();
const other = (path) => `http://localhost:${elsewhere.port}${path}`;
let began = Date.now();
const time = () => `${((Date.now() - began) / 1000).toFixed(2)}`.padStart(6);
elsewhere.pages['*'] = (request, answer) => {
  console.log(`${time()} the other server was asked for ${request.url} ${request.headers['sec-fetch-dest']} ${request.headers['sec-purpose'] ?? ''}`);
  html(answer, 'x');
};

async function opened() {
  await forget();
  settings({ serverUrl: home.origin });
  const app = start();
  for (let n = 0; n < 50 && !app.saw('Show'); n++) await wait(100);
  await wait(1_000);
  return app;
}

/** What the app says while something happens. */
async function during(app, name, ms, what) {
  let seen = app.orders.length;
  console.log(`\n── ${name}`);
  began = Date.now();
  await what();
  for (const end = Date.now() + ms; Date.now() < end; await wait(20)) {
    for (; seen < app.orders.length; seen++) if (!/^(Tell|Bar|LookAt|Tray|Title)/.test(app.orders[seen])) console.log(`${time()} ${app.orders[seen].slice(0, 200)}`);
  }
}

const app = await opened();
const put = (attributes) => app.js(`void (document.body.innerHTML = ${JSON.stringify(`<a style="position:fixed;inset:0" ${attributes}>x</a>`)})`);
const click = () => app.js(`document.querySelector('a').click()`);
await during(app, 'a script goes to another port', 800, () => app.js(`void (location.href = '${elsewhere.origin}/script')`));
await during(app, 'a script goes to another site', 800, () => app.js(`void (location.href = '${other('/script-site')}')`));
for (const [name, attributes] of [
  ['a link to another port', `href="${elsewhere.origin}/link"`],
  ['a link to another site', `href="${other('/link-site')}"`],
  ['a link to a file of another port', `href="${elsewhere.origin}/file" download`],
  ['a link to another site in a new window', `href="${other('/blank')}" target="_blank"`],
  ['an address of the app', 'href="about:servers"'],
  ['another address of the app', 'href="zekktris-app:servers"'],
]) {
  await put(attributes);
  await during(app, name, 800, click);
}
await put(`href="${other('/real')}"`);
await during(app, 'a real click on a link to another site', 1_200, () => app.click());
home.pages['/moves'] = (_, answer) => answer.writeHead(302, { location: other('/moved') }).end();
await during(app, 'the server sends the page to another site', 1_200, () => app.js(`void (location.href = '/moves')`));
await app.end();

for (const tools of [false, true]) {
  const app = await opened();
  if (tools) console.log('the developer tools said', await app.js('the developer tools'));
  await during(app, tools ? 'a page hangs, after a word of the developer tools' : 'a page hangs', 35_000, async () => {
    app.js('setTimeout(() => { for (const end = Date.now() + 30_000; Date.now() < end; ); }, 200) && 0');
    await wait(500);
    await app.click();
  });
  app.program.kill();
  await wait(1_000);
}
process.exit();
