/**
 * Push registrations against "take my account back", and the native-token
 * device list.
 *
 * A Web Push subscription or APNs/FCM token is bound to the session that
 * registered it (registering it again rebinds it). Revoking that session
 * deletes it, however the session is revoked: one session from the sessions
 * list, logout, a refresh token caught being reused. Signing every other
 * session out (log out everywhere, a password change, staff sign-out) deletes
 * every registration except the ones the remaining session made, including
 * unbound rows from before registrations were tied to a session; staff
 * sign-out keeps nothing. A registration is only kept if its session is still
 * live once it's written, so one racing a revoke can't outlive it. Signing the
 * other sessions out also voids a pending quick-login code, and a revoked
 * session can't mint one. The owner can list native tokens (never their
 * values) and remove one by row id. A Web Push endpoint a sign-out deleted is
 * listed to its own account (as a hash) for 60 days, so a browser that turned
 * push on before the web app kept a marker can register it again. Remembering
 * those never stands in the way of the sign-out itself, however many endpoints
 * a session registered, and one session keeps only so many.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Hono } from 'hono';
import { createHash, randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { nextSnowflake } from '../src/snowflake';
import { createSession, rotateSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { hashPassword } from '../src/auth/passwords';
import { REFRESH_COOKIE_NAME } from '../src/auth/cookies';
import { errorHandler } from '../src/middleware';
import { usersRouter } from '../src/routes/users';
import { authRouter } from '../src/routes/auth';
import { adminRouter } from '../src/routes/admin';
import {
  deleteAllPushRegistrations,
  deleteByEndpoint,
  deleteSessionPushRegistrations,
  dropSubscriptionOfEndedSession,
  DROPPED_PUSH_ENDPOINT_TTL_MS,
  DROPPED_PUSH_ENDPOINTS_MAX,
  forgetDroppedWhileRegistered,
  initPush,
  purgeDroppedPushEndpoints,
  PUSH_REGISTRATIONS_PER_ACCOUNT,
  PUSH_REGISTRATIONS_PER_SESSION,
  trimDeviceTokens,
  trimSubscriptions,
  upsertDeviceToken,
  upsertSubscription,
} from '../src/services/push';
import { __resetBlacklistStoreToMemory } from '../src/auth/session-blacklist';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import { generateVapidKeys } from '../src/lib/webPush';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping push-registration revoke tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/users', usersRouter);
app.route('/auth', authRouter);
// Production prefix: the moderator allowlist strips /api/v1/admin.
app.route('/api/v1/admin', adminRouter);

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** 64 hex characters, the shape of a real APNs device token. */
const apnsToken = () => randomBytes(32).toString('hex');

type Login = { token: string; sessionId: bigint; refreshToken: string };

async function login(userId: bigint): Promise<Login> {
  const { session, refreshToken } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return {
    token: await signAccessToken({ userId, sessionId: session.id }),
    sessionId: session.id,
    refreshToken,
  };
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

/** Revoked in the database only, not blacklisted: a revoke landing while the
 *  request is in flight, or the blacklist store failing open. */
async function revokeInDbOnly(sessionId: bigint): Promise<void> {
  await db
    .update(schema.sessions)
    .set({ revokedAt: new Date() })
    .where(eq(schema.sessions.id, sessionId));
}

type Seeded = { ios: { id: bigint; token: string }; voip: { id: bigint; token: string }; android: { id: bigint; token: string } };

/** One browser subscription and one token per native transport, unbound: rows
 *  as they were before registrations were tied to a session. */
async function seedPush(userId: bigint): Promise<Seeded> {
  await db.insert(schema.pushSubscriptions).values({
    id: nextSnowflake(),
    userId,
    endpoint: `https://push.example/${userId}`,
    p256dh: 'p',
    auth: 'a',
    label: 'Laptop',
  });
  const ios = { id: nextSnowflake(), token: `apns-${userId}` };
  const voip = { id: nextSnowflake(), token: `voip-${userId}` };
  const android = { id: nextSnowflake(), token: `fcm:${userId}` };
  await db.insert(schema.apnsDeviceTokens).values([
    { id: ios.id, userId, token: ios.token, platform: 'ios', label: 'iPhone' },
    { id: voip.id, userId, token: voip.token, platform: 'ios_voip', label: 'iPhone' },
    { id: android.id, userId, token: android.token, platform: 'android', label: 'Pixel' },
  ]);
  return { ios, voip, android };
}

async function counts(userId: bigint) {
  const subs = await db
    .select({ id: schema.pushSubscriptions.id })
    .from(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.userId, userId));
  const tokens = await db
    .select({ id: schema.apnsDeviceTokens.id })
    .from(schema.apnsDeviceTokens)
    .where(eq(schema.apnsDeviceTokens.userId, userId));
  return { pushSubs: subs.length, deviceTokens: tokens.length };
}

async function tokenRowExists(id: bigint): Promise<boolean> {
  const rows = await db
    .select({ id: schema.apnsDeviceTokens.id })
    .from(schema.apnsDeviceTokens)
    .where(eq(schema.apnsDeviceTokens.id, id));
  return rows.length > 0;
}

async function tokenValueExists(token: string): Promise<boolean> {
  const rows = await db
    .select({ id: schema.apnsDeviceTokens.id })
    .from(schema.apnsDeviceTokens)
    .where(eq(schema.apnsDeviceTokens.token, token));
  return rows.length > 0;
}

async function endpointsOf(userId: bigint): Promise<string[]> {
  const rows = await db
    .select({ endpoint: schema.pushSubscriptions.endpoint })
    .from(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.userId, userId));
  return rows.map((r) => r.endpoint).sort();
}

/** The token's row: its id and the session it is bound to. */
async function tokenRow(token: string) {
  const [row] = await db
    .select({ id: schema.apnsDeviceTokens.id, sessionId: schema.apnsDeviceTokens.sessionId })
    .from(schema.apnsDeviceTokens)
    .where(eq(schema.apnsDeviceTokens.token, token));
  return row;
}

/** The endpoint's row: its id and the session it is bound to. */
async function endpointRow(endpoint: string) {
  const [row] = await db
    .select({ id: schema.pushSubscriptions.id, sessionId: schema.pushSubscriptions.sessionId })
    .from(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.endpoint, endpoint));
  return row;
}

const subscription = (endpoint: string) => ({
  endpoint,
  keys: { p256dh: 'p', auth: 'a' },
  label: 'Safari on iPhone',
});

/** A browser and a phone, registered through the API from one session. */
type Device = { web: string; native: string };

async function registerDevice(who: Login, tag: string, platform: 'ios' | 'ios_voip'): Promise<Device> {
  const device = { web: `https://push.example/${tag}-${nextSnowflake()}`, native: apnsToken() };
  const web = await call('POST', '/users/@me/push-subscriptions', who.token, subscription(device.web));
  expect(web.status).toBe(200);
  const native = await call('POST', '/users/@me/device-tokens', who.token, {
    token: device.native,
    platform,
    label: 'iPhone',
  });
  expect(native.status).toBe(200);
  return device;
}

/** An account signed in twice: session A (the one acting) and session B (the
 *  one being signed out), each with a browser and a phone registered from it,
 *  plus one unbound browser row and one unbound Android token from before
 *  registrations were tied to a session. */
async function twoSessions() {
  const user = await createUser();
  await db
    .update(schema.users)
    .set({ passwordHash: await hashPassword('Old-Passw0rd!bound') })
    .where(eq(schema.users.id, user));
  const a = await login(user);
  const b = await login(user);
  const onA = await registerDevice(a, `a-${user}`, 'ios');
  const onB = await registerDevice(b, `b-${user}`, 'ios_voip');
  const legacy = { web: `https://push.example/legacy-${user}`, native: `fcm:legacy-${user}` };
  await db.insert(schema.pushSubscriptions).values({
    id: nextSnowflake(),
    userId: user,
    endpoint: legacy.web,
    p256dh: 'p',
    auth: 'a',
  });
  await db.insert(schema.apnsDeviceTokens).values({
    id: nextSnowflake(),
    userId: user,
    token: legacy.native,
    platform: 'android',
  });
  // Another account's registrations are never touched.
  const bystander = await createUser();
  await seedPush(bystander);
  return { user, a, b, onA, onB, legacy, bystander };
}

/** Which of the device's two registrations are still there. */
async function kept(device: Device): Promise<{ web: boolean; native: boolean }> {
  return {
    web: (await endpointRow(device.web)) !== undefined,
    native: (await tokenRow(device.native)) !== undefined,
  };
}

const both = { web: true, native: true };
const neither = { web: false, native: false };

describe.runIf(dbReady)('push registrations and taking access back', () => {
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

  describe('a registration belongs to the session that made it', () => {
    it('is bound to the registering session, and registering it again moves it', async () => {
      const user = await createUser();
      const first = await login(user);
      const second = await login(user);
      const device = await registerDevice(first, `rebind-${user}`, 'ios');
      const web = await endpointRow(device.web);
      const native = await tokenRow(device.native);
      expect(web?.sessionId).toBe(first.sessionId);
      expect(native?.sessionId).toBe(first.sessionId);

      // The same browser and phone register again from another session (a new
      // sign-in on the same device): same rows, now bound to that session.
      const again = await call('POST', '/users/@me/push-subscriptions', second.token, subscription(device.web));
      expect(again.status).toBe(200);
      const againNative = await call('POST', '/users/@me/device-tokens', second.token, {
        token: device.native,
        platform: 'ios',
      });
      expect(againNative.status).toBe(200);
      expect(await endpointRow(device.web)).toEqual({ id: web?.id, sessionId: second.sessionId });
      expect(await tokenRow(device.native)).toEqual({ id: native?.id, sessionId: second.sessionId });

      // So signing the first session out no longer takes them.
      expect((await call('DELETE', `/users/@me/sessions/${first.sessionId}`, second.token)).status).toBe(200);
      expect(await kept(device)).toEqual(both);
    });

    it('becomes unbound, not deleted, when its session row is purged', async () => {
      const user = await createUser();
      const me = await login(user);
      const device = await registerDevice(me, `purge-${user}`, 'ios');

      // What purgeExpiredSessions does to a long-expired session.
      await db.delete(schema.sessions).where(eq(schema.sessions.id, me.sessionId));

      expect((await endpointRow(device.web))?.sessionId).toBeNull();
      expect((await tokenRow(device.native))?.sessionId).toBeNull();
    });

    it('goes with its account when the account row is deleted', async () => {
      const user = await createUser();
      const device = await registerDevice(await login(user), `gone-${user}`, 'ios');

      // Cascades through users -> sessions (SET NULL here) and users -> rows.
      await db.delete(schema.users).where(eq(schema.users.id, user));

      expect(await kept(device)).toEqual(neither);
    });
  });

  describe('what each way of signing a session out takes', () => {
    it('one session revoked from the sessions list: only what it registered', async () => {
      const s = await twoSessions();

      const res = await call('DELETE', `/users/@me/sessions/${s.b.sessionId}`, s.a.token);
      expect(res.status).toBe(200);

      expect(await kept(s.onB)).toEqual(neither);
      expect(await kept(s.onA)).toEqual(both);
      // Unbound rows can't be traced to the revoked session: they stay.
      expect(await kept(s.legacy)).toEqual(both);
      expect(await counts(s.bystander)).toEqual({ pushSubs: 1, deviceTokens: 3 });
    });

    it('logging out: only what the logging-out session registered', async () => {
      const s = await twoSessions();

      const res = await app.request('/auth/logout', {
        method: 'POST',
        headers: { cookie: `${REFRESH_COOKIE_NAME}=${s.b.refreshToken}` },
      });
      expect(res.status).toBe(200);

      expect(await kept(s.onB)).toEqual(neither);
      expect(await kept(s.onA)).toEqual(both);
      expect(await kept(s.legacy)).toEqual(both);
    });

    // A refresh on its way back when the tab signs out: the cookie it sends has
    // been replaced already. The server found no session with it, said ok, and
    // the session stayed valid for a month.
    it('logging out with a token a refresh has just replaced ends that session all the same', async () => {
      const s = await twoSessions();
      const [current] = await db
        .select({ hash: schema.sessions.refreshTokenHash })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, s.b.sessionId));
      expect(await rotateSession(s.b.sessionId, current!.hash)).not.toBeNull();
      const res = await app.request('/auth/logout', {
        method: 'POST',
        headers: { cookie: `${REFRESH_COOKIE_NAME}=${s.b.refreshToken}` },
      });
      expect(res.status).toBe(200);
      const [row] = await db
        .select({ revokedAt: schema.sessions.revokedAt })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, s.b.sessionId));
      expect(row!.revokedAt).not.toBeNull();
      expect(await kept(s.onB)).toEqual(neither);
      expect(await kept(s.onA)).toEqual(both);
    });

    // A tab that slept with a sign-out the server hadn't heard of: somebody
    // else is signed in there by the time it tells.
    it('logging out a session by its id: not the one that has the cookie since', async () => {
      const s = await twoSessions();
      const logOut = (session: bigint) =>
        app.request('/auth/logout', {
          method: 'POST',
          headers: { cookie: `${REFRESH_COOKIE_NAME}=${s.b.refreshToken}`, 'x-ended-session': session.toString() },
        });
      const late = await logOut(s.a.sessionId);
      expect(late.status).toBe(200);
      expect(late.headers.get('set-cookie')).toBeNull();
      expect(await kept(s.onB)).toEqual(both);
      expect(await kept(s.onA)).toEqual(both);
      expect((await call('GET', '/users/@me', s.b.token)).status).toBe(200);

      const res = await logOut(s.b.sessionId);
      expect(res.headers.get('set-cookie')).toMatch(new RegExp(`^${REFRESH_COOKIE_NAME}=;`));
      expect(await kept(s.onB)).toEqual(neither);
      expect((await call('GET', '/users/@me', s.b.token)).status).toBe(401);
    });

    // A sign-out that never arrived: the next person signs in with the cookie
    // of the last one still in the browser.
    it('somebody else signing in there: what the session registered that was signed out before', async () => {
      const s = await twoSessions();
      const next = await createUser();
      await db
        .update(schema.users)
        .set({ passwordHash: await hashPassword('Next-Passw0rd!') })
        .where(eq(schema.users.id, next));
      const headers = (cookie: string, ended?: bigint) => ({
        'content-type': 'application/json',
        cookie: `${REFRESH_COOKIE_NAME}=${cookie}`,
        ...(ended ? { 'x-ended-session': ended.toString() } : {}),
      });
      const signIn = (password: string, ended?: bigint) =>
        app.request('/auth/login', {
          method: 'POST',
          headers: headers(s.b.refreshToken, ended),
          body: JSON.stringify({ email: `u-${next}@test.local`, password }),
        });

      // Neither a wrong password ends it, nor a web app that was given a copy
      // of the cookie, nor whoever has signed out of another one.
      expect((await signIn('Wrong-Passw0rd!', s.b.sessionId)).status).toBe(401);
      expect((await signIn('Next-Passw0rd!')).status).toBe(200);
      expect((await signIn('Next-Passw0rd!', s.a.sessionId)).status).toBe(200);
      expect(await kept(s.onB)).toEqual(both);
      expect((await call('GET', '/users/@me', s.b.token)).status).toBe(200);

      const res = await signIn('Next-Passw0rd!', s.b.sessionId);
      expect(res.status).toBe(200);
      expect(await kept(s.onB)).toEqual(neither);
      expect(await kept(s.onA)).toEqual(both);
      expect((await call('GET', '/users/@me', s.b.token)).status).toBe(401);
      expect((await call('GET', '/users/@me', s.a.token)).status).toBe(200);
      const { accessToken } = (await res.json()) as { accessToken: string };
      expect((await call('GET', '/users/@me', accessToken)).status).toBe(200);
      const cookie = new RegExp(`${REFRESH_COOKIE_NAME}=([^;]+)`).exec(res.headers.get('set-cookie') ?? '')?.[1];
      expect((await app.request('/auth/refresh', { method: 'POST', headers: { cookie: `${REFRESH_COOKIE_NAME}=${cookie}` } })).status).toBe(200);

      // Every way in: a code redeemed there ends that session in turn.
      const { code } = (await (await call('POST', '/auth/quick-login/create', accessToken)).json()) as { code: string };
      const redeemed = await app.request('/auth/quick-login/redeem', {
        method: 'POST',
        headers: headers(s.a.refreshToken, s.a.sessionId),
        body: JSON.stringify({ code }),
      });
      expect(redeemed.status).toBe(200);
      expect(await kept(s.onA)).toEqual(neither);
    });

    it('a refresh token caught being reused: what its session registered', async () => {
      const s = await twoSessions();
      // B's refresh token is rotated, and the superseded one turns up again
      // well past the grace window: treated as stolen, B is revoked.
      const [row] = await db
        .select({ hash: schema.sessions.refreshTokenHash })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, s.b.sessionId));
      expect(await rotateSession(s.b.sessionId, row!.hash)).not.toBeNull();
      await db
        .update(schema.sessions)
        .set({ lastUsedAt: new Date(Date.now() - 10 * 60_000) })
        .where(eq(schema.sessions.id, s.b.sessionId));
      const minted = await call('POST', '/auth/quick-login/create', s.b.token);
      const { code } = (await minted.json()) as { code: string };

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: { cookie: `${REFRESH_COOKIE_NAME}=${s.b.refreshToken}`, 'user-agent': 'test' },
      });
      expect(res.status).toBe(401);

      expect(await kept(s.onB)).toEqual(neither);
      expect(await kept(s.onA)).toEqual(both);
      // The code would let the thief straight back in.
      const redeemed = await app.request('/auth/quick-login/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      expect(redeemed.status).toBe(400);
    });

    // All of them, this session's too: one planted with a token copied from
    // this very device is bound to it like the device's own. The device has
    // said it registers again; the web finds its endpoint among the dropped.
    it('a password change that signs the other sessions out: every one, for this device to register again', async () => {
      const s = await twoSessions();

      const res = await call('POST', '/users/@me/password', s.a.token, {
        currentPassword: 'Old-Passw0rd!bound',
        newPassword: 'New-Passw0rd!bound',
        registersPushAgain: true,
      });
      expect(res.status).toBe(200);

      expect(await kept(s.onB)).toEqual(neither);
      expect(await kept(s.legacy)).toEqual(neither);
      expect(await kept(s.onA)).toEqual(neither);
      expect(await counts(s.bystander)).toEqual({ pushSubs: 1, deviceTokens: 3 });
      const again = await call('POST', '/users/@me/push-subscriptions', s.a.token, subscription(s.onA.web));
      expect(again.status).toBe(200);
      expect((await kept(s.onA)).web).toBe(true);
    });

    it('an app that doesn’t say it registers again keeps its own, and only its own', async () => {
      const [s, t] = [await twoSessions(), await twoSessions()];
      const changed = await call('POST', '/users/@me/password', s.a.token, {
        currentPassword: 'Old-Passw0rd!bound',
        newPassword: 'New-Passw0rd!bound',
      });
      expect(changed.status).toBe(200);
      expect((await call('DELETE', '/users/@me/sessions', t.a.token)).status).toBe(200);
      for (const u of [s, t]) {
        expect(await kept(u.onA)).toEqual(both);
        expect(await kept(u.onB)).toEqual(neither);
        // From before they were bound: could be anybody's.
        expect(await kept(u.legacy)).toEqual(neither);
      }
    });

    it('a password change that leaves the other sessions signed in keeps everything', async () => {
      const s = await twoSessions();

      const res = await call('POST', '/users/@me/password', s.a.token, {
        currentPassword: 'Old-Passw0rd!bound',
        newPassword: 'New-Passw0rd!bound',
        revokeOtherSessions: false,
      });
      expect(res.status).toBe(200);

      expect(await kept(s.onA)).toEqual(both);
      expect(await kept(s.onB)).toEqual(both);
      expect(await kept(s.legacy)).toEqual(both);
    });

    it('log out everywhere: every one, for this device to register again', async () => {
      const s = await twoSessions();

      const res = await call('DELETE', '/users/@me/sessions?registersPushAgain=true', s.a.token);
      expect(res.status).toBe(200);

      expect(await kept(s.onB)).toEqual(neither);
      expect(await kept(s.legacy)).toEqual(neither);
      expect(await kept(s.onA)).toEqual(neither);
      expect(await counts(s.bystander)).toEqual({ pushSubs: 1, deviceTokens: 3 });

      // This session stays; the other is revoked.
      const rows = await db
        .select({ id: schema.sessions.id, revokedAt: schema.sessions.revokedAt })
        .from(schema.sessions)
        .where(eq(schema.sessions.userId, s.user));
      const revoked = new Map(rows.map((r) => [r.id, r.revokedAt !== null]));
      expect(revoked.get(s.a.sessionId)).toBe(false);
      expect(revoked.get(s.b.sessionId)).toBe(true);
    });

    it('staff sign-out: everything the account registered', async () => {
      const s = await twoSessions();
      const staff = await createUser();
      await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, staff));

      const res = await call(
        'POST',
        `/api/v1/admin/users/${s.user}/logout`,
        (await login(staff)).token,
      );
      expect(res.status).toBe(200);

      expect(await kept(s.onA)).toEqual(neither);
      expect(await kept(s.onB)).toEqual(neither);
      expect(await kept(s.legacy)).toEqual(neither);
      expect(await counts(s.bystander)).toEqual({ pushSubs: 1, deviceTokens: 3 });
    });
  });

  describe('Web Push endpoints a sign-out dropped', () => {
    async function dropped(who: Login): Promise<string[]> {
      const res = await call('GET', '/users/@me/push-subscriptions', who.token);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { droppedEndpointHashes: string[] };
      return [...body.droppedEndpointHashes].sort();
    }
    const hashes = (...endpoints: string[]) => endpoints.map(sha).sort();

    it('log out everywhere lists what it dropped, to this account only, until it registers again', async () => {
      const s = await twoSessions();
      expect(await dropped(s.a)).toEqual([]);

      const everywhere = '/users/@me/sessions?registersPushAgain=true';
      expect((await call('DELETE', everywhere, s.a.token)).status).toBe(200);
      expect(await dropped(s.a)).toEqual(hashes(s.onA.web, s.onB.web, s.legacy.web));
      expect(await dropped(await login(s.bystander))).toEqual([]);

      // The old browser signs in again and registers: no longer dropped.
      const back = await login(s.user);
      const res = await call('POST', '/users/@me/push-subscriptions', back.token, subscription(s.legacy.web));
      expect(res.status).toBe(200);
      expect(await dropped(back)).toEqual(hashes(s.onA.web, s.onB.web));
    });

    it('one session revoked, a reset and staff sign-out are remembered too', async () => {
      const s = await twoSessions();
      expect((await call('DELETE', `/users/@me/sessions/${s.b.sessionId}`, s.a.token)).status).toBe(200);
      expect(await dropped(s.a)).toEqual(hashes(s.onB.web));

      // A reset drops everything, this session's included.
      await db.transaction((tx) => deleteAllPushRegistrations(tx, s.user));
      expect(await dropped(s.a)).toEqual(hashes(s.onA.web, s.onB.web, s.legacy.web));

      const t = await twoSessions();
      const staff = await createUser();
      await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, staff));
      const res = await call('POST', `/api/v1/admin/users/${t.user}/logout`, (await login(staff)).token);
      expect(res.status).toBe(200);
      expect(await dropped(await login(t.user))).toEqual(hashes(t.onA.web, t.onB.web, t.legacy.web));
    });

    it('a device removed from the list is not one to take back, nor is an entry left for it', async () => {
      const user = await createUser();
      const here = await login(user);
      const there = await login(user);
      const device = await registerDevice(there, `removed-${user}`, 'ios');
      // An entry next to the live row, as a registration racing a sign-out leaves.
      await db
        .insert(schema.droppedPushEndpoints)
        .values({ userId: user, endpointHash: sha(device.web) });
      expect(await dropped(here)).toEqual(hashes(device.web));

      const row = await endpointRow(device.web);
      const res = await call('DELETE', `/users/@me/push-subscriptions/${row!.id}`, here.token);
      expect(res.status).toBe(200);
      expect(await dropped(here)).toEqual([]);
      // Signing that session out later finds no row, so remembers nothing.
      expect((await call('DELETE', `/users/@me/sessions/${there.sessionId}`, here.token)).status).toBe(200);
      expect(await dropped(here)).toEqual([]);
    });

    it('registering the endpoint, for any account, forgets every account’s older claim to it', async () => {
      const a = await createUser();
      const b = await createUser();
      const endpoint = `https://push.example/shared-${a}`;
      await db.insert(schema.droppedPushEndpoints).values([
        { userId: a, endpointHash: sha(endpoint) },
        { userId: b, endpointHash: sha(endpoint) },
      ]);
      const asB = await login(b);
      const res = await call('POST', '/users/@me/push-subscriptions', asB.token, subscription(endpoint));
      expect(res.status).toBe(200);
      // A can't take back what B registered since (a shared computer).
      expect(await dropped(await login(a))).toEqual([]);
      expect(await dropped(asB)).toEqual([]);
    });

    it('a registration from a session ended meanwhile is undone, and stays one to take back', async () => {
      const user = await createUser();
      const me = await login(user);
      const ended = await login(user);
      const already = `https://push.example/already-${user}`;
      const fresh = `https://push.example/fresh-${user}`;
      await db
        .insert(schema.droppedPushEndpoints)
        .values({ userId: user, endpointHash: sha(already) });
      // Revoked in the database, the access token not yet refused.
      await revokeInDbOnly(ended.sessionId);
      for (const endpoint of [already, fresh]) {
        const res = await call('POST', '/users/@me/push-subscriptions', ended.token, subscription(endpoint));
        expect(res.status).toBe(401);
        expect(await endpointRow(endpoint)).toBeUndefined();
      }
      // The entry it had is kept, and the one it wrote is remembered, as the
      // revoke would have had it found the row.
      expect(await dropped(me)).toEqual(hashes(already, fresh));
    });

    it('one that is too late goes also when it can’t be remembered', async () => {
      const user = await createUser();
      const ended = await login(user);
      await revokeInDbOnly(ended.sessionId);
      const endpoint = `https://push.example/unremembered-${user}`;
      const refuse = sql.raw(`refuse_${user}`);
      await db.execute(sql`CREATE FUNCTION ${refuse}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$`);
      await db.execute(sql`CREATE TRIGGER ${refuse} BEFORE INSERT ON dropped_push_endpoints FOR EACH ROW WHEN (NEW.user_id = ${sql.raw(`${user}`)}) EXECUTE FUNCTION ${refuse}()`);
      try {
        await call('POST', '/users/@me/push-subscriptions', ended.token, subscription(endpoint));
        expect(await endpointRow(endpoint)).toBeUndefined();
      } finally {
        await db.execute(sql`DROP FUNCTION ${refuse} CASCADE`);
      }
    });

    it('a reset that deletes the row while it is being registered keeps its entry', async () => {
      const user = await createUser();
      const { sessionId } = await login(user);
      const endpoint = `https://push.example/raced-${user}`;
      const row = await upsertSubscription({ userId: user, sessionId, endpoint, p256dh: 'p', auth: 'a' });
      await db.transaction((tx) => deleteAllPushRegistrations(tx, user));
      // The route's next step finds its row gone, and leaves the reset's entry.
      await forgetDroppedWhileRegistered(row.id, endpoint);
      expect(await dropped(await login(user))).toEqual(hashes(endpoint));

      // With the row there, the older entry goes.
      const again = await upsertSubscription({ userId: user, sessionId, endpoint, p256dh: 'p', auth: 'a' });
      await forgetDroppedWhileRegistered(again.id, endpoint);
      expect(await dropped(await login(user))).toEqual([]);

      // And when the reset is still on its way, over an entry that was there
      // before: the forgetting waits for it, and then finds the row gone.
      const raced = await upsertSubscription({ userId: user, sessionId, endpoint, p256dh: 'p', auth: 'a' });
      await db
        .insert(schema.droppedPushEndpoints)
        .values({ userId: user, endpointHash: sha(endpoint) });
      let forgetting!: Promise<void>;
      await db.transaction(async (tx) => {
        await deleteAllPushRegistrations(tx, user);
        forgetting = forgetDroppedWhileRegistered(raced.id, endpoint);
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      await forgetting;
      expect(await dropped(await login(user))).toEqual(hashes(endpoint));
    });

    it('undoing an ended session’s registration leaves the row to a session that registered it since', async () => {
      const user = await createUser();
      const ended = await login(user);
      const live = await login(user);
      const endpoint = `https://push.example/rebound-${user}`;
      const keys = { p256dh: 'p', auth: 'a' };
      const row = await upsertSubscription({ userId: user, sessionId: ended.sessionId, endpoint, ...keys });
      await upsertSubscription({ userId: user, sessionId: live.sessionId, endpoint, ...keys });
      await dropSubscriptionOfEndedSession({ userId: user, sessionId: ended.sessionId, id: row.id, endpoint });
      expect((await endpointRow(endpoint))?.sessionId).toBe(live.sessionId);
    });

    it('an endpoint the push service reports gone is forgotten for every account', async () => {
      const a = await createUser();
      const b = await createUser();
      const endpoint = `https://push.example/dead-${a}`;
      await db.insert(schema.droppedPushEndpoints).values([
        { userId: a, endpointHash: sha(endpoint) },
        { userId: b, endpointHash: sha(endpoint) },
      ]);
      await deleteByEndpoint(endpoint);
      const left = await db
        .select({ userId: schema.droppedPushEndpoints.userId })
        .from(schema.droppedPushEndpoints)
        .where(eq(schema.droppedPushEndpoints.endpointHash, sha(endpoint)));
      expect(left).toEqual([]);
    });

    it('is listed for 60 days, then purged', async () => {
      const user = await createUser();
      const me = await login(user);
      const day = 24 * 60 * 60_000;
      const recent = `https://push.example/recent-${user}`;
      const stale = `https://push.example/stale-${user}`;
      await db.insert(schema.droppedPushEndpoints).values([
        { userId: user, endpointHash: sha(recent), droppedAt: new Date(Date.now() - 59 * day) },
        { userId: user, endpointHash: sha(stale), droppedAt: new Date(Date.now() - 61 * day) },
      ]);
      expect(DROPPED_PUSH_ENDPOINT_TTL_MS).toBe(60 * day);
      expect(await dropped(me)).toEqual(hashes(recent));

      expect(await purgeDroppedPushEndpoints()).toBeGreaterThanOrEqual(1);
      const left = await db
        .select({ endpointHash: schema.droppedPushEndpoints.endpointHash })
        .from(schema.droppedPushEndpoints)
        .where(eq(schema.droppedPushEndpoints.userId, user));
      expect(left.map((r) => r.endpointHash)).toEqual([sha(recent)]);
    });
  });

  // Remembering every endpoint in one INSERT passed Postgres's parameter limit
  // at 21,845 of them, and took the sign-out, reset or ban down with it: the
  // session stayed in, and its endpoints kept the account's notifications.
  describe('a session that registered endpoints without end', () => {
    const FLOOD = 22_000;

    /** An account signed in twice, one session with FLOOD endpoints (written
     *  straight to the table, as before there was a cap). */
    async function flooded() {
      const user = await createUser();
      const me = await login(user);
      const thief = await login(user);
      const base = nextSnowflake();
      await db.execute(sql`
        INSERT INTO push_subscriptions (id, user_id, session_id, endpoint, p256dh, auth)
        SELECT ${base.toString()}::bigint + g, ${user.toString()}::bigint, ${thief.sessionId.toString()}::bigint,
               ${`https://push.example/flood-${user}/`}::text || g, 'p', 'a'
        FROM generate_series(1, ${FLOOD}::int) g`);
      expect((await counts(user)).pushSubs).toBe(FLOOD);
      return { user, me, thief };
    }
    async function rememberedFor(user: bigint): Promise<number> {
      const rows = await db
        .select({ endpointHash: schema.droppedPushEndpoints.endpointHash })
        .from(schema.droppedPushEndpoints)
        .where(eq(schema.droppedPushEndpoints.userId, user));
      return rows.length;
    }

    it('is signed out like any other, and only its newest endpoints are remembered', async () => {
      const s = await flooded();
      const res = await call('DELETE', `/users/@me/sessions/${s.thief.sessionId}`, s.me.token);
      expect(res.status).toBe(200);
      expect((await counts(s.user)).pushSubs).toBe(0);
      expect(await rememberedFor(s.user)).toBe(DROPPED_PUSH_ENDPOINTS_MAX);
      const newest = sha(`https://push.example/flood-${s.user}/${FLOOD}`);
      const list = await call('GET', '/users/@me/push-subscriptions', s.me.token);
      const { droppedEndpointHashes } = (await list.json()) as { droppedEndpointHashes: string[] };
      expect(droppedEndpointHashes).toHaveLength(DROPPED_PUSH_ENDPOINTS_MAX);
      expect(droppedEndpointHashes).toContain(newest);
    });

    it('so it is by signing out everywhere else, a password reset and a ban', async () => {
      const everywhere = await flooded();
      expect((await call('DELETE', '/users/@me/sessions', everywhere.me.token)).status).toBe(200);
      expect((await counts(everywhere.user)).pushSubs).toBe(0);

      const reset = await flooded();
      await db.transaction((tx) => deleteAllPushRegistrations(tx, reset.user));
      expect((await counts(reset.user)).pushSubs).toBe(0);

      const banned = await flooded();
      const staff = await createUser();
      await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, staff));
      const res = await call(
        'POST',
        `/api/v1/admin/users/${banned.user}/ban`,
        (await login(staff)).token,
        { reason: 'flood' },
      );
      expect(res.status).toBe(200);
      expect((await counts(banned.user)).pushSubs).toBe(0);
    });

    it('is signed out even when its endpoints can’t be remembered at all', async () => {
      const user = await createUser();
      await seedPush(user);
      await db.transaction(async (tx) => {
        const broken = new Proxy(tx, {
          get(target, key) {
            if (key === 'transaction') return () => Promise.reject(new Error('insert failed'));
            const value: unknown = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        await deleteAllPushRegistrations(broken, user);
      });
      expect(await counts(user)).toEqual({ pushSubs: 0, deviceTokens: 0 });
      expect(await rememberedFor(user)).toBe(0);
    });

    it('keeps only its latest registrations, and never pushes out another session’s', async () => {
      const user = await createUser();
      const other = await login(user);
      const onOther = await registerDevice(other, `other-${user}`, 'ios');
      const me = await login(user);
      const devices: Device[] = [];
      for (let i = 0; i < PUSH_REGISTRATIONS_PER_SESSION + 3; i++) {
        devices.push(await registerDevice(me, `many-${i}`, 'ios'));
      }
      for (const old of devices.slice(0, 3)) expect(await kept(old)).toEqual(neither);
      for (const recent of devices.slice(3)) expect(await kept(recent)).toEqual(both);
      expect(await kept(onOther)).toEqual(both);
      // Pushed out by its own session, not signed out: nothing to take back.
      expect(await rememberedFor(user)).toBe(0);
    });

    it('nor can an account pile them up over many sign-ins, live or remembered', async () => {
      const user = await createUser();
      const rounds = Math.ceil((DROPPED_PUSH_ENDPOINTS_MAX + 20) / PUSH_REGISTRATIONS_PER_SESSION);
      let last: Device | undefined;
      for (let r = 0; r < rounds; r++) {
        const { sessionId } = await login(user);
        for (let i = 0; i < PUSH_REGISTRATIONS_PER_SESSION; i++) {
          const key = `pile-${user}-${r}-${i}`;
          await upsertSubscription({ userId: user, sessionId, endpoint: `https://push.example/${key}`, p256dh: 'p', auth: 'a' });
          await upsertDeviceToken({ userId: user, sessionId, token: key, platform: 'ios' });
          last = { web: `https://push.example/${key}`, native: key } as Device;
        }
        await trimSubscriptions(user, sessionId);
        await trimDeviceTokens(user, sessionId);
        if (r === rounds - 1) break;
        if (r % 2 === 1) await deleteSessionPushRegistrations(sessionId);
      }
      const live = await counts(user);
      expect(live.pushSubs).toBeLessThanOrEqual(PUSH_REGISTRATIONS_PER_ACCOUNT);
      expect(live.deviceTokens).toBeLessThanOrEqual(PUSH_REGISTRATIONS_PER_ACCOUNT);
      expect(await kept(last!)).toEqual(both);
      // Signed out a few at a time, and all at once.
      for (let r = 0; r < rounds; r++) {
        const { sessionId } = await login(user);
        for (let i = 0; i < PUSH_REGISTRATIONS_PER_SESSION; i++) {
          await upsertSubscription({ userId: user, sessionId, endpoint: `https://push.example/out-${user}-${r}-${i}`, p256dh: 'p', auth: 'a' });
        }
        await deleteSessionPushRegistrations(sessionId);
      }
      expect(await rememberedFor(user)).toBe(DROPPED_PUSH_ENDPOINTS_MAX);
    });

    it('and the routes see to it, whichever way a registration ends', async () => {
      const user = await createUser();
      let last!: Device;
      const sessions = PUSH_REGISTRATIONS_PER_ACCOUNT / PUSH_REGISTRATIONS_PER_SESSION + 1;
      for (let s = 0; s < sessions; s++) {
        const me = await login(user);
        for (let i = 0; i < PUSH_REGISTRATIONS_PER_SESSION; i++) {
          last = await registerDevice(me, `route-${s}-${i}`, 'ios');
        }
      }
      expect(await counts(user)).toEqual({
        pushSubs: PUSH_REGISTRATIONS_PER_ACCOUNT,
        deviceTokens: PUSH_REGISTRATIONS_PER_ACCOUNT,
      });
      expect(await kept(last)).toEqual(both);

      // Undone, as its session had ended: it is remembered in place of the oldest.
      const longAgo = new Date(Date.now() - 60_000);
      await db.insert(schema.droppedPushEndpoints).values(
        Array.from({ length: DROPPED_PUSH_ENDPOINTS_MAX }, (_, i) => ({
          userId: user,
          endpointHash: sha(`before-${user}-${i}`),
          droppedAt: longAgo,
        })),
      );
      const ended = await login(user);
      await revokeInDbOnly(ended.sessionId);
      const endpoint = `https://push.example/ended-${user}`;
      expect((await call('POST', '/users/@me/push-subscriptions', ended.token, subscription(endpoint))).status).toBe(401);
      expect(await rememberedFor(user)).toBe(DROPPED_PUSH_ENDPOINTS_MAX);
      const list = await call('GET', '/users/@me/push-subscriptions', (await login(user)).token);
      const { droppedEndpointHashes } = (await list.json()) as { droppedEndpointHashes: string[] };
      expect(droppedEndpointHashes).toContain(sha(endpoint));
    });

    it('may register only so often, counted per session', async () => {
      const user = await createUser();
      const busy = await login(user);
      const other = await login(user);
      const again = () =>
        call('POST', '/users/@me/push-subscriptions', busy.token, subscription(`https://push.example/busy-${user}`));
      for (let i = 0; i < 60; i++) expect((await again()).status).toBe(200);
      expect((await again()).status).toBe(429);
      const res = await call(
        'POST',
        '/users/@me/push-subscriptions',
        other.token,
        subscription(`https://push.example/calm-${user}`),
      );
      expect(res.status).toBe(200);
    });
  });

  it('log out everywhere also voids a pending quick-login code', async () => {
    const user = await createUser();
    const elsewhere = await login(user);
    const here = await login(user);
    const minted = await call('POST', '/auth/quick-login/create', elsewhere.token);
    expect(minted.status).toBe(200);
    const { code } = (await minted.json()) as { code: string };

    expect((await call('DELETE', '/users/@me/sessions', here.token)).status).toBe(200);

    const redeemed = await app.request('/auth/quick-login/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(redeemed.status).toBe(400);
  });

  it('signing one device out voids the code it minted, or it would be back in without a password', async () => {
    const s = await twoSessions();
    const minted = await call('POST', '/auth/quick-login/create', s.b.token);
    const { code } = (await minted.json()) as { code: string };
    expect((await call('DELETE', `/users/@me/sessions/${s.b.sessionId}`, s.a.token)).status).toBe(200);
    const redeemed = await app.request('/auth/quick-login/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(redeemed.status).toBe(400);
  });

  it('so does a password change that signs the other sessions out', async () => {
    const s = await twoSessions();
    const minted = await call('POST', '/auth/quick-login/create', s.b.token);
    expect(minted.status).toBe(200);
    const { code } = (await minted.json()) as { code: string };

    const res = await call('POST', '/users/@me/password', s.a.token, {
      currentPassword: 'Old-Passw0rd!bound',
      newPassword: 'New-Passw0rd!bound',
    });
    expect(res.status).toBe(200);

    const redeemed = await app.request('/auth/quick-login/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(redeemed.status).toBe(400);
  });

  it('a session revoked in the database can’t mint a quick-login code', async () => {
    const user = await createUser();
    const { token, sessionId } = await login(user);
    await revokeInDbOnly(sessionId);
    expect((await call('POST', '/auth/quick-login/create', token)).status).toBe(401);
  });

  it('nor is one good that it had minted, though nobody has cancelled that', async () => {
    const user = await createUser();
    const { token, sessionId } = await login(user);
    const minted = await call('POST', '/auth/quick-login/create', token);
    const { code } = (await minted.json()) as { code: string };
    await revokeInDbOnly(sessionId);
    const redeemed = await app.request('/auth/quick-login/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(redeemed.status).toBe(400);
  });

  it('keeps a native token registered from a live session', async () => {
    const user = await createUser();
    const { token } = await login(user);
    const value = apnsToken();

    const res = await call('POST', '/users/@me/device-tokens', token, {
      token: value,
      platform: 'ios',
      label: 'iPhone',
    });
    expect(res.status).toBe(200);
    expect(await tokenValueExists(value)).toBe(true);
  });

  it('refuses, and removes, a native token registered from a session revoked meanwhile', async () => {
    const user = await createUser();
    const { token, sessionId } = await login(user);
    await revokeInDbOnly(sessionId);
    const value = apnsToken();

    const res = await call('POST', '/users/@me/device-tokens', token, {
      token: value,
      platform: 'ios',
    });
    expect(res.status).toBe(401);
    expect(await tokenValueExists(value)).toBe(false);
  });

  it('the same for a Web Push subscription', async () => {
    const user = await createUser();
    const live = await login(user);
    const stale = await login(user);
    await revokeInDbOnly(stale.sessionId);

    const kept = await call(
      'POST',
      '/users/@me/push-subscriptions',
      live.token,
      subscription(`https://push.example/live-${user}`),
    );
    expect(kept.status).toBe(200);
    const refused = await call(
      'POST',
      '/users/@me/push-subscriptions',
      stale.token,
      subscription(`https://push.example/stale-${user}`),
    );
    expect(refused.status).toBe(401);

    expect(await endpointsOf(user)).toEqual([`https://push.example/live-${user}`]);
  });

  it('a session a password reset revoked can’t register again, even if the blacklist missed it', async () => {
    const user = await createUser();
    const { token } = await login(user);
    const plain = `reset-${user}-${nextSnowflake()}`;
    await db.insert(schema.passwordResets).values({
      id: nextSnowflake(),
      userId: user,
      tokenHash: sha(plain),
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const reset = await app.request('/auth/reset-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: plain, newPassword: 'Sup3rSecret!reset' }),
    });
    expect(reset.status).toBe(200);

    // A fresh, empty blacklist: as if the store had failed open.
    __resetBlacklistStoreToMemory();
    const value = apnsToken();
    const res = await call('POST', '/users/@me/device-tokens', token, {
      token: value,
      platform: 'ios',
    });
    expect(res.status).toBe(401);
    expect(await tokenValueExists(value)).toBe(false);
  });

  it('a bot token can’t register a push target', async () => {
    const owner = await createUser();
    const botId = nextSnowflake();
    const botToken = `zkbot_test${botId}`;
    // Deleted with its owner (bot_owner_id cascades).
    await db.insert(schema.users).values({
      id: botId,
      email: `bot-${botId}@bots.zekktris.local`,
      emailVerified: true,
      username: `bot_${botId}`,
      displayName: 'Bot',
      passwordHash: 'bot-account-no-password-login',
      isBot: true,
      botOwnerId: owner,
      botTokenHash: sha(botToken),
    });
    const value = apnsToken();

    const res = await app.request('/users/@me/device-tokens', {
      method: 'POST',
      headers: { authorization: `Bot ${botToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ token: value, platform: 'ios' }),
    });
    expect(res.status).toBe(403);
    expect(await tokenValueExists(value)).toBe(false);
  });

  it('a token another account holds answers 409 and stays with that account', async () => {
    const owner = await createUser();
    const other = await createUser();
    const value = apnsToken();
    const mine = await login(owner);
    expect((await call('POST', '/users/@me/device-tokens', mine.token, { token: value, platform: 'ios' })).status).toBe(200);

    const res = await call('POST', '/users/@me/device-tokens', (await login(other)).token, {
      token: value,
      platform: 'ios',
    });
    expect(res.status).toBe(409);
    const [row] = await db
      .select({ userId: schema.apnsDeviceTokens.userId, sessionId: schema.apnsDeviceTokens.sessionId })
      .from(schema.apnsDeviceTokens)
      .where(eq(schema.apnsDeviceTokens.token, value));
    expect(row).toEqual({ userId: owner, sessionId: mine.sessionId });
  });

  it('lists the caller’s native tokens without their values', async () => {
    const user = await createUser();
    const other = await createUser();
    const mine = await seedPush(user);
    await seedPush(other);
    const { token } = await login(user);

    const res = await call('GET', '/users/@me/device-tokens', token);
    expect(res.status).toBe(200);
    const { deviceTokens } = (await res.json()) as {
      deviceTokens: Array<Record<string, unknown>>;
    };

    expect(deviceTokens).toHaveLength(3);
    const byId = new Map(deviceTokens.map((t) => [t.id, t]));
    for (const [seeded, platform, label] of [
      [mine.ios, 'ios', 'iPhone'],
      [mine.voip, 'ios_voip', 'iPhone'],
      [mine.android, 'android', 'Pixel'],
    ] as const) {
      const row = byId.get(seeded.id.toString());
      expect(row).toMatchObject({ platform, label, tokenHash: sha(seeded.token) });
      expect(typeof row?.createdAt).toBe('string');
      expect(typeof row?.lastUsedAt).toBe('string');
      // The token is a send address: never listed.
      expect(row?.token).toBeUndefined();
      expect(JSON.stringify(row)).not.toContain(seeded.token);
    }
  });

  it('removes one of the caller’s tokens by row id, and never another user’s', async () => {
    const user = await createUser();
    const other = await createUser();
    const mine = await seedPush(user);
    const theirs = await seedPush(other);
    const { token } = await login(user);

    const del = await call('DELETE', `/users/@me/device-tokens/${mine.android.id}`, token);
    expect(del.status).toBe(200);
    expect(await tokenRowExists(mine.android.id)).toBe(false);
    expect(await tokenRowExists(mine.ios.id)).toBe(true);

    // Someone else's id: a no-op success, their row stays.
    const foreign = await call('DELETE', `/users/@me/device-tokens/${theirs.ios.id}`, token);
    expect(foreign.status).toBe(200);
    expect(await tokenRowExists(theirs.ios.id)).toBe(true);
  });

  it('still removes a token by its value (the apps’ logout path)', async () => {
    const user = await createUser();
    const mine = await seedPush(user);
    const { token } = await login(user);

    const del = await call(
      'DELETE',
      `/users/@me/device-tokens/${encodeURIComponent(mine.android.token)}`,
      token,
    );
    expect(del.status).toBe(200);
    expect(await tokenRowExists(mine.android.id)).toBe(false);
    expect(await tokenRowExists(mine.voip.id)).toBe(true);
  });
});
