/**
 * Work the API does for the external gateway
 * ------------------------------------------
 * The Rust gateway (rust/) knows when people come and go, but not how to hang
 * up a call or award a badge. That stays here, once, next to the routes that
 * do the same. The gateway leaves two lists in Redis:
 *
 *   zekktris:gateway:gone          hash  user id → ms when their last connection closed
 *   zekktris:gateway:achievements  set   user ids that have just started a session
 *
 * No port, no secret, and nothing is lost while either side restarts. Both
 * lists are worked off whoever holds the connections, so what a gateway left
 * behind is still done after switching back to the built-in one.
 *
 * Someone on the first list has lost their connection, not necessarily their
 * call: that runs over LiveKit and usually goes on. So LiveKit is asked before
 * anyone is taken out, and again every 45 seconds as long as it still sees
 * them, for half an hour at most. The gateway's side of this, with the random
 * model both sides were tried with, is in rust/crates/zk-gateway/src/leavers.rs.
 */
import { eq } from 'drizzle-orm';
import { isLeftToRust, noteJob } from '../cluster';
import { db, schema } from '../db';
import { env } from '../env';
import { log } from '../log';
import * as voice from './voice';
import * as dms from './dms';
import * as stage from './stage';
import * as dispatch from '../gateway/dispatch';
import { registry } from '../gateway/registry';
import { leftVoiceStateDTO, toMessage } from '../lib/dto';
import { runBounded } from '../lib/concurrency';
import { leaderInterval } from '../lib/leaderTimers';
import { Redis } from '../lib/redis';
import { syncAchievementsAtMostOncePerMinute } from './achievements';

export const GONE_KEY = 'zekktris:gateway:gone';
export const ACHIEVEMENTS_KEY = 'zekktris:gateway:achievements';
export const STATS_KEY = 'zekktris:gateway:stats';
const PRESENCE_KEY = 'zekktris:presence:u:';

/** How long someone may be without a connection before anything is concluded,
 *  and how often LiveKit is asked. The built-in gateway uses the same. */
const GRACE_MS = 45_000;
/** 41 times. Then they are taken out even if LiveKit still sees them. */
const LONGEST_MS = 41 * GRACE_MS;
/** A process that hasn't written its presence entry for this long is gone. */
const STALE_MS = 45_000;
/** Redis may have come back empty: the gateways need one beat (15 s) to say
 *  again who is connected, or connected people would be taken out. */
const REDIS_SETTLED_MS = 20_000;
/** After a start, people are given this much longer to come back. */
const COMING_BACK_MS = 60_000;
/** Done at the same time. Leaves six of the ten database connections to
 *  everyone else. */
const AT_ONCE = 4;

export interface JobsRedis {
  hgetall(key: string): Promise<Record<string, string>>;
  hset(key: string, field: string, value: string): Promise<unknown>;
  hdel(key: string, field: string): Promise<unknown>;
  spop(key: string, count: number): Promise<string[]>;
}

/** What the presence entries say about someone (gateway/presence.ts and the
 *  external gateway write them). */
async function whereabouts(redis: JobsRedis, userId: string, now: number) {
  let live = false;
  let heldByApi = false;
  let closedAt = 0;
  for (const raw of Object.values(await redis.hgetall(PRESENCE_KEY + userId))) {
    try {
      const e = JSON.parse(raw) as { l?: number; h?: number; c?: number; t?: number };
      if (typeof e.l !== 'number' || typeof e.t !== 'number' || now - e.t > STALE_MS) continue;
      if (e.l - (e.h ?? 0) > 0) live = true;
      // Held: their last connection there has closed, at `c`. An api doesn't
      // write that, and its own timer takes care of them.
      else if (e.h && typeof e.c === 'number') closedAt = Math.max(closedAt, e.c);
      else if (e.h) heldByApi = true;
    } catch {
      // Unreadable: says nothing.
    }
  }
  return { live, heldByApi, closedAt };
}

/**
 * Someone is gone: take them out of voice and off every stage, end a 1:1 call
 * they were the last one in, and tell everyone who can see it. The steps are
 * independent; one that fails doesn't keep the others from happening.
 */
export async function leaveVoiceAndStages(
  userId: bigint,
  opts: { evictFromSfu?: boolean } = {},
): Promise<boolean> {
  let done = true;
  try {
    const left = await voice.leaveVoice(userId, opts);
    if (left.priorState) {
      const { guildId, channelId } = left.priorState;
      dispatch.voiceStateUpdate({
        guildId,
        channelId,
        voiceState: leftVoiceStateDTO({ userId, guildId, channelId }),
      });
    }
    // The call's record in the conversation, so the other side sees the
    // disconnect as the hang-up it is.
    if (left.systemCallMessage && left.systemCallChannelId !== null) {
      const message = left.systemCallMessage;
      const channelId = left.systemCallChannelId;
      const [author = null] = message.authorId
        ? await db.select().from(schema.users).where(eq(schema.users.id, message.authorId)).limit(1)
        : [];
      dispatch.messageCreate({ messageDTO: toMessage({ message, author }), channelId, guildId: null });
      // The caller's held read marker, as routes/voice.ts sends it.
      if (message.authorId !== null) {
        await dms.notifyHeldReadMarkerIfWaiting({
          userId: message.authorId,
          channelId,
          belowId: message.id,
        });
      }
    }
  } catch (err) {
    done = false;
    log.warn('gateway: voice cleanup on disconnect failed', {
      userId: userId.toString(),
      err: (err as Error).message,
    });
  }

  try {
    // Joining a stage creates a stage_participants row WITHOUT a voice_states
    // row, so the above never touches it. Left there, a closed tab stays a
    // ghost on the roster, or a ghost SPEAKER, forever.
    await stage.takeOffStages({ userId }, { evictFromSfu: opts.evictFromSfu === true });
  } catch (err) {
    done = false;
    log.warn('gateway: stage cleanup on disconnect failed', {
      userId: userId.toString(),
      err: (err as Error).message,
    });
  }
  return done;
}

/** What tests replace. */
interface ReaperParts {
  isStillOnSfu: (userId: bigint) => Promise<boolean | null>;
  /** Whether all of it was done. */
  cleanUp: (userId: bigint, opts: { evictFromSfu: boolean }) => Promise<boolean>;
  isBot: (userId: bigint) => Promise<boolean>;
  isLiveHere: (userId: bigint) => boolean;
  clock: () => number;
  /** Since when this process's connection to Redis is up. */
  readySince: () => number;
}

async function isBot(userId: bigint): Promise<boolean> {
  const [user] = await db
    .select({ isBot: schema.users.isBot })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  return user?.isBot === true;
}

/** One pass over the list of those who left. The leader calls it every two
 *  seconds. Returns how many were taken out. */
export function makeReaper(redis: JobsRedis, parts: Partial<ReaperParts> = {}): () => Promise<number> {
  const p: ReaperParts = {
    isStillOnSfu: voice.isStillOnSfu,
    cleanUp: leaveVoiceAndStages,
    isBot,
    isLiveHere: (userId) => registry.isUserLive(userId),
    clock: Date.now,
    readySince: () => 0,
    ...parts,
  };
  /** When LiveKit was asked last. */
  const askedAt = new Map<string, number>();
  let running = false;

  async function judge(id: string, value: string): Promise<boolean> {
    const done = (): Promise<unknown> => redis.hdel(GONE_KEY, id);
    if (!/^\d{1,20}$/.test(id) || !/^\d{12,15}$/.test(value)) {
      await done();
      return false;
    }
    const now = p.clock();
    // First of all, before asking whether they are connected: for 45 seconds
    // the entries of a gateway that was killed still look like connections.
    // (Negative after a start: `value` lies ahead of time then.)
    if (now - Number(value) < GRACE_MS) return false;
    const userId = BigInt(id);
    const look = async () => {
      const seen = await whereabouts(redis, id, p.clock());
      return { ...seen, live: seen.live || p.isLiveHere(userId) };
    };
    const seen = await look();
    if (seen.live) {
      await done();
      return false;
    }
    const goneFor = now - Math.max(Number(value), seen.closedAt);
    if (seen.heldByApi || goneFor < GRACE_MS) return false;
    if (now - (askedAt.get(id) ?? -Infinity) < GRACE_MS) return false;
    askedAt.set(id, now);
    const onSfu = await p.isStillOnSfu(userId).catch(() => null);
    // That can take seconds, and they may be back.
    if ((await look()).live) {
      await done();
      return false;
    }
    // A bot never has a connection that could end or come back: it talks over
    // LiveKit and REST alone. It is gone when LiveKit says so, not before.
    if (onSfu !== false && (await p.isBot(userId))) return false;
    if (onSfu === true && goneFor < LONGEST_MS) return false;
    const left = await p.cleanUp(userId, { evictFromSfu: onSfu === true });
    // The database may be away for a moment: then once more in 45 seconds.
    if (left || goneFor >= LONGEST_MS) await done();
    return left;
  }

  return async function reap(): Promise<number> {
    if (running || p.clock() - p.readySince() < REDIS_SETTLED_MS) return 0;
    running = true;
    let takenOut = 0;
    try {
      const list = await redis.hgetall(GONE_KEY);
      for (const id of askedAt.keys()) if (!(id in list)) askedAt.delete(id);
      const tasks = Object.entries(list).map(([id, value]) => async () => {
        try {
          if (await judge(id, value)) takenOut++;
        } catch (err) {
          log.warn('gateway jobs: someone who left could not be dealt with', {
            userId: id,
            err: (err as Error).message,
          });
        }
      });
      await runBounded(tasks, AT_ONCE);
    } finally {
      running = false;
    }
    return takenOut;
  };
}

/** One pass over the people to check for new achievements. */
export function makeAchievementDrain(
  redis: JobsRedis,
  sync: (userId: bigint) => Promise<void> = syncAchievementsAtMostOncePerMinute,
): () => Promise<number> {
  const TAKE = 25;
  let running = false;
  return async function drain(): Promise<number> {
    if (running) return 0;
    running = true;
    let n = 0;
    try {
      for (;;) {
        const ids = await redis.spop(ACHIEVEMENTS_KEY, TAKE);
        const tasks = ids
          .filter((id) => /^\d{1,20}$/.test(id))
          .map((id) => () => sync(BigInt(id)).catch(() => undefined));
        await runBounded(tasks, AT_ONCE);
        n += tasks.length;
        if (ids.length < TAKE) return n;
      }
    } finally {
      running = false;
    }
  };
}

/**
 * This process holds the connections itself and has just started: whoever was
 * in voice before and doesn't come back has to be taken out. Its predecessor's
 * timers died with it, and people stayed in the voice list for ever, in calls
 * that never ended. (The external gateway does the same at its start.)
 */
export async function listEveryoneInVoice(redis: JobsRedis, now = Date.now()): Promise<number> {
  const inVoice = await db
    .select({ userId: schema.voiceStates.userId })
    .from(schema.voiceStates)
    .union(db.select({ userId: schema.stageParticipants.userId }).from(schema.stageParticipants));
  for (const { userId } of inVoice) {
    await redis.hset(GONE_KEY, userId.toString(), String(now + COMING_BACK_MS));
  }
  return inVoice.length;
}

/** Set while the jobs run. */
let client: Redis | null = null;

/** How many connections, and how many people, external gateways hold. Each
 *  writes that every 15 seconds. Nothing while Redis is away. */
export async function externalGatewayCounts(
  redis: Pick<JobsRedis, 'hgetall'> | null = client,
  now = Date.now(),
): Promise<{ connections: number; users: number }> {
  const sum = { connections: 0, users: 0 };
  const all: Record<string, string> = (await redis?.hgetall(STATS_KEY).catch(() => null)) ?? {};
  for (const raw of Object.values(all)) {
    try {
      const { c, u, t } = JSON.parse(raw) as { c?: unknown; u?: unknown; t?: unknown };
      if (!Number.isInteger(c) || !Number.isInteger(u) || typeof t !== 'number') continue;
      if (now - t > STALE_MS) continue;
      sum.connections += c as number;
      sum.users += u as number;
    } catch {
      // Unreadable: not counted.
    }
  }
  return sum;
}

/** Both, by the names that RUST_JOBS has for them, like those in jobs.ts. */
export const gatewayJobs = (redis: JobsRedis, parts?: Partial<ReaperParts>) => [
  { name: 'left-the-gateway', every: 2_000, run: makeReaper(redis, parts) },
  { name: 'achievements', every: 1_000, run: makeAchievementDrain(redis) },
];

/** Start both jobs. Needs Redis; without it nobody writes the lists. Returns
 *  how to stop them. */
export function startGatewayJobs(): () => Promise<void> {
  if (!env.REDIS_URL) return async () => undefined;
  // Same posture as the cluster leases: during an outage commands are refused
  // at once, and the next pass tries again.
  const redis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    commandTimeout: 2000,
    lazyConnect: false,
  });
  client = redis;
  let readySince = Infinity;
  let listed = env.GATEWAY === 'external';
  redis.on('error', () => {});
  redis.on('close', () => (readySince = Infinity));
  const list = () => {
    if (listed || readySince === Infinity) return;
    listed = true;
    void listEveryoneInVoice(redis)
      .then((n) => {
        if (n > 0) log.info('gateway: people in voice at the start', { count: n });
      })
      .catch((err: unknown) => {
        listed = false;
        log.warn('gateway: listing the people in voice failed', { err: (err as Error).message });
        // The database may be away for a moment.
        setTimeout(list, 5_000).unref();
      });
  };
  redis.on('ready', () => {
    readySince = Date.now();
    list();
  });
  const timers = gatewayJobs(redis, { readySince: () => readySince }).map(({ name, every, run }) =>
    leaderInterval(async () => {
      if (readySince === Infinity || (await isLeftToRust(name))) return;
      const at = Date.now();
      const ok = await run().then(() => true, () => false);
      await noteJob(name, { at, ms: Date.now() - at, ok, by: 'node' });
    }, every),
  );
  for (const t of timers) (t as { unref?: () => void }).unref?.();
  return async () => {
    timers.forEach(clearInterval);
    client = null;
    await redis.quit().catch(() => undefined);
  };
}
