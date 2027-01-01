/**
 * Relationships service
 * ---------------------
 * Friend requests, friendships, and blocks. Modelled as two-sided rows in
 * the `relationships` table:
 *
 *   - Friend request from A → B:
 *       (A, B, 'outgoing_request')
 *       (B, A, 'incoming_request')
 *   - On accept, both rows flip to 'friend'.
 *   - On reject/remove, both rows are deleted.
 *   - Block A → B:
 *       (A, B, 'blocked')
 *     plus we delete any inverse rows so a blocked user can't see prior
 *     friend status. The (B, A) row is NOT mirrored — only the blocker
 *     "remembers" the block in the row store. The blocked user just
 *     finds their actions silently failing.
 *
 * Every change is one transaction, and changes between the same two people
 * wait for each other (`between`).
 */

import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { db, schema } from '../db';
import { errors, AppError } from '../errors';
import { RateLimiter } from '../lib/rateLimit';
import { mustStillBeThere } from './tombstones';

type RelType = 'outgoing_request' | 'incoming_request' | 'friend' | 'blocked';
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const rel = schema.relationships;
const row = (userId: bigint, targetId: bigint) => and(eq(rel.userId, userId), eq(rel.targetId, targetId));

/**
 * Change what is between two people. For each two of them one change at a time:
 * two who ask each other at once become friends, and nothing overtakes a block.
 * `change` gets the two rows as they are now, and must write the person's own
 * before the other's: the deletion of an account relies on that order
 * (purge.ts dropTies).
 */
async function between<T>(
  userId: bigint,
  targetId: bigint,
  change: (tx: Tx, mine: RelType | undefined, theirs: RelType | undefined) => Promise<T>,
): Promise<T> {
  const pair = userId < targetId ? `${userId}:${targetId}` : `${targetId}:${userId}`;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`friends:${pair}`}, 0))`);
    const rows = await tx.select().from(rel).where(or(row(userId, targetId), row(targetId, userId)));
    const of = (id: bigint) => rows.find((r) => r.userId === id)?.type;
    return change(tx, of(userId), of(targetId));
  });
}

/** What was between the two, and what is now. */
async function ask(
  tx: Tx,
  userId: bigint,
  targetId: bigint,
  mine: RelType | undefined,
  theirs: RelType | undefined,
): Promise<readonly [RelType | undefined, RelType]> {
  if (mine === 'blocked') {
    throw errors.forbidden('Unblock this user before sending a friend request');
  }
  if (theirs === 'blocked') {
    // Don't leak the block to the requester — pretend the user just
    // doesn't accept requests right now.
    throw errors.forbidden('This user is not accepting friend requests');
  }
  if (mine === 'incoming_request') {
    await befriend(tx, userId, targetId, mine, theirs);
    return [mine, 'friend'];
  }
  if (mine) return [mine, mine];
  const write = (from: bigint, to: bigint, type: RelType) =>
    tx
      .insert(rel)
      .values({ userId: from, targetId: to, type })
      // Left over from something that was undone on one side only.
      .onConflictDoUpdate({ target: [rel.userId, rel.targetId], set: { type } });
  await write(userId, targetId, 'outgoing_request');
  await write(targetId, userId, 'incoming_request');
  await mustStillBeThere(tx, userId, targetId);
  return [undefined, 'outgoing_request'];
}

/** Both of them have to have said so: one asked, the other was asked. */
async function befriend(
  tx: Tx,
  userId: bigint,
  targetId: bigint,
  mine: RelType | undefined,
  theirs: RelType | undefined,
): Promise<void> {
  if (mine !== 'incoming_request' || theirs !== 'outgoing_request') throw errors.notFound('Friend request');
  await tx.update(rel).set({ type: 'friend' }).where(row(userId, targetId));
  await tx.update(rel).set({ type: 'friend' }).where(row(targetId, userId));
}

/** Either may have reached a social_circle tier. */
function syncBadges(...userIds: bigint[]): void {
  void import('./achievements')
    .then((m) => userIds.forEach(m.syncAndNotifyAchievementsThrottled))
    .catch(() => {});
}

/**
 * Accepted-friend user ids for `userId`. The graph is symmetric (accept
 * flips BOTH rows to 'friend'), so the subject's own rows are sufficient.
 * Used by the gateway to fan a presence change out to friends who share no
 * guild and no DM channel — otherwise their status dot never updates live.
 * `type = 'friend'` inherently excludes blocked pairs (blockUser deletes the
 * friendship rows), so no blocked-pair leak.
 */
export async function listAcceptedFriendIds(userId: bigint): Promise<bigint[]> {
  const rows = await db
    .select({ targetId: schema.relationships.targetId })
    .from(schema.relationships)
    .where(and(eq(schema.relationships.userId, userId), eq(schema.relationships.type, 'friend')));
  return rows.map((r) => r.targetId);
}

/** A push to whoever got a friend request. Never fails: nothing depends on it. */
async function notifyFriendRequest(senderId: bigint, targetId: bigint): Promise<void> {
  try {
    const [sender] = await db
      .select({ displayName: schema.users.displayName, username: schema.users.username })
      .from(schema.users)
      .where(eq(schema.users.id, senderId))
      .limit(1);
    const { sendToUser } = await import('./push');
    await sendToUser(targetId, {
      title: sender?.displayName ?? sender?.username ?? 'Someone',
      body: 'Sent you a friend request',
      url: '/friends',
      // Tag keyed by sender id so a re-request after a cancel replaces the
      // previous notification instead of stacking two rings for the same person.
      tag: `friend-request-${senderId.toString()}`,
      icon: '/icon-192.png',
    });
  } catch {
    // Push is non-critical.
  }
}

// Per person rather than per address, which many may share. Far more than
// anybody needs, and few enough that nobody floods strangers with requests.
const friendRequestsByUser = new RateLimiter(30, 10 * 60_000, 'friend-request');

/** Before someone sends one, or their guardian lets them. */
export async function limitFriendRequests(userId: bigint): Promise<void> {
  const r = await friendRequestsByUser.consume(userId.toString());
  if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));
}

/** A guardian says yes, and their child is kept from it by a block of its own
 *  side. That wins. */
export const blockedForThem = (): AppError =>
  errors.conflict('This is blocked for them. Lift the block first.', { reason: 'blocked' });

/** A guardian's yes to a friend. */
interface Approval {
  /** Lifts the child's block with it, if there is one. */
  unblock: boolean;
  /** Belongs to it: all of it or nothing. */
  answer: (tx: Tx) => Promise<void>;
}

/**
 * Send a friend request from `userId` to `targetId`, and a push with it if it
 * is a new one: asking again is not. If they asked first, this accepts. What
 * is between the two afterwards.
 */
export async function sendFriendRequest(userId: bigint, targetId: bigint, approval?: Approval): Promise<RelType> {
  if (userId === targetId) {
    throw errors.badRequest('Cannot friend yourself');
  }

  // Someone banned or deleted could never answer: the request would stay in
  // the sender's list for good. The answer doesn't say which it was.
  const [target] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(
      and(
        eq(schema.users.id, targetId),
        isNull(schema.users.bannedAt),
        isNull(schema.users.deletedAt),
      ),
    )
    .limit(1);
  if (!target) throw errors.notFound('User');

  const [before, now] = await between(userId, targetId, async (tx, mine, theirs) => {
    if (approval && mine === 'blocked') {
      if (!approval.unblock) throw blockedForThem();
      await tx.delete(rel).where(row(userId, targetId));
      mine = undefined;
    }
    const change = await ask(tx, userId, targetId, mine, theirs);
    await approval?.answer(tx);
    return change;
  });
  if (!before) void notifyFriendRequest(userId, targetId);
  if (before === 'incoming_request') syncBadges(userId, targetId);
  return now;
}

/**
 * Accept an incoming friend request. The acting user must hold the
 * `incoming_request` row; flips both sides to 'friend'.
 */
export async function acceptFriendRequest(userId: bigint, targetId: bigint): Promise<void> {
  const [existing] = await db.select().from(rel).where(row(userId, targetId)).limit(1);
  if (existing?.type !== 'incoming_request') {
    throw errors.notFound('Friend request');
  }
  // Parental controls. The SEND path (routes/users.ts) enforced
  // canAddFriends, but ACCEPT did not — so a supervised child barred from
  // adding friends could still befriend anyone who requested them first,
  // which made the restriction meaningless (the child only had to ask the
  // other party to send the request). Enforced here in the service so every
  // caller is covered, not just the one route.
  const supervision = await import('./supervision');
  const restr = await supervision.getEffectiveRestrictions(userId);
  if (restr && !restr.canAddFriends) {
    throw new AppError('FORBIDDEN', 'Adding friends is restricted by your parent', {
      supervisionRestricted: 'friend',
      targetUserId: String(targetId),
    });
  }
  // Taken back or blocked in the meantime: not found, then.
  await between(userId, targetId, (tx, mine, theirs) => befriend(tx, userId, targetId, mine, theirs));
  syncBadges(userId, targetId);
}

/**
 * Remove a friendship, decline an incoming request, or cancel an
 * outgoing one. Single endpoint because the action from the user's POV
 * is identical: "I don't want this relationship". Both row sides are
 * deleted. No-op if no relationship exists.
 *
 * Does NOT touch 'blocked' rows — those are removed by `unblock`. This
 * separation prevents accidentally unblocking someone via the friend
 * UI.
 */
export async function removeFriendOrRequest(userId: bigint, targetId: bigint): Promise<void> {
  await between(userId, targetId, async (tx) => {
    await tx.delete(rel).where(and(row(userId, targetId), ne(rel.type, 'blocked')));
    await tx.delete(rel).where(and(row(targetId, userId), ne(rel.type, 'blocked')));
  });
}

/**
 * Block a user: whatever else was between the two is over, except a block of
 * theirs, which is their own choice. Someone blocked already stays so, since
 * when they were.
 */
export async function blockUser(userId: bigint, targetId: bigint): Promise<void> {
  if (userId === targetId) {
    throw errors.badRequest('Cannot block yourself');
  }
  const targetRow = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.id, targetId))
    .limit(1);
  if (!targetRow[0]) throw errors.notFound('User');

  await between(userId, targetId, async (tx) => {
    await tx
      .insert(rel)
      .values({ userId, targetId, type: 'blocked' })
      .onConflictDoUpdate({
        target: [rel.userId, rel.targetId],
        set: { type: 'blocked', createdAt: sql`now()` },
        setWhere: ne(rel.type, 'blocked'),
      });
    await tx.delete(rel).where(and(row(targetId, userId), ne(rel.type, 'blocked')));
  });

  // A block answers every poke either of them sent the other: the pending
  // state already hides them while the block stands, but resolving clears
  // them from both people's screens now and keeps them from coming back if
  // the block is lifted within the pending window. Best-effort — the block
  // itself has committed.
  try {
    const { resolvePendingBetween } = await import('./pokes');
    await resolvePendingBetween(userId, targetId);
  } catch {
    // Decorative state; never fail a block over it.
  }
}

/**
 * Unblock a user. Removes only the (userId, targetId, 'blocked') row.
 * Does not auto-friend; the user has to send a fresh request if they
 * want to reconnect.
 */
export async function unblockUser(userId: bigint, targetId: bigint): Promise<void> {
  await db.delete(rel).where(and(row(userId, targetId), eq(rel.type, 'blocked')));
}

/**
 * List every relationship the user has, with the joined target user
 * profile so the client can render names + avatars without a second
 * call. Returned shape distinguishes the four types so the UI can
 * group them ("Friends", "Pending", "Blocked").
 *
 * `'incoming_request'` rows surface separately from `'outgoing_request'`
 * because the actions available are different (accept/reject vs cancel).
 */
export async function listRelationships(userId: bigint) {
  const rows = await db
    .select({
      type: schema.relationships.type,
      createdAt: schema.relationships.createdAt,
      target: {
        id: schema.users.id,
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatarUrl: schema.users.avatarUrl,
        status: schema.users.status,
        customStatus: schema.users.customStatus,
        /**
         * "Last online". Selected here (free — the users row is already
         * joined) but NOT unconditionally serialized: the route emits it
         * only for `type = 'friend'` rows, so a pending request or a
         * blocked user never learns when the other party was last around.
         * The column itself is frozen while its owner is invisible (see
         * services/presence.ts), so it can't be diffed to unmask them.
         */
        lastSeenAt: schema.users.lastSeenAt,
      },
    })
    .from(schema.relationships)
    .innerJoin(schema.users, eq(schema.users.id, schema.relationships.targetId))
    .where(
      and(
        eq(schema.relationships.userId, userId),
        // Filter soft-deleted target users. Without this, a friend
        // who deletes their account stays in your friends list
        // with stale data and a dead-user click target. Banned
        // users are deliberately KEPT — they're still real users,
        // and a block against a banned account should keep
        // showing so the blocker has continuity if the ban is
        // lifted.
        isNull(schema.users.deletedAt),
      ),
    )
    .orderBy(desc(schema.relationships.createdAt), schema.relationships.targetId);
  return rows;
}

/**
 * Check whether the actor has blocked the target, OR vice versa. Both
 * directions matter for visibility — if either side blocks, neither
 * sees the other's actions. Returns the FIRST blocked row found
 * (caller usually only needs the boolean).
 */
export async function isBlockedEitherWay(
  actorId: bigint,
  otherId: bigint,
): Promise<boolean> {
  const r = await db
    .select({ userId: schema.relationships.userId })
    .from(schema.relationships)
    .where(
      and(
        eq(schema.relationships.type, 'blocked'),
        or(
          and(
            eq(schema.relationships.userId, actorId),
            eq(schema.relationships.targetId, otherId),
          ),
          and(
            eq(schema.relationships.userId, otherId),
            eq(schema.relationships.targetId, actorId),
          ),
        ),
      ),
    )
    .limit(1);
  return r.length > 0;
}

/**
 * Are `a` and `b` mutual friends? Both sides keep a 'friend' row in sync
 * (accept/decline updates both), so reading one side is authoritative.
 * Used by the supervision DM-policy gate (friends-only minors).
 */
export async function areFriends(a: bigint, b: bigint): Promise<boolean> {
  if (a === b) return false;
  const row = await db
    .select({ type: schema.relationships.type })
    .from(schema.relationships)
    .where(
      and(
        eq(schema.relationships.userId, a),
        eq(schema.relationships.targetId, b),
        eq(schema.relationships.type, 'friend'),
      ),
    )
    .limit(1);
  return row.length > 0;
}

/**
 * Privacy policy check for DM creation + 1:1 voice ringing.
 *
 * Returns true iff `senderId` is allowed to initiate a DM with or ring
 * `recipientId` under the recipient's current privacy settings.
 *
 * Policy:
 *   1. Blocks (either direction) always deny.
 *   2. Mutual friend (both rows = 'friend') always allows.
 *   3. If recipient has `allowDmsFromServerMembers = true`, sharing
 *      at least one guild with the sender allows.
 *   4. Otherwise deny.
 *
 * The recipient's existing DM history is NOT a license — the policy
 * gates new outbound contact, but a DM that's already open continues
 * to function (the channel row is shared and the policy doesn't get
 * re-evaluated on each message). Flipping the toggle to friends-only
 * locks down NEW conversations without retroactively breaking ongoing
 * ones.
 *
 * Self-to-self always returns true so the existing self-DM check in
 * getOrCreateDM (which rejects with a clearer error) is unchanged.
 */
export async function canReachByDmOrCall(
  senderId: bigint,
  recipientId: bigint,
): Promise<boolean> {
  if (senderId === recipientId) return true;

  if (await isBlockedEitherWay(senderId, recipientId)) return false;

  // Mutual friend? Both rows must be of type 'friend' (so one-sided
  // outgoing_request doesn't count). Reading the row from the
  // sender's side is enough — accept/decline keeps both rows in sync.
  const friendRow = await db
    .select({ type: schema.relationships.type })
    .from(schema.relationships)
    .where(
      and(
        eq(schema.relationships.userId, senderId),
        eq(schema.relationships.targetId, recipientId),
        eq(schema.relationships.type, 'friend'),
      ),
    )
    .limit(1);
  if (friendRow.length > 0) return true;

  // Recipient's privacy toggle. If they've opened up to server
  // members, check whether sender + recipient share at least one
  // guild via guild_members.
  const recipient = await db
    .select({
      allowDmsFromServerMembers: schema.users.allowDmsFromServerMembers,
    })
    .from(schema.users)
    .where(eq(schema.users.id, recipientId))
    .limit(1);
  const recipientRow = recipient[0];
  if (!recipientRow || !recipientRow.allowDmsFromServerMembers) {
    return false;
  }

  // Find a guild that both users are members of. We only need to know
  // whether such a guild exists — limit 1 + projection on guildId.
  const shared = await db
    .select({ guildId: schema.guildMembers.guildId })
    .from(schema.guildMembers)
    .where(
      and(
        eq(schema.guildMembers.userId, senderId),
        inArray(
          schema.guildMembers.guildId,
          db
            .select({ guildId: schema.guildMembers.guildId })
            .from(schema.guildMembers)
            .where(eq(schema.guildMembers.userId, recipientId)),
        ),
      ),
    )
    .limit(1);

  return shared.length > 0;
}

