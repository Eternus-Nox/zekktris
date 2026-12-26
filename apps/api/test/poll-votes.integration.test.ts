import { describe, it, expect, afterAll } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { Permissions as P } from '@zekktris/shared/permissions';
import { signAccessToken } from '../src/auth/tokens';
import { createSession } from '../src/auth/sessions';
import { db, schema } from '../src/db';
import { eventBus } from '../src/gateway/bus';
import { errorHandler } from '../src/middleware';
import { messagesRouter } from '../src/routes/messages';
import { nextSnowflake } from '../src/snowflake';
import { addMember, addRelationship, cleanupAll, createChannel, createDmChannel, createGuild, createMessage, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = new Hono();
app.onError(errorHandler);
app.route('/channels', messagesRouter);

/** What the server answers, and how many hear of a change. */
async function ask(who: bigint, method: 'POST' | 'PUT' | 'DELETE', path: string) {
  const { session } = await createSession({ userId: who, userAgent: 'test', ipAddress: null });
  const authorization = `Bearer ${await signAccessToken({ userId: who, sessionId: session.id })}`;
  let updates = 0;
  const stop = eventBus().subscribe((event) => void (event.t === 'MESSAGE_UPDATE' && updates++));
  const res = await app.request(path, { method, headers: { authorization } });
  stop();
  const error = (await res.json().catch(() => null)) as { error: { message: string } } | null;
  return { status: res.status, message: error?.error.message, updates };
}

/** A poll in a server, and a member with a DM of their own. */
async function poll() {
  const [owner, member, stranger] = [await createUser(), await createUser(), await createUser()];
  const guild = await createGuild(owner, P.VIEW_CHANNEL | P.SEND_MESSAGES);
  for (const who of [owner, member]) await addMember(guild, who);
  const channel = await createChannel(guild);
  const [id, option] = [nextSnowflake(), nextSnowflake()];
  await db.insert(schema.polls).values({ id, messageId: await createMessage(channel, { authorId: owner }), question: 'Which?' });
  await db.insert(schema.pollOptions).values({ id: option, pollId: id, text: 'this', position: 0 });
  return {
    guild,
    channel,
    owner,
    member,
    stranger,
    dm: await createDmChannel([member, stranger]),
    votes: () => db.$count(schema.pollVotes, eq(schema.pollVotes.pollId, id)),
    vote: (who: bigint, method: 'POST' | 'DELETE' = 'POST', at = channel) => ask(who, method, `/channels/${at}/polls/${id}/options/${option}/vote`),
    end: (who: bigint, at = channel) => ask(who, 'POST', `/channels/${at}/polls/${id}/end`),
  };
}

afterAll(async () => {
  await cleanupAll();
  await closeDb();
});

describe.skipIf(!dbReady)('a vote', () => {
  it('is cast where the poll is, so whoever may not take part there cannot go round by a DM', async () => {
    const { guild, member, dm, vote, votes } = await poll();
    const { guildMembers: m } = schema;
    await db
      .update(m)
      .set({ communicationDisabledUntil: new Date(Date.now() + 60_000) })
      .where(and(eq(m.guildId, guild), eq(m.userId, member)));
    expect((await vote(member)).status).toBe(403);
    expect(await vote(member, 'POST', dm)).toEqual({ status: 404, message: 'Poll option not found', updates: 0 });
    expect(await votes()).toBe(0);
  });

  it('is taken back by who sees the poll, and told only if there was one', async () => {
    const { member, stranger, dm, vote, votes } = await poll();
    expect(await vote(member)).toMatchObject({ status: 204, updates: 1 });
    expect(await vote(stranger, 'DELETE')).toEqual({ status: 404, message: 'Channel not found', updates: 0 });
    expect(await vote(stranger, 'DELETE', dm)).toEqual({ status: 404, message: 'Poll not found', updates: 0 });
    expect(await vote(member, 'DELETE', dm)).toMatchObject({ status: 404, updates: 0 });
    expect(await votes()).toBe(1);
    expect(await vote(member, 'DELETE')).toMatchObject({ status: 204, updates: 1 });
    expect(await votes()).toBe(0);
    expect(await vote(member, 'DELETE')).toMatchObject({ status: 204, updates: 0 });
  });

  it('can be cast and taken back so many times in ten seconds, each by themself', async () => {
    const { owner, member, vote } = await poll();
    const answers = [];
    for (let n = 0; n < 32; n++) answers.push((await vote(member, n % 2 ? 'DELETE' : 'POST')).status);
    expect(answers).toEqual([...Array<number>(30).fill(204), 429, 429]);
    expect((await vote(owner)).status).toBe(204);
  });

  it('or a reaction reaches nobody across a block', async () => {
    const [one, other] = [await createUser(), await createUser()];
    const dm = await createDmChannel([one, other]);
    const messageId = await createMessage(dm, { authorId: other });
    const [id, option] = [nextSnowflake(), nextSnowflake()];
    await db.insert(schema.polls).values({ id, messageId, question: 'Which?' });
    await db.insert(schema.pollOptions).values({ id: option, pollId: id, text: 'this', position: 0 });
    const vote = () => ask(one, 'POST', `/channels/${dm}/polls/${id}/options/${option}/vote`);
    const react = () => ask(one, 'PUT', `/channels/${dm}/messages/${messageId}/reactions/${encodeURIComponent('👍')}/@me`);
    expect(await vote()).toMatchObject({ status: 204, updates: 1 });
    await addRelationship(other, one, 'blocked');
    for (const refused of [await vote(), await react()]) {
      expect(refused).toEqual({ status: 404, message: 'Channel not found', updates: 0 });
    }
    expect(await db.$count(schema.reactions, eq(schema.reactions.messageId, messageId))).toBe(0);
  });
});

describe.skipIf(!dbReady)('the end of a poll', () => {
  it('comes from whoever asked, or a moderator, as long as they see the channel', async () => {
    const { guild, owner, member, channel, dm, end } = await poll();
    expect(await end(member)).toMatchObject({ status: 403, updates: 0 });
    // By another channel's path the poll isn't there.
    expect(await end(owner, dm)).toMatchObject({ status: 404, updates: 0 });
    expect(await end(owner)).toMatchObject({ status: 204, updates: 1 });
    // Again and again is fine, but there is nothing to tell.
    expect(await end(owner)).toMatchObject({ status: 204, updates: 0 });

    const id = nextSnowflake();
    await db.insert(schema.polls).values({ id, messageId: await createMessage(channel, { authorId: member }), question: 'Mine?' });
    await db.delete(schema.guildMembers).where(and(eq(schema.guildMembers.guildId, guild), eq(schema.guildMembers.userId, member)));
    expect(await ask(member, 'POST', `/channels/${channel}/polls/${id}/end`)).toEqual({ status: 404, message: 'Channel not found', updates: 0 });
    const [still] = await db.select().from(schema.polls).where(eq(schema.polls.id, id));
    expect(still!.closedAt).toBeNull();
  });
});
