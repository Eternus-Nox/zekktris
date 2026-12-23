/** Whose request it is (lib/request.ts): only a proxy of ours is believed. */
import { Hono } from 'hono';
import { afterAll, expect, it } from 'vitest';
import { env } from '../src/env';
import { getClientIp } from '../src/lib/request';

const trusted = env.TRUST_PROXY;
afterAll(() => void (env.TRUST_PROXY = trusted));

const app = new Hono().get('/', (c) => c.json(getClientIp(c)));
const asked = async (headers: Record<string, string>, from: object = {}) =>
  (await app.fetch(new Request('http://x/', { headers }), from)).json();

it('takes the address from Caddy, and from zk-server, which always says it', async () => {
  const headers = { 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1, 198.51.100.2' };
  env.TRUST_PROXY = false;
  expect(await asked(headers)).toBeNull();
  expect(await asked(headers, { fromZkServer: true })).toBe('203.0.113.7');
  env.TRUST_PROXY = true;
  expect(await asked(headers)).toBe('203.0.113.7');
  // Its right end is Caddy's, the rest is whatever the client wrote.
  expect(await asked({ 'x-forwarded-for': headers['x-forwarded-for'] })).toBe('198.51.100.2');
});
