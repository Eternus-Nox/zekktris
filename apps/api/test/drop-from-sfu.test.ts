/**
 * voice.dropFromSfu: whoever is thrown out of voice is dropped at LiveKit too.
 * Against a local server that answers like LiveKit's admin interface, slowly.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { env } from '../src/env';
import { dropFromSfu, sfuAdmin } from '../src/services/voice';

const saved = { ...env };
let asked: Array<{ room: string; identity: string }> = [];
let atOnce = 0;
let mostAtOnce = 0;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (part) => (body += part));
  req.on('end', () => {
    asked.push(JSON.parse(body));
    mostAtOnce = Math.max(mostAtOnce, ++atOnce);
    setTimeout(() => {
      atOnce--;
      const known = asked.length % 2 === 0;
      res.writeHead(known ? 200 : 404, { 'content-type': 'application/json' });
      res.end(known ? '{}' : '{"code":"not_found","msg":"participant does not exist"}');
    }, 40);
  });
});

beforeAll(async () => {
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
});
beforeEach(() => {
  asked = [];
  mostAtOnce = 0;
  env.LIVEKIT_HTTP_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  Object.assign(env, saved);
  server.close();
});

describe('dropFromSfu', () => {
  it('drops everyone from the right room, eight at a time; who is gone already is no problem', async () => {
    const people = Array.from({ length: 30 }, (_, i) => ({
      userId: BigInt(i),
      guildId: i % 3 ? 5n : null,
      channelId: 9n,
    }));
    await dropFromSfu(people);
    expect(asked.map((a) => `${a.room}/${a.identity}`).sort()).toEqual(
      people.map((p) => `${p.guildId ? 'g5-c9' : 'dm-c9'}/${p.userId}`).sort(),
    );
    expect(mostAtOnce).toBe(8);
  });

  it('asks nobody where voice is not set up', async () => {
    env.LIVEKIT_API_KEY = undefined;
    expect(sfuAdmin()).toBeNull();
    await dropFromSfu([{ userId: 1n, guildId: 5n, channelId: 9n }]);
    expect(asked).toEqual([]);
    env.LIVEKIT_API_KEY = saved.LIVEKIT_API_KEY;
  });

  it('is content with the address the apps connect to', () => {
    env.LIVEKIT_HTTP_URL = undefined;
    expect(env.LIVEKIT_WS_URL).toMatch(/^wss?:/);
    expect(sfuAdmin()).not.toBeNull();
  });
});
