/**
 * The databases of the suite. `zk_conform_<target>` is made from the migrations
 * at the start of every run and only ever copied. Each test file works on a
 * copy of its own, so no gateway meets another file's people.
 */
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres, { type Sql } from 'postgres';
import { closeServer, tryToListen } from './ports';
import { TARGET } from './settings';
import { eventually } from './wait';

export const POSTGRES = { host: '127.0.0.1', port: 5432 };
const TEMPLATE = `zk_conform_${TARGET}`;
const MIGRATIONS = new URL('../../../../../packages/db/migrations', import.meta.url).pathname;

/** An advisory lock: held to make the template, shared to copy it. */
const TEMPLATE_LOCK = 20_261_222;

/** Postgres takes 100 connections and a file has up to 18, so only so many run
 *  at a time, over all runs. A seat is a port to listen on: it is free again
 *  when the process ends, however it does. */
const SEATS = [20_001, 20_002, 20_003, 20_004];
const seat = net.createServer().unref();

/** Others use the server too: a file starts when this many are free. */
const FREE_CONNECTIONS = 30;

export function databaseUrl(name: string, port = POSTGRES.port): string {
  return `postgres://test:test@${POSTGRES.host}:${port}/${name}`;
}

const connect = (name: string) => postgres(databaseUrl(name), { max: 1, onnotice: () => {} });

async function asAdmin<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
  const sql = connect('postgres');
  try {
    return await work(sql);
  } finally {
    await sql.end(); // gives back its advisory lock too
  }
}

export async function makeTemplate(): Promise<void> {
  await asAdmin(async (sql) => {
    await sql`SELECT pg_advisory_lock(${TEMPLATE_LOCK})`;
    await sql`DROP DATABASE IF EXISTS ${sql(TEMPLATE)}`;
    await sql`CREATE DATABASE ${sql(TEMPLATE)}`;
    const template = connect(TEMPLATE);
    try {
      await migrate(drizzle(template), { migrationsFolder: MIGRATIONS });
    } finally {
      await template.end();
    }
  });
}

/** The name says which run it belongs to, for dropLeftovers. */
export function databaseName(run: number): string {
  return `${TEMPLATE}_${run}_${randomBytes(3).toString('hex')}`;
}

export async function createDatabase(name: string): Promise<void> {
  await takeSeat();
  await asAdmin(async (sql) => {
    const free = async () => {
      const [row] = await sql`
        SELECT current_setting('max_connections')::int - count(*)::int AS connections
          FROM pg_stat_activity`;
      return row!.connections as number;
    };
    const enough = async () => (await free()) >= FREE_CONNECTIONS;
    await eventually(`${FREE_CONNECTIONS} free Postgres connections`, enough, 60_000);
    await sql`SELECT pg_advisory_lock_shared(${TEMPLATE_LOCK})`;
    await sql`CREATE DATABASE ${sql(name)} TEMPLATE ${sql(TEMPLATE)}`;
  });
}

async function takeSeat(): Promise<void> {
  for (let tries = 0; ; tries++) {
    for (const port of SEATS) if (await tryToListen(seat, port)) return;
    if (tries === 0) console.log('waiting for a test file of another run to end');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Drops a database everybody should have left. Whoever hasn't is a leak. */
export async function dropDatabase(name: string): Promise<void> {
  await asAdmin(async (sql) => {
    const sessions = () => sql`
      SELECT application_name, state, left(query, 100) AS query
        FROM pg_stat_activity WHERE datname = ${name}`;
    let left = await sessions();
    // Postgres notices the end of a process a moment after it.
    for (const deadline = Date.now() + 5_000; left.length > 0 && Date.now() < deadline; ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      left = await sessions();
    }
    await sql`DROP DATABASE ${sql(name)} WITH (FORCE)`;
    if (left.length > 0) throw new Error(`left behind in ${name}: ${JSON.stringify(left)}`);
  });
  await closeServer(seat);
}

/** Drops what runs left behind that are over: they crashed, or this one just
 *  ended. */
export async function dropLeftovers(isOver: (run: number) => boolean): Promise<void> {
  await asAdmin(async (sql) => {
    for (const { datname } of await sql`SELECT datname FROM pg_database`) {
      const run = new RegExp(`^${TEMPLATE}_(\\d+)_[0-9a-f]{6}$`).exec(datname)?.[1];
      if (run && isOver(Number(run))) {
        await sql`DROP DATABASE IF EXISTS ${sql(datname)} WITH (FORCE)`;
      }
    }
  });
}
