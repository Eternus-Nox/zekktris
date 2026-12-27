/**
 * Bans service
 * ------------
 * A ban is a row in `bans` plus the absence of a `guild_members` row. The
 * banned user can no longer be a member; future joins (via invite) are
 * blocked at the join step.
 *
 * Banning is a transaction:
 *   1. end the membership, and those of the bots that belong to them
 *   2. insert bans row (with a unique-violation guard)
 *   3. write audit log
 */

import { and, asc, eq, gt } from 'drizzle-orm';
import { db, schema } from '../db';
import { errors } from '../errors';
import { writeAudit } from './audit';
import { endMembership, holdMembership } from './members';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function listBans(
  guildId: bigint,
  opts: { limit?: number; after?: bigint } = {},
) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 1000);
  const baseWhere = opts.after
    ? and(eq(schema.bans.guildId, guildId), gt(schema.bans.userId, opts.after))
    : eq(schema.bans.guildId, guildId);

  // We only return the banned user's profile inline. The moderator id is on
  // the ban row; clients can resolve them via /users/:id if they need
  // display info. Doing the moderator self-join here would require aliasing
  // the users table, which adds complexity for no current consumer.
  return db
    .select({ ban: schema.bans, user: schema.users })
    .from(schema.bans)
    .innerJoin(schema.users, eq(schema.users.id, schema.bans.userId))
    .where(baseWhere)
    .orderBy(asc(schema.bans.userId))
    .limit(limit);
}

export async function getBan(guildId: bigint, userId: bigint) {
  const r = await db
    .select()
    .from(schema.bans)
    .where(and(eq(schema.bans.guildId, guildId), eq(schema.bans.userId, userId)))
    .limit(1);
  return r[0] ?? null;
}

export interface BanInput {
  guildId: bigint;
  userId: bigint;
  actorId: bigint;
  reason?: string | null;
}

/** Returns who has to go, for `announceLeave`: they, member or not, and their
 *  bots that were in. */
export async function banMember(input: BanInput): Promise<bigint[]> {
  // The role-hierarchy and "actor isn't banning the owner" checks live in
  // services/permissions.ts (assertCanManageMember), called by the route.
  return db.transaction(async (tx) => {
    const { users } = schema;
    const [account] = await tx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).limit(1);
    if (!account) throw errors.notFound('User');
    await holdMembership(tx, input.guildId, input.userId);

    // They may be gone already, or were never here.
    await endMembership(tx, input.guildId, input.userId);

    // What their bots hear in here goes to them.
    const bots = await tx
      .select({ id: schema.users.id })
      .from(schema.guildMembers)
      .innerJoin(schema.users, eq(schema.users.id, schema.guildMembers.userId))
      .where(and(eq(schema.guildMembers.guildId, input.guildId), eq(schema.users.botOwnerId, input.userId)))
      .orderBy(asc(schema.users.id));
    for (const bot of bots) {
      await endMembership(tx, input.guildId, bot.id);
      await writeAudit({
        tx,
        guildId: input.guildId,
        actorId: input.actorId,
        action: 'member.kick',
        targetType: 'member',
        targetId: bot.id,
        reason: 'Its owner was banned',
      });
    }

    // Insert the ban. ON CONFLICT DO UPDATE so re-banning refreshes the
    // moderator/reason rather than 409'ing.
    await tx
      .insert(schema.bans)
      .values({
        guildId: input.guildId,
        userId: input.userId,
        moderatorId: input.actorId,
        reason: input.reason ?? null,
      })
      .onConflictDoUpdate({
        target: [schema.bans.guildId, schema.bans.userId],
        set: { moderatorId: input.actorId, reason: input.reason ?? null, createdAt: new Date() },
      });

    await writeAudit({
      tx,
      guildId: input.guildId,
      actorId: input.actorId,
      action: 'ban.add',
      targetType: 'member',
      targetId: input.userId,
      reason: input.reason ?? null,
    });
    return [input.userId, ...bots.map((bot) => bot.id)];
  });
}

export async function unbanMember(input: {
  guildId: bigint;
  userId: bigint;
  actorId: bigint;
}): Promise<void> {
  const result = await db
    .delete(schema.bans)
    .where(and(eq(schema.bans.guildId, input.guildId), eq(schema.bans.userId, input.userId)))
    .returning({ userId: schema.bans.userId });

  if (result.length === 0) throw errors.notFound('Ban');

  await writeAudit({
    guildId: input.guildId,
    actorId: input.actorId,
    action: 'ban.remove',
    targetType: 'member',
    targetId: input.userId,
  });
}

/** Before someone is let in. `tx` is the transaction that does it. */
export async function assertNotBanned(tx: Tx, guildId: bigint, userId: bigint): Promise<void> {
  await holdMembership(tx, guildId, userId);
  if (await isBanned(guildId, userId, tx)) throw errors.forbidden('You are banned from this guild');
}

export async function isBanned(guildId: bigint, userId: bigint, tx?: Tx): Promise<boolean> {
  const r = await (tx ?? db)
    .select({ userId: schema.bans.userId })
    .from(schema.bans)
    .where(and(eq(schema.bans.guildId, guildId), eq(schema.bans.userId, userId)))
    .limit(1);
  return r.length > 0;
}

