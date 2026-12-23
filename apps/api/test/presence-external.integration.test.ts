/**
 * With the external gateway this process holds no connections. While Redis is
 * away it sees nobody's devices at all, and that must not make anyone offline.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { PresenceEngine } from '../src/gateway/presence';
import { Registry } from '../src/gateway/registry';
import { Redis } from '../src/lib/redis';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping external presence tests — no database reachable');
}

describe.runIf(dbReady)('a status picked while Redis is away', () => {
  // Nothing listens there: every command is refused at once.
  const redis = new Redis('redis://127.0.0.1:1', {
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    retryStrategy: () => null,
  });
  redis.on('error', () => {});
  const engine = (holdsConnections: boolean) =>
    new PresenceEngine({ source: new Registry(), redis, instanceId: 'test', holdsConnections });

  afterAll(async () => {
    redis.disconnect();
    await cleanupAll();
    await closeDb();
  });

  async function online() {
    const id = await createUser();
    await db.update(schema.users).set({ status: 'online', chosenStatus: 'online' }).where(eq(schema.users.id, id));
    const pick = (chosenStatus: 'dnd' | 'invisible' | 'online') =>
      db.update(schema.users).set({ chosenStatus }).where(eq(schema.users.id, id));
    const status = async () =>
      (await db.select({ s: schema.users.status }).from(schema.users).where(eq(schema.users.id, id)))[0]!.s;
    return { id, pick, status };
  }

  it('leaves the status alone when the connections are held elsewhere', async () => {
    const me = await online();
    await me.pick('dnd');
    expect(await engine(false).recompute(me.id, { broadcast: 'always' })).toBe('online');
    expect(await me.status()).toBe('online');
  });

  it('but someone who picks Invisible is so, whatever is connected', async () => {
    const me = await online();
    await me.pick('invisible');
    expect(await engine(false).recompute(me.id)).toBe('invisible');
    expect(await me.status()).toBe('invisible');
  });

  it('a process that holds them itself goes by what it sees, as before', async () => {
    const me = await online();
    expect(await engine(true).recompute(me.id)).toBe('offline');
    expect(await me.status()).toBe('offline');
  });
});
