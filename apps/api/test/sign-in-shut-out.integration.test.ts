/**
 * Somebody who knows the password, or has the word of a device that is signed
 * in, signs in at the very moment in which the owner changes the password,
 * signs all devices out, or staff bans them. That ends all sessions, but can't
 * see one that is only about to begin.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { createApp } from '../src/server';
import { deviceLoginStore } from '../src/auth/device-login-store';
import { hashPassword } from '../src/auth/passwords';
import { quickLoginStore } from '../src/auth/quick-login-store';
import { createSession, revokeAllUserSessions } from '../src/auth/sessions';
import { nextSnowflake } from '../src/snowflake';
import { cleanupAll, createUser } from './seed';
import { closeDb, probeDb } from './db-available';
import { meanwhile } from './helpers/meanwhile';

const dbReady = await probeDb();
const app = createApp();

const post = async (path: string, body: object) =>
  app.request(`/api/v1/auth${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const live = (who: bigint) => db.select().from(schema.sessions).where(and(eq(schema.sessions.userId, who), isNull(schema.sessions.revokedAt)));

describe.runIf(dbReady)('signing in while', () => {
  afterEach(() => cleanupAll());
  afterAll(() => closeDb());

  it.each([
    ['the password is changed', { passwordHash: 'another' }],
    ['they are banned', { bannedAt: new Date() }],
    ['the account is deleted', { deletedAt: new Date() }],
    ['nothing happens', {}],
  ])('%s', async (_, change) => {
    const me = await createUser();
    const mine = eq(schema.users.id, me);
    const [{ email }] = await db.update(schema.users).set({ passwordHash: await hashPassword('correct horse') }).where(mine).returning();
    const answer = await meanwhile(
      async (tx) => {
        await tx.select().from(schema.users).where(mine).for('update');
        await tx.update(schema.users).set({ updatedAt: new Date(), ...change }).where(mine);
      },
      () => post('/login', { email, password: 'correct horse' }),
    );
    const signedIn = Object.keys(change).length === 0;
    expect([answer.status, answer.headers.has('set-cookie'), (await live(me)).length]).toEqual(signedIn ? [200, true, 1] : [401, false, 0]);
  });

  it.each(['has given a code', 'has said yes'])('the session is ended that %s', async (what) => {
    const me = await createUser();
    const { session } = await createSession({ userId: me, userAgent: null, ipAddress: null });
    const by = { userId: me.toString(), sessionId: session.id.toString() };
    const { code } = await quickLoginStore.create(by);
    const { userCode, deviceCode } = await deviceLoginStore.start({ declaredName: null, userAgent: null, platform: 'web', ipAddress: null, locale: null });
    await deviceLoginStore.decide(userCode, by);
    const answer = await meanwhile(
      async (tx) => {
        await tx.select().from(schema.users).where(eq(schema.users.id, me)).for('update');
        await tx.update(schema.sessions).set({ revokedAt: new Date() }).where(eq(schema.sessions.id, session.id));
      },
      () => (what === 'has said yes' ? post('/device-login/poll', { deviceCode }) : post('/quick-login/redeem', { code })),
    );
    expect([answer.status, answer.headers.has('set-cookie'), (await live(me)).length]).toEqual([401, false, 0]);
  });

  // The other half: it has begun by then, unseen by whoever ends them all.
  it('all are ended', async () => {
    const me = await createUser();
    const { session } = await createSession({ userId: me, userAgent: null, ipAddress: null });
    await meanwhile(
      async (tx) => {
        await tx.select().from(schema.sessions).where(eq(schema.sessions.id, session.id)).for('update');
        await tx.insert(schema.sessions).values({ id: nextSnowflake(), userId: me, refreshTokenHash: `next of ${me}`, expiresAt: session.expiresAt });
      },
      () => revokeAllUserSessions(me),
    );
    expect(await live(me)).toHaveLength(0);
  });
});
