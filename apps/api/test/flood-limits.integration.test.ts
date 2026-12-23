/**
 * What one account could repeat without end, to the harm of others: each of
 * these makes work for everyone who is connected.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { createApp } from '../src/server';
import { addMember, cleanupAll, createChannel, createGuild, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();

describe.runIf(dbReady)('floods', () => {
  const app = createApp();
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  async function as(userId: bigint) {
    const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
    const authorization = `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
    return async (method: string, path: string, body?: object) => {
      const res = await app.request(`/api/v1${path}`, {
        method,
        headers: { authorization, 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
      });
      return { status: res.status, body: res.status === 204 ? null : await res.json() };
    };
  }

  it('someone who joins and joins is stopped after 30 times in ten minutes', async () => {
    const [me, other] = [await as(await createUser()), await as(await createUser())];
    const answers: number[] = [];
    for (let n = 0; n < 31; n++) {
      const path = n % 2 ? '/invites/nowhere' : '/guilds/123456789012345678/discovery/join';
      answers.push((await me('POST', path)).status);
    }
    expect(answers).toEqual([...Array(30).fill(404), 429]);
    expect((await other('POST', '/invites/nowhere')).status).toBe(404);
  });

  it('two people get ten new conversations a day, and the one they have as often as they like', async () => {
    const friendly = () => createUser({ allowDmsFromServerMembers: true });
    const [a, b, c] = [await friendly(), await friendly(), await friendly()];
    const guildId = await createGuild(a);
    for (const id of [a, b, c]) await addMember(guildId, id);
    const me = await as(a);
    const open = (recipientId: bigint) => me('POST', '/users/@me/channels', { recipientId: String(recipientId) });
    const seen = new Set<string>();
    for (let n = 0; n < 10; n++) {
      const { status, body } = await open(b);
      expect(status).toBe(201);
      seen.add(body.channel.id);
      expect((await open(b)).body.channel.id).toBe(body.channel.id);
      expect((await me('DELETE', `/users/@me/channels/${body.channel.id}`)).status).toBeLessThan(300);
    }
    expect(seen.size).toBe(10);
    expect((await open(b)).status).toBe(429);
    // It counts for the two of them, whoever asks, and for nobody else.
    expect((await (await as(b))('POST', '/users/@me/channels', { recipientId: String(a) })).status).toBe(429);
    expect((await open(c)).status).toBe(201);
  });

  it('changes to who may do what are counted together', async () => {
    const owner = await createUser();
    const guildId = await createGuild(owner);
    await addMember(guildId, owner);
    const channelId = await createChannel(guildId);
    const me = await as(owner);
    const ways = [
      () => me('PUT', `/channels/${channelId}/permissions/${guildId}`, { type: 'role', deny: '1024' }),
      () => me('DELETE', `/channels/${channelId}/permissions/${guildId}?type=role`),
      () => me('DELETE', `/channels/${channelId}/permissions`),
      () => me('PATCH', `/guilds/${guildId}/roles/${guildId}`, { permissions: '1024' }),
      () => me('DELETE', `/guilds/${guildId}/roles/123456789012345678`),
    ];
    const answers: number[] = [];
    for (let n = 0; n < 60; n++) answers.push((await ways[n % ways.length]!()).status);
    expect(answers.slice(0, 5)).toEqual([200, 200, 200, 200, 404]);
    expect(answers).not.toContain(429);
    for (const way of ways) expect((await way()).status).toBe(429);
  });
});
