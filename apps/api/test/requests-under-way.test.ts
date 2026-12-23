/** What a stop waits for (middleware/index.ts, underWay). */
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { allAnswered, underWay } from '../src/middleware';

it('a request whose client has gone is still waited for', async () => {
  let finish = (): void => undefined;
  let told = false;
  const client = new AbortController();
  const app = new Hono().use(underWay).get('/', async (c) => {
    client.abort();
    await new Promise<void>((resolve) => (finish = resolve));
    told = true;
    return c.text('done');
  });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await expect(fetch(`http://127.0.0.1:${port}/`, { signal: client.signal })).rejects.toThrow();
  // Nobody is connected any more, so that doesn't wait for it.
  await new Promise((resolve) => server.close(resolve));
  setTimeout(finish, 50);
  await allAnswered();
  expect(told).toBe(true);
  await allAnswered(); // and none is left
});
