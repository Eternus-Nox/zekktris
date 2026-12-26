import { afterAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { createDb } from '@zekktris/db';
import { db, schema, isUniqueViolation } from '../src/db';
import { env } from '../src/env';
import { errorHandler } from '../src/middleware';
import { nextSnowflake } from '../src/snowflake';
import { cleanupAll, createUser } from './seed';
import { closeDb, probeDb } from './db-available';
import { createApp } from '../src/server';

const dbReady = await probeDb();

describe.runIf(dbReady)('an error from the database', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  // One after the other: a transaction begins at once, and would fail with nobody listening.
  const failure = (run: () => PromiseLike<unknown>) => run().then(() => expect.unreachable(), (err: unknown) => err as Error & { code?: string });

  it('is the one Postgres sent, and says nothing of what was in the query', async () => {
    const taken = await createUser();
    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, taken));
    const same = { ...row!, id: nextSnowflake(), passwordHash: 'scrypt-v1$do-not-log-me' };
    const ways = [
      () => db.insert(schema.users).values(same),
      () => db.insert(schema.users).values(same).returning(),
      () => db.transaction((tx) => tx.insert(schema.users).values(same)),
      () => db.transaction((tx) => tx.transaction((inner) => inner.insert(schema.users).values(same))),
      () => db.execute(sql`INSERT INTO users (id, email, username, display_name, password_hash) VALUES (${same.id}, ${same.email}, ${same.username}, 'x', ${same.passwordHash})`),
    ];
    for (const way of ways) {
      const err = await failure(way);
      expect(err.name).toBe('PostgresError');
      expect(err.code).toBe('23505');
      expect(isUniqueViolation(err)).toBe(true);
      expect(err.message + String(err.stack)).not.toMatch(/do-not-log-me|insert into|params/i);
    }
    // Reading too, with fields and without.
    for (const way of [
      () => db.select().from(schema.users).where(sql`${schema.users.id} = ${'not a number, 555-0199'}::bigint`),
      () => db.execute(sql`SELECT ${'555-0199'}::uuid`),
    ]) {
      const err = await failure(way);
      expect(err.code).toBe('22P02');
      expect(String(err.stack)).not.toMatch(/params/);
    }
  });

  it('leaves nothing behind for the next question on that connection', async () => {
    const id = await createUser();
    const one = createDb(env.DATABASE_URL, { max: 1 });
    const brokenOff = () => failure(() => one.db.execute(sql`SELECT 10 / (3 - n) FROM generate_series(1, 5) n`)); // after two rows
    const who = one.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, id));
    try {
      expect((await brokenOff()).code).toBe('22012');
      const [user] = await who;
      expect(user).toEqual({ id });

      await brokenOff();
      const plain = await one.db.execute(sql`SELECT n FROM generate_series(1, 3) n`);
      expect([...plain]).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
      expect(plain.count).toBe(3);

      await brokenOff();
      expect(await one.db.transaction((tx) => tx.execute(sql`SELECT 7 AS n`)).then((rows) => [...rows])).toEqual([{ n: 7 }]);

      await brokenOff();
      expect(await one.db.select().from(schema.users).where(eq(schema.users.id, 1n))).toEqual([]);
      expect(await who).toEqual([{ id }]);
    } finally {
      await one.client.end();
    }
  });

  it('is not found if what a new row belongs to has just been deleted', async () => {
    const app = new Hono();
    app.onError(errorHandler);
    app.post('/', async (c) => {
      await db.insert(schema.guildMembers).values({ guildId: 1n, userId: 1n });
      return c.json({});
    });
    const answer = await app.request('/', { method: 'POST' });
    expect([answer.status, await answer.json()]).toEqual([404, { error: { code: 'NOT_FOUND', message: 'This was just deleted' } }]);
  });

  it('is a bad request if a text has a zero byte in it', async () => {
    const answer = await createApp().request('/api/v1/invites/a%00b');
    expect(answer.status).toBe(400);
    expect(await answer.json()).toEqual({ error: { code: 'BAD_REQUEST', message: 'This text cannot be stored' } });
  });
});
