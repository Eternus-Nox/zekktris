/**
 * Whoever may no longer be on a stage is off it: the seat goes, LiveKit drops
 * them, and everyone who sees the stage is told. A seat has no voice_states
 * row, so what takes people out of voice doesn't reach it by itself.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { DEFAULT_EVERYONE_PERMISSIONS, Permissions as P } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { createApp } from '../src/server';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { eventBus, setEventBus, type PublishedEvent } from '../src/gateway/bus';
import { applyGuildPermissionChange } from '../src/gateway/dispatch';
import * as permissions from '../src/services/permissions';
import * as voice from '../src/services/voice';
import { addMember, cleanupAll, createGuild, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = createApp();

async function request(method: string, path: string, userId: bigint, body?: object) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const authorization = `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
  const res = await app.request(`/api/v1${path}`, {
    method,
    headers: { authorization, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  expect(res.status, `${method} ${path}`).toBeLessThan(300);
}

/** A stage with a speaker and somebody who listens. */
async function stage() {
  const [owner, speaker, listener] = [await createUser(), await createUser(), await createUser()];
  const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
  for (const id of [owner, speaker, listener]) await addMember(guildId, id);
  const channelId = nextSnowflake();
  await db.insert(schema.channels).values({ id: channelId, type: 'guild_stage', guildId, position: 0, name: 'stage' });
  await db.insert(schema.stageParticipants).values([
    { channelId, userId: speaker, isSpeaker: true },
    { channelId, userId: listener },
  ]);
  return { owner, speaker, listener, guildId, channelId };
}
type Stage = Awaited<ReturnType<typeof stage>>;

describe.runIf(dbReady)('off the stage', () => {
  const before = eventBus();
  const events: PublishedEvent[] = [];
  let dropped: bigint[];

  beforeEach(() => {
    events.length = 0;
    dropped = [];
    setEventBus({ publish: (e) => void events.push(e), publishRemote: () => {}, subscribe: () => () => {} });
    vi.spyOn(voice, 'dropFromSfu').mockImplementation(async (rows) => void dropped.push(...rows.map((r) => r.userId)));
  });
  afterEach(() => {
    setEventBus(before);
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  const seats = async (channelId: bigint) =>
    (await db.select().from(schema.stageParticipants).where(eq(schema.stageParticipants.channelId, channelId))).map((s) => s.userId);
  /** Who was on the roster the last time it was sent. */
  const roster = () => {
    const last = events.filter((e) => e.t === 'STAGE_PARTICIPANTS_UPDATE').at(-1)?.d as { participants: { userId: string }[] };
    return last?.participants.map((p) => p.userId);
  };

  const one: Array<[string, (s: Stage) => Promise<unknown>]> = [
    ['kicked', (s) => request('DELETE', `/guilds/${s.guildId}/members/${s.speaker}`, s.owner)],
    ['banned from the server', (s) => request('PUT', `/guilds/${s.guildId}/bans/${s.speaker}`, s.owner, {})],
    ['who leaves the server', (s) => request('POST', `/guilds/${s.guildId}/leave`, s.speaker)],
    [
      'who may not see it any more',
      (s) =>
        request('PUT', `/channels/${s.channelId}/permissions/${s.speaker}`, s.owner, {
          type: 'member',
          allow: '0',
          deny: P.VIEW_CHANNEL.toString(),
        }),
    ],
    [
      'who is timed out',
      (s) =>
        request('PATCH', `/guilds/${s.guildId}/members/${s.speaker}`, s.owner, {
          communicationDisabledUntil: new Date(Date.now() + 60_000).toISOString(),
        }),
    ],
    ['muted or banned by staff', (s) => voice.silencePersonAndBots(s.speaker)],
  ];
  it.each(one)('somebody %s, and nobody else', async (_how, act) => {
    const s = await stage();
    await act(s);
    expect(await seats(s.channelId)).toEqual([s.listener]);
    expect(dropped).toEqual([s.speaker]);
    expect(roster()).toEqual([String(s.listener)]);
  });

  const all: Array<[string, (s: Stage) => Promise<unknown>]> = [
    ['the stage is deleted', (s) => request('DELETE', `/channels/${s.channelId}`, s.owner)],
    ['the server is deleted', (s) => voice.evictAllVoiceInGuild(s.guildId)],
  ];
  it.each(all)('everybody when %s', async (_what, act) => {
    const s = await stage();
    await act(s);
    expect(await seats(s.channelId)).toEqual([]);
    expect(dropped.sort()).toEqual([s.speaker, s.listener].sort());
  });

  it('but not somebody who comes onto it while a change is worked off', async () => {
    const s = await stage();
    const late = await createUser();
    await addMember(s.guildId, late);
    const look = permissions.rightsWhereTheyAre;
    vi.spyOn(permissions, 'rightsWhereTheyAre').mockImplementationOnce(async (...args) => {
      const found = await look(...args);
      await db.insert(schema.stageParticipants).values({ channelId: s.channelId, userId: late });
      return found;
    });
    await applyGuildPermissionChange({ guildId: s.guildId });
    expect((await seats(s.channelId)).sort()).toEqual([s.speaker, s.listener, late].sort());
    expect(dropped).toEqual([]);
  });

  it('but not for a change that has nothing to do with it', async () => {
    const s = await stage();
    await request('PUT', `/channels/${s.channelId}/permissions/${s.speaker}`, s.owner, {
      type: 'member',
      allow: '0',
      deny: P.SEND_MESSAGES.toString(),
    });
    expect(await seats(s.channelId)).toHaveLength(2);
    expect(dropped).toEqual([]);
  });
});
