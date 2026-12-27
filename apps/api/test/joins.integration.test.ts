/**
 * services/joins.ts: who gets a server's events follows from the order in
 * which joining and leaving are announced.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { eventBus, setEventBus } from '../src/gateway/bus';
import { banMember, isBanned } from '../src/services/bans';
import { addBotToGuild } from '../src/services/bots';
import { joinPublic } from '../src/services/discovery';
import { leaveGuild, transferGuildOwnership } from '../src/services/guilds';
import { acceptInvite, joinGuildByApproval } from '../src/services/invites';
import { announceJoin, announceLeave } from '../src/services/joins';
import { getMember, kickMember } from '../src/services/members';
import * as permissions from '../src/services/permissions';
import * as voice from '../src/services/voice';
import { addMember, cleanupAll, createChannel, createGuild, createMessage, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();

describe.runIf(dbReady)('joining and leaving', () => {
  const before = eventBus();
  const livekit = env.LIVEKIT_HTTP_URL;
  let told: string[];

  beforeEach(() => {
    told = [];
    setEventBus({
      publish: (e) => void told.push(e.t),
      publishRemote: (e) => void told.push((e.d as { op: string }).op),
      subscribe: () => () => {},
    });
  });
  afterEach(() => {
    setEventBus(before);
    env.LIVEKIT_HTTP_URL = livekit;
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  async function server() {
    const [owner, person] = [await createUser(), await createUser()];
    const guildId = await createGuild(owner, 0x400n);
    await addMember(guildId, owner);
    await addMember(guildId, person);
    return { owner, person, guildId };
  }
  const GONE = ['GUILD_MEMBER_REMOVE', 'GUILD_DELETE', 'guild_remove'];

  it('who taps "Join" several times at once joins once', async () => {
    const { owner, guildId } = await server();
    await db.update(schema.guilds).set({ discoverable: true }).where(eq(schema.guilds.id, guildId));
    const [code, channelId] = [`taps-${guildId}`, await createChannel(guildId)];
    await db.insert(schema.invites).values({ code, guildId, channelId, inviterId: owner, maxUses: 1 });
    const ways: Record<string, (userId: bigint) => Promise<{ alreadyMember: boolean }>> = {
      invite: (userId) => acceptInvite(code, userId),
      discovery: (userId) => joinPublic({ guildId, userId }),
      approval: (userId) => joinGuildByApproval(guildId, userId),
    };
    for (const [way, join] of Object.entries(ways)) {
      const person = await createUser();
      const taps = await Promise.all(Array.from({ length: 5 }, () => join(person)));
      expect(taps.filter((tap) => !tap.alreadyMember), way).toHaveLength(1);
      expect(await db.$count(schema.auditLogEntries, eq(schema.auditLogEntries.actorId, person)), way).toBe(1);
    }
    const [invite] = await db.select().from(schema.invites).where(eq(schema.invites.code, code));
    expect(invite!.uses).toBe(1);
  });

  /** Everyone may walk in. */
  const open = (guildId: bigint, more: Partial<typeof schema.guilds.$inferInsert> = {}) =>
    db.update(schema.guilds).set({ discoverable: true, ...more }).where(eq(schema.guilds.id, guildId));

  it('who is banned while they join is out', async () => {
    const { owner, guildId } = await server();
    await open(guildId);
    const [code, channelId] = [`banned-${guildId}`, await createChannel(guildId)];
    await db.insert(schema.invites).values({ code, guildId, channelId, inviterId: owner });
    const ways: Array<(userId: bigint) => Promise<unknown>> = [
      (userId) => acceptInvite(code, userId),
      (userId) => joinPublic({ guildId, userId }),
      (userId) => joinGuildByApproval(guildId, userId),
    ];
    for (let n = 0; n < 60; n++) {
      const person = await createUser();
      const ban = async () => {
        await new Promise((resolve) => setTimeout(resolve, n % 7));
        await banMember({ guildId, userId: person, actorId: owner });
      };
      await Promise.allSettled([ways[n % ways.length]!(person), ban()]);
      expect([await isBanned(guildId, person), await getMember(guildId, person)], `round ${n}`).toEqual([true, null]);
    }
  });

  it('a server has its owner in it, whatever happens while it is handed over', async () => {
    for (let n = 0; n < 30; n++) {
      const { owner, person, guildId } = await server();
      const out = [
        () => leaveGuild(guildId, person),
        () => kickMember({ guildId, userId: person, actorId: owner }),
        () => banMember({ guildId, userId: person, actorId: owner }),
      ][n % 3]!;
      await Promise.allSettled([transferGuildOwnership(guildId, owner, person), out()]);
      const [guild] = await db.select().from(schema.guilds).where(eq(schema.guilds.id, guildId));
      expect(await getMember(guildId, guild!.ownerId), `round ${n}`).not.toBeNull();
    }
  });

  it('a server that too many join in a short time closes itself', async () => {
    const { guildId } = await server();
    await open(guildId, { joinRateLimitCount: 3, joinRateLimitSeconds: 60 });
    const people = await Promise.all(Array.from({ length: 9 }, () => createUser()));
    const taps = await Promise.allSettled(people.map((userId) => joinPublic({ guildId, userId })));
    expect(taps.filter((tap) => tap.status === 'fulfilled')).toHaveLength(3);
    const reasons = taps.flatMap((tap) => (tap.status === 'rejected' ? [tap.reason.details?.raidBlocked] : []));
    expect(reasons.toSorted()).toEqual([...Array(5).fill('raid_mode'), 'raid_rate']);
    const [guild] = await db.select().from(schema.guilds).where(eq(schema.guilds.id, guildId));
    expect(guild!.raidModeEnabled).toBe(true);
    expect(told.filter((t) => t === 'GUILD_UPDATE')).toHaveLength(1);
    const noted = await db.select().from(schema.auditLogEntries).where(and(eq(schema.auditLogEntries.guildId, guildId), eq(schema.auditLogEntries.action, 'guild.update')));
    expect(noted.map(({ actorId, changes }) => ({ actorId, changes }))).toEqual([{ actorId: null, changes: { raidModeEnabled: true } }]);
  });

  it('but not for an invite that lets nobody in any more', async () => {
    const { owner, guildId } = await server();
    await open(guildId, { joinRateLimitCount: 1, joinRateLimitSeconds: 60 });
    await joinPublic({ guildId, userId: await createUser() });
    const channelId = await createChannel(guildId);
    const [spent, expired] = [`spent-${guildId}`, `expired-${guildId}`];
    await db.insert(schema.invites).values([
      { code: spent, guildId, channelId, inviterId: owner, maxUses: 1, uses: 1 },
      { code: expired, guildId, channelId, inviterId: owner, expiresAt: new Date(Date.now() - 1000) },
    ]);
    for (const code of [spent, expired]) {
      await expect(acceptInvite(code, await createUser())).rejects.toMatchObject({ status: 404 });
    }
    const [guild] = await db.select().from(schema.guilds).where(eq(schema.guilds.id, guildId));
    expect(guild!.raidModeEnabled).toBe(false);
    // The next one through an open door does close it.
    await expect(joinPublic({ guildId, userId: await createUser() })).rejects.toMatchObject({ details: { raidBlocked: 'raid_rate' } });
  });

  it('whoever has left again counts too, and whoever comes back only once', async () => {
    const { person, guildId } = await server();
    await open(guildId, { joinRateLimitCount: 3, joinRateLimitSeconds: 60 });
    const people = [await createUser(), await createUser(), await createUser()];
    const join = (userId: bigint) => joinPublic({ guildId, userId });
    const comeAndGo = async (userId: bigint) => {
      expect(await join(userId)).toEqual({ alreadyMember: false });
      await leaveGuild(guildId, userId);
    };
    // `person` was in before, and came by no way that counts.
    await leaveGuild(guildId, person);
    for (let n = 0; n < 4; n++) await comeAndGo(people[0]!);
    await comeAndGo(people[1]!);
    // Long ago.
    const log = schema.auditLogEntries;
    await db.update(log).set({ createdAt: new Date(Date.now() - 61_000) }).where(and(eq(log.guildId, guildId), eq(log.targetId, people[1]!)));
    await comeAndGo(people[2]!);
    await comeAndGo(person);
    // Three others within the minute: `people[1]` is one too many, the others not.
    await comeAndGo(people[0]!);
    await expect(join(people[1]!)).rejects.toMatchObject({ details: { raidBlocked: 'raid_rate' } });
    await expect(join(people[0]!)).rejects.toMatchObject({ details: { raidBlocked: 'raid_mode' } });
  });

  it('an invite lets in as many as it says, and whoever is one too many leaves no trace', async () => {
    const { owner, guildId } = await server();
    const channelId = await createChannel(guildId);
    const lastMessageId = await createMessage(channelId, { authorId: owner });
    await db.update(schema.channels).set({ lastMessageId }).where(eq(schema.channels.id, channelId));
    const code = `three-${guildId}`;
    await db.insert(schema.invites).values({ code, guildId, channelId, inviterId: owner, maxUses: 3 });
    const people = await Promise.all(Array.from({ length: 10 }, () => createUser()));
    const taps = await Promise.allSettled(people.map((userId) => acceptInvite(code, userId)));
    const inside = people.filter((_, n) => taps[n]!.status === 'fulfilled');
    expect(inside).toHaveLength(3);
    const [invite] = await db.select().from(schema.invites).where(eq(schema.invites.code, code));
    expect(invite!.uses).toBe(3);
    const members = await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.guildId, guildId));
    expect(members.map((m) => m.userId).filter((id) => people.includes(id)).toSorted()).toEqual(inside.toSorted());
    const read = await db.select().from(schema.readStates).where(eq(schema.readStates.channelId, channelId));
    expect(read.map((r) => r.userId).filter((id) => people.includes(id)).toSorted()).toEqual(inside.toSorted());
    expect(await db.$count(schema.auditLogEntries, and(eq(schema.auditLogEntries.guildId, guildId), eq(schema.auditLogEntries.action, 'member.join')))).toBe(3);
  });

  it('who joins is announced, though the database failed just then', async () => {
    const { person, guildId } = await server();
    const away = new Error('connection closed');
    const look = vi.spyOn(permissions, 'listViewableGuildChannelIds').mockRejectedValueOnce(away).mockRejectedValueOnce(away);
    await announceJoin(guildId, person);
    expect(told.slice(0, 3)).toEqual(['guild_add', 'GUILD_CREATE', 'GUILD_MEMBER_ADD']);
    told.length = 0;
    look.mockRejectedValue(away);
    await expect(announceJoin(guildId, person)).rejects.toBe(away);
    expect(told).toEqual([]);
  });

  it('a bot that was banned stays out until the ban is lifted', async () => {
    const { owner, guildId } = await server();
    const bot = await createUser();
    await db.update(schema.users).set({ isBot: true, botOwnerId: owner }).where(eq(schema.users.id, bot));
    const add = () => addBotToGuild({ botId: bot, guildId, actorId: owner });
    await add();
    await banMember({ guildId, userId: bot, actorId: owner });
    await expect(add()).rejects.toMatchObject({ status: 403 });
    expect(await getMember(guildId, bot)).toBeNull();
  });

  it('who joins gets the server and its events', async () => {
    const { person, guildId } = await server();
    await announceJoin(guildId, person);
    expect(told.slice(0, 3)).toEqual(['guild_add', 'GUILD_CREATE', 'GUILD_MEMBER_ADD']);
    expect(told).not.toContain('guild_remove');
  });

  it('who is gone again before that is announced gets nothing more', async () => {
    const { owner, person, guildId } = await server();
    const read = permissions.listViewableGuildChannelIds;
    vi.spyOn(permissions, 'listViewableGuildChannelIds').mockImplementationOnce(async (...of) => {
      const channels = await read(...of);
      await kickMember({ guildId, userId: person, actorId: owner });
      await announceLeave(guildId, person);
      return channels;
    });
    await announceJoin(guildId, person);
    expect(told).toEqual([...GONE, 'guild_add', 'GUILD_CREATE', 'GUILD_MEMBER_ADD', ...GONE]);
  });

  it('who is kicked out of a call is gone at once, though LiveKit does not answer', async () => {
    const { owner, person, guildId } = await server();
    const channelId = await createChannel(guildId, { type: 'guild_voice' });
    await db.insert(schema.voiceStates).values({ userId: person, guildId, channelId, sessionId: 'x' });
    const asked = vi.fn();
    const silent = createServer(asked);
    await new Promise<void>((ready) => silent.listen(0, '127.0.0.1', ready));
    env.LIVEKIT_HTTP_URL = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
    try {
      await kickMember({ guildId, userId: person, actorId: owner });
      const start = performance.now();
      await announceLeave(guildId, person);
      expect(performance.now() - start).toBeLessThan(1500); // LiveKit has three seconds
      expect(told).toEqual(['VOICE_STATE_UPDATE', ...GONE]);
      await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
    } finally {
      silent.closeAllConnections();
      silent.close();
    }
  });

  it('and is announced even if taking them out of the call fails', async () => {
    const { person, guildId } = await server();
    vi.spyOn(voice, 'evictFromVoiceInGuild').mockRejectedValueOnce(new Error('no database'));
    await expect(announceLeave(guildId, person)).rejects.toThrow('no database');
    expect(told).toEqual(GONE);
  });
});
