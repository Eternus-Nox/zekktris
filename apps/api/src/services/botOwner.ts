/**
 * The person behind a bot.
 *
 * Banning a bad actor has to cut off their bots too, or the ban leaves them a
 * fully functional way in: the bot keeps reading messages and using its roles.
 * So a bot works only while its owner exists, is a person, and is neither
 * banned nor deleted, and while the same goes for the bot itself: staff can
 * ban it alone (Admin lists bots with everyone else). An EXPIRED timed ban no
 * longer counts, matching isCurrentlyBanned. The API asks this when a bot signs in with its token, and
 * everything that acts for a bot without one asks it too: event callbacks,
 * commands, scheduled messages, webhooks the bot made.
 *
 * Nor may a bot's owner be a bot. POST /users/@me/bots used to take a bot's
 * token, so a bot could make bots, and those theirs: they outlived the ban or
 * password reset of the person behind them, and each had allowances of its own
 * wherever a person's bots share one.
 */
import { and, eq, isNull, lte, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db, schema } from '../db';

/** `users` a second time, for `.innerJoin(botOwner, botInOrder())` in a query
    over the bot's own row. */
export const botOwner = alias(schema.users, 'bot_owner');

const active = (who: typeof botOwner | typeof schema.users) =>
  and(isNull(who.deletedAt), or(isNull(who.bannedAt), lte(who.bannedUntil, new Date())));

export const botInOrder = () =>
  and(
    active(schema.users),
    eq(botOwner.id, schema.users.botOwnerId),
    eq(botOwner.isBot, false),
    active(botOwner),
  );

/** Whether an account may act as far as that goes. Always, unless it is a
    bot. */
export async function ownerMayAct(user: { id: bigint; isBot: boolean }): Promise<boolean> {
  if (!user.isBot) return true;
  const rows = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .innerJoin(botOwner, botInOrder())
    .where(eq(schema.users.id, user.id));
  return rows.length > 0;
}
