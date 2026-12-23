/**
 * services/joins.ts: who gets a server's events follows from the order in
 * which joining and leaving are announced.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { eventBus, setEventBus } from '../src/gateway/bus';
import { joinPublic } from '../src/services/discovery';
import { acceptInvite, joinGuildByApproval } from '../src/services/invites';
import { announceJoin, announceLeave } from '../src/services/joins';
import { kickMember } from '../src/services/members';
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
