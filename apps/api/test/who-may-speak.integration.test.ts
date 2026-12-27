/**
 * Whoever loses the right to speak or to be in a voice channel feels it in the
 * call that is going on, and whoever gets it back as well: LiveKit goes by the
 * pass they came in with, and has to be told.
 */
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_EVERYONE_PERMISSIONS, Permissions as P } from '@zekktris/shared/permissions';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { db, schema } from '../src/db';
import * as dispatch from '../src/gateway/dispatch';
import { eventBus, setEventBus, type PublishedEvent } from '../src/gateway/bus';
import { RoomServiceClient } from '../src/lib/livekit';
import { createApp } from '../src/server';
import * as permissions from '../src/services/permissions';
import { nextSnowflake } from '../src/snowflake';
import { addMember, addOverride, assignRole, cleanupAll, createChannel, createGuild, createRole, createUser } from './seed';
import { closeDb, probeDb } from './db-available';
import { decodeJwt } from './helpers/jwt';
import { ALL, livekitRooms } from './helpers/livekitRooms';

const dbReady = await probeDb();
const app = createApp();

async function request(method: string, path: string, userId: bigint, body?: object) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const authorization = `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
  const headers = { authorization, 'content-type': 'application/json' };
  const res = await app.request(`/api/v1${path}`, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe.runIf(dbReady)('who may speak in a call', () => {
  const before = eventBus();
  const events: PublishedEvent[] = [];
  let rooms: ReturnType<typeof livekitRooms>['rooms'];
  let told: string[];

  beforeEach(() => {
    events.length = 0;
    setEventBus({ publish: (e) => void events.push(e), publishRemote: () => {}, subscribe: () => () => {} });
    ({ rooms, told } = livekitRooms());
    // The look for old passes has tests of its own.
    vi.mocked(RoomServiceClient.prototype.listRooms).mockResolvedValue([]);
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
    const [call, elsewhere] = [await createChannel(guildId, { type: 'guild_voice' }), await createChannel(guildId, { type: 'guild_voice' })];
    const room = (channelId: bigint) => `g${guildId}-c${channelId}`;
    return { owner, person, other, guildId, call, elsewhere, room };
  }
  type Server = Awaited<ReturnType<typeof server>>;

  /** As their app does: with the pass they get they go into the room. */
  async function join(s: Server, userId: bigint, channelId = s.call) {
    const { status, body } = await request('POST', `/channels/${channelId}/voice/join`, userId);
    expect(status).toBe(200);
    const { video } = decodeJwt(body.token);
    const sources: string[] = video.canPublish ? (video.canPublishSources ?? ALL).map((x: string) => x.toUpperCase()).sort() : [];
    if (!rooms.has(video.room)) rooms.set(video.room, new Map());
    rooms.get(video.room)!.set(String(userId), sources);
    return sources;
  }
  const may = (s: Server, userId: bigint, channelId = s.call) => rooms.get(s.room(channelId))?.get(String(userId));
  const everyone = (s: Server, permissionBits: bigint) =>
    request('PATCH', `/guilds/${s.guildId}/roles/${s.guildId}`, s.owner, { permissions: permissionBits.toString() });
  const inCall = async (s: Server) =>
    (await db.select().from(schema.voiceStates).where(eq(schema.voiceStates.guildId, s.guildId))).map((v) => v.userId).toSorted();
  const D = DEFAULT_EVERYONE_PERMISSIONS;

  it('goes by their rights: gone, only the voice, and all of it again', async () => {
    const s = await server();
    for (const id of [s.owner, s.person]) expect(await join(s, id)).toEqual(ALL);
    await join(s, s.other, s.elsewhere);

    expect((await everyone(s, D & ~P.SPEAK)).status).toBe(200);
    await expect.poll(() => [may(s, s.person), may(s, s.other, s.elsewhere)]).toEqual([[], []]);
    expect((await everyone(s, D & ~P.STREAM)).status).toBe(200);
    await expect.poll(() => [may(s, s.person), may(s, s.other, s.elsewhere)]).toEqual([['MICROPHONE'], ['MICROPHONE']]);
    expect((await everyone(s, D)).status).toBe(200);
    await expect.poll(() => [may(s, s.person), may(s, s.other, s.elsewhere)]).toEqual([ALL, ALL]);

    // The owner was never touched, and nobody had to come in again.
    expect(new Set(told)).toEqual(new Set([s.person, s.other].map(String)));
    expect(told).toHaveLength(6);
    expect(await inCall(s)).toEqual([s.owner, s.person, s.other].toSorted());
  });

  it('also for one person alone, and with one role', async () => {
    const s = await server();
    const quiet = await createRole(s.guildId, 0n);
    for (const id of [s.person, s.other]) await join(s, id);
    const of = `/channels/${s.call}/permissions`;
    await request('PUT', `${of}/${quiet}`, s.owner, { type: 'role', allow: '0', deny: P.SPEAK.toString() });
    await request('PUT', `${of}/${s.person}`, s.owner, { type: 'member', allow: '0', deny: P.STREAM.toString() });
    await expect.poll(() => may(s, s.person)).toEqual(['MICROPHONE']);
    expect(may(s, s.other)).toEqual(ALL);

    await assignRole(s.guildId, s.other, quiet);
    await dispatch.applyMemberRoleChange({ guildId: s.guildId, userId: s.other });
    await expect.poll(() => may(s, s.other)).toEqual([]);
    await request('DELETE', `/guilds/${s.guildId}/roles/${quiet}`, s.owner);
    await expect.poll(() => may(s, s.other)).toEqual(ALL);
    expect(may(s, s.person)).toEqual(['MICROPHONE']);
  });

  it('nobody speaks where it is switched off, nor in the AFK channel', async () => {
    const s = await server();
    for (const id of [s.owner, s.person]) await join(s, id);
    await join(s, s.other, s.elsewhere);
    const now = () => [may(s, s.owner), may(s, s.person), may(s, s.other, s.elsewhere)];
    const change = async (path: string, body: object) => expect((await request('PATCH', path, s.owner, body)).status).toBe(200);

    await change(`/channels/${s.call}`, { voiceDisabled: true });
    await expect.poll(now).toEqual([[], [], ALL]);
    expect(await join(s, s.person)).toEqual([]);
    await change(`/channels/${s.call}`, { voiceDisabled: false });
    await expect.poll(now).toEqual([ALL, ALL, ALL]);

    await change(`/guilds/${s.guildId}`, { afkChannelId: String(s.elsewhere) });
    await expect.poll(now).toEqual([ALL, ALL, []]);
    expect(await join(s, s.other, s.elsewhere)).toEqual([]);
    await change(`/guilds/${s.guildId}`, { afkChannelId: String(s.call) });
    await expect.poll(now).toEqual([[], [], ALL]);
    await change(`/guilds/${s.guildId}`, { afkChannelId: null });
    await expect.poll(now).toEqual([ALL, ALL, ALL]);
  });

  it('gives nobody back more than whoever runs this, or their guardian, leaves them', async () => {
    const s = await server();
    const parent = await createUser();
    await db.insert(schema.parentChildLinks).values({ parentId: parent, childId: s.person, status: 'active' });
    await db.insert(schema.childRestrictions).values({ childId: s.person, allowVideo: false });
    expect(await join(s, s.person)).toEqual(['MICROPHONE', 'SCREEN_SHARE', 'SCREEN_SHARE_AUDIO']);
    await join(s, s.other);
    await everyone(s, D & ~P.SPEAK);
    await expect.poll(() => [may(s, s.person), may(s, s.other)]).toEqual([[], []]);
    await db.update(schema.users).set({ mutedAt: new Date() }).where(eq(schema.users.id, s.other));
    await everyone(s, D);
    await expect.poll(() => may(s, s.person)).toEqual(['MICROPHONE', 'SCREEN_SHARE', 'SCREEN_SHARE_AUDIO']);
    expect(may(s, s.other)).toEqual([]);
    // One without the other: neither gets what only the other would allow.
    await everyone(s, D & ~P.STREAM);
    await expect.poll(() => may(s, s.person)).toEqual(['MICROPHONE']);
    expect(may(s, s.other)).toEqual([]);
    await db.update(schema.childRestrictions).set({ allowVideo: true, allowStream: false }).where(eq(schema.childRestrictions.childId, s.person));
    await everyone(s, D);
    await expect.poll(() => may(s, s.person)).toEqual(['CAMERA', 'MICROPHONE']);
    expect(await join(s, s.person)).toEqual(['CAMERA', 'MICROPHONE']);
  });

  it('on a stage only the speakers send, as much as they may anywhere', async () => {
    const s = await server();
    const stage = nextSnowflake();
    await db.insert(schema.channels).values({ id: stage, type: 'guild_stage', guildId: s.guildId, position: 1, name: 'stage' });
    const mod = await createUser();
    await addMember(s.guildId, mod);
    await assignRole(s.guildId, mod, await createRole(s.guildId, P.MANAGE_CHANNELS));
    const parent = await createUser();
    await db.insert(schema.parentChildLinks).values({ parentId: parent, childId: s.other, status: 'active' });
    await db.insert(schema.childRestrictions).values({ childId: s.other, allowVideo: false });
    const on = async (userId: bigint) => {
      const { status, body } = await request('POST', `/channels/${stage}/stage/join`, userId);
      expect(status).toBe(200);
      const { video } = decodeJwt(body.token);
      const seat = await db.query.stageParticipants.findFirst({ where: (seats, { and, eq: is }) => and(is(seats.channelId, stage), is(seats.userId, userId)) });
      return [seat!.isSpeaker, video.canPublish ? (video.canPublishSources ?? ALL).map((x: string) => x.toUpperCase()).sort() : []];
    };

    // Muted by staff, whoever opens it listens only.
    await db.update(schema.users).set({ mutedAt: new Date() }).where(eq(schema.users.id, mod));
    expect(await on(mod)).toEqual([false, []]);
    await db.delete(schema.stageParticipants).where(eq(schema.stageParticipants.channelId, stage));
    await db.update(schema.users).set({ mutedAt: null }).where(eq(schema.users.id, mod));
    expect(await on(mod)).toEqual([true, ALL]);
    expect(await on(mod)).toEqual([true, ALL]);

    // The audience, also when they ask again.
    for (const id of [s.person, s.other, s.person, s.other]) expect(await on(id)).toEqual([false, []]);
    for (const id of [s.person, s.other]) {
      await db.update(schema.stageParticipants).set({ isSpeaker: true }).where(eq(schema.stageParticipants.userId, id));
    }
    expect(await on(s.person)).toEqual([true, ALL]);
    expect(await on(s.other)).toEqual([true, ['MICROPHONE', 'SCREEN_SHARE', 'SCREEN_SHARE_AUDIO']]);
  });

  it('whoever may not connect any more is out, but not those parked in the AFK channel', async () => {
    const s = await server();
    const [stage, open] = [nextSnowflake(), nextSnowflake()];
    for (const id of [stage, open]) await db.insert(schema.channels).values({ id, type: 'guild_stage', guildId: s.guildId, position: 1, name: 'stage' });
    await addOverride(open, 'role', s.guildId, P.CONNECT, 0n);
    const [parked, listener] = [await createUser(), await createUser()];
    for (const id of [parked, listener]) await addMember(s.guildId, id);
    await db.update(schema.guilds).set({ afkChannelId: s.elsewhere }).where(eq(schema.guilds.id, s.guildId));
    for (const id of [s.owner, s.person]) await join(s, id);
    await join(s, parked, s.elsewhere);
    for (const id of [s.owner, listener]) {
      for (const channelId of [stage, open]) expect((await request('POST', `/channels/${channelId}/stage/join`, id)).status).toBe(200);
    }

    events.length = 0;
    expect((await everyone(s, D & ~P.CONNECT)).status).toBe(200);
    expect(await inCall(s)).toEqual([s.owner, parked].toSorted());
    expect([...rooms.get(s.room(s.call))!.keys()]).toEqual([String(s.owner)]);
    const seats = await db.select().from(schema.stageParticipants).where(inArray(schema.stageParticipants.channelId, [stage, open]));
    const on = (channelId: bigint) => seats.filter((seat) => seat.channelId === channelId).map((seat) => seat.userId).toSorted();
    expect([on(stage), on(open)]).toEqual([[s.owner], [s.owner, listener].toSorted()]);
    const left = events.filter((e) => e.t === 'VOICE_STATE_UPDATE');
    expect(left.map((e) => e.d)).toMatchObject([{ userId: String(s.person), channelId: null }]);
    expect(left[0]!.audience).toEqual({ kind: 'guild', guildId: s.guildId });
  });

  it('the last word counts when a lot changes at once, one look after the other', async () => {
    const s = await server();
    await join(s, s.person);
    const look = permissions.rightsWhereTheyAre;
    let [looks, atOnce, most] = [0, 0, 0];
    vi.spyOn(permissions, 'rightsWhereTheyAre').mockImplementation(async (...of) => {
      looks++;
      most = Math.max(most, ++atOnce);
      const found = await look(...of);
      await new Promise((resolve) => setTimeout(resolve, 100));
      atOnce--;
      return found;
    });
    const set = (bits: bigint) => db.update(schema.roles).set({ permissions: bits }).where(eq(schema.roles.id, s.guildId));
    const { speakByRights } = await import('../src/services/voice');
    await set(D & ~P.SPEAK);
    speakByRights(s.guildId);
    await expect.poll(() => looks, { interval: 5 }).toBe(1);
    await set(D);
    for (let n = 0; n < 20; n++) speakByRights(s.guildId);
    await expect.poll(() => looks).toBe(2);
    await expect.poll(() => [atOnce, may(s, s.person)]).toEqual([0, ALL]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect([looks, most]).toEqual([2, 1]);
  });

  it('what changes during a look is looked at once more', async () => {
    const s = await server();
    await join(s, s.person);
    const { speakByRights } = await import('../src/services/voice');
    const set = (bits: bigint) => db.update(schema.roles).set({ permissions: bits }).where(eq(schema.roles.id, s.guildId));
    const look = permissions.rightsWhereTheyAre;
    let looks = 0;
    vi.spyOn(permissions, 'rightsWhereTheyAre').mockImplementation(async (...of) => {
      const found = await look(...of);
      if (++looks === 1) {
        await set(D & ~P.SPEAK);
        speakByRights(s.guildId);
      }
      return found;
    });
    speakByRights(s.guildId);
    await expect.poll(() => may(s, s.person)).toEqual([]);
    expect(looks).toBe(2);
  });

  it('a LiveKit that is away stops nobody’s work', async () => {
    const s = await server();
    await join(s, s.person);
    const list = vi.mocked(RoomServiceClient.prototype.listParticipants);
    const answers = list.getMockImplementation()!;
    list.mockRejectedValue(new Error('away'));
    expect((await everyone(s, D & ~P.SPEAK)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(may(s, s.person)).toEqual(ALL);
    // Back again: the next change puts it right.
    list.mockImplementation(answers);
    await everyone(s, D & ~P.SPEAK & ~P.STREAM);
    await expect.poll(() => may(s, s.person)).toEqual([]);
  });
});
