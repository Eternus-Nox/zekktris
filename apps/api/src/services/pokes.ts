/**
 * Pending pokes
 * -------------
 * A poke is a notification, not a message. It used to leave a visible trace
 * only while the recipient's app happened to be connected (the live POKE
 * event), and even that trace was cleared by merely opening the DM. So a poke
 * that landed while the phone was in a pocket for more than a minute left
 * nothing in the app at all.
 *
 * The durable state: a poke stays PENDING for its recipient until they answer
 * it — poke back, send a live message in that DM, or dismiss it (or block the
 * poker). The recipient's pending poke on a DM is the NEWEST of their
 * unresolved pokes there that is:
 *
 *   - less than POKE_PENDING_HOURS old (compared in SQL against now(), never
 *     with a JS Date eq() — the µs/ms timestamptz trap),
 *   - in a DM both of them are still in (a closed DM drops out; a poke from
 *     someone who has left can't be poked back anyway),
 *   - between two people neither of whom has blocked the other,
 *   - between two people supervision still lets message each other (POST
 *     /poke refuses a poke back across that gate, so a poke there could
 *     never be answered).
 *
 * `count` is how many unresolved pokes it stands for (at most 6, the history
 * buffer) and `seen` whether all of them have been looked at (GET
 * /channels/:id/pokes flips `seen`). It reaches clients on the DM list
 * (`pendingPoke`) and, as it changes, in POKE_STATE to the recipient's own
 * connections. A new poke arrives as POKE; clients mark it pending from that.
 *
 * Everything here is decorative from the API's point of view: callers wrap it
 * so a failure (a server whose migration 0138 hasn't run, a DB blip) degrades
 * to "no pending pokes", never a failed send or DM list.
 */

import { and, desc, eq, exists, notExists, or, sql } from 'drizzle-orm';
import { POKE_VARIANTS, type Database } from '@zekktris/db';
import { db, schema } from '../db';
import * as dispatch from '../gateway/dispatch';
import { dmBlockedBySupervision } from './supervision';

/** Accepts either the pooled db or a transaction handle. */
type DbHandle = Omit<Database, '$client'>;

/** How long an unanswered poke stays pending. Long enough to cover a weekend
 *  away from the app; short enough that a stale nudge doesn't linger. */
export const POKE_PENDING_HOURS = 72;

export interface PendingPoke {
  /** The newest pending poke's id (snowflake). */
  id: bigint;
  channelId: bigint;
  pokeType: string;
  emoji: string;
  initiatorId: bigint;
  createdAt: Date;
  /** Unresolved pokes in this DM (1..6). */
  count: number;
  /** Every one of them has been looked at. */
  seen: boolean;
}

/** The DM list's `pendingPoke` (camelCase, like the rest of the REST DTOs). */
export interface PendingPokeDTO {
  id: string;
  pokeType: string;
  emoji: string;
  initiatorId: string;
  createdAt: string;
  count: number;
  seen: boolean;
}

export function toPendingPokeDTO(p: PendingPoke): PendingPokeDTO {
  return {
    id: p.id.toString(),
    pokeType: p.pokeType,
    emoji: p.emoji,
    initiatorId: p.initiatorId.toString(),
    createdAt: p.createdAt.toISOString(),
    count: p.count,
    seen: p.seen,
  };
}

/** POKE_STATE's `pending` (snake_case, like POKE). */
export function toPendingPokeWire(p: PendingPoke): dispatch.PokeStatePendingWire {
  return {
    id: p.id.toString(),
    poke_type: p.pokeType,
    emoji: p.emoji,
    initiator_id: p.initiatorId.toString(),
    created_at: p.createdAt.toISOString(),
    count: p.count,
    seen: p.seen,
  };
}

function emojiFor(pokeType: string): string {
  return (POKE_VARIANTS as Record<string, { emoji: string } | undefined>)[pokeType]?.emoji ?? '👉';
}

/**
 * The user's pending pokes — each DM's newest unresolved one — keyed by
 * channel id string. With `channelId`, just that DM's. One query: DISTINCT ON
 * picks each DM's newest row, and the window aggregates count / seen over the
 * same filtered rows. Served by idx_pokes_pending (recipient, channel, id)
 * WHERE resolved = false.
 */
export async function loadPending(
  userId: bigint,
  channelId?: bigint,
): Promise<Map<string, PendingPoke>> {
  const p = schema.pokes;
  const conds = [
    eq(p.recipientId, userId),
    eq(p.resolved, false),
    // In SQL, against the DB clock. The window is a constant, so it is inlined
    // rather than bound (a bound number can arrive typed as float8, which
    // `interval` arithmetic won't take).
    sql`${p.createdAt} > now() - interval '${sql.raw(String(POKE_PENDING_HOURS))} hours'`,
    // Both still in the DM. Closing a DM removes your dm_recipients row.
    exists(
      db
        .select({ one: sql`1` })
        .from(schema.dmRecipients)
        .where(and(eq(schema.dmRecipients.channelId, p.channelId), eq(schema.dmRecipients.userId, userId))),
    ),
    exists(
      db
        .select({ one: sql`1` })
        .from(schema.dmRecipients)
        .where(
          and(eq(schema.dmRecipients.channelId, p.channelId), eq(schema.dmRecipients.userId, p.initiatorId)),
        ),
    ),
    // Neither side blocks the other (the poke route refuses new pokes across
    // a block; this hides the ones from before it).
    notExists(
      db
        .select({ one: sql`1` })
        .from(schema.relationships)
        .where(
          and(
            eq(schema.relationships.type, 'blocked'),
            or(
              and(eq(schema.relationships.userId, userId), eq(schema.relationships.targetId, p.initiatorId)),
              and(eq(schema.relationships.userId, p.initiatorId), eq(schema.relationships.targetId, userId)),
            ),
          ),
        ),
    ),
  ];
  if (channelId !== undefined) conds.push(eq(p.channelId, channelId));

  const rows = await db
    .selectDistinctOn([p.channelId], {
      id: p.id,
      channelId: p.channelId,
      pokeType: p.pokeType,
      initiatorId: p.initiatorId,
      createdAt: p.createdAt,
      count: sql<number>`count(*) over (partition by ${p.channelId})`.mapWith(Number),
      seen: sql<boolean>`bool_and(${p.seen}) over (partition by ${p.channelId})`.mapWith(
        (v: unknown) => v === true || v === 't',
      ),
    })
    .from(p)
    .where(and(...conds))
    // Order by the snowflake id (monotonic), never created_at.
    .orderBy(p.channelId, desc(p.id));

  // Supervision can come to keep a pair apart after the poke was sent: a
  // friends-only minor and the poker stop being friends, a guardian tightens
  // dm_policy or a guardian link ends. POST /poke then refuses the poke back
  // (403 supervisionRestricted 'dm'), so a poke left pending there would sit
  // on the DM list and in POKE_STATE with a "Poke back" that can only fail —
  // hidden like a block's instead. Not resolved: if the pair may talk again
  // within the window, it is theirs to answer. Checked here, on just the rows
  // the SQL kept (usually none to a few), once per poker: the policy is age,
  // guardian links and their defaults, not something a join can express.
  const pokers = [...new Set(rows.map((r) => r.initiatorId.toString()))];
  const apart = new Set<string>();
  await Promise.all(
    pokers.map(async (id) => {
      if (await dmBlockedBySupervision(userId, BigInt(id))) apart.add(id);
    }),
  );

  const out = new Map<string, PendingPoke>();
  for (const r of rows) {
    if (apart.has(r.initiatorId.toString())) continue;
    out.set(r.channelId.toString(), {
      id: r.id,
      channelId: r.channelId,
      pokeType: r.pokeType,
      emoji: emojiFor(r.pokeType),
      initiatorId: r.initiatorId,
      createdAt: r.createdAt,
      count: r.count,
      seen: r.seen,
    });
  }
  return out;
}

/** Every DM's pending poke for the DM list. */
export function pendingForUser(userId: bigint): Promise<Map<string, PendingPoke>> {
  return loadPending(userId);
}

/** One DM's pending poke, or null. */
export async function pendingForChannel(userId: bigint, channelId: bigint): Promise<PendingPoke | null> {
  return (await loadPending(userId, channelId)).get(channelId.toString()) ?? null;
}

/**
 * Tell the user's own devices what is pending on this DM NOW (POKE_STATE).
 * Reads the state rather than assuming it, so a poke that arrived a moment
 * after an answer isn't wiped from their screens by that answer's frame.
 */
export async function publishPokeState(userId: bigint, channelId: bigint): Promise<void> {
  const pending = await pendingForChannel(userId, channelId);
  dispatch.pokeState({
    userId,
    channelId,
    pending: pending ? toPendingPokeWire(pending) : null,
  });
}

/**
 * Resolve (answer) every unresolved poke `userId` received in this DM, on
 * `handle` (the poke route runs it inside its own transaction). Resolving
 * also marks them seen. Returns whether anything changed — the caller then
 * publishes POKE_STATE once its transaction has committed.
 */
export async function resolvePendingIn(
  handle: DbHandle,
  channelId: bigint,
  userId: bigint,
): Promise<boolean> {
  const rows = await handle
    .update(schema.pokes)
    .set({ resolved: true, seen: true })
    .where(
      and(
        eq(schema.pokes.channelId, channelId),
        eq(schema.pokes.recipientId, userId),
        eq(schema.pokes.resolved, false),
      ),
    )
    .returning({ id: schema.pokes.id });
  return rows.length > 0;
}

/**
 * `userId` answered (or dismissed) the pokes waiting for them in this DM.
 * The common case — a message in a DM nobody poked — is one probe of the
 * partial index that matches nothing, and publishes nothing.
 */
export async function resolvePending(channelId: bigint, userId: bigint): Promise<boolean> {
  const changed = await resolvePendingIn(db, channelId, userId);
  if (changed) await publishPokeState(userId, channelId);
  return changed;
}

/**
 * A block between `a` and `b` answers every poke either sent the other: the
 * pending state already hides them while the block stands, but resolving
 * them clears them from both people's screens now (POKE_STATE) and keeps them
 * from coming back if the block is lifted within the pending window.
 */
export async function resolvePendingBetween(a: bigint, b: bigint): Promise<void> {
  const rows = await db
    .update(schema.pokes)
    .set({ resolved: true, seen: true })
    .where(
      and(
        eq(schema.pokes.resolved, false),
        or(
          and(eq(schema.pokes.recipientId, a), eq(schema.pokes.initiatorId, b)),
          and(eq(schema.pokes.recipientId, b), eq(schema.pokes.initiatorId, a)),
        ),
      ),
    )
    .returning({ channelId: schema.pokes.channelId, recipientId: schema.pokes.recipientId });
  rows.sort((x, y) => Number(x.recipientId - y.recipientId || x.channelId - y.channelId));
  const seen = new Set<string>();
  for (const r of rows) {
    const key = `${r.recipientId}:${r.channelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    await publishPokeState(r.recipientId, r.channelId);
  }
}
