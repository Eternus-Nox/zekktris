// TEMPORARY: browsers slow a hidden page down once more after five minutes. Does this one?
import { test } from 'node:test';
import { forget, settings, start, wait } from './app.mjs';
import { home, html } from './made-up.mjs';

test('hidden for seven minutes', { timeout: 600_000 }, async () => {
  const heard = [];
  home.pages['/'] = (_, answer) => html(answer, `<script>
    let ticks = 0;
    const next = () => (ticks++, setTimeout(next, 100));
    next();
    new EventSource('/news').onmessage = (e) => fetch('/heard?' + e.data + '&' + ticks + '&' + document.visibilityState);
  </script>`);
  home.pages['/news'] = (request, answer) => {
    answer.writeHead(200, { 'content-type': 'text/event-stream' });
    const news = setInterval(() => answer.write(`data: ${Date.now()}\n\n`), 1_000);
    request.socket.on('close', () => clearInterval(news));
  };
  home.pages['/heard'] = (request, answer) => {
    const [sent, ticks, state] = request.url.split('?')[1].split('&');
    heard.push({ late: Date.now() - sent, ticks: Number(ticks), state });
    answer.end();
  };
  await forget();
  settings({ serverUrl: home.origin });
  const app = start('--hidden');
  try {
    for (let minute = 1; minute <= 7; minute++) {
      await wait(60_000);
      const last = heard.splice(0);
      console.log(`minute ${minute}: ${last.length} of 60 messages, the slowest after ${Math.max(...last.map((it) => it.late))} ms, ${last.at(-1)?.ticks - last[0]?.ticks} times a tenth of a second, ${last.at(-1)?.state}`);
    }
  } finally {
    await app.end();
  }
});
