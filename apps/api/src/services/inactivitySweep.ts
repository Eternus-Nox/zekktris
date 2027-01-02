/**
 * Account inactivity sweep
 * ------------------------
 * Background job that hard-deletes user accounts that show no sign of life
 * for more than INACTIVITY_TTL_DAYS days. Such a sign is a session that was
 * used (the refresh-token rotation bumps its lastUsedAt every ~15 minutes
 * while an app is open), a live connection (users.lastSeenAt, which somebody
 * invisible doesn't leave), a message, and the sign-up itself: the latest of
 * them counts.
 *
 * A session ends 30 days after its last use, and is tidied away soon after
 * that. Everybody's last one stays (purgeExpiredSessions): without it an
 * account would look as if nobody had used it since it was made, and would go
 * after five weeks away instead of a year.
 *
 * Cascading effects (all already wired in the schema's FKs):
 *   - sessions, guildMembers, memberRoles, dmRecipients, channelOverrides,
 *     readStates, relationships, pushSubscriptions, signupCodes:
 *     ON DELETE CASCADE — cleaned up automatically
 *   - messages.authorId: ON DELETE SET NULL — message history preserved
 *     with a tombstoned author so channel scrollback doesn't gap
 *   - guilds.ownerId: ON DELETE RESTRICT — whoever owns a server is left out
 *   - reaction_roles.createdBy: ON DELETE SET NULL (migration 0127;
 *     was NO ACTION and failed every chunk holding such a creator)
 *
 * Operator override: setting INACTIVITY_TTL_DAYS=0 in env disables the
 * sweep entirely (no rows are touched). Setting a smaller value (e.g.
 * 30) speeds up the cycle for self-hosted instances with stricter
 * retention policies.
 *
 * The actual cron-like scheduling is in the API server's bootstrap;
 * this module exposes a single sweep() function that the scheduler
 * calls. We don't manage timers here.
 */

import { and, asc, eq, gte, isNull, lt, sql } from 'drizzle-orm';
import { db, schema } from '../db';
import { env } from '../env';
import { log } from '../log';
import { minSnowflakeForDate } from '../snowflake';

/** Result shape for telemetry / log lines. */
export interface SweepResult {
  /** Cutoff timestamp used for this sweep. Anything older is deleted. */
  cutoff: Date;
  /** Number of user rows hard-deleted by the sweep. */
  deleted: number;
  /** ms wall-clock duration of the sweep. */
  durationMs: number;
}

/**
 * Run a single inactivity sweep. Idempotent — running it twice in
 * quick succession will return zero on the second pass because the
 * eligible users from the first pass are gone. Safe to call from
 * any context (boot, on-demand admin endpoint, scheduled timer).
 */
export async function sweepInactiveAccounts(): Promise<SweepResult> {
  const start = Date.now();
  const ttlDays = env.INACTIVITY_TTL_DAYS;
  // Honored disable: zero or negative = sweep is off.
  if (!Number.isFinite(ttlDays) || ttlDays <= 0) {
    return { cutoff: new Date(0), deleted: 0, durationMs: Date.now() - start };
  }
  const daysAgo = (days: number) => new Date(start - days * 24 * 60 * 60 * 1000);
  const cutoff = daysAgo(ttlDays);

  // If nobody was here a month ago, the server was off, or the database is an
  // old one, or the clock is wrong. Whoever comes back now is to find their
  // account. With a TTL below two months, half of it is the month: a server
  // that was off for longer than the TTL must not find somebody in there.
  const month = Math.min(30, ttlDays / 2);
  const { id } = schema.messages;
  const between = and(gte(id, minSnowflakeForDate(daysAgo(2 * month))), lt(id, minSnowflakeForDate(daysAgo(month))));
  const [somebody] = await db.select({ id }).from(schema.messages).where(between).orderBy(asc(id)).limit(1);
  if (!somebody) return { cutoff, deleted: 0, durationMs: Date.now() - start };

  // We exclude:
  //   - already soft-deleted users (deletedAt not null) — they're
  //     scheduled for hard-delete via a different path
  //   - instance admins (is_admin = true). Operators commonly
  //     maintain long-lived backup admin accounts for recovery; the
  //     default TTL of 365 days would silently destroy these. The
  //     check is belt-and-suspenders against operator misconfig.
  //   - guild owners (referenced by guilds.owner_id). The FK has
  //     ON DELETE RESTRICT, so attempting to delete an owner raises
  //     a constraint violation that rolls back the ENTIRE chunk
  //     (500 ids). One inactive owner shouldn't block 499 other
  //     eligible deletes. The FK remains the real protection; this
  //     filter just avoids the noisy batch failure.
  //   - bot accounts. A bot never has a session (it authenticates with a
  //     static token), so the createdAt fallback would delete every bot a
  //     year after creation however busy it is. Bots go with their owner
  //     instead (users.bot_owner_id ON DELETE CASCADE).
  const candidates = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(
      and(
        isNull(schema.users.deletedAt),
        eq(schema.users.isAdmin, false),
        eq(schema.users.isBot, false),
        sql`${schema.users.id} NOT IN (SELECT ${schema.guilds.ownerId} FROM ${schema.guilds})`,
        // What isn't there (NULL) doesn't count here.
        sql`greatest(users.created_at, users.last_seen_at,
          (SELECT max(last_used_at) FROM sessions WHERE user_id = users.id),
          (SELECT max(created_at) FROM messages WHERE author_id = users.id)) < ${cutoff.toISOString()}`,
      ),
    );

  if (candidates.length === 0) {
    return { cutoff, deleted: 0, durationMs: Date.now() - start };
  }

  // Hard-delete in chunks. Single statement per chunk so the cascade
  // executes within one transaction; we don't need an explicit BEGIN
  // because each statement is already its own transaction.
  // Chunk size is conservative — 500 ids at a time keeps the IN list
  // manageable and avoids long-held locks on the users table.
  //
  // A chunk that fails (one user still referenced by a RESTRICT / NO ACTION
  // FK rolls back the whole statement) is retried one user at a time, so
  // the bad row only skips itself: before, the throw aborted the whole run,
  // every day, and nobody after that chunk was ever deleted.
  const ids = candidates.map((r) => r.id);
  let deleted = 0;
  let skipped = 0;
  const CHUNK = 500;
  const deleteIds = async (chunk: bigint[]): Promise<number> => {
    const r = await db
      .delete(schema.users)
      .where(sql`${schema.users.id} IN (${sql.join(chunk, sql`, `)})`)
      .returning({ id: schema.users.id });
    return r.length;
  };
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    try {
      deleted += await deleteIds(chunk);
    } catch (chunkErr) {
      log.warn('inactivity sweep: chunk delete failed, retrying per user', {
        size: chunk.length,
        err: chunkErr,
      });
      for (const id of chunk) {
        try {
          deleted += await deleteIds([id]);
        } catch (err) {
          skipped++;
          log.warn('inactivity sweep: could not delete user', { userId: id.toString(), err });
        }
      }
    }
  }

  const durationMs = Date.now() - start;
  log.info('inactivity sweep complete', {
    ttlDays,
    cutoff: cutoff.toISOString(),
    candidates: candidates.length,
    deleted,
    skipped,
    durationMs,
  });


  return { cutoff, deleted, durationMs };
}
