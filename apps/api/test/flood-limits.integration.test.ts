/**
 * What one account could repeat without end, to the harm of others: each of
 * these makes work for everyone who is connected.
 */
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_EVERYONE_PERMISSIONS } from '@zekktris/shared/permissions';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { db, schema } from '../src/db';
import { eventBus, setEventBus } from '../src/gateway/bus';
import { createApp } from '../src/server';
import { nextSnowflake } from '../src/snowflake';
import { addMember, cleanupAll, createChannel, createGuild, createMessage, createRole, createUser } from './seed';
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
      // Who sees a channel follows from where it is.
      () => me('POST', `/guilds/${guildId}/channels`, { type: 'guild_text', name: 'more' }),
      () => me('PATCH', `/channels/${channelId}`, { name: 'other' }),
      () => me('PATCH', `/guilds/${guildId}/channels/positions`, { channels: [{ id: `${channelId}`, position: 1 }] }),
    ];
    const answers: number[] = [];
    for (let n = 0; n < 60; n++) answers.push((await ways[n % ways.length]!()).status);
    expect(answers.slice(0, 8)).toEqual([200, 200, 200, 200, 404, 201, 200, 200]);
    expect(answers).not.toContain(429);
    for (const way of ways) expect((await way()).status).toBe(429);
  });

  it('roles that someone takes and drops themselves', async () => {
    const [owner, person] = [await createUser(), await createUser()];
    const guildId = await createGuild(owner);
    await addMember(guildId, person);
    const role = await createRole(guildId, 0n);
    await db.update(schema.roles).set({ selfAssignable: true }).where(eq(schema.roles.id, role));
    const me = await as(person);
    const told: string[] = [];
    const before = eventBus();
    setEventBus({ publish: (e) => void told.push(e.t), publishRemote: () => {}, subscribe: () => () => {} });
    try {
      const answers: number[] = [];
      // Taken twice, dropped twice: the second time changes nothing.
      for (let n = 0; n < 61; n++) {
        const method = n % 4 < 2 ? 'PUT' : 'DELETE';
        answers.push((await me(method, `/guilds/${guildId}/members/@me/roles/${role}`)).status);
      }
      expect(answers).toEqual([...Array(60).fill(200), 429]);
      expect(told.filter((t) => t === 'GUILD_MEMBER_UPDATE')).toHaveLength(30);
      expect(await db.$count(schema.auditLogEntries, eq(schema.auditLogEntries.actorId, person))).toBe(30);
    } finally {
      setEventBus(before);
    }
  });

  it('a thread that its author closes and opens', async () => {
    const [owner, person] = [await createUser(), await createUser()];
    const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    await addMember(guildId, person);
    const [channelId, thread] = [await createChannel(guildId), nextSnowflake()];
    await db.insert(schema.channels).values({ id: thread, type: 'public_thread', guildId, parentId: channelId });
    await createMessage(thread, { authorId: person });
    const me = await as(person);
    const say = async (what: string) => (await me('POST', `/channels/${thread}/${what}`)).status;
    const answers: number[] = [];
    for (let n = 0; n < 60; n++) answers.push(await say(['archive', 'resolve', 'unarchive', 'unresolve'][n % 4]!));
    expect(answers).toEqual(Array(60).fill(200));
    expect([await say('archive'), await say('resolve')]).toEqual([429, 429]);
    // Asking for what is so already tells nobody anything.
    expect([await say('unarchive'), await say('unresolve')]).toEqual([200, 200]);
  });
});
