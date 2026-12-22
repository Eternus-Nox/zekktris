import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { createBot } from '../src/services/bots';
import { createUser, createGuild, createChannel, cleanupAll } from './seed';
import { probeDb, closeDb, holdAlone } from './db-available';
import {
  claimDue,
  completeScheduled,
  createScheduled,
  failScheduled,
  MAX_PENDING_PER_AUTHOR,
} from '../src/services/scheduledMessages';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping scheduled-claim tests — no database reachable');
}

let ownerId: bigint;
let channelId: bigint;

async function seedDueRow(authorId = ownerId, minutesAgo = 60): Promise<bigint> {
  const id = nextSnowflake();
  await db.insert(schema.scheduledMessages).values({
    id,
    authorId,
    channelId,
    content: 'hi',
    scheduledFor: new Date(Date.now() - minutesAgo * 60_000), // due
  });
  return id;
}

async function rowById(id: bigint) {
  const [r] = await db
    .select()
    .from(schema.scheduledMessages)
    .where(eq(schema.scheduledMessages.id, id));
  return r;
}

describe.runIf(dbReady)('scheduled-message claim (no double-send)', () => {
  let done: () => Promise<void>;
  beforeAll(async () => {
    done = await holdAlone('scheduled messages');
    ownerId = await createUser();
    const g = await createGuild(ownerId, 0n);
    channelId = await createChannel(g);
  }, 60_000);
  beforeEach(async () => {
    await db.delete(schema.scheduledMessages); // isolate each test
  });
  afterAll(async () => {
    await db.delete(schema.scheduledMessages);
    await done();
    await cleanupAll();
    await closeDb();
  });

  it('two concurrent claims never grab the same row — exactly one wins', async () => {
    const id = await seedDueRow();
    const [a, b] = await Promise.all([claimDue(), claimDue()]);
    const aHas = a.some((r) => r.id === id);
    const bHas = b.some((r) => r.id === id);
    expect(aHas !== bHas).toBe(true); // XOR: claimed by exactly one
  });

  it('a subsequent tick skips an already-claimed (not-yet-completed) row', async () => {
    const id = await seedDueRow();
    const first = await claimDue();
    expect(first.some((r) => r.id === id)).toBe(true);
    // The row still exists (not completed yet) but is claimed → next poll skips it.
    const second = await claimDue();
    expect(second.some((r) => r.id === id)).toBe(false);
  });

  it('failure releases the claim + bumps attempts → reclaimable until MAX', async () => {
    const id = await seedDueRow();
    await claimDue();
    await failScheduled(id, 'boom');
    const row = await rowById(id);
    expect(row?.attempts).toBe(1);
    expect(row?.claimedAt).toBeNull();
    expect(row?.lastError).toBe('boom');
    // Released → a later poll re-claims it (attempts 1 < 3).
    const again = await claimDue();
    expect(again.some((r) => r.id === id)).toBe(true);
  });

  it('a row at MAX attempts is no longer claimed (frozen for the user to inspect)', async () => {
    const id = await seedDueRow();
    await db
      .update(schema.scheduledMessages)
      .set({ attempts: 3, claimedAt: null })
      .where(eq(schema.scheduledMessages.id, id));
    const claimed = await claimDue();
    expect(claimed.some((r) => r.id === id)).toBe(false);
    expect(await rowById(id)).toBeDefined(); // still present, just frozen
  });

  it('completion deletes the row so it is never sent again', async () => {
    const id = await seedDueRow();
    await claimDue();
    await completeScheduled(id);
    expect(await rowById(id)).toBeUndefined();
    const after = await claimDue();
    expect(after.some((r) => r.id === id)).toBe(false);
  });

  // Oldest first, and a row that failed or was put back keeps its place: one
  // person's pile of them used to fill every poll.
  it("takes at most ten of one person's rows a poll, so nobody waits behind a pile of someone else's", async () => {
    const other = await createUser();
    const pile: bigint[] = [];
    for (let i = 0; i < 60; i++) pile.push(await seedDueRow(ownerId, 120 - i));
    const waiting = await seedDueRow(other, 1);
    const first = (await claimDue()).map((r) => r.id);
    expect(first).toContain(waiting);
    // Their oldest ten.
    expect(first.filter((id) => id !== waiting).sort()).toEqual(pile.slice(0, 10).sort());
    // The rest follow while those are in hand, and none is taken twice.
    const second = (await claimDue()).map((r) => r.id);
    expect(second.sort()).toEqual(pile.slice(10, 20).sort());
  });

  it('counts a person and their bots as one, and gives everyone a turn before anyone’s second', async () => {
    // Four bots and their owner used to fill a whole poll between them.
    const family = [ownerId];
    for (let i = 0; i < 4; i++) {
      const { bot } = await createBot({ ownerId, username: `pile_${i}_${ownerId}`, displayName: 'Bot' });
      family.push(bot.id);
    }
    for (const id of family) for (let i = 0; i < 12; i++) await seedDueRow(id, 200 - i);
    // And so did enough accounts with older rows.
    const crowd: bigint[] = [];
    for (let i = 0; i < 6; i++) crowd.push(await createUser());
    for (const id of crowd) for (let i = 0; i < 12; i++) await seedDueRow(id, 150 - i);
    const waiting = await seedDueRow(await createUser(), 1);
    const taken = await claimDue();
    expect(taken.map((r) => r.id)).toContain(waiting);
    // Fifty places: one for each of the eight, then six more for each but the last.
    expect(taken).toHaveLength(50);
    expect(taken.filter((r) => family.includes(r.authorId))).toHaveLength(7);
  });

  // Several parts of one text, say. The database hands updated rows back in
  // whatever order it came by them.
  it('hands them over in the order they are due, and as written when that is the same', async () => {
    const minute = new Date(Date.now() - 60_000);
    const people = await Promise.all(Array.from({ length: 40 }, () => createUser()));
    const rows = people.flatMap((authorId) =>
      Array.from({ length: 4 }, (_, i) => ({
        id: nextSnowflake(),
        authorId,
        channelId,
        content: `part ${i}`,
        scheduledFor: i === 3 ? new Date(minute.getTime() - 1000) : minute,
      })),
    );
    await db.insert(schema.scheduledMessages).values(rows);
    for (;;) {
      const claimed = await claimDue();
      if (claimed.length === 0) break;
      const inOrder = [...claimed].sort(
        (a, b) => a.scheduledFor.getTime() - b.scheduledFor.getTime() || Number(a.id - b.id),
      );
      expect(claimed.map((r) => r.id)).toEqual(inOrder.map((r) => r.id));
    }
  });

  it('several polls at once still take each row once', async () => {
    // Enough of them that some meet: ranking takes a moment, and another poll
    // may take a row in that moment.
    const authors: bigint[] = [];
    for (let i = 0; i < 20; i++) authors.push(await createUser());
    const rows = Array.from({ length: 1500 }, (_, i) => ({
      id: nextSnowflake(),
      authorId: authors[i % authors.length]!,
      channelId,
      content: 'hi',
      scheduledFor: new Date(Date.now() - (60 + i) * 1000),
    }));
    await db.insert(schema.scheduledMessages).values(rows);
    const taken: bigint[] = [];
    await Promise.all(
      Array.from({ length: 12 }, async () => {
        for (;;) {
          const batch = await claimDue();
          taken.push(...batch.map((r) => r.id));
          if (batch.length === 0 && taken.length >= rows.length) return;
        }
      }),
    );
    expect(new Set(taken).size).toBe(taken.length);
    expect(taken.sort()).toEqual(rows.map((r) => r.id).sort());
  });

  it(`lets a person have ${MAX_PENDING_PER_AUTHOR} waiting, however many arrive at once; sent and given-up ones don't count`, async () => {
    const author = await createUser();
    const schedule = () =>
      createScheduled({
        authorId: author,
        channelId,
        content: 'later',
        scheduledFor: new Date(Date.now() + 60 * 60_000),
      }).then(
        () => 'saved',
        (err: Error) => err.message,
      );
    for (let i = 0; i < MAX_PENDING_PER_AUTHOR - 3; i++) expect(await schedule()).toBe('saved');
    // Every connection open before, or opening them spreads the burst out.
    await Promise.all(Array.from({ length: 20 }, () => db.execute(sql`SELECT pg_sleep(0.02)`)));
    const burst = await Promise.all(Array.from({ length: 60 }, schedule));
    expect(burst.filter((r) => r === 'saved')).toHaveLength(3);
    expect(burst.find((r) => r !== 'saved')).toContain(`up to ${MAX_PENDING_PER_AUTHOR} scheduled messages`);
    const [one] = await db
      .select({ id: schema.scheduledMessages.id })
      .from(schema.scheduledMessages)
      .where(eq(schema.scheduledMessages.authorId, author))
      .limit(1);
    for (let i = 0; i < 3; i++) await failScheduled(one!.id, 'no');
    expect(await schedule()).toBe('saved');
  });
});
