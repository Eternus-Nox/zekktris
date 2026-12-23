/**
 * services/gatewayJobs.ts: what the API does for an external gateway. People
 * whose last connection has closed are taken out of voice once LiveKit doesn't
 * see them either, or after half an hour; never while they are connected
 * anywhere, and once however many processes do it. (Random trouble against the
 * gateway's side of this: rust/crates/zk-gateway/src/leavers.rs.)
 */
import { describe, it, expect, afterAll, beforeEach } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Permissions as P } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { eventBus, setEventBus, type EventBus, type PublishedEvent } from '../src/gateway/bus';
import {
  GONE_KEY,
  STATS_KEY,
  externalGatewayCounts,
  listEveryoneInVoice,
  makeAchievementDrain,
  makeReaper,
} from '../src/services/gatewayJobs';
import { nextSnowflake } from '../src/snowflake';
import { createChannel, createDmChannel, createGuild, createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping gateway-jobs tests — no database reachable');
}

/** The few commands the jobs use. */
class FakeRedis {
  hashes = new Map<string, Map<string, string>>();
  set = new Set<string>();
  put(key: string, field: string, value: string) {
    if (!this.hashes.has(key)) this.hashes.set(key, new Map());
    this.hashes.get(key)!.set(field, value);
  }
  async hgetall(key: string) {
    return Object.fromEntries(this.hashes.get(key) ?? []);
  }
  async hset(key: string, field: string, value: string) {
    this.put(key, field, value);
  }
  async hdel(key: string, field: string) {
    return this.hashes.get(key)?.delete(field) ? 1 : 0;
  }
  async spop(_key: string, count: number) {
    const taken = [...this.set].slice(0, count);
    for (const id of taken) this.set.delete(id);
    return taken;
  }
  gone() {
    return [...(this.hashes.get(GONE_KEY)?.keys() ?? [])];
  }
}

const NOW = 2_000_000_000_000;

describe.runIf(dbReady)('people who left an external gateway', () => {
  const events: PublishedEvent[] = [];
  const before = eventBus();
  const bus: EventBus = { publish: (e) => void events.push(e), publishRemote: () => {}, subscribe: () => () => {} };

  beforeEach(() => {
    setEventBus(bus);
    events.length = 0;
  });
  afterAll(async () => {
    setEventBus(before);
    await cleanupAll();
    await closeDb();
  });

  /** One pass at time `t`, on a clock of our own. */
  function reaper(redis: FakeRedis, isStillOnSfu: () => Promise<boolean | null>) {
    let now = NOW;
    const pass = makeReaper(redis, { isStillOnSfu, isLiveHere: () => false, clock: () => now });
    return (t: number) => {
      now = t;
      return pass();
    };
  }
  /** A 1:1 call A has left already, with B the last one in it. */
  async function call() {
    const [a, b] = [await createUser(), await createUser()];
    const dm = await createDmChannel([a, b]);
    await db
      .update(schema.channels)
      .set({
        dmActiveCallStartedAt: sql`now() - interval '90 seconds'`,
        dmActiveCallAnsweredAt: sql`now() - interval '60 seconds'`,
        dmActiveCallInitiatorId: a,
      })
      .where(eq(schema.channels.id, dm));
    await db.insert(schema.voiceStates).values({ userId: b, channelId: dm, guildId: null, sessionId: 'x' });
    return { b, redis: new FakeRedis() };
  }
  const initiatorOf = async (other: bigint) => {
    const [row] = await db
      .select({ id: schema.channels.dmActiveCallInitiatorId })
      .from(schema.voiceStates)
      .innerJoin(schema.channels, eq(schema.channels.id, schema.voiceStates.channelId))
      .where(eq(schema.voiceStates.userId, other));
    return row!.id!;
  };
  const inVoice = async (userId: bigint) =>
    (await db.select().from(schema.voiceStates).where(eq(schema.voiceStates.userId, userId))).length === 1;

  it('are taken out after 45 seconds, once, and the call ends in the conversation', async () => {
    const { b, redis } = await call();
    redis.put(GONE_KEY, String(b), String(NOW - 44_999));
    const reap = reaper(redis, async () => false);
    expect(await reap(NOW)).toBe(0);
    expect(await inVoice(b)).toBe(true);
    expect(await reap(NOW + 1)).toBe(1);
    expect(events.map((e) => e.t)).toEqual(['VOICE_STATE_UPDATE', 'MESSAGE_CREATE']);
    expect((events[1]!.d as { metadata: unknown }).metadata).toMatchObject({ kind: 'call', missed: false });
    expect(redis.gone()).toEqual([]);
    expect(await inVoice(b)).toBe(false);
  });

  it('stay as long as LiveKit sees them, asked every 45 seconds, for half an hour', async () => {
    const { b, redis } = await call();
    redis.put(GONE_KEY, String(b), String(NOW - 45_000));
    let asked = 0;
    const reap = reaper(redis, async () => (asked++, true));
    for (let t = 0; t < 45_000; t += 2_000) await reap(NOW + t);
    expect(asked).toBe(1);
    await reap(NOW + 46_000);
    expect(asked).toBe(2);
    await reap(NOW + 39 * 45_000);
    expect(await inVoice(b)).toBe(true);
    await reap(NOW + 41 * 45_000);
    expect(await inVoice(b)).toBe(false);
    expect(asked).toBe(4);
  });

  it('are left alone when they are connected to any process again, also while LiveKit was asked', async () => {
    const { b, redis } = await call();
    const presence = `zekktris:presence:u:${b}`;
    redis.put(GONE_KEY, String(b), String(NOW - 60_000));
    // Held by the gateway they left, since a moment after the list was written.
    redis.put(presence, 'rust', JSON.stringify({ l: 1, a: 0, h: 1, ha: 1, c: NOW - 20_000, t: NOW }));
    expect(await reaper(redis, async () => false)(NOW)).toBe(0);
    expect(redis.gone()).toEqual([String(b)]);
    // Held by an api: its own timer runs.
    redis.put(presence, 'rust', JSON.stringify({ l: 1, a: 0, h: 1, ha: 1, t: NOW }));
    expect(await reaper(redis, async () => false)(NOW)).toBe(0);
    redis.put(presence, 'rust', JSON.stringify({ l: 1, a: 0, h: 1, ha: 1, c: NOW - 60_000, t: NOW }));
    const back = async () => {
      redis.put(presence, 'node', JSON.stringify({ l: 1, a: 1, t: NOW }));
      return false;
    };
    expect(await reaper(redis, back)(NOW)).toBe(0);
    expect(redis.gone()).toEqual([]);
    expect(await inVoice(b)).toBe(true);
    expect(events).toEqual([]);
  });

  it('are taken out once by two APIs at the same time', async () => {
    const { b, redis } = await call();
    redis.put(GONE_KEY, String(b), String(NOW - 60_000));
    await Promise.all([reaper(redis, async () => false)(NOW), reaper(redis, async () => false)(NOW)]);
    expect(events.map((e) => e.t)).toEqual(['VOICE_STATE_UPDATE', 'MESSAGE_CREATE']);
  });

  it('wait until Redis has been there for 20 seconds: it may have come back empty', async () => {
    const { b, redis } = await call();
    redis.put(GONE_KEY, String(b), String(NOW - 60_000));
    const parts = { isStillOnSfu: async () => false, isLiveHere: () => false, readySince: () => NOW };
    expect(await makeReaper(redis, { ...parts, clock: () => NOW + 19_999 })()).toBe(0);
    expect(await makeReaper(redis, { ...parts, clock: () => NOW + 20_000 })()).toBe(1);
  });

  it('leave the stage too; an entry nobody can read goes', async () => {
    const owner = await createUser();
    const guildId = await createGuild(owner, P.VIEW_CHANNEL);
    const channelId = nextSnowflake();
    await db.insert(schema.channels).values({ id: channelId, type: 'guild_stage', guildId, position: 0 });
    await db.insert(schema.stageParticipants).values({ channelId, userId: owner });
    const redis = new FakeRedis();
    redis.put(GONE_KEY, String(owner), String(NOW - 50_000));
    redis.put(GONE_KEY, '123', 'soon');
    await reaper(redis, async () => null)(NOW);
    expect(events.map((e) => [e.t, (e.d as { participants: unknown }).participants])).toEqual([
      ['STAGE_PARTICIPANTS_UPDATE', []],
    ]);
    expect(redis.gone()).toEqual([]);
  });

  it('bots stay until LiveKit says that they are gone: they never had a connection to lose', async () => {
    const { b, redis } = await call();
    await db.update(schema.users).set({ isBot: true }).where(eq(schema.users.id, b));
    redis.put(GONE_KEY, String(b), String(NOW - 45_000));
    let answer: boolean | null = true;
    const reap = reaper(redis, async () => answer);
    for (const t of [0, 45_000, 41 * 45_000, 500 * 45_000]) {
      expect(await reap(NOW + t)).toBe(0);
      answer = answer === true ? null : true;
    }
    answer = false;
    expect(await reap(NOW + 501 * 45_000)).toBe(1);
    expect(await inVoice(b)).toBe(false);
  });

  it('are tried again when the database was away, but not for ever', async () => {
    const redis = new FakeRedis();
    redis.put(GONE_KEY, '77', String(NOW - 45_000));
    let now = NOW;
    let works = false;
    let tries = 0;
    const reap = makeReaper(redis, {
      isStillOnSfu: async () => false,
      isLiveHere: () => false,
      isBot: async () => false,
      cleanUp: async () => (tries++, works),
      clock: () => now,
    });
    expect(await reap()).toBe(0);
    expect(redis.gone()).toEqual(['77']);
    now += 10_000;
    await reap();
    expect(tries).toBe(1); // not every two seconds
    now += 36_000;
    works = true;
    expect(await reap()).toBe(1);
    expect([tries, redis.gone()]).toEqual([2, []]);

    works = false;
    redis.put(GONE_KEY, '78', String(now - 45_000));
    now += 41 * 45_000;
    await reap();
    expect(redis.gone()).toEqual([]);
  });

  it('left over from weeks ago are taken out without a word: no hours, no call', async () => {
    const { b, redis } = await call();
    const monthAgo = sql`now() - interval '30 days'`;
    await db.update(schema.voiceStates).set({ joinedAt: monthAgo as never }).where(eq(schema.voiceStates.userId, b));
    await db
      .update(schema.channels)
      .set({ dmActiveCallStartedAt: monthAgo, dmActiveCallAnsweredAt: monthAgo })
      .where(eq(schema.channels.dmActiveCallInitiatorId, await initiatorOf(b)));
    redis.put(GONE_KEY, String(b), String(NOW - 45_000));
    expect(await reaper(redis, async () => false)(NOW)).toBe(1);
    expect(await inVoice(b)).toBe(false);
    expect(events.map((e) => e.t)).toEqual(['VOICE_STATE_UPDATE']);
    const stats = await db.select().from(schema.userVoiceStats).where(eq(schema.userVoiceStats.userId, b));
    expect(stats.reduce((sum, row) => sum + row.totalSeconds, 0)).toBe(0);
  });

  it('those in voice when an API starts have a minute more to come back', async () => {
    const { b } = await call();
    const guildId = await createGuild(b);
    const channelId = await createChannel(guildId);
    const talks = await createUser();
    await db.insert(schema.stageParticipants).values({ channelId, userId: talks });
    const redis = new FakeRedis();
    await listEveryoneInVoice(redis, NOW);
    const listed = await redis.hgetall(GONE_KEY);
    for (const user of [b, talks]) expect(listed[String(user)]).toBe(String(NOW + 60_000));
    await db.delete(schema.stageParticipants).where(eq(schema.stageParticipants.userId, talks));
  });

  it('achievements are checked four at a time, each person once', async () => {
    const redis = new FakeRedis();
    for (let i = 1; i <= 60; i++) redis.set.add(String(i));
    redis.set.add('nonsense');
    let [now, most] = [0, 0];
    const seen: bigint[] = [];
    const sync = async (userId: bigint) => {
      most = Math.max(most, ++now);
      seen.push(userId);
      await new Promise((r) => setTimeout(r, 2));
      now--;
      if (userId === 7n) throw new Error('one that fails is no reason to stop');
    };
    await makeAchievementDrain(redis, sync)();
    expect(new Set(seen).size).toBe(60);
    expect(seen).toHaveLength(60);
    expect(most).toBe(4);
  });

  it('the counts of several gateways add up, without those that are gone', async () => {
    const redis = new FakeRedis();
    redis.put(STATS_KEY, 'one', JSON.stringify({ c: 3, u: 2, t: NOW - 45_000 }));
    redis.put(STATS_KEY, 'two', JSON.stringify({ c: 10, u: 7, t: NOW, v: '1.0' }));
    redis.put(STATS_KEY, 'gone', JSON.stringify({ c: 99, u: 99, t: NOW - 45_001 }));
    redis.put(STATS_KEY, 'odd', JSON.stringify({ c: 1.5, u: 'x', t: NOW }));
    redis.put(STATS_KEY, 'broken', '{');
    expect(await externalGatewayCounts(redis, NOW)).toEqual({ connections: 13, users: 9 });
    expect(await externalGatewayCounts(null)).toEqual({ connections: 0, users: 0 });
    const away = { hgetall: () => Promise.reject(new Error('down')) };
    expect(await externalGatewayCounts(away)).toEqual({ connections: 0, users: 0 });
  });
});
