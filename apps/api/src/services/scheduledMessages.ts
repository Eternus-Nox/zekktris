/**
 * Scheduled messages service
 * --------------------------
 * Two surfaces:
 *
 *   1. User-facing CRUD: schedule a future send, list my pending,
 *      cancel one.
 *
 *   2. Worker interface: claim-due, fire, complete-on-success,
 *      fail-on-error. These run from the leader-gated scheduled-message
 *      sweep in `apps/api/src/index.ts` and reify scheduled rows as real
 *      messages.
 *
 * Permission model: we check "can the user post to this channel?"
 * AT SCHEDULE TIME, and fireScheduled re-runs every live-send gate
 * (instance ban / deleted account, permissions, mute, timeout, onboarding,
 * supervision, spam, banned words / automod, DM blocks) AT FIRE TIME — only
 * slowmode is skipped. If a gate fails (banned, kicked from guild, channel
 * deleted, blocked by recipient, timed out), the worker fails gracefully and
 * bumps the attempt counter. After 3 failures the row freezes and shows up
 * in the user's list with an error tag, letting them investigate.
 *
 * Fires count toward the author's instance spam throttle like live sends
 * (otherwise scheduling would bypass it). So a burst of rows due in the
 * same minute past `spamMaxMessages` is refused in part; those rows retry
 * on later ticks (one passes per minute during the cooldown) and only
 * freeze if the burst is large enough to exhaust their 3 attempts.
 *
 * A refusal because the server was too busy to check the text (automod's 429)
 * isn't a failure of the message: the row waits for the next poll and keeps
 * its attempts (see recordFireFailure).
 */

import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { db, schema } from '../db';
import { nextSnowflake } from '../snowflake';
import { AppError, errors } from '../errors';

// Max retries before the worker stops trying a row. Matches the
// partial index predicate (attempts < 3) in migration 0046.
const MAX_ATTEMPTS = 3;
// How many polls a row may be put back for because the server was too busy to
// check it; after that, each such poll counts as a failed attempt. Polls run
// once a minute.
const MAX_BUSY_POLLS = 15;
// How many scheduled messages one account can have waiting, and how many of a
// person's (their bots' included) one poll takes. Rows are taken oldest first,
// and one put back keeps its place: without these, one account with a few
// hundred due rows that kept failing held up everyone else's for hours.
export const MAX_PENDING_PER_AUTHOR = 100;
const POLL_SHARE_PER_PERSON = 10;
// How many due rows the worker processes per poll. Big enough to
// catch up after a brief outage, small enough that one poll can't
// monopolize the DB on a long backlog.
const POLL_BATCH = 50;
// Earliest scheduling delta. Anything sooner than this gets
// rejected at create time — "schedule for 1 minute from now" is
// pointless and creates a race with the poll cycle (the worker
// might fire before the row is fully committed). 60s gives the
// poll predictable behavior.
const MIN_DELAY_SECONDS = 60;
// Latest scheduling delta. One year out is more than any sensible
// user case; rejects accidental year-typos that would otherwise
// queue messages forever.
const MAX_DELAY_SECONDS = 365 * 24 * 60 * 60;

export interface CreateScheduledInput {
  authorId: bigint;
  channelId: bigint;
  content: string;
  attachments?: unknown[];
  replyToMessageId?: bigint | null;
  scheduledFor: Date;
}

export async function createScheduled(
  input: CreateScheduledInput,
): Promise<schema.ScheduledMessage> {
  const now = Date.now();
  const target = input.scheduledFor.getTime();
  if (!Number.isFinite(target)) {
    throw errors.badRequest('Invalid scheduledFor');
  }
  const delta = (target - now) / 1000;
  if (delta < MIN_DELAY_SECONDS) {
    throw errors.badRequest(
      `Scheduled time must be at least ${MIN_DELAY_SECONDS} seconds in the future`,
    );
  }
  if (delta > MAX_DELAY_SECONDS) {
    throw errors.badRequest(
      'Scheduled time must be within one year',
    );
  }
  const id = nextSnowflake();
  const [row] = await db.transaction(async (tx) => {
    // One at a time per author, so several at once can't all count 99.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'scheduled-messages:' + input.authorId.toString()}, 0))`,
    );
    const [pending] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.scheduledMessages)
      .where(
        and(
          eq(schema.scheduledMessages.authorId, input.authorId),
          lt(schema.scheduledMessages.attempts, MAX_ATTEMPTS),
        ),
      );
    if ((pending?.count ?? 0) >= MAX_PENDING_PER_AUTHOR) {
      throw errors.badRequest(
        `You can have up to ${MAX_PENDING_PER_AUTHOR} scheduled messages waiting. Cancel one to add another.`,
      );
    }
    return tx
      .insert(schema.scheduledMessages)
      .values({
        id,
        authorId: input.authorId,
        channelId: input.channelId,
        content: input.content,
        attachmentsJson: input.attachments ?? [],
        replyToMessageId: input.replyToMessageId ?? null,
        scheduledFor: input.scheduledFor,
      })
      .returning();
  });
  if (!row) throw errors.internal('Failed to schedule message');
  return row;
}

/**
 * List the caller's pending scheduled messages, soonest-first.
 * Includes failed-but-not-deleted rows so the user can see and
 * either retry (by deleting + rescheduling) or just delete them.
 */
export async function listForUser(
  authorId: bigint,
  opts?: { limit?: number },
): Promise<schema.ScheduledMessage[]> {
  const limit = Math.min(opts?.limit ?? 50, 200);
  return db
    .select()
    .from(schema.scheduledMessages)
    .where(eq(schema.scheduledMessages.authorId, authorId))
    .orderBy(asc(schema.scheduledMessages.scheduledFor), asc(schema.scheduledMessages.id))
    .limit(limit);
}

/**
 * Cancel a scheduled message. Idempotent — cancelling a row that's
 * already gone (worker beat us to it, or another tab cancelled
 * first) returns false without erroring.
 */
export async function cancelScheduled(
  scheduledId: bigint,
  authorId: bigint,
): Promise<boolean> {
  const result = await db
    .delete(schema.scheduledMessages)
    .where(
      and(
        eq(schema.scheduledMessages.id, scheduledId),
        eq(schema.scheduledMessages.authorId, authorId),
      ),
    )
    .returning({ id: schema.scheduledMessages.id });
  return result.length > 0;
}

// ── Worker interface ────────────────────────────────────────────────────

// A claim older than this is treated as abandoned (the worker that took it
// died mid-send) and may be reclaimed. Comfortably longer than a normal send.
const STALE_CLAIM_MS = 5 * 60 * 1000;

/**
 * Atomically CLAIM up to POLL_BATCH due rows for sending and return them.
 *
 * Exactly-once under concurrency: the candidate ids are locked with
 * `FOR UPDATE SKIP LOCKED` (so two concurrent ticks / replicas never grab the
 * same row), and each claimed row is stamped with `claimed_at` — so a
 * *subsequent* tick skips it too (the row isn't deleted until the send
 * succeeds, which can be after the next poll). A claim older than
 * STALE_CLAIM_MS is reclaimable, so a worker that crashed mid-send doesn't
 * strand the row. The caller must finish each returned row with
 * completeScheduled (success → delete) or recordFireFailure (error → bump the
 * attempts, or not, and release the claim).
 *
 * At most POLL_SHARE_PER_PERSON rows of one person, their oldest, their bots'
 * counting as theirs; and everyone's first before anyone's second, so no
 * number of accounts fills a poll while someone else waits. Postgres doesn't
 * lock rows in a query that ranks them, so the ranking is a subquery, and the
 * select that locks checks again that each row is due.
 *
 * Returned in the order they are due, and those due at the same time in the
 * order they were written: parts of one text, say.
 */
export async function claimDue(): Promise<schema.ScheduledMessage[]> {
  const now = new Date();
  const staleCutoff = new Date(now.getTime() - STALE_CLAIM_MS);
  const isDue = and(
    lte(schema.scheduledMessages.scheduledFor, now),
    lt(schema.scheduledMessages.attempts, MAX_ATTEMPTS),
    or(
      isNull(schema.scheduledMessages.claimedAt),
      lt(schema.scheduledMessages.claimedAt, staleCutoff),
    ),
  );
  const ranked = db
    .select({
      id: schema.scheduledMessages.id,
      due: schema.scheduledMessages.scheduledFor,
      nth: sql<number>`row_number() OVER (PARTITION BY coalesce(${schema.users.botOwnerId}, ${schema.users.id}) ORDER BY ${schema.scheduledMessages.scheduledFor}, ${schema.scheduledMessages.id})`.as(
        'nth',
      ),
    })
    .from(schema.scheduledMessages)
    .innerJoin(schema.users, eq(schema.users.id, schema.scheduledMessages.authorId))
    .where(isDue)
    .as('ranked');
  const shares = db
    .select({ id: ranked.id })
    .from(ranked)
    .where(lte(ranked.nth, POLL_SHARE_PER_PERSON))
    .orderBy(asc(ranked.nth), asc(ranked.due))
    .limit(POLL_BATCH);
  const candidates = db
    .select({ id: schema.scheduledMessages.id })
    .from(schema.scheduledMessages)
    .where(and(inArray(schema.scheduledMessages.id, shares), isDue))
    .orderBy(asc(schema.scheduledMessages.scheduledFor))
    .limit(POLL_BATCH)
    .for('update', { skipLocked: true });

  const claimed = await db
    .update(schema.scheduledMessages)
    .set({ claimedAt: now })
    .where(inArray(schema.scheduledMessages.id, candidates))
    .returning();
  return claimed.sort(
    (a, b) => a.scheduledFor.getTime() - b.scheduledFor.getTime() || (a.id < b.id ? -1 : 1),
  );
}

/** Whether its author hasn't taken it back since it was claimed. */
export async function stillWaits(scheduledId: bigint): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.scheduledMessages.id })
    .from(schema.scheduledMessages)
    .where(eq(schema.scheduledMessages.id, scheduledId));
  return row !== undefined;
}

/**
 * Worker calls this when a row was successfully turned into a
 * real message. Deletes the schedule entry.
 */
export async function completeScheduled(scheduledId: bigint): Promise<void> {
  busyPolls.delete(scheduledId);
  await db
    .delete(schema.scheduledMessages)
    .where(eq(schema.scheduledMessages.id, scheduledId));
}

/**
 * Worker calls this when a send attempt failed. Bumps the attempts counter,
 * records the error, and RELEASES the claim (claimed_at → null) so the next
 * poll can retry — until attempts reaches MAX_ATTEMPTS, after which claimDue's
 * `attempts < MAX_ATTEMPTS` predicate excludes the row from future polls.
 */
export async function failScheduled(
  scheduledId: bigint,
  error: string,
): Promise<void> {
  const [row] = await db
    .update(schema.scheduledMessages)
    .set({
      attempts: sql`${schema.scheduledMessages.attempts} + 1`,
      lastError: error.slice(0, 500),
      claimedAt: null,
    })
    .where(eq(schema.scheduledMessages.id, scheduledId))
    .returning({ attempts: schema.scheduledMessages.attempts });
  // Given up on, or cancelled meanwhile: no poll takes it again.
  if (!row || row.attempts >= MAX_ATTEMPTS) busyPolls.delete(scheduledId);
}

// Polls each row still being tried was put back for, by row id. In memory:
// after a restart the count starts over, which only means more tries.
const busyPolls = new Map<bigint, number>();

/**
 * Worker calls this when fireScheduled threw. Any error counts as a failed
 * attempt (failScheduled) but one: RATE_LIMITED, which from the fire-time
 * gates means automod had no time left to check the text (its author's or the
 * server's allowance was used up, services/automodBudget.ts). That says
 * nothing about the message, and three such polls would freeze one its author
 * did nothing wrong with. So its claim is only released and the next poll
 * tries again, MAX_BUSY_POLLS times at most over the row's life.
 */
export async function recordFireFailure(
  scheduledId: bigint,
  err: unknown,
): Promise<'failed' | 'postponed'> {
  const polls = (busyPolls.get(scheduledId) ?? 0) + 1;
  if (err instanceof AppError && err.code === 'RATE_LIMITED' && polls <= MAX_BUSY_POLLS) {
    busyPolls.set(scheduledId, polls);
    await db
      .update(schema.scheduledMessages)
      .set({ claimedAt: null })
      .where(eq(schema.scheduledMessages.id, scheduledId));
    return 'postponed';
  }
  await failScheduled(scheduledId, err instanceof Error ? err.message : 'Unknown send error');
  return 'failed';
}

/**
 * Worker calls this per claimed row: re-run every gate a live send would
 * face NOW (enforceScheduledFireGates — the author may have been muted,
 * timed out, kicked or blocked since scheduling, or automod rules may have
 * changed), create the message, broadcast it, and run the parental
 * watch-word scan the live send runs. Throws on a gate failure; the caller
 * records it with recordFireFailure and finishes a success with
 * completeScheduled.
 */
export async function fireScheduled(args: {
  row: schema.ScheduledMessage;
  channel: schema.Channel;
  /** The author row, pre-batched by the worker; null (no such user) fails
   *  the fire gates. */
  author: schema.User | null;
}): Promise<void> {
  const { row, channel, author } = args;
  // Sequential, not Promise.all: concurrent dynamic imports of this cyclic
  // module graph deadlock under vite-node (the test runner).
  const gates = await import('./messageGates');
  const messagesSvc = await import('./messages');
  const dispatch = await import('../gateway/dispatch');
  const { toMessage } = await import('../lib/dto');
  const supervision = await import('./supervision');
  await gates.enforceScheduledFireGates({
    channel,
    authorId: row.authorId,
    author,
    content: row.content,
  });
  // Scheduled messages can NEVER @everyone — even if the user has the
  // permission. A message firing at 3am to ping the whole guild is a
  // footgun; require it to be a manual send.
  const created = await messagesSvc.createMessage({
    channelId: row.channelId,
    authorId: row.authorId,
    content: row.content,
    replyToId: row.replyToMessageId ?? null,
    guildId: channel.guildId ?? null,
    attachments: [],
    allowEveryoneMention: false,
    // Firing isn't the author reading the DM: don't mark a timed message
    // from the other side as read (and so never acked, never disappearing).
    notARead: true,
  });

  // Dispatch the messageCreate over the gateway so live clients pick it up.
  if (author) {
    dispatch.messageCreate({
      messageDTO: toMessage({
        message: created.message,
        author,
        mentionedUserIds: created.mentionedUserIds,
        mentionedRoleIds: created.mentionedRoleIds,
      }),
      guildId: channel.guildId ?? null,
      channelId: row.channelId,
    });
  }
  // The fire held the author's marker below a timed message still waiting
  // for them: their devices just moved theirs to this one on the echo, so
  // send the held marker back (or the DM reads as read and is never acked).
  if (created.authorMarkerHeld) {
    const dms = await import('./dms');
    await dms.notifyHeldReadMarker({ userId: row.authorId, channelId: row.channelId });
  }

  // Same watch-word scan as a live send. Best-effort: the message is
  // already posted, so a scan failure must not mark the row failed (and
  // re-send it on the next tick).
  await supervision
    .scanMessageForFlags({
      messageId: created.message.id,
      channelId: row.channelId,
      channelType: channel.type,
      authorId: row.authorId,
      content: row.content,
    })
    .catch(() => undefined);
}
