import { afterAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { Permissions as P } from '@zekktris/shared/permissions';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { db, schema } from '../src/db';
import { errorHandler } from '../src/middleware';
import { usersRouter } from '../src/routes/users';
import { backfillPendingDeliveries, markMessageDelivered } from '../src/services/dms';
import { seedGuildReadOnJoin, unreadBadgeCounts } from '../src/services/readStates';
import { saveMessage } from '../src/services/savedMessages';
import { addMember, addOverride, cleanupAll, createChannel, createDmChannel, createGuild, createMessage, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping kept-and-read tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/users', usersRouter);

async function signedIn(userId: bigint) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const headers = { authorization: `Bearer ${await signAccessToken({ userId, sessionId: session.id })}` };
  return async (path: string) => {
    const answer = await app.request(`/users/@me${path}`, { headers });
    return { status: answer.status, body: (await answer.json()) as Record<string, any> };
  };
}

async function serverWith(...members: bigint[]) {
  const guild = await createGuild(members[0]!, P.VIEW_CHANNEL | P.READ_MESSAGE_HISTORY | P.SEND_MESSAGES);
  for (const member of members) await addMember(guild, member);
  return { guild, channel: await createChannel(guild) };
}

describe.runIf(dbReady)('what someone keeps and has read', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('pages through messages that were saved in the same millisecond', async () => {
    const me = await createUser();
    const { channel } = await serverWith(me);
    const messages = [];
    // By time they lie in another order than by id.
    for (const micro of ['700', '100', '900', '300']) {
      const messageId = await createMessage(channel, { authorId: me, content: micro });
      await db.insert(schema.savedMessages).values({ userId: me, messageId });
      await db
        .update(schema.savedMessages)
        .set({ savedAt: sql`${`2026-12-01T10:00:00.123${micro}Z`}::timestamptz` as never })
        .where(and(eq(schema.savedMessages.userId, me), eq(schema.savedMessages.messageId, messageId)));
      messages.unshift(String(messageId));
    }
    const get = await signedIn(me);
    const seen = [];
    for (let cursor = ''; ; ) {
      const { body } = await get(`/saved?limit=1${cursor}`);
      seen.push(...body.items.map((item: { message: { id: string } }) => item.message.id));
      if (!body.nextCursor || seen.length > messages.length) break;
      cursor = `&cursor=${encodeURIComponent(body.nextCursor)}`;
    }
    expect(seen).toEqual(messages);
  });

  it('takes no cursor that it has not given out', async () => {
    const get = await signedIn(await createUser());
    for (const good of ['2026-12-01T10:00:00.123Z', '2026-12-01T10:00:00.123Z_5']) expect((await get(`/saved?cursor=${good}`)).status, good).toBe(200);
    for (const bad of ['', 'x', '2026-12-01', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00.123Z_', '2026-12-01T10:00:00.123Z_x', '2026-12-01T10:00:00.123Z_5_6', '-000001-12-01T10:00:00.123Z', '0000-12-01T10:00:00.123Z']) {
      expect((await get(`/saved?cursor=${bad}`)).status, bad).toBe(400);
    }
  });

  it('shows nothing of a channel that was deleted', async () => {
    const me = await createUser();
    const { channel } = await serverWith(me);
    const messageId = await createMessage(channel, { authorId: me, content: 'kept' });
    await db.insert(schema.savedMessages).values({ userId: me, messageId });
    const get = await signedIn(me);
    expect((await get('/saved')).body.items).toHaveLength(1);
    await db.update(schema.channels).set({ deletedAt: new Date() }).where(eq(schema.channels.id, channel));
    expect((await get('/saved')).body.items).toHaveLength(0);
  });

  it('keeps and shows nothing of a channel whose history they may not read', async () => {
    const [owner, me] = [await createUser(), await createUser()];
    const { guild, channel } = await serverWith(owner, me);
    const [first, last] = [await createMessage(channel, { content: 'first' }), await createMessage(channel, { content: 'last' })];
    await saveMessage(me, first);
    const get = await signedIn(me);
    expect((await get('/saved')).body.items).toHaveLength(1);
    await addOverride(channel, 'role', guild, 0n, P.READ_MESSAGE_HISTORY);
    expect((await get('/saved')).body.items).toHaveLength(0);
    await expect(saveMessage(me, last)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('says nothing to whoever joins of the channels they do not see', async () => {
    const [owner, me] = [await createUser(), await createUser()];
    const { guild, channel } = await serverWith(owner);
    const hidden = await createChannel(guild);
    await addOverride(hidden, 'role', guild, 0n, P.VIEW_CHANNEL);
    for (const id of [channel, hidden]) await db.update(schema.channels).set({ lastMessageId: await createMessage(id) }).where(eq(schema.channels.id, id));
    await addMember(guild, me);
    await seedGuildReadOnJoin(db, guild, me);
    const get = await signedIn(me);
    const told = async () => (await get('/read-states')).body.readStates.map((state: { channelId: string }) => state.channelId);
    expect(await told()).toEqual([String(channel)]);
    // Shown to them later, it has no old messages to catch up on.
    await addOverride(hidden, 'member', me, P.VIEW_CHANNEL, 0n);
    expect(await told()).toEqual([String(channel), String(hidden)]);
  });

  it('counts no mentions for the app icon in a server that one has left, or that is gone', async () => {
    const [owner, me] = [await createUser(), await createUser()];
    const here = await serverWith(owner, me);
    const left = await serverWith(owner, me);
    const dm = await createDmChannel([owner, me]);
    for (const [channelId, mentionCount] of [[here.channel, 1], [left.channel, 10], [dm, 100]] as const) {
      await db.insert(schema.readStates).values({ userId: me, channelId, mentionCount });
    }
    const badge = async () => (await unreadBadgeCounts([me, owner])).get(String(me));
    expect(await badge()).toBe(111);
    await db.delete(schema.guildMembers).where(and(eq(schema.guildMembers.guildId, left.guild), eq(schema.guildMembers.userId, me)));
    expect(await badge()).toBe(101);
    // Closed for everyone, and not emptied yet.
    await db.update(schema.channels).set({ deletedAt: new Date() }).where(eq(schema.channels.guildId, here.guild));
    expect(await badge()).toBe(100);
  });

  it('takes nothing in the name of someone who is mentioned for a mention', async () => {
    const [me, other] = [await createUser(), await createUser()];
    await db.update(schema.users).set({ displayName: '<#1> <@&2> $& <@3>' }).where(eq(schema.users.id, other));
    const { channel } = await serverWith(me, other);
    const messageId = await createMessage(channel, { authorId: other, content: `<@${other}> <@!${other}> <@&5> <#6> <@7>` });
    await db.insert(schema.messageUserMentions).values({ messageId, userId: me });
    const { body } = await (await signedIn(me))('/mentions');
    const name = '@<#1> <@&2> $& <@3>';
    expect(body.mentions[0].content).toBe(`${name} ${name} @role #channel @user`);
  });

  it('says "delivered" once, also if two devices sign in at the same moment', async () => {
    const [me, other] = [await createUser(), await createUser()];
    const dm = await createDmChannel([me, other]);
    const written = new Set<string>();
    for (let n = 0; n < 5; n++) written.add(String(await createMessage(dm, { authorId: other })));
    const told = await db.transaction(async (tx) => {
      // While these are held both can look, and neither can write.
      await tx.select().from(schema.messages).where(eq(schema.messages.channelId, dm)).for('update');
      const both = Promise.all([backfillPendingDeliveries(me), backfillPendingDeliveries(me)]);
      const waiting = sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      // Asked elsewhere: within one transaction this never changes.
      while (((await db.execute(waiting)) as unknown as Array<{ n: number }>)[0]!.n < 2) await new Promise((done) => setTimeout(done, 10));
      return { both };
    });
    const stamped = (await told.both).flatMap((device) => device.stamped.map(({ messageId }) => String(messageId)));
    expect(stamped).toHaveLength(written.size);
    expect(new Set(stamped)).toEqual(written);
  });

  it('says "delivered" of nobody who is Invisible: that would tell that they are there', async () => {
    const [me, other] = [await createUser(), await createUser()];
    const messageId = await createMessage(await createDmChannel([me, other]), { authorId: other });
    const choose = (chosenStatus: 'invisible' | 'online') => db.update(schema.users).set({ chosenStatus }).where(eq(schema.users.id, me));
    await choose('invisible');
    expect((await markMessageDelivered(messageId, me)).stamped).toBe(false);
    expect((await backfillPendingDeliveries(me)).stamped).toEqual([]);
    await choose('online');
    expect((await backfillPendingDeliveries(me)).stamped).toMatchObject([{ messageId }]);
  });
});
