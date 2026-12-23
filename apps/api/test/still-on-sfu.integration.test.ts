/**
 * voice.isStillOnSfu: whether somebody whose connection to us has closed is
 * still talking. Only LiveKit's own word counts as "gone": whoever is taken for
 * gone by mistake vanishes from the channel in the middle of a sentence.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { isStillOnSfu } from '../src/services/voice';
import { addMember, cleanupAll, createChannel, createGuild, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();

describe.runIf(dbReady)('isStillOnSfu', () => {
  const saved = { ...env };
  let answer: [status: number, body: string];
  const server = createServer((_req, res) => void res.writeHead(answer[0]).end(answer[1]));
  let userId: bigint;

  beforeAll(async () => {
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    env.LIVEKIT_HTTP_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    userId = await createUser();
    const guildId = await createGuild(userId);
    await addMember(guildId, userId);
    const channelId = await createChannel(guildId);
    await db.insert(schema.voiceStates).values({ userId, guildId, channelId, sessionId: 's' });
  });
  afterAll(async () => {
    Object.assign(env, saved);
    server.close();
    await cleanupAll();
    await closeDb();
  });

  it.each([
    ['is there', 200, '{"identity":"1"}', true],
    ['has left', 404, '{"code":"not_found","msg":"participant does not exist"}', false],
    ['some other server at that address', 404, '404 page not found', null],
    ['LiveKit in trouble', 503, '{"code":"unavailable","msg":"no response from servers"}', null],
  ])('%s', async (_what, status, body, expected) => {
    answer = [status, body];
    expect(await isStillOnSfu(userId)).toBe(expected);
  });

  it('is in no voice channel', async () => {
    expect(await isStillOnSfu(1n)).toBe(false);
  });
});
