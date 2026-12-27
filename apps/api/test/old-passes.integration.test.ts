/**
 * No pass for a call can be taken back, and LiveKit gives another one to whoever
 * comes in. Somebody who has left, was put out or silenced could go in again with
 * it, in an app that somebody changed: they neither stay nor speak.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_EVERYONE_PERMISSIONS, Permissions as P } from '@zekktris/shared/permissions';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { db, schema } from '../src/db';
import { eventBus, setEventBus } from '../src/gateway/bus';
import { RoomServiceClient } from '../src/lib/livekit';
import { createApp } from '../src/server';
import { leaveVoiceAndStages } from '../src/services/gatewayJobs';
import { lookAfter } from '../src/services/oldPasses';
import * as supervision from '../src/services/supervision';
import { nextSnowflake } from '../src/snowflake';
import { addMember, addRelationship, cleanupAll, createChannel, createDmChannel, createGuild, createUser } from './seed';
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
  expect(res.status, `${method} ${path}`).toBeLessThan(300);
  return res.json().catch(() => null);
}

describe.runIf(dbReady)('an old pass for a call', () => {
  const before = eventBus();
  let rooms: ReturnType<typeof livekitRooms>['rooms'];
  let told: string[];
  let looks: number;
  /** How much later it is than the clock says. Never less than before: new ids
   *  would wait until then. */
  let later = 0;
  const real = { setTimeout, now: Date.now };
  const MINUTE = 60_000;

  beforeEach(() => {
    looks = 0;
    setEventBus({ publish: () => {}, publishRemote: () => {}, subscribe: () => () => {} });
    ({ rooms, told } = livekitRooms());
    const list = vi.mocked(RoomServiceClient.prototype.listRooms);
    const answers = list.getMockImplementation()!;
    list.mockImplementation(async () => (looks++, answers()));
    vi.spyOn(Date, 'now').mockImplementation(() => real.now() + later);
    // It is looked every five seconds.
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => real.setTimeout(run, ms === 5_000 ? 5 : ms)) as typeof setTimeout);
  });
  afterEach(async () => {
    // Nobody is left for the next one.
    later += 20 * MINUTE;
    await waits(40);
    setEventBus(before);
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  const waits = (ms: number) => new Promise((resolve) => real.setTimeout(resolve, ms));
  /** Until it was looked twice from now on. */
  const looked = async () => {
    const seen = looks;
    await expect.poll(() => looks, { interval: 5 }).toBeGreaterThanOrEqual(seen + 2);
  };

  async function town() {
    const [owner, person, staff] = [await createUser(), await createUser(), await createUser()];
    await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, staff));
    const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    for (const id of [owner, person]) await addMember(guildId, id);
    const [call, elsewhere] = [await createChannel(guildId, { type: 'guild_voice' }), await createChannel(guildId, { type: 'guild_voice' })];
    const stage = nextSnowflake();
    await db.insert(schema.channels).values({ id: stage, type: 'guild_stage', guildId, position: 1, name: 'stage' });
    const dm = await createDmChannel([owner, person]);
    await addRelationship(owner, person, 'friend');
    await addRelationship(person, owner, 'friend');
    const room = (channel: bigint) => (channel === dm ? `dm-c${dm}` : `g${guildId}-c${channel}`);
    const goesIn = (channel: bigint, sources: string[]) => void rooms.set(room(channel), new Map([[String(person), sources]]));
    return {
      owner, person, staff, guildId, call, elsewhere, stage, dm, goesIn,
      /** As their app does: with the pass they get they go into the room. */
      async join(channel: bigint) {
        const { token } = await request('POST', `/channels/${channel}/${channel === stage ? 'stage' : 'voice'}/join`, person);
        const { video } = decodeJwt(token);
        expect(video.room).toBe(room(channel));
        goesIn(channel, video.canPublish ? (video.canPublishSources ?? ALL).map((x: string) => x.toUpperCase()).sort() : []);
      },
      /** What they send in there. `undefined`: they are out. */
      sends: (channel: bigint) => rooms.get(room(channel))?.get(String(person)),
      everyone: (permissions: bigint) => request('PATCH', `/guilds/${guildId}/roles/${guildId}`, owner, { permissions: permissions.toString() }),
    };
  }
  type Town = Awaited<ReturnType<typeof town>>;
  const D = DEFAULT_EVERYONE_PERMISSIONS;

  it.each<[string, 'call' | 'stage' | 'dm', (t: Town) => Promise<unknown>]>([
    ['is thrown out of the server', 'call', (t) => request('DELETE', `/guilds/${t.guildId}/members/${t.person}`, t.owner)],
    ['is thrown out of the server', 'stage', (t) => request('DELETE', `/guilds/${t.guildId}/members/${t.person}`, t.owner)],
    ['is banned', 'dm', (t) => request('POST', `/admin/users/${t.person}/ban`, t.staff, { duration: 'perm' })],
    ['isn’t answered', 'dm', (t) => request('POST', `/channels/${t.dm}/voice/decline`, t.owner)],
    ['is moved', 'call', (t) => request('POST', '/channels/move', t.owner, { userId: String(t.person), channelId: String(t.elsewhere) })],
    // Nobody would see it, as nobody sees them there any more.
    ['hangs up', 'call', (t) => request('DELETE', `/channels/${t.call}/voice`, t.person)],
    ['hangs up', 'dm', (t) => request('DELETE', `/channels/${t.dm}/voice`, t.person)],
    ['leaves', 'stage', (t) => request('POST', `/channels/${t.stage}/stage/leave`, t.person)],
    ['goes elsewhere', 'call', (t) => request('POST', `/channels/${t.elsewhere}/voice/join`, t.person)],
    ['has no connection any more', 'call', (t) => leaveVoiceAndStages(t.person)],
    ['has no connection any more', 'stage', (t) => leaveVoiceAndStages(t.person)],
  ])('lets nobody in again who %s (%s)', async (_how, where, goes) => {
    const t = await town();
    const channel = t[where];
    await t.join(channel);
    await goes(t);
    // Each time they come in they get one that is good for longer.
    for (let n = 0; n < 3; n++) {
      t.goesIn(channel, []);
      await looked();
      expect(t.sends(channel)).toBeUndefined();
      later += 11 * MINUTE;
      await looked();
    }
    // By now they have none that is good.
    later += 2 * MINUTE;
    await waits(40);
    const last = looks;
    await waits(40);
    expect(looks).toBe(last);
  });

  it('lets them into an empty room, if the channel is gone', async () => {
    const t = await town();
    await t.join(t.call);
    await request('DELETE', `/channels/${t.call}`, t.owner);
    await waits(40);
    expect([t.sends(t.call), looks]).toEqual([undefined, 0]);
  });

  it('is of no use after a mute, wherever they are', async () => {
    const t = await town();
    const staff = (does: 'mute' | 'unmute') => request('POST', `/admin/users/${t.person}/${does}`, t.staff, { duration: 'perm' });
    for (const channel of [t.call, t.stage, t.dm]) {
      await t.join(channel);
      await staff('mute');
      expect(t.sends(channel)).toBeUndefined();
      // They may listen. But they go in with the one from before.
      await t.join(channel);
      expect(t.sends(channel)).toEqual([]);
      for (let n = 0; n < 2; n++) {
        t.goesIn(channel, ALL);
        await looked();
        expect(t.sends(channel)).toEqual([]);
        later += 11 * MINUTE;
        await looked();
      }
      await staff('unmute');
    }
    told.length = 0;
    await t.join(t.call);
    await looked();
    expect([t.sends(t.call), told]).toEqual([ALL, []]);
  });

  it('gives nobody a right back that they have lost', async () => {
    const t = await town();
    await t.join(t.call);
    for (const [rights, left] of [[D & ~P.STREAM, ['MICROPHONE']], [D & ~P.SPEAK, []]] as const) {
      await t.everyone(rights);
      await expect.poll(() => t.sends(t.call)).toEqual(left);
      for (let n = 0; n < 2; n++) {
        t.goesIn(t.call, ALL);
        await looked();
        expect(t.sends(t.call)).toEqual(left);
        later += 11 * MINUTE;
        await looked();
      }
    }
    await t.everyone(D);
    await expect.poll(() => t.sends(t.call)).toEqual(ALL);
    // They have a seat, and aren't in the room yet.
    rooms.clear();
    await t.everyone(D & ~P.SPEAK);
    await waits(40);
    t.goesIn(t.call, ALL);
    await looked();
    expect(t.sends(t.call)).toEqual([]);
  });

  it('lets nobody speak on a stage who only listens by now', async () => {
    const t = await town();
    const speaks = (isSpeaker: boolean) => request('POST', `/channels/${t.stage}/stage/speakers`, t.owner, { userId: String(t.person), isSpeaker });
    await t.join(t.stage);
    await speaks(true);
    expect(t.sends(t.stage)).toEqual(ALL);
    await speaks(false);
    expect(t.sends(t.stage)).toEqual([]);
    t.goesIn(t.stage, ALL);
    await looked();
    expect(t.sends(t.stage)).toEqual([]);
    await speaks(true);
    await waits(40);
    expect(t.sends(t.stage)).toEqual(ALL);
  });

  it('is found also after LiveKit was away, for a room or altogether', async () => {
    const t = await town();
    const [list, inThere] = [vi.mocked(RoomServiceClient.prototype.listRooms), vi.mocked(RoomServiceClient.prototype.listParticipants)];
    const [rooms, people] = [list.getMockImplementation()!, inThere.getMockImplementation()!];
    inThere.mockImplementation(async (room) => {
      if (room.endsWith(`c${t.call}`)) throw new Error('away');
      return people(room);
    });
    for (const channel of [t.call, t.elsewhere]) {
      await t.join(channel);
      await request('DELETE', `/channels/${channel}/voice`, t.person);
    }
    await looked();
    expect([t.sends(t.call), t.sends(t.elsewhere)]).toEqual([ALL, undefined]);
    list.mockRejectedValue(new Error('away'));
    inThere.mockImplementation(people);
    await waits(40);
    expect(t.sends(t.call)).toEqual(ALL);
    list.mockImplementation(rooms);
    await looked();
    expect(t.sends(t.call)).toBeUndefined();
  });

  it('is not forgotten if they are silenced during a look', async () => {
    const t = await town();
    await t.join(t.call);
    const look = supervision.getEffectiveRestrictions;
    await new Promise<void>((silenced) => {
      // It has just been seen that they have all rights.
      vi.spyOn(supervision, 'getEffectiveRestrictions').mockImplementationOnce(async (person) => {
        await t.everyone(D & ~P.SPEAK);
        await waits(40);
        silenced();
        return look(person);
      });
      lookAfter([{ userId: t.person, guildId: t.guildId, channelId: t.call }]);
    });
    t.goesIn(t.call, ALL);
    await looked();
    expect(t.sends(t.call)).toEqual([]);
  });
});
