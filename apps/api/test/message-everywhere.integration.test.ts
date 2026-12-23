import { describe, it, expect, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { Permissions as P } from '@zekktris/shared/permissions';
import { signAccessToken } from '../src/auth/tokens';
import { createSession } from '../src/auth/sessions';
import { db, schema } from '../src/db';
import type { MessageDTO } from '../src/lib/dto';
import { errorHandler } from '../src/middleware';
import { messagesRouter } from '../src/routes/messages';
import { nextSnowflake } from '../src/snowflake';
import { addMember, cleanupAll, createChannel, createDmChannel, createGuild, createMessage, createRole, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = new Hono();
app.onError(errorHandler);
app.route('/channels', messagesRouter);

async function get(who: bigint, path: string) {
  const { session } = await createSession({ userId: who, userAgent: 'test', ipAddress: null });
  const authorization = `Bearer ${await signAccessToken({ userId: who, sessionId: session.id })}`;
  const res = await app.request(`/channels/${path}`, { headers: { authorization } });
  expect(res.status, path).toBe(200);
  return (await res.json()) as { message: MessageDTO; messages: MessageDTO[] };
}

/** One message, from every address that has it. When it disappears is only
 *  told by two of them. */
async function everywhere(who: bigint, channel: bigint, message: bigint) {
  const of = async (path: string) => (await get(who, path)).messages.find((m) => m.id === String(message))!;
  const all = [
    await of(`${channel}/messages`),
    (await get(who, `${channel}/messages/${message}`)).message,
    await of(`${channel}/pins`),
    await of(`${channel}/messages/search?q=findable`),
  ];
  return all.map(({ expiresAt: _, ...rest }) => rest);
}

describe.skipIf(!dbReady)('a message is the same wherever it is asked for', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('with all that hangs on it', async () => {
    const [nick, mona] = [await createUser(), await createUser()];
    const guild = await createGuild(mona, P.VIEW_CHANNEL | P.READ_MESSAGE_HISTORY);
    for (const who of [nick, mona]) await addMember(guild, who);
    const channel = await createChannel(guild);
    const message = await createMessage(channel, { authorId: mona, content: 'findable' });
    const sticker = nextSnowflake();
    await db.insert(schema.stickers).values({ id: sticker, guildId: guild, name: 'wave', url: '/cdn/s.webp', uploadedBy: mona });
    await db.update(schema.messages).set({ pinned: true, stickerId: sticker }).where(eq(schema.messages.id, message));
    const roles = [await createRole(guild, 0n), await createRole(guild, 0n)];
    // The other way round, so that an order has to come from somewhere.
    await db.insert(schema.messageUserMentions).values([mona, nick].map((userId) => ({ messageId: message, userId })));
    await db.insert(schema.messageRoleMentions).values(roles.toReversed().map((roleId) => ({ messageId: message, roleId })));
    const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
    await db.insert(schema.reactions).values([
      { messageId: message, userId: mona, emoji: '🌷', createdAt: at(2) },
      { messageId: message, userId: nick, emoji: '👍', createdAt: at(1) },
      { messageId: message, userId: nick, emoji: '🌷', createdAt: at(3) },
    ]);
    const poll = nextSnowflake();
    await db.insert(schema.polls).values({ id: poll, messageId: message, question: 'Which?', multipleChoice: true });
    const options = [nextSnowflake(), nextSnowflake()];
    await db.insert(schema.pollOptions).values(options.map((id, position) => ({ id, pollId: poll, text: `${position}`, position })));
    await db.insert(schema.pollVotes).values(options.toReversed().map((optionId) => ({ pollId: poll, optionId, userId: nick })));

    const [first, ...others] = await everywhere(nick, channel, message);
    expect(first).toMatchObject({
      author: { id: String(mona) },
      sticker: { name: 'wave' },
      mentionedUserIds: [String(nick), String(mona)],
      mentionedRoleIds: roles.map(String),
      reactions: [{ emoji: '👍', count: 1, me: true }, { emoji: '🌷', count: 2, me: true }],
      poll: { totalVoters: 1, myVotes: options.map(String) },
    });
    for (const other of others) expect(other).toEqual(first);
  });

  it('and nowhere says when somebody read it who keeps that to themselves', async () => {
    const [nick, mona] = [await createUser(), await createUser()];
    const dm = await createDmChannel([nick, mona]);
    const mine = await createMessage(dm, { authorId: nick, content: 'findable', viewedAt: new Date() });
    const hers = await createMessage(dm, { authorId: mona, content: 'findable', viewedAt: new Date() });
    await db.update(schema.messages).set({ pinned: true, deliveredAt: new Date() }).where(eq(schema.messages.channelId, dm));
    const stamps = async (message: bigint) =>
      (await everywhere(nick, dm, message)).map((m) => m.deliveredAt !== null && m.viewedAt !== null);

    expect(await stamps(mine)).toEqual([true, true, true, true]);
    await db.update(schema.users).set({ dmReadReceiptsEnabled: false }).where(eq(schema.users.id, mona));
    expect(await stamps(mine)).toEqual([false, false, false, false]);
    // What nick has read is nick's to tell.
    expect(await stamps(hers)).toEqual([true, true, true, true]);
  });
});
