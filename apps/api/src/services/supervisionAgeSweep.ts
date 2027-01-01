/**
 * What time does to supervision
 * -----------------------------
 * Revokes active parent/child supervision links once the child turns 18, and
 * deletes what nobody has answered for 30 days.
 *
 * This is HYGIENE ONLY: the 18+ release is already computed on the fly inside
 * `getActiveParentIds` + `buildE2eePolicy` (a link whose child's DOB is on or
 * before today-18y is ignored), so restrictions, E2EE, and parent review
 * access all release the moment the child turns 18, regardless of whether this
 * sweep has run. The sweep just tidies the persisted `status` so an adult's
 * stale link stops appearing in parent dashboards and the table doesn't carry
 * dead "active" rows.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, schema } from '../db';
import { adultCutoffDob } from '../lib/age';
import { linkRanOut, notifySupervisionChanged, requestRanOut } from './supervision';

export async function sweepParentLinksByAge(): Promise<{ revoked: number }> {
  const cutoff = adultCutoffDob(); // DOB <= cutoff ⇒ 18+
  const revoked = await db
    .update(schema.parentChildLinks)
    .set({ status: 'revoked', revokedAt: new Date() })
    .where(
      and(
        eq(schema.parentChildLinks.status, 'active'),
        sql`${schema.parentChildLinks.childId} IN (
          SELECT ${schema.users.id} FROM ${schema.users}
          WHERE ${schema.users.dateOfBirth} IS NOT NULL
            AND ${schema.users.dateOfBirth} <= ${cutoff}
        )`,
      ),
    )
    .returning({ childId: schema.parentChildLinks.childId });

  // Tell each released account's connected devices to drop their supervision
  // gates. Enforcement already released on the fly at 18, but a client that
  // cached its restrictions at startup would keep applying them until a cold
  // start — so the newly-adult user stays needlessly restricted in the UI.
  // Deduped: two guardians on one child produce two revoked rows, one user.
  // Only the replica whose UPDATE actually matched the rows gets here, so
  // there's no duplicate fan-out across nodes.
  for (const childId of eachOnce(revoked)) await notifySupervisionChanged(childId);
  return { revoked: revoked.length };
}

/**
 * Ends the links in which a bot is the guardian, also those that wait for a
 * yes. There can be no new ones, but a child could once ask itself with a bot
 * of its own, and lift all its limits with it.
 */
export async function endLinksOfBots(): Promise<number> {
  const bots = db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.isBot, true));
  const ended = await db
    .update(schema.parentChildLinks)
    .set({ status: 'revoked', revokedAt: new Date() })
    .where(
      and(
        inArray(schema.parentChildLinks.status, ['pending', 'active']),
        inArray(schema.parentChildLinks.parentId, bots),
      ),
    )
    .returning({ childId: schema.parentChildLinks.childId });
  for (const childId of eachOnce(ended)) await notifySupervisionChanged(childId);
  return ended.length;
}

const eachOnce = (rows: Array<{ childId: bigint }>): bigint[] => [...new Set(rows.map((r) => r.childId))].sort((a, b) => (a < b ? -1 : 1));

const BATCH = 500;
/** What is left after so many waits for the next day. */
const MOST_BATCHES = 100;

/** Requests and links that nobody has answered in time. They have been no
 *  different from none since then, so nobody has to hear of it. */
export async function deleteUnanswered(): Promise<number> {
  const { childRequests, parentChildLinks } = schema;
  let deleted = 0;
  for (const [table, key, over] of [
    [childRequests, sql`id`, requestRanOut],
    [parentChildLinks, sql`parent_id, child_id`, linkRanOut],
  ] as const) {
    for (let batch = 0; batch < MOST_BATCHES; batch++) {
      // Asked anew at this moment, it isn't over any more. Then its row is
      // locked, or no longer what it was.
      const rows = await db.execute(sql`
        DELETE FROM ${table} WHERE (${key}) IN (SELECT ${key} FROM ${table} WHERE ${over} LIMIT ${BATCH} FOR UPDATE SKIP LOCKED) AND ${over}
        RETURNING 1`);
      deleted += rows.length;
      if (rows.length < BATCH) break;
    }
  }
  return deleted;
}
