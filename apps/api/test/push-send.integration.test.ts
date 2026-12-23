/**
 * Sending: the Web Push leg runs alongside the native ones, so an endpoint
 * that doesn't answer (anyone can register one) can't keep the phones of
 * everyone else in the channel from being notified, nor hold a place in every
 * fan-out for good.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  posts: [] as string[],
  last: null as { headers: Record<string, string>; body: Buffer } | null,
  /** The longest any post was allowed to take. */
  longest: 0,
  answer: (_url: string): Promise<number> => Promise.resolve(201),
  apns: [] as bigint[][],
  fcm: [] as bigint[][],
}));
vi.mock('../src/lib/publicPost', () => ({
  postPublic: (
    url: string,
    init: { headers: Record<string, string>; body: Buffer; timeoutMs: number },
  ) => {
    h.posts.push(url);
    h.last = init;
    h.longest = Math.max(h.longest, init.timeoutMs);
    return h.answer(url);
  },
}));
vi.mock('../src/services/apns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/apns')>()),
  sendToUserApns: async (id: bigint) => (h.apns.push([id]), 1),
  sendToUsersApns: async (ids: bigint[]) => (h.apns.push(ids), ids.length),
}));
vi.mock('../src/services/fcm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/fcm')>()),
  sendToUserFcm: async (id: bigint) => (h.fcm.push([id]), 0),
  sendToUsersFcm: async (ids: bigint[]) => (h.fcm.push(ids), 0),
}));

import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { generateVapidKeys } from '../src/lib/webPush';
import { initPush, sendToUser, sendToUsers, upsertSubscription } from '../src/services/push';
import { createSession } from '../src/auth/sessions';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping push-send tests — no database reachable');
}

// A real browser's keys, or there is no encrypting for it.
const KEYS = {
  p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
  auth: 'tBHItJI5svbpez7KI4CCXg',
};
async function browserOf(userId: bigint, name: string, keys = KEYS): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const endpoint = `https://push.example/${name}-${userId}`;
  await upsertSubscription({ userId, sessionId: session.id, endpoint, ...keys });
  return endpoint;
}
const PAYLOAD = { title: 'Hi', body: 'There' };

describe.runIf(dbReady)('sending push notifications', () => {
  beforeAll(() => {
    const keys = generateVapidKeys();
    env.VAPID_PUBLIC_KEY = keys.publicKey;
    env.VAPID_PRIVATE_KEY = keys.privateKey;
    initPush();
  });
  beforeEach(() => {
    h.posts.length = h.apns.length = h.fcm.length = 0;
    h.answer = () => Promise.resolve(201);
  });
  afterAll(async () => {
    vi.useRealTimers();
    await cleanupAll();
    await closeDb();
  });

  // web-push-lib.test.ts has the encryption itself, from every side.
  it('posts what that browser can read, signed by this server', async () => {
    const user = await createUser();
    const browser = createECDH('prime256v1');
    const auth = randomBytes(16);
    const keys = { p256dh: browser.generateKeys('base64url'), auth: auth.toString('base64url') };
    const endpoint = await browserOf(user, 'reads', keys);
    await sendToUser(user, PAYLOAD);
    expect(h.posts).toEqual([endpoint]);
    const { headers, body } = h.last!;
    expect(headers).toEqual({
      TTL: '2419200',
      Urgency: 'normal',
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      Authorization: expect.stringMatching(new RegExp(`^vapid t=\\S+, k=${env.VAPID_PUBLIC_KEY}$`)),
    });
    const claims = Buffer.from(headers.Authorization!.split('.')[1]!, 'base64url').toString();
    expect(JSON.parse(claims)).toMatchObject({
      aud: 'https://push.example',
      sub: `mailto:${env.VAPID_CONTACT_EMAIL ?? 'admin@example.com'}`,
    });
    const [salt, sender] = [body.subarray(0, 16), body.subarray(21, 86)];
    const derive = (secret: Buffer, salted: Buffer, info: string | Buffer, length: number) =>
      Buffer.from(hkdfSync('sha256', secret, salted, info, length));
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), browser.getPublicKey(), sender]);
    const secret = derive(browser.computeSecret(sender), auth, info, 32);
    const key = derive(secret, salt, 'Content-Encoding: aes128gcm\0', 16);
    const open = createDecipheriv('aes-128-gcm', key, derive(secret, salt, 'Content-Encoding: nonce\0', 12));
    open.setAuthTag(body.subarray(-16));
    const text = open.update(body.subarray(86, -16), undefined, 'utf8') + open.final('utf8');
    expect(text).toBe(`${JSON.stringify(PAYLOAD)}\u0002`);
  });

  it('counts every leg, and a gone browser is removed', async () => {
    const user = await createUser();
    const live = await browserOf(user, 'live');
    const gone = await browserOf(user, 'gone');
    h.answer = (url) => Promise.resolve(url === gone ? 410 : 201);
    expect(await sendToUser(user, PAYLOAD)).toBe(2); // one browser, one phone
    expect(h.posts.sort()).toEqual([gone, live].sort());
    // One that accepts and never answers would hold a place in every fan-out.
    expect(h.longest).toBeLessThanOrEqual(10_000);
    await vi.waitFor(async () => {
      const rows = await db
        .select({ endpoint: schema.pushSubscriptions.endpoint })
        .from(schema.pushSubscriptions)
        .where(eq(schema.pushSubscriptions.userId, user));
      expect(rows).toEqual([{ endpoint: live }]);
    });
  });

  it('phones are notified while a browser’s push service doesn’t answer', async () => {
    const [silent, other] = [await createUser(), await createUser()];
    await browserOf(silent, 'silent');
    let answer!: (status: number) => void;
    h.answer = () => new Promise((resolve) => (answer = resolve));
    const many = sendToUsers([silent, other], () => PAYLOAD);
    await vi.waitFor(() => expect(h.fcm).toEqual([[silent, other]]));
    expect(h.apns).toEqual([[silent, other]]);
    answer(201);
    expect(await many).toBe(3);
    const one = sendToUser(silent, PAYLOAD);
    await vi.waitFor(() => expect(h.fcm).toHaveLength(2));
    answer(201);
    expect(await one).toBe(2);
  });

  it('one slow moment counts once, however many sends it holds up, and never for a real push service', async () => {
    const user = await createUser();
    const { session } = await createSession({ userId: user, userAgent: 'test', ipAddress: null });
    const own = await browserOf(user, 'own');
    const google = `https://fcm.googleapis.com/fcm/send/${user}`;
    await upsertSubscription({ userId: user, sessionId: session.id, endpoint: google, ...KEYS });
    let now = 5_000_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const waiting: Array<(status: number) => void> = [];
      h.answer = () => new Promise((resolve) => waiting.push(resolve));
      const slowMoment = async (messages: number) => {
        const sends = Array.from({ length: messages }, () => sendToUser(user, PAYLOAD));
        await vi.waitFor(() => expect(waiting).toHaveLength(messages * 2));
        now += 7_000; // our own line is down for a moment
        waiting.splice(0).forEach((answer) => answer(201));
        await Promise.all(sends);
      };
      await slowMoment(5);
      await slowMoment(5);
      h.answer = () => Promise.resolve(201);
      h.posts.length = 0;
      await sendToUser(user, PAYLOAD);
      expect(h.posts.sort()).toEqual([google, own].sort());

      h.answer = () => new Promise((resolve) => waiting.push(resolve));
      for (let i = 0; i < 3; i++) await slowMoment(1);
      h.answer = () => Promise.resolve(201);
      h.posts.length = 0;
      await sendToUser(user, PAYLOAD);
      expect(h.posts).toEqual([google]);
    } finally {
      clock.mockRestore();
    }
  });

  it('one that is slow three times in a row is passed over for five minutes, then tried again', async () => {
    const user = await createUser();
    const endpoint = await browserOf(user, 'slow');
    const quick = await browserOf(user, 'quick');
    let now = 1_000_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      // Answered or not makes no difference: it held its place all the same.
      const slowly = async (url: string) => {
        if (url !== endpoint) return 201;
        const late = h.posts.length % 2 === 0;
        // Once the quick one is done, whichever began first: they share a clock.
        await new Promise((resolve) => setImmediate(resolve));
        now += 9_000;
        if (late) throw new DOMException('late', 'TimeoutError');
        return 201;
      };
      h.answer = slowly;
      const rounds = async (n: number) => {
        h.posts.length = 0;
        for (let i = 0; i < n; i++) await sendToUser(user, PAYLOAD);
        return h.posts.filter((u) => u === endpoint).length;
      };
      expect(await rounds(6)).toBe(3);
      expect(h.posts.filter((u) => u === quick)).toHaveLength(6);
      now += 5 * 60_000;
      expect(await rounds(3)).toBe(1); // still slow: back to rest
      now += 5 * 60_000;
      h.answer = () => Promise.resolve(201);
      expect(await rounds(5)).toBe(5);
    } finally {
      clock.mockRestore();
    }
  });
});
