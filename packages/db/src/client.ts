import { PgPreparedQuery } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema/index';

export type DbSchema = typeof schema;

/**
 * postgres.js 3 doesn't count from 0 again after a statement that broke off
 * between two rows: the next answer on that connection starts with as many
 * holes, and `const [ban] = await …` finds nobody. Takes them out.
 */
function withoutHoles(rows: unknown): unknown {
  if (Array.isArray(rows) && rows.length > 0 && !(0 in rows)) {
    rows.splice(0, rows.findIndex((row) => row !== undefined));
  }
  return rows;
}

/**
 * Errors reach us as Postgres sent them. Drizzle would wrap each one: the code
 * we look at (23505, a name that is taken) would be one level down, and the
 * message would hold every value of the query, a password's hash or somebody's
 * mail address, on its way into a log.
 * (An internal method, so apps/api/test/db-errors.integration.test.ts watches it.)
 */
(PgPreparedQuery.prototype as unknown as { queryWithCache: unknown }).queryWithCache = async (
  _query: string,
  _params: unknown[],
  run: () => Promise<unknown>,
) => withoutHoles(await run());

/**
 * Create a Drizzle client.
 *
 * `max` is the connection cap PER PROCESS — a cluster-wide budget: keep
 * (replicas × max) + a couple reserved for migrations/admin at or below
 * Postgres `max_connections` (default 100). The API overrides this from
 * env.DB_POOL_MAX (default 20); this 20 fallback covers other consumers
 * (one-off scripts) that call createDb without options. At real scale, front
 * with pgBouncer and keep `max` small + `prepare:false` (transaction pooling
 * can't reuse prepared statements).
 */
export function createDb(connectionString: string, options?: postgres.Options<{}>) {
  const client = postgres(connectionString, {
    max: 20,
    idle_timeout: 30,
    connect_timeout: 10,
    // Between two tries to connect. The library's own pause grows to 20 s, and
    // counts what all connections together have failed: after three seconds
    // without a database some people waited that long for it.
    backoff: () => 0.25 + Math.random() / 4,
    prepare: false, // pgbouncer-friendly default; flip on for direct connections
    ...options,
  });
  const db = drizzle(client, { schema });
  return { db, client };
}

export type Database = ReturnType<typeof createDb>['db'];
