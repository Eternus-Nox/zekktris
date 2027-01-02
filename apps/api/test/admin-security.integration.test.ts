import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { adminRouter } from '../src/routes/admin';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();

const app = new Hono();
app.onError(errorHandler);
app.route('/api/v1/admin', adminRouter);

/** Somebody who runs this, and what their app sends along. */
async function admin() {
  const userId = await createUser();
  await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, userId));
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return { userId, headers: { authorization: `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`, 'content-type': 'application/json' } };
}

describe.runIf(dbReady)('admin: what counts for everybody', () => {
  let headers: Record<string, string>;
  const settings = async (change?: object) => {
    const sent = change && { method: 'PATCH', body: JSON.stringify(change) };
    const res = await app.request('/api/v1/admin/security/config', { ...sent, headers });
    expect(res.status).toBe(200);
    return ((await res.json()) as { config: { spamCooldownSeconds: number } }).config;
  };

  beforeAll(async () => {
    ({ headers } = await admin());
  });
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('shows what is set now, also if another server has set it', async () => {
    const before = await settings();
    await db.update(schema.securityConfig).set({ spamCooldownSeconds: 601 });
    expect(await settings()).toEqual({ ...before, spamCooldownSeconds: 601 });
    expect(await settings({ spamCooldownSeconds: before.spamCooldownSeconds })).toEqual(before);
  });

  it('leaves everything as it is when nothing is to be changed', async () => {
    expect(await settings({})).toEqual(await settings());
  });

  it.each([
    ['POST', '/security/words', { word: 'zk-too-late' }],
    ['PATCH', '/security/config', { spamCooldownSeconds: 601 }],
    ['PUT', '/monetization', { config: { uploadCapsMb: { free: 7 } } }],
  ])('%s %s is for whoever is still an admin once all of it is here', async (method, path, change) => {
    const all = () => Promise.all([schema.securityBannedWords, schema.securityConfig, schema.instanceSettings].map((table) => db.select().from(table)));
    const before = await all();
    const one = await admin();
    const body = Buffer.from(JSON.stringify(change));
    // The second half, when somebody asks for it.
    const halves = [async () => body.subarray(0, 9), async () => {
      await db.update(schema.users).set({ isAdmin: false, isModerator: true }).where(eq(schema.users.id, one.userId));
      return body.subarray(9);
    }];
    const sent = new ReadableStream({
      async pull(controller) {
        const half = halves.shift();
        if (half) controller.enqueue(await half());
        else controller.close();
      },
    });
    const res = await app.request(`/api/v1/admin${path}`, { method, headers: one.headers, body: sent, duplex: 'half' } as RequestInit);
    expect([res.status, await res.json()]).toMatchObject([403, { error: { message: 'Instance admin required' } }]);
    expect(await all()).toEqual(before);
  });
});
