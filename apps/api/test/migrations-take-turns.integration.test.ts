import { afterAll, describe, expect, it } from 'vitest';
import { runMigrations } from '@zekktris/db';
import { env } from '../src/env';
import { closeDb, holdAlone, probeDb } from './db-available';

const dbReady = await probeDb();

describe.runIf(dbReady)('migrations', () => {
  afterAll(closeDb);

  // zk-server takes the same lock (rust/crates/zk-core/src/migrations.rs).
  it('wait until nobody else is at it', async () => {
    const release = await holdAlone('migrations');
    let over = false;
    const running = runMigrations(env.DATABASE_URL).then(() => (over = true));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(over).toBe(false);
    await release();
    await running;
  });
});
