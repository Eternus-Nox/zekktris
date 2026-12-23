/**
 * What the web app's push re-sync relies on (apps/web/src/lib/pushResync.ts).
 *
 * A browser's subscription is bound to the session that registered it.
 * Signing that session out deletes it; log out everywhere, a password change
 * and a password reset delete every row of the account, the calling session's
 * own too when its app says it registers again, as this one does. The web app
 * sends the subscription its browser already has again, but only one this
 * browser turned on for the same account: right after signing the other
 * sessions out, and when a new session begins. That only works if the session
 * that stayed signed in (or a new one) gets its row back bound to it, a repeat
 * changes nothing, and an endpoint another account holds answers 409 without
 * changing hands (the app ignores that 409). A logged-out session's re-sync
 * stays refused.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { nextSnowflake } from '../src/snowflake';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { REFRESH_COOKIE_NAME } from '../src/auth/cookies';
import { errorHandler } from '../src/middleware';
import { usersRouter } from '../src/routes/users';
import { authRouter } from '../src/routes/auth';
import { initPush } from '../src/services/push';
import { __resetBlacklistStoreToMemory } from '../src/auth/session-blacklist';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import { generateVapidKeys } from '../src/lib/webPush';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping push re-sync tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/users', usersRouter);
app.route('/auth', authRouter);

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

type Login = { token: string; sessionId: bigint; refreshToken: string };

async function signIn(userId: bigint): Promise<Login> {
  const { session, refreshToken } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return {
    token: await signAccessToken({ userId, sessionId: session.id }),
    sessionId: session.id,
    refreshToken,
  };
}

async function login(userId: bigint): Promise<string> {
  return (await signIn(userId)).token;
}

function call(method: string, path: string, token: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

type BrowserSubscription = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  label: string;
};

/** One browser's subscription, as the Settings toggle and the re-sync send it. */
const browserSubscription = (endpoint: string): BrowserSubscription => ({
  endpoint,
  keys: { p256dh: 'p256dh-key', auth: 'auth-secret' },
  label: 'Mac · Chrome',
});

const resync = (token: string, sub: BrowserSubscription) =>
  call('POST', '/users/@me/push-subscriptions', token, sub);

/** The rows for an endpoint (unique server-wide, so none or one). */
function rowsFor(endpoint: string) {
  return db
    .select({
      userId: schema.pushSubscriptions.userId,
      p256dh: schema.pushSubscriptions.p256dh,
      auth: schema.pushSubscriptions.auth,
      label: schema.pushSubscriptions.label,
    })
    .from(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.endpoint, endpoint));
}

/** The session the endpoint's row is bound to (undefined: no row). */
async function boundTo(endpoint: string): Promise<bigint | null | undefined> {
  const [row] = await db
    .select({ sessionId: schema.pushSubscriptions.sessionId })
    .from(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.endpoint, endpoint));
  return row?.sessionId;
}

describe.runIf(dbReady)('Web Push re-sync after access is taken back', () => {
  beforeAll(() => {
    __resetBlacklistStoreToMemory();
    __setRateLimitRedis(null); // in-memory limiter, independent of REDIS_URL
    // Web Push registration answers 503 until the server has VAPID keys.
    const keys = generateVapidKeys();
    env.VAPID_PUBLIC_KEY = keys.publicKey;
    env.VAPID_PRIVATE_KEY = keys.privateKey;
    initPush();
  });
  afterAll(async () => {
    __setRateLimitRedis(undefined);
    await cleanupAll();
    await closeDb();
  });

  // The tab that stays loses its row like the rest, and its 'revoked-others'
  // step finds the endpoint among the dropped ones and sends it again. One
  // planted from a copy of this tab's own token isn't the tab's to send.
  it('log out everywhere takes the row of the session that stays too, and the tab puts its own back', async () => {
    const user = await createUser();
    const here = await signIn(user);
    const elsewhere = await signIn(user);
    const endpoint = `https://push.example/resync-here-${user}`;
    const sub = browserSubscription(endpoint);
    expect((await resync(here.token, sub)).status).toBe(200);
    const planted = `https://push.example/planted-${user}`;
    expect((await resync(here.token, browserSubscription(planted))).status).toBe(200);

    expect((await call('DELETE', '/users/@me/sessions?registersPushAgain=true', here.token)).status).toBe(200);
    expect(await rowsFor(endpoint)).toHaveLength(0);
    const list = (await (await call('GET', '/users/@me/push-subscriptions', here.token)).json()) as {
      droppedEndpointHashes: string[];
    };
    expect(list.droppedEndpointHashes).toContain(sha(endpoint));
    expect((await resync(here.token, sub)).status).toBe(200);
    expect(await rowsFor(planted)).toHaveLength(0);
    expect(await rowsFor(endpoint)).toEqual([
      { userId: user, p256dh: 'p256dh-key', auth: 'auth-secret', label: 'Mac · Chrome' },
    ]);
    expect(await boundTo(endpoint)).toBe(here.sessionId);

    // A re-sync from a device that was just logged out is refused.
    const loggedOut = `https://push.example/resync-elsewhere-${user}`;
    expect((await resync(elsewhere.token, browserSubscription(loggedOut))).status).toBe(401);
    expect(await rowsFor(loggedOut)).toHaveLength(0);
  });

  it('a row from before registrations were bound goes, and the re-sync puts it back bound', async () => {
    const user = await createUser();
    const here = await signIn(user);
    const endpoint = `https://push.example/resync-legacy-${user}`;
    await db.insert(schema.pushSubscriptions).values({
      id: nextSnowflake(),
      userId: user,
      endpoint,
      p256dh: 'p256dh-key',
      auth: 'auth-secret',
      label: 'Mac · Chrome',
    });

    expect((await call('DELETE', '/users/@me/sessions', here.token)).status).toBe(200);
    expect(await rowsFor(endpoint)).toHaveLength(0);

    // This browser's re-sync puts its row back as the toggle had left it,
    // now bound to the session that stayed.
    expect((await resync(here.token, browserSubscription(endpoint))).status).toBe(200);
    expect(await rowsFor(endpoint)).toEqual([
      { userId: user, p256dh: 'p256dh-key', auth: 'auth-secret', label: 'Mac · Chrome' },
    ]);
    expect(await boundTo(endpoint)).toBe(here.sessionId);
  });

  it('signing out takes the browser’s row; signing back in can bring it back', async () => {
    const user = await createUser();
    const before = await signIn(user);
    const endpoint = `https://push.example/resync-signout-${user}`;
    const sub = browserSubscription(endpoint);
    expect((await resync(before.token, sub)).status).toBe(200);

    const out = await app.request('/auth/logout', {
      method: 'POST',
      headers: { cookie: `${REFRESH_COOKIE_NAME}=${before.refreshToken}` },
    });
    expect(out.status).toBe(200);
    expect(await rowsFor(endpoint)).toHaveLength(0);

    const after = await signIn(user);
    expect((await resync(after.token, sub)).status).toBe(200);
    expect(await boundTo(endpoint)).toBe(after.sessionId);
  });

  it('a repeat changes nothing: one row, same id and label', async () => {
    const user = await createUser();
    const token = await login(user);
    const endpoint = `https://push.example/resync-repeat-${user}`;

    const first = await resync(token, browserSubscription(endpoint));
    const again = await resync(token, browserSubscription(endpoint));
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    type Saved = { subscription: { id: string; label: string | null; createdAt: string } };
    const a = (await first.json()) as Saved;
    const b = (await again.json()) as Saved;
    expect(b.subscription).toEqual(a.subscription);
    expect(await rowsFor(endpoint)).toHaveLength(1);
  });

  it('an endpoint another account holds answers 409 and stays with that account', async () => {
    const owner = await createUser();
    const other = await createUser();
    const endpoint = `https://push.example/resync-shared-${owner}`;
    const ownerSession = await signIn(owner);
    expect((await resync(ownerSession.token, browserSubscription(endpoint))).status).toBe(200);

    // Another account signed in on the same browser. Different keys and label
    // here only to show that nothing of the request is written.
    const res = await resync(await login(other), {
      endpoint,
      keys: { p256dh: 'other-p256dh', auth: 'other-auth' },
      label: 'Other',
    });
    expect(res.status).toBe(409);
    expect(await rowsFor(endpoint)).toEqual([
      { userId: owner, p256dh: 'p256dh-key', auth: 'auth-secret', label: 'Mac · Chrome' },
    ]);
    expect(await boundTo(endpoint)).toBe(ownerSession.sessionId);
  });

  it('after a password reset only a new sign-in can register the browser again', async () => {
    const user = await createUser();
    const before = await login(user);
    const endpoint = `https://push.example/resync-reset-${user}`;
    const sub = browserSubscription(endpoint);
    expect((await resync(before, sub)).status).toBe(200);

    const plain = `resync-reset-${user}-${nextSnowflake()}`;
    await db.insert(schema.passwordResets).values({
      id: nextSnowflake(),
      userId: user,
      tokenHash: sha(plain),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const reset = await app.request('/auth/reset-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: plain, newPassword: 'Sup3rSecret!resync' }),
    });
    expect(reset.status).toBe(200);
    expect(await rowsFor(endpoint)).toHaveLength(0);

    // The tab signed in before the reset can't bring it back...
    expect((await resync(before, sub)).status).toBe(401);
    expect(await rowsFor(endpoint)).toHaveLength(0);

    // ...the re-sync that runs after signing in again does.
    expect((await resync(await login(user), sub)).status).toBe(200);
    expect(await rowsFor(endpoint)).toEqual([
      { userId: user, p256dh: 'p256dh-key', auth: 'auth-secret', label: 'Mac · Chrome' },
    ]);
  });
});
