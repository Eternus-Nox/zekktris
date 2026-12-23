/**
 * Migration runner
 * ----------------
 * Used in two contexts:
 *   1. Local dev / CI: `pnpm db:migrate` (scripts/migrate.ts)
 *   2. Production: api container calls `runMigrations()` from its startup
 *      checks, so the operator sees the migration step tick green in the
 *      docker logs alongside everything else that has to be healthy before
 *      the HTTP server starts accepting traffic.
 *
 * Idempotent — drizzle's migrator records applied versions in
 * `__drizzle_migrations` and skips ones it's already run.
 *
 * Migrations are hand-written SQL files in ./migrations, each listed in
 * ./migrations/meta/_journal.json (drizzle-kit's snapshots stop at 0004, so
 * `drizzle-kit generate` / `push` must not be used — see README "Database").
 * They are found next to the folder this code runs from: packages/db/src here,
 * and bin/ in the API's image (apps/api/build.mjs).
 */

import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

export interface MigrationResult {
  /** Wall-clock duration in ms. */
  durationMs: number;
}

/**
 * Apply any pending migrations against `databaseUrl`. Throws on failure;
 * the caller decides whether to abort the boot (production) or surface a
 * red startup-check entry (dev).
 */
export async function runMigrations(databaseUrl: string): Promise<MigrationResult> {
  const start = Date.now();
  // Migrations use a separate, single-connection client so they don't tie
  // up the application pool. We close it explicitly in `finally`.
  const client = postgres(databaseUrl, { max: 1 });
  try {
    const db = drizzle(client);
    await migrate(db, {
      migrationsFolder: new URL('../migrations', import.meta.url).pathname,
    });
    return { durationMs: Date.now() - start };
  } finally {
    await client.end({ timeout: 5 });
  }
}
