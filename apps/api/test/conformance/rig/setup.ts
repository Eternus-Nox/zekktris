/**
 * Before each test file, in its own process: a database for it, and the
 * environment src/env.ts reads when seed.ts pulls in the database client.
 */
import { afterAll } from 'vitest';
import { createDatabase, databaseName, databaseUrl, dropDatabase } from './databases';
import { JWT_REFRESH_SECRET, JWT_SECRET, WORKER_ID } from './settings';

// The parent is the vitest process: the run this database belongs to.
const name = databaseName(process.ppid);

Object.assign(process.env, {
  DATABASE_URL: databaseUrl(name),
  DB_POOL_MAX: '4',
  JWT_SECRET,
  JWT_REFRESH_SECRET,
  WORKER_ID: String(WORKER_ID.harness),
  LOG_LEVEL: 'error',
});
delete process.env.REDIS_URL;

await createDatabase(name);

// Hooks run last in, first out: by now every world of the file has stopped.
afterAll(async () => {
  const { closeDb } = await import('../../../src/db');
  await closeDb();
  await dropDatabase(name);
});
