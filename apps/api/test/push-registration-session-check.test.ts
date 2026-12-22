/**
 * A push registration is bound to the session that registers it, and kept
 * only if that session is still live once it's written (keepIfSessionLive in
 * routes/users.ts). A revoke landing while the request is in flight, or a
 * revocation blacklist that failed open, must not leave a Web Push endpoint
 * or APNs/FCM token behind to keep receiving the account's notifications.
 *
 * DB-free: the session check and the push stores are stubbed here.
 * push-registrations-revoke.integration.test.ts runs it against Postgres.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  sessionLive: true,
  /** Called by the session check, to see where it comes. */
  checked: vi.fn(),
  upsertDeviceToken: vi.fn(
    async (input: { userId: bigint; sessionId: bigint; token: string; platform: string; label?: string | null }) => ({
      id: 111n,
      userId: input.userId,
      sessionId: input.sessionId,
      token: input.token,
      platform: input.platform,
      label: input.label ?? null,
      createdAt: new Date(),
      lastUsedAt: new Date(),
    }),
  ),
  upsertSubscription: vi.fn(
    async (input: {
      userId: bigint;
      sessionId: bigint;
      endpoint: string;
      p256dh: string;
      auth: string;
      label?: string | null;
    }) => ({
      id: 222n,
      userId: input.userId,
      sessionId: input.sessionId,
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      label: input.label ?? null,
      createdAt: new Date(),
      lastUsedAt: new Date(),
    }),
  ),
  deleteDeviceTokenById: vi.fn(async (_userId: bigint, _id: bigint) => true),
  forgetDroppedWhileRegistered: vi.fn(async (_id: bigint, _endpoint: string) => undefined),
  dropSubscriptionOfEndedSession: vi.fn(
    async (_reg: { userId: bigint; sessionId: bigint; id: bigint; endpoint: string }) => undefined,
  ),
  trimSubscriptions: vi.fn(async (_userId: bigint, _sessionId: bigint) => undefined),
  trimDeviceTokens: vi.fn(async (_userId: bigint, _sessionId: bigint) => undefined),
}));

vi.mock('../src/auth/middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/middleware')>();
  const { errors } = await import('../src/errors');
  return {
    ...actual,
    assertSessionLive: async () => {
      h.checked();
      if (!h.sessionLive) throw errors.tokenInvalid('Session revoked');
    },
  };
});

vi.mock('../src/services/apns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/apns')>();
  return { ...actual, initApns: async () => true };
});

vi.mock('../src/services/push', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/push')>();
  return {
    ...actual,
    isPushConfigured: () => true,
    upsertSubscription: h.upsertSubscription,
    upsertDeviceToken: h.upsertDeviceToken,
    deleteDeviceTokenById: h.deleteDeviceTokenById,
    forgetDroppedWhileRegistered: h.forgetDroppedWhileRegistered,
    dropSubscriptionOfEndedSession: h.dropSubscriptionOfEndedSession,
    trimSubscriptions: h.trimSubscriptions,
    trimDeviceTokens: h.trimDeviceTokens,
  };
});

import { usersRouter } from '../src/routes/users';
import { errorHandler } from '../src/middleware';
import { signAccessToken } from '../src/auth/tokens';
import { __resetBlacklistStoreToMemory } from '../src/auth/session-blacklist';

describe('a push registration is bound to its session and kept only while that session is live', () => {
  const app = new Hono();
  app.onError(errorHandler);
  app.route('/users', usersRouter);

  const userId = 4242n;
  const sessionId = 99n;
  let accessToken = '';
  const apnsToken = 'ab'.repeat(32); // 64 hex characters, like a real one

  beforeAll(async () => {
    __resetBlacklistStoreToMemory();
    accessToken = await signAccessToken({ userId, sessionId });
  });
  beforeEach(() => {
    h.sessionLive = true;
    h.upsertDeviceToken.mockClear();
    h.upsertSubscription.mockClear();
    h.deleteDeviceTokenById.mockClear();
    h.forgetDroppedWhileRegistered.mockClear();
    h.dropSubscriptionOfEndedSession.mockClear();
  });

  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('binds a native token to the registering session', async () => {
    const res = await post('/users/@me/device-tokens', { token: apnsToken, platform: 'ios_voip', label: 'iPhone' });
    expect(res.status).toBe(200);
    expect(h.upsertDeviceToken).toHaveBeenCalledWith({
      userId,
      sessionId,
      token: apnsToken,
      platform: 'ios_voip',
      label: 'iPhone',
    });
  });

  it('binds a Web Push subscription to the registering session', async () => {
    const res = await post('/users/@me/push-subscriptions', {
      endpoint: 'https://push.example/bound',
      keys: { p256dh: 'p', auth: 'a' },
      label: 'Mac · Chrome',
    });
    expect(res.status).toBe(200);
    expect(h.upsertSubscription).toHaveBeenCalledWith({
      userId,
      sessionId,
      endpoint: 'https://push.example/bound',
      p256dh: 'p',
      auth: 'a',
      label: 'Mac · Chrome',
    });
  });

  it('keeps a native token registered from a live session', async () => {
    const res = await post('/users/@me/device-tokens', { token: apnsToken, platform: 'ios' });
    expect(res.status).toBe(200);
    expect(h.deleteDeviceTokenById).not.toHaveBeenCalled();
  });

  it('removes the native token, and refuses, when the session was revoked meanwhile', async () => {
    h.sessionLive = false;
    const res = await post('/users/@me/device-tokens', { token: apnsToken, platform: 'ios' });
    expect(res.status).toBe(401);
    expect(h.deleteDeviceTokenById).toHaveBeenCalledWith(userId, 111n);
  });

  it('keeps a Web Push subscription registered from a live session', async () => {
    const res = await post('/users/@me/push-subscriptions', {
      endpoint: 'https://push.example/live',
      keys: { p256dh: 'p', auth: 'a' },
    });
    expect(res.status).toBe(200);
    expect(h.dropSubscriptionOfEndedSession).not.toHaveBeenCalled();
    // Registered again: no account's earlier claim to take it back stands.
    expect(h.forgetDroppedWhileRegistered).toHaveBeenCalledWith(222n, 'https://push.example/live');
    // Written, then forgotten, then checked: forgotten before the row is
    // there, another account's claim could be left standing next to it; after
    // the check, a sign-out landing in between would lose its entry.
    const order = [h.upsertSubscription, h.forgetDroppedWhileRegistered, h.checked].map(
      (step) => step.mock.invocationCallOrder.at(-1)!,
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('removes the Web Push subscription, and refuses, when the session was revoked meanwhile', async () => {
    h.sessionLive = false;
    const res = await post('/users/@me/push-subscriptions', {
      endpoint: 'https://push.example/stale',
      keys: { p256dh: 'p', auth: 'a' },
    });
    expect(res.status).toBe(401);
    // Deleted, and remembered as dropped like the revoke would have.
    expect(h.dropSubscriptionOfEndedSession).toHaveBeenCalledWith({
      userId,
      sessionId,
      id: 222n,
      endpoint: 'https://push.example/stale',
    });
  });
});
