import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Permissions as P } from '@zekktris/shared/permissions';

const rust = vi.hoisted(() => ({ does: [] as string[] }));
vi.mock('../src/cluster', async (original) => ({
  ...(await original<object>()),
  isLeftToRust: async (name: string) => rust.does.includes(name),
}));
const dispatch = vi.hoisted(() => ({ messagePollUpdate: vi.fn(), channelUpdate: vi.fn(), voiceStateMoved: vi.fn() }));
vi.mock('../src/gateway/dispatch', async (original) => ({ ...(await original<object>()), ...dispatch }));
const moves = vi.hoisted(() => ({ made: [] as unknown[] }));
vi.mock('../src/services/voice', async (original) => ({ ...(await original<object>()), sweepAfkMutedMembers: async () => moves.made }));

const { jobs, runJob, startJobs } = await import('../src/jobs');
const { db, schema } = await import('../src/db');
const { nextSnowflake } = await import('../src/snowflake');
const { addMember, cleanupAll, createChannel, createDmChannel, createGuild, createMessage, createUser } = await import('./seed');
const { closeDb, holdAlone, probeDb } = await import('./db-available');
const dbReady = await probeDb();

const named = (name: string) => jobs.find((job) => job.name === name)!;
const MINUTE = 60_000;

describe('the list of jobs', () => {
  it('names each once, and says when it runs', () => {
    expect(new Set(jobs.map((job) => job.name)).size).toBe(jobs.length);
    for (const job of jobs) expect(job.every ?? job.first, job.name).toBeGreaterThanOrEqual(10_000);
  });
});

describe('their time', () => {
  afterEach(() => {
    vi.useRealTimers();
    rust.does = [];
  });

  it('comes as the list says, one that fails included, until they are stopped', async () => {
    vi.useFakeTimers();
    const ran: string[] = [];
    const job = (name: string, more: object, run = async () => void ran.push(name)) => ({ name, run, ...more });
    rust.does = ['elsewhere'];
    const stop = startJobs([
      job('often', { every: 1000, first: 100 }),
      job('once', { first: 50 }),
      job('later', { every: 400 }),
      job('off', { every: 10, off: 'OFF=true' }),
      job('elsewhere', { every: 450 }),
      job('broken', { every: 300 }, async () => {
        ran.push('broken');
        throw new Error('no');
      }),
    ]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ran).toEqual(['once', 'often', 'broken', 'later', 'broken', 'later', 'broken', 'often']);
    // Nobody is there any more who does it.
    rust.does = [];
    ran.length = 0;
    await vi.advanceTimersByTimeAsync(400);
    expect(ran).toEqual(['later', 'broken', 'elsewhere']);
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(ran).toHaveLength(3);
  });

  it('is over before the first run if the server stops at once', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => {});
    startJobs([{ name: 'a', first: 1000, every: 1000, run }])();
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).not.toHaveBeenCalled();
  });
});

describe.runIf(dbReady)('what they do beside the services', () => {
  let owner: bigint;
  let guild: bigint;
  let channel: bigint;
  let done: () => Promise<void>;
  const past = new Date(Date.now() - 90 * MINUTE);

  beforeAll(async () => {
    done = await holdAlone('scheduled messages');
    owner = await createUser();
    guild = await createGuild(owner, P.VIEW_CHANNEL | P.SEND_MESSAGES | P.READ_MESSAGE_HISTORY);
    await addMember(guild, owner);
    channel = await createChannel(guild);
  });
  afterAll(async () => {
    await cleanupAll();
    await done();
    await closeDb();
  });

  it('closes a poll and tells where it is', async () => {
    const dm = await createDmChannel([owner, await createUser()]);
    const poll = async (at: bigint, expiresAt: Date) => {
      const id = nextSnowflake();
      const messageId = await createMessage(at, { authorId: owner });
      await db.insert(schema.polls).values({ id, messageId, question: 'Which?', expiresAt });
      return { pollId: id, messageId, channelId: at };
    };
    const [here, private_, open] = [await poll(channel, past), await poll(dm, past), await poll(channel, new Date(Date.now() + 60 * MINUTE))];
    expect(await runJob(named('polls'))).toBe(true);
    const told = (id: bigint) => dispatch.messagePollUpdate.mock.calls.map(([said]) => said).filter((said) => said.pollId === id);
    expect(told(here.pollId)).toEqual([{ ...here, guildId: guild, closedAt: expect.any(Date) }]);
    expect(told(private_.pollId)).toEqual([{ ...private_, guildId: null, closedAt: expect.any(Date) }]);
    expect(told(open.pollId)).toEqual([]);
  });

  it('puts a quiet thread into the archive and tells the apps', async () => {
    const thread = async (threadLastActivityAt: Date) => {
      const id = await createChannel(guild, { type: 'public_thread', parentId: channel });
      await db.update(schema.channels).set({ threadLastActivityAt, threadAutoArchiveMinutes: 60 }).where(eq(schema.channels.id, id));
      return id;
    };
    const [quiet, busy] = [await thread(past), await thread(new Date())];
    expect(await runJob(named('threads'))).toBe(true);
    const told = (id: bigint) => dispatch.channelUpdate.mock.calls.map(([said]) => said).filter((said) => said.channelId === id);
    expect(told(quiet)).toEqual([{ channelId: quiet, guildId: guild, channelDTO: expect.objectContaining({ id: quiet.toString() }) }]);
    expect(told(busy)).toEqual([]);
  });

  it('tells where somebody went who was away', async () => {
    moves.made = [{ userId: owner, fromChannelId: channel, voiceState: { userId: owner.toString() } }];
    expect(await runJob(named('afk'))).toBe(true);
    expect(dispatch.voiceStateMoved.mock.calls).toEqual([[channel, { userId: owner.toString() }]]);
    moves.made = [];
  });

  it('sends what was written for later, and one that fails holds up nobody', async () => {
    const stranger = await createUser();
    const later = async (authorId: bigint, content: string, scheduledFor = past) => {
      const id = nextSnowflake();
      await db.insert(schema.scheduledMessages).values({ id, authorId, channelId: channel, content, scheduledFor });
      return id;
    };
    const row = async (id: bigint) => (await db.select().from(schema.scheduledMessages).where(eq(schema.scheduledMessages.id, id)))[0];
    const [refused, sent, early] = [await later(stranger, 'not a member'), await later(owner, 'good morning'), await later(owner, 'not yet', new Date(Date.now() + 60 * MINUTE))];
    expect(await runJob(named('scheduled-messages'))).toBe(true);
    expect(await row(sent)).toBeUndefined();
    expect(await row(refused)).toMatchObject({ attempts: 1, lastError: expect.any(String) });
    expect(await row(early)).toMatchObject({ attempts: 0 });
    const there = await db.select().from(schema.messages).where(and(eq(schema.messages.channelId, channel), eq(schema.messages.authorId, owner)));
    expect(there.filter((m) => m.content === 'good morning')).toHaveLength(1);
    expect(there.filter((m) => m.content === 'not yet')).toHaveLength(0);
  });

  it('says so when one fails', async () => {
    expect(await runJob({ name: 'broken', run: async () => Promise.reject(new Error('no')) })).toBe(false);
  });
});
