/** What a program is told that looks whether the server is well: one of Docker, or of whoever runs it. */
import type { Story } from '../twin';

const TOKEN = 'for the one that watches';
const GATEWAYS = 'zekktris:gateway:stats';

const numbers: Story = {
  name: 'watching: numbers for whoever has the token',
  settings: { METRICS_TOKEN: TOKEN },
  async tell({ get, change, inRedis, redisRefuses, town: { nick, stan } }) {
    const ask = (authorization?: string) => get(null, '/metrics', { headers: authorization === undefined ? {} : { authorization } });
    for (const given of [undefined, '', 'Bearer', 'Bearer ', TOKEN, `bearer ${TOKEN}`, `Basic ${TOKEN}`, `Bearer  ${TOKEN}`, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`, `Bearer ${TOKEN.toUpperCase()}`, 'Bearer é']) await ask(given);
    await ask(`Bearer ${TOKEN}`);
    // Somebody's own token is no such token.
    for (const who of [nick, stan]) await get(who, '/metrics');
    inRedis('HSET', GATEWAYS, 'program-1', JSON.stringify({ c: 3, u: 2, t: Date.now() }));
    await ask(`Bearer ${TOKEN}`);
    redisRefuses(/PING/);
    await ask(`Bearer ${TOKEN}`);
    redisRefuses(null);
    inRedis('DEL', GATEWAYS);
    await change('ALTER TABLE scheduled_messages RENAME TO elsewhere');
    await ask(`Bearer ${TOKEN}`);
    await change('ALTER TABLE elsewhere RENAME TO scheduled_messages');
  },
};

const nothing: Story = {
  name: 'watching: without a token there is nothing to see',
  async tell({ get, post, town: { stan } }) {
    for (const authorization of ['Bearer ', 'Bearer undefined', `Bearer ${TOKEN}`]) await get(null, '/metrics', { headers: { authorization } });
    for (const who of [null, stan]) await get(who, '/metrics');
    await post(null, '/metrics', {});
    for (const path of ['/health', '/health/ready', '/health/', '/health/x', '/healthy']) await get(null, path);
  },
};

export default [numbers, nothing] satisfies Story[];
