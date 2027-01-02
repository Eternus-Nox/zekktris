/**
 * Changes that everybody has to hear of, seen from live connections: a
 * category that is deleted with all its channels, a child who becomes a member
 * of a server because a parent said yes, someone moved to another voice
 * channel, somebody's new banner, and a server's new name, picture, roles and
 * owner.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { eq } from 'drizzle-orm';
import { DEFAULT_EVERYONE_PERMISSIONS, Permissions } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { createApp } from '../src/server';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { Connection } from '../src/gateway/connection';
import { voiceStateMoved } from '../src/gateway/dispatch';
import { registry } from '../src/gateway/registry';
import { listViewableGuildChannelIds } from '../src/services/permissions';
import { approveRequest, createGuildApproval } from '../src/services/supervision';
import { createBot } from '../src/services/bots';
import * as push from '../src/services/push';
import { sweepAfkMutedMembers } from '../src/services/voice';
import { addMember, addOverride, cleanupAll, createChannel, createGuild, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = createApp();
const open: Connection[] = [];

/** Someone's phone, with everything it was sent. */
function phone(userId: bigint, guildId: bigint | null, viewable: bigint[]) {
  const frames: { t?: string; d?: any }[] = [];
  const ws = { readyState: 1, OPEN: 1, send: (s: string) => frames.push(JSON.parse(s)) };
  const conn = new Connection(ws as unknown as WebSocket);
  conn.markAuthenticated(userId, guildId ? [guildId] : [], [], viewable.map((channelId) => ({ channelId, guildId: guildId! })));
  registry.add(conn);
  registry.index(conn);
  open.push(conn);
  return { conn, got: (type: string) => frames.filter((f) => f.t === type).map((f) => f.d) };
}

async function request(method: string, path: string, userId: bigint, body?: object) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const authorization = `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
  return app.request(`/api/v1${path}`, {
    method,
    headers: { authorization, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
}

describe.runIf(dbReady)('everybody hears of it', () => {
  beforeAll(() => registry.init());
  afterEach(() => {
    vi.restoreAllMocks();
    for (const conn of open.splice(0)) registry.remove(conn);
  });
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('a deleted category takes its channels along, and whoever is in a call in one', async () => {
    const owner = await createUser();
    const talker = await createUser();
    const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    for (const id of [owner, talker]) await addMember(guildId, id);
    const category = await createChannel(guildId, { type: 'guild_category' });
    const text = await createChannel(guildId, { parentId: category });
    const voice = await createChannel(guildId, { type: 'guild_voice', parentId: category });
    const other = await createChannel(guildId, { type: 'guild_voice' });
    await db.insert(schema.voiceStates).values([
      { userId: talker, guildId, channelId: voice, sessionId: 's1' },
      { userId: owner, guildId, channelId: other, sessionId: 's2' },
    ]);
    const watcher = phone(owner, guildId, await listViewableGuildChannelIds(guildId, owner));

    expect((await request('DELETE', `/channels/${category}`, owner)).status).toBe(200);

    const gone = watcher.got('CHANNEL_DELETE');
    expect(gone.map((ch) => [ch.id, ch.guildId, ch.type]).sort()).toEqual(
      [
        [category, 'guild_category'],
        [text, 'guild_text'],
        [voice, 'guild_voice'],
      ].map(([id, type]) => [String(id), String(guildId), type]).sort(),
    );
    const still = await db.select().from(schema.voiceStates).where(eq(schema.voiceStates.guildId, guildId));
    expect(still.map((v) => v.userId)).toEqual([owner]);
  });

  it('a parent’s yes makes the server appear, for the child and for everyone in it', async () => {
    const [parent, child, owner] = [await createUser(), await createUser(), await createUser()];
    const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    await addMember(guildId, owner);
    const channelId = await createChannel(guildId);
    await db.insert(schema.parentChildLinks).values({ parentId: parent, childId: child, status: 'active', acceptedAt: new Date() });
    const mine = phone(child, null, []);
    const theirs = phone(owner, guildId, [channelId]);

    const requestId = await createGuildApproval(child, `gone-${nextSnowflake()}`, guildId);
    await approveRequest(parent, BigInt(requestId));

    expect(mine.got('GUILD_CREATE').map((g) => g.id)).toEqual([String(guildId)]);
    expect(theirs.got('GUILD_MEMBER_ADD').map((m) => [m.guildId, m.userId])).toEqual([[String(guildId), String(child)]]);
    // And from now on they get what happens there.
    expect(mine.conn.viewableGuildChannelIds.has(channelId)).toBe(true);

    // Once is enough.
    await db.update(schema.childRequests).set({ status: 'pending' }).where(eq(schema.childRequests.id, BigInt(requestId)));
    await approveRequest(parent, BigInt(requestId));
    expect(mine.got('GUILD_CREATE')).toHaveLength(1);
  });

  it.each(['a moderator', 'the AFK sweep'])('someone moved to another voice channel by %s, whichever of the two they see', async (by) => {
    const people = await Promise.all([1, 2, 3, 4, 5].map(() => createUser()));
    const [owner, moved, seesBoth, seesOld, seesNew] = people as [bigint, bigint, bigint, bigint, bigint];
    const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    for (const id of people) await addMember(guildId, id);
    const [from, to] = [await createChannel(guildId, { type: 'guild_voice' }), await createChannel(guildId, { type: 'guild_voice' })];
    await db.insert(schema.voiceStates).values({
      userId: moved,
      guildId,
      channelId: from,
      sessionId: 's',
      selfMute: true,
      selfMuteAt: new Date(Date.now() - 3600_000),
    });
    const both = phone(seesBoth, guildId, [from, to]);
    const old = phone(seesOld, guildId, [from]);
    const next = phone(seesNew, guildId, [to]);
    const theirs = phone(moved, guildId, [from, to]);

    if (by === 'a moderator') {
      const move = () => request('POST', '/channels/move', owner, { userId: String(moved), channelId: String(to) });
      expect((await move()).status).toBe(200);
      expect((await move()).status).toBe(200); // there already: nothing to say
    } else {
      await db.update(schema.guilds).set({ afkChannelId: to }).where(eq(schema.guilds.id, guildId));
      const mine = (await sweepAfkMutedMembers()).filter((m) => m.guildId === guildId);
      for (const m of mine) voiceStateMoved(m.fromChannelId, m.voiceState);
    }

    const told = (who: ReturnType<typeof phone>) => who.got('VOICE_STATE_UPDATE').map((v) => [v.userId, v.channelId, v.moved]);
    const arrived = [String(moved), String(to), true];
    expect(told(both)).toEqual([arrived]);
    expect(told(next)).toEqual([arrived]);
    expect(told(theirs)).toEqual([arrived]);
    expect(told(old)).toEqual([[String(moved), null, undefined]]);
  });

  it('a parent’s yes to a friend rings at the friend’s', async () => {
    const [parent, child, friend] = [await createUser(), await createUser(), await createUser()];
    await db.insert(schema.parentChildLinks).values({ parentId: parent, childId: child, status: 'active', acceptedAt: new Date() });
    const pushes = vi.spyOn(push, 'sendToUser').mockResolvedValue(undefined as never);
    const requestId = nextSnowflake();
    await db.insert(schema.childRequests).values({ id: requestId, childId: child, type: 'friend', targetUserId: friend });
    await approveRequest(parent, requestId);
    await expect.poll(() => pushes.mock.calls.filter(([to]) => to === friend).length).toBe(1);
    expect(pushes.mock.calls.find(([to]) => to === friend)![1]).toMatchObject({ body: 'Sent you a friend request' });
  });

  it('a changed profile comes with all that is seen of it, and with nothing an invisible person hides', async () => {
    const [me, friend] = [await createUser(), await createUser()];
    const guildId = await createGuild(me, DEFAULT_EVERYONE_PERMISSIONS);
    for (const id of [me, friend]) await addMember(guildId, id);
    const seen = phone(friend, guildId, []);
    const set = (values: object) => db.update(schema.users).set(values).where(eq(schema.users.id, me));
    await set({ status: 'online', bannerUrl: '/cdn/1/key/banner.webp', customStatus: 'at the lake', customStatusEmoji: '🏝️' });

    expect((await request('PATCH', '/users/@me', me, { bio: 'hello' })).status).toBe(200);
    expect(seen.got('USER_UPDATE').at(-1).user).toMatchObject({
      id: String(me),
      bio: 'hello',
      banner_url: '/cdn/1/key/banner.webp',
      custom_status: 'at the lake',
      custom_status_emoji: '🏝️',
    });

    await set({ status: 'invisible' });
    expect((await request('PATCH', '/users/@me', me, { bio: 'hello again' })).status).toBe(200);
    expect(seen.got('USER_UPDATE').at(-1).user).toMatchObject({
      bio: 'hello again',
      status: 'offline',
      custom_status: null,
      custom_status_emoji: null,
    });
  });

  it('so does a bot that its maker changes', async () => {
    const [maker, member] = [await createUser(), await createUser()];
    const guildId = await createGuild(maker, DEFAULT_EVERYONE_PERMISSIONS);
    const { bot } = await createBot({ ownerId: maker, username: `seen_${maker}`, displayName: 'Bot' });
    for (const id of [maker, member, bot.id]) await addMember(guildId, id);
    const seen = phone(member, guildId, []);
    const change = { displayName: 'Better', avatarUrl: '/cdn/1/key/avatar.webp' };
    expect((await request('PATCH', `/users/@me/bots/${bot.id}`, maker, change)).status).toBe(200);
    expect(seen.got('USER_UPDATE')).toMatchObject([
      { user: { id: String(bot.id), display_name: 'Better', avatar_url: '/cdn/1/key/avatar.webp' } },
    ]);
  });

  it('and reaches a friend they share no server and no DM with, but no stranger', async () => {
    const [me, friend, stranger] = [await createUser(), await createUser(), await createUser()];
    await db.insert(schema.relationships).values([
      { userId: me, targetId: friend, type: 'friend' },
      { userId: friend, targetId: me, type: 'friend' },
    ]);
    const [theirs, nobodys] = [phone(friend, null, []), phone(stranger, null, [])];
    expect((await request('PATCH', '/users/@me', me, { displayName: 'Renamed' })).status).toBe(200);
    expect(theirs.got('USER_UPDATE')).toMatchObject([{ user: { id: String(me), display_name: 'Renamed' } }]);
    expect(nobodys.got('USER_UPDATE')).toEqual([]);
  });

  it('a server’s new name, its picture taken away, a role made, moved and deleted, another owner', async () => {
    const [owner, member] = [await createUser(), await createUser()];
    const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    for (const id of [owner, member]) await addMember(guildId, id);
    await db.update(schema.guilds).set({ iconUrl: '/cdn/1/key/avatar.webp' }).where(eq(schema.guilds.id, guildId));
    const seen = phone(member, guildId, []);

    expect((await request('PATCH', `/guilds/${guildId}`, owner, { name: 'Zion', iconUrl: null })).status).toBe(200);
    expect(seen.got('GUILD_UPDATE')).toMatchObject([{ id: String(guildId), name: 'Zion', iconUrl: null }]);

    const { role } = (await (await request('POST', `/guilds/${guildId}/roles`, owner, { name: 'crew' })).json()) as any;
    expect(seen.got('GUILD_ROLE_CREATE')).toMatchObject([{ id: role.id, guildId: String(guildId), name: 'crew' }]);
    const positions = [{ id: role.id, position: 7 }, { id: String(guildId), position: 1 }];
    for (let twice = 0; twice < 2; twice++) {
      expect((await request('PATCH', `/guilds/${guildId}/roles`, owner, { positions })).status).toBe(200);
      expect(seen.got('GUILD_ROLE_UPDATE')).toMatchObject([{ id: role.id, position: 7, name: 'crew' }]);
    }
    expect((await request('DELETE', `/guilds/${guildId}/roles/${role.id}`, owner)).status).toBe(200);
    expect(seen.got('GUILD_ROLE_DELETE')).toEqual([{ guild_id: String(guildId), role_id: role.id }]);

    expect((await request('POST', `/guilds/${guildId}/transfer`, owner, { newOwnerId: String(member) })).status).toBe(200);
    expect(seen.got('GUILD_UPDATE').at(-1)).toMatchObject({ ownerId: String(member) });
  });

  it('but whoever loses a channel with a change to it does not hear its new name', async () => {
    const [owner, person] = [await createUser(), await createUser()];
    const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    for (const id of [owner, person]) await addMember(guildId, id);
    const closed = await createChannel(guildId, { type: 'guild_category' });
    await addOverride(closed, 'role', guildId, 0n, Permissions.VIEW_CHANNEL);
    const moves: Array<(channelId: bigint) => Promise<Response>> = [
      (channelId) => request('PATCH', `/channels/${channelId}`, owner, { name: 'secret', parentId: `${closed}` }),
      (channelId) =>
        request('PATCH', `/guilds/${guildId}/channels/positions`, owner, {
          channels: [{ id: `${channelId}`, position: 7, parentId: `${closed}` }],
        }),
    ];
    for (const move of moves) {
      const channelId = await createChannel(guildId);
      const [mover, other] = [phone(owner, guildId, [closed, channelId]), phone(person, guildId, [channelId])];
      expect((await move(channelId)).status).toBe(200);
      expect(mover.got('CHANNEL_UPDATE')).toMatchObject([{ id: `${channelId}`, parentId: `${closed}` }]);
      expect(other.got('CHANNEL_UPDATE')).toEqual([]);
      expect(other.got('CHANNEL_DELETE')).toMatchObject([{ id: `${channelId}` }]);
    }
  });

});
