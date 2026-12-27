/**
 * Whoever may not talk in a server any more is out of its calls and off its
 * stages, also when they are just coming in, and stays out at LiveKit too.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_EVERYONE_PERMISSIONS, Permissions as P } from '@zekktris/shared/permissions';
import { createSession, revokeAllUserSessions } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { db, schema } from '../src/db';
import { eventBus, setEventBus, type PublishedEvent } from '../src/gateway/bus';
import { RoomServiceClient } from '../src/lib/livekit';
import { createApp } from '../src/server';
import { createRule } from '../src/services/automod';
import * as members from '../src/services/members';
import { enforceGuildContentModeration } from '../src/services/messageGates';
import * as supervision from '../src/services/supervision';
import { nextSnowflake } from '../src/snowflake';
import { addMember, addRelationship, cleanupAll, createChannel, createDmChannel, createGuild, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = createApp();

async function request(method: string, path: string, userId: bigint, body?: object) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const authorization = `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
  const headers = { authorization, 'content-type': 'application/json' };
  const res = await app.request(`/api/v1${path}`, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe.runIf(dbReady)('the end of a call', () => {
  const before = eventBus();
  const events: PublishedEvent[] = [];
  let dropped: string[];

  beforeEach(() => {
    events.length = 0;
    dropped = [];
    setEventBus({ publish: (e) => void events.push(e), publishRemote: () => {}, subscribe: () => () => {} });
    vi.spyOn(RoomServiceClient.prototype, 'removeParticipant').mockImplementation(async (room, person) => {
      dropped.push(`${room}/${person}`);
    });
  });
  afterEach(() => {
    setEventBus(before);
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  async function server() {
    const [owner, person, other] = [await createUser(), await createUser(), await createUser()];
    const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    for (const id of [owner, person, other]) await addMember(guildId, id);
    const call = await createChannel(guildId, { type: 'guild_voice' });
    const stage = nextSnowflake();
    await db.insert(schema.channels).values({ id: stage, type: 'guild_stage', guildId, position: 1, name: 'stage' });
    return { owner, person, other, guildId, call, stage };
  }
  type Server = Awaited<ReturnType<typeof server>>;

  const inCall = async (channelId: bigint) =>
    (await db.select().from(schema.voiceStates).where(eq(schema.voiceStates.channelId, channelId))).map((s) => s.userId);
  const onStage = async (channelId: bigint) =>
    (await db.select().from(schema.stageParticipants).where(eq(schema.stageParticipants.channelId, channelId))).map((s) => s.userId);
  /** The channel each person is in, as everyone last heard. */
  const heard = () =>
    Object.fromEntries(
      events
        .filter((e) => e.t === 'VOICE_STATE_UPDATE')
        .map((e) => e.d as { userId: string; channelId: string | null })
        .map((d) => [d.userId, d.channelId]),
    );
  const until = () => new Date(Date.now() + 60_000);
  const banEverywhere = async (person: bigint) => {
    const staff = await createUser();
    await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, staff));
    return request('POST', `/admin/users/${person}/ban`, staff, { duration: 'perm' });
  };
  const signOut = async (person: bigint) => {
    await revokeAllUserSessions(person);
    return { status: 200 };
  };
  const timeOut = (s: Server, communicationDisabledUntil: string | null) =>
    request('PATCH', `/guilds/${s.guildId}/members/${s.person}`, s.owner, { communicationDisabledUntil });

  it('for whoever is timed out, and nobody else', async () => {
    const s = await server();
    for (const id of [s.person, s.other]) expect((await request('POST', `/channels/${s.call}/voice/join`, id)).status).toBe(200);
    expect((await timeOut(s, until().toISOString())).status).toBe(200);
    expect(await inCall(s.call)).toEqual([s.other]);
    expect(heard()).toEqual({ [`${s.person}`]: null, [`${s.other}`]: String(s.call) });
    expect(dropped).toEqual([`g${s.guildId}-c${s.call}/${s.person}`]);
    expect((await request('POST', `/channels/${s.call}/voice/join`, s.person)).status).toBe(403);

    // When it is lifted they may come back, and stay.
    for (let n = 0; n < 2; n++) {
      await timeOut(s, null);
      expect((await request('POST', `/channels/${s.call}/voice/join`, s.person)).status).toBe(200);
    }
    expect((await inCall(s.call)).sort()).toEqual([s.person, s.other].sort());
  });

  it('for whoever a rule of the server times out', async () => {
    const s = await server();
    await createRule({
      guildId: s.guildId,
      actorId: s.owner,
      name: 'manners',
      ruleType: 'word_blocklist',
      patterns: ['rude'],
      action: 'block_and_timeout',
      timeoutSeconds: 60,
    });
    await request('POST', `/channels/${s.call}/voice/join`, s.person);
    const said = { guildId: s.guildId, channelId: s.call, userId: s.person, content: 'how rude' };
    await expect(enforceGuildContentModeration(said)).rejects.toBeInstanceOf(Error);
    expect(await inCall(s.call)).toEqual([]);
    expect(heard()).toEqual({ [`${s.person}`]: null });
  });

  // They were let in, and before their seat was written they were thrown out:
  // that found nothing to take away.
  const meanwhile: Array<[string, (s: Server) => Promise<{ status: number }>, number]> = [
    ['kicked', (s) => request('DELETE', `/guilds/${s.guildId}/members/${s.person}`, s.owner), 404],
    ['banned', (s) => request('PUT', `/guilds/${s.guildId}/bans/${s.person}`, s.owner, {}), 404],
    ['timed out', (s) => timeOut(s, until().toISOString()), 403],
    [
      'shut out of the channel',
      async (s) => {
        const deny = { type: 'member', allow: '0', deny: P.VIEW_CHANNEL.toString() };
        await request('PUT', `/channels/${s.stage}/permissions/${s.person}`, s.owner, deny);
        return request('PUT', `/channels/${s.call}/permissions/${s.person}`, s.owner, deny);
      },
      404,
    ],
    ['banned by the staff', (s) => banEverywhere(s.person), 401],
    ['signed out', (s) => signOut(s.person), 401],
  ];
  it.each(meanwhile)('for whoever is %s while they come in', async (_how, act, status) => {
    for (const where of ['call', 'stage'] as const) {
      const s = await server();
      const look = members.getActiveTimeout;
      vi.spyOn(members, 'getActiveTimeout').mockImplementationOnce(async (...args) => {
        const free = await look(...args);
        expect((await act(s)).status).toBe(200);
        return free;
      });
      const path = where === 'call' ? `/channels/${s.call}/voice/join` : `/channels/${s.stage}/stage/join`;
      const joined = await request('POST', path, s.person);
      expect(joined.status, where).toBe(status);
      expect(JSON.stringify(joined.body)).not.toContain('token');
      expect([await inCall(s.call), await onStage(s.stage)], where).toEqual([[], []]);
      if (where === 'call') expect(heard()).toEqual({ [`${s.person}`]: null });
      else {
        const last = events.filter((e) => e.t === 'STAGE_PARTICIPANTS_UPDATE').at(-1)!.d as { participants: unknown[] };
        expect(last.participants).toEqual([]);
      }
    }
  });

  it.each<[string, (caller: bigint, called: bigint) => Promise<{ status: number }>, number]>([
    ['banned by the staff', banEverywhere, 401],
    ['signed out', signOut, 401],
    ['blocked', (caller, called) => request('POST', '/users/@me/relationships/blocks', called, { targetId: String(caller) }), 404],
  ])('for whoever is %s while they call somebody', async (_how, act, status) => {
    const [caller, called] = [await createUser(), await createUser()];
    const dm = await createDmChannel([caller, called]);
    await addRelationship(caller, called, 'friend');
    await addRelationship(called, caller, 'friend');
    const look = supervision.getEffectiveRestrictions;
    vi.spyOn(supervision, 'getEffectiveRestrictions').mockImplementationOnce(async (person) => {
      expect((await act(caller, called)).status).toBeLessThan(300);
      return look(person);
    });
    const joined = await request('POST', `/channels/${dm}/voice/join`, caller);
    expect(joined.status).toBe(status);
    expect(JSON.stringify(joined.body)).not.toContain('token');
    expect(await inCall(dm)).toEqual([]);
    expect(heard()).toEqual({ [`${caller}`]: null });
    expect(dropped).toContain(`dm-c${dm}/${caller}`);
  });

  it('is told at once when the channel goes, however long LiveKit takes', async () => {
    const s = await server();
    for (const id of [s.person, s.other]) await request('POST', `/channels/${s.call}/voice/join`, id);
    let answer = () => {};
    vi.mocked(RoomServiceClient.prototype.removeParticipant).mockImplementation(async (room, person) => {
      dropped.push(`${room}/${person}`);
      await new Promise<void>((resolve) => (answer = resolve));
    });
    events.length = 0;
    expect((await request('DELETE', `/channels/${s.call}`, s.owner)).status).toBe(200);
    expect(events.map((e) => e.t)).toEqual(['CHANNEL_DELETE', 'VOICE_STATE_UPDATE', 'VOICE_STATE_UPDATE']);
    expect(heard()).toEqual({ [`${s.person}`]: null, [`${s.other}`]: null });
    expect(dropped.toSorted()).toEqual([s.person, s.other].map((id) => `g${s.guildId}-c${s.call}/${id}`).toSorted());
    answer();
  });
});
