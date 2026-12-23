/**
 * A transaction holds a connection of the pool until it ends. If it asks for
 * another one, as many callers at once as the pool is large hold one each and
 * wait for one more: for good, and nobody else gets an answer either. Ten
 * people who opened the same invite at the same moment were enough.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';

// Read by src/env.ts when it is first imported. A small pool is soon full.
vi.hoisted(() => {
  process.env.DB_POOL_MAX = '3';
});
vi.mock('../src/services/email', async (original) => ({
  ...(await original<typeof import('../src/services/email')>()),
  isEmailConfigured: () => true,
}));

import { eq, inArray } from 'drizzle-orm';
import { Permissions as P } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { acceptInvite } from '../src/services/invites';
import { joinPublic } from '../src/services/discovery';
import { endPoll, vote } from '../src/services/polls';
import { acceptChildInitiatedLink, acceptLink } from '../src/services/supervision';
import { addMember, cleanupAll, createChannel, createGuild, createMessage, createUser } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping pool-exhaustion tests — no database reachable');
}

const AT_ONCE = 12;
const people = (opts?: Parameters<typeof createUser>[0]) =>
  Promise.all(Array.from({ length: AT_ONCE }, () => createUser(opts)));

/** Each of them does it at the same moment, and each gets an answer. */
async function allAtOnce(name: string, users: bigint[], act: (user: bigint) => Promise<unknown>) {
  const forever = new Promise((_, reject) => {
    setTimeout(() => reject(new Error(`${name}: they wait for each other`)), 10_000).unref();
  });
  await Promise.race([Promise.all(users.map(act)), forever]);
}

describe.runIf(dbReady)('more at once than the pool has connections', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  // One test: after the first that fails the pool is dead for all others.
  it('everyone gets an answer', async () => {
    const [owner, users] = [await createUser(), await people()];
    const guildId = await createGuild(owner, P.VIEW_CHANNEL | P.SEND_MESSAGES | P.MANAGE_MESSAGES);
    const channelId = await createChannel(guildId);
    const members = () => db.$count(schema.guildMembers, eq(schema.guildMembers.guildId, guildId));

    const code = `pool-${guildId}`;
    await db.insert(schema.invites).values({ code, guildId, channelId, inviterId: owner });
    await allAtOnce('an invite', users, (user) => acceptInvite(code, user));
    expect(await members()).toBe(AT_ONCE);

    const more = await people();
    await db.update(schema.guilds).set({ discoverable: true }).where(eq(schema.guilds.id, guildId));
    await allAtOnce('a public server', more, (userId) => joinPublic({ guildId, userId }));
    expect(await members()).toBe(2 * AT_ONCE);

    const messageId = await createMessage(channelId, { authorId: owner, content: 'poll' });
    const [pollId, optionId] = [nextSnowflake(), nextSnowflake()];
    await db.insert(schema.polls).values({ id: pollId, messageId, question: 'when?', multipleChoice: false });
    await db.insert(schema.pollOptions).values({ id: optionId, pollId, text: 'now', position: 0 });
    await allAtOnce('a vote', users, (userId) => vote({ channelId, pollId, optionId, userId }));
    expect(await db.$count(schema.pollVotes, eq(schema.pollVotes.pollId, pollId))).toBe(AT_ONCE);
    await allAtOnce('the end of a poll', users, (userId) => endPoll({ channelId, pollId, userId }));

    await db.update(schema.users).set({ emailProvenAt: new Date() }).where(inArray(schema.users.id, users));
    for (const initiatedBy of ['parent', 'child'] as const) {
      const children = await people({ dateOfBirth: '2014-01-01' });
      const links = users.map((parentId, i) => ({ parentId, childId: children[i]!, initiatedBy }));
      await db.insert(schema.parentChildLinks).values(links);
      await allAtOnce(`a link the ${initiatedBy} asked for`, users, (parent) => {
        const child = children[users.indexOf(parent)]!;
        return initiatedBy === 'parent' ? acceptLink(child, parent) : acceptChildInitiatedLink(parent, child);
      });
    }
  });
});
