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
import { addMember, cleanupAll, createChannel, createGuild, createUser } from './seed';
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
    // Two are in already.
    await open(guildId, { joinRateLimitCount: 5, joinRateLimitSeconds: 60 });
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
