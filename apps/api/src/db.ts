/**
 * Database client
 * ---------------
 * Single Drizzle instance per process. The pool is sized for a small/medium
 * deployment; tune via env if you scale up.
 *
 * Schema imports are re-exported here so route code can do:
 *   import { db, schema } from '../db';
 *   db.select().from(schema.users)...
 */

import { createDb } from '@zekktris/db';
import { env } from './env';
import { AppError, errors } from './errors';
import { log } from './log';

const { db, client } = createDb(env.DATABASE_URL, {
  max: env.DB_POOL_MAX,
  prepare: env.DB_PREPARED,
});

/** For searches: one can take a second or more, and what comes after it on its
 *  connection waits. On these they hold up only each other. */
const { db: searchDb, client: searchClient } = createDb(env.DATABASE_URL, {
  max: 2,
  prepare: env.DB_PREPARED,
});

log.info('database client initialized', {
  // The connection string contains credentials; only log the host portion.
  host: safeHost(env.DATABASE_URL),
});

function safeHost(url: string): string {
  try {
    const u = new URL(url);
    return u.host + u.pathname;
  } catch {
    return '<unparseable>';
  }
}

export { db, searchDb, client };
export * as schema from '@zekktris/db/schema';

/** Gracefully close the db connection. Call on SIGTERM / SIGINT. */
export async function closeDb(): Promise<void> {
  await Promise.all([client.end({ timeout: 5 }), searchClient.end({ timeout: 5 })]);
  log.info('database client closed');
}

/** Postgres unique-constraint violation (SQLSTATE 23505). */
export function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code: unknown }).code === '23505'
  );
}

/** What of a new account somebody else has already. Not by the error's `detail`:
 *  that quotes what was typed, and a username can contain "email". */
export function takenOfAccount(err: unknown): 'email' | 'username' | null {
  if (!isUniqueViolation(err)) return null;
  const index = (err as { constraint_name?: string }).constraint_name;
  return index === 'users_email_idx' ? 'email' : index === 'users_username_idx' ? 'username' : null;
}

/** What a new row belongs to went a moment ago (SQLSTATE 23503). */
export function isOrphan(err: unknown): boolean {
  return (err as { code?: string }).code === '23503';
}

/** Of two transactions that wait for each other, Postgres takes one back
 *  (SQLSTATE 40P01). For what has to happen all the same. */
export async function despiteDeadlocks<T>(run: () => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried++) {
    try {
      return await run();
    } catch (err) {
      if (tried === 5 || (err as { code?: string }).code !== '40P01') throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * tried));
    }
  }
}

/** A text with a zero byte in it, which Postgres can't hold. */
export function isUnstorableText(err: unknown): boolean {
  return ['22021', '22P05'].includes((err as { code?: string }).code ?? '');
}

/** If whoever asked can do something about it: what they are told. */
export function refusalFor(err: unknown): AppError | null {
  if (isUnstorableText(err)) return errors.badRequest('This text cannot be stored');
  if (isOrphan(err)) return new AppError('NOT_FOUND', 'This was just deleted');
  return null;
}
