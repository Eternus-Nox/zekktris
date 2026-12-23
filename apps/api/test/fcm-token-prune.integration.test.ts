/**
 * FCM token pruning (integration, with `fetch` mocked).
 *
 * FCM answers INVALID_ARGUMENT both for a bad registration token AND for a
 * bad message — most commonly "message too big" (a data payload over 4 KB).
 * fcm.ts used to delete the device token on ANY INVALID_ARGUMENT, so one
 * oversized notification silently unregistered a working Android phone until
 * the app re-registered. Now only an error about the token itself (or a
 * 404 / UNREGISTERED) prunes it.
 */
import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';

// FCM must be configured before env.ts is read: set it, then import.
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
process.env.FCM_PROJECT_ID = 'zekktris-test';
process.env.FCM_CLIENT_EMAIL = 'push@zekktris-test.iam.gserviceaccount.com';
process.env.FCM_PRIVATE_KEY = privateKey;

const { eq } = await import('drizzle-orm');
const { db, schema } = await import('../src/db');
const { nextSnowflake } = await import('../src/snowflake');
const { sendToUserFcm } = await import('../src/services/fcm');
const { createUser, cleanupAll } = await import('./seed');
const { probeDb, closeDb } = await import('./db-available');
const { decodeJwt } = await import('./helpers/jwt');

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping FCM token-prune tests — no database reachable');
}

/** Mock fetch: the OAuth exchange succeeds; every FCM send answers `send`. */
function mockFcm(send: { status: number; body: unknown }) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify(send.body), { status: send.status });
    }),
  );
}

async function androidToken(userId: bigint): Promise<string> {
  const token = `fcm-${nextSnowflake()}`;
  await db.insert(schema.apnsDeviceTokens).values({ id: nextSnowflake(), userId, token, platform: 'android' });
  return token;
}
async function tokenExists(token: string): Promise<boolean> {
  const rows = await db
    .select({ token: schema.apnsDeviceTokens.token })
    .from(schema.apnsDeviceTokens)
    .where(eq(schema.apnsDeviceTokens.token, token));
  return rows.length > 0;
}
const PAYLOAD = { title: 'Ari', body: 'hi', kind: 'message' as const, data: { channelId: '1' } };

describe.runIf(dbReady)('FCM token pruning (integration)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  // Goes first: what Google answers here is kept for the other tests.
  it('asks Google for access with the key from the settings, and sends with it', async () => {
    const u = await createUser();
    await androidToken(u);
    mockFcm({ status: 200, body: {} });
    expect(await sendToUserFcm(u, PAYLOAD)).toBe(1);

    const [login, message] = vi.mocked(fetch).mock.calls;
    const assertion = (login![1]!.body as URLSearchParams).get('assertion')!;
    const { iat, exp, ...rest } = decodeJwt(assertion);
    expect(rest).toEqual({
      iss: 'push@zekktris-test.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
    });
    // Google allows an hour at most.
    expect(exp - iat).toBe(3600);
    expect(Math.abs(iat - Date.now() / 1000)).toBeLessThan(60);
    const [head, claims, signature] = assertion.split('.');
    const signed = Buffer.from(`${head}.${claims}`);
    expect(verify('sha256', signed, publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);
    expect(message![1]!.headers).toMatchObject({ authorization: 'Bearer ya29.test' });
  });

  it('keeps the token when FCM rejects the MESSAGE (too big) with INVALID_ARGUMENT', async () => {
    const u = await createUser();
    const token = await androidToken(u);
    mockFcm({
      status: 400,
      body: {
        error: {
          code: 400,
          message: 'Request contains an invalid argument.',
          status: 'INVALID_ARGUMENT',
          details: [
            { '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'INVALID_ARGUMENT' },
            {
              '@type': 'type.googleapis.com/google.rpc.BadRequest',
              fieldViolations: [{ field: 'message.data', description: 'Message is too big' }],
            },
          ],
        },
      },
    });
    expect(await sendToUserFcm(u, PAYLOAD)).toBe(0);
    // The prune is fire-and-forget: give it time to (not) happen.
    await new Promise((r) => setTimeout(r, 200));
    expect(await tokenExists(token)).toBe(true);
  });

  it('prunes the token when INVALID_ARGUMENT is about the registration token', async () => {
    const u = await createUser();
    const token = await androidToken(u);
    mockFcm({
      status: 400,
      body: {
        error: {
          code: 400,
          message: 'The registration token is not a valid FCM registration token',
          status: 'INVALID_ARGUMENT',
        },
      },
    });
    expect(await sendToUserFcm(u, PAYLOAD)).toBe(0);
    await vi.waitFor(async () => {
      expect(await tokenExists(token)).toBe(false);
    });
  });

  it('prunes an UNREGISTERED token and keeps one on a transient failure', async () => {
    const u = await createUser();
    const dead = await androidToken(u);
    mockFcm({
      status: 404,
      body: { error: { code: 404, status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } },
    });
    await sendToUserFcm(u, PAYLOAD);
    await vi.waitFor(async () => {
      expect(await tokenExists(dead)).toBe(false);
    });

    const v = await createUser();
    const alive = await androidToken(v);
    mockFcm({ status: 503, body: { error: { code: 503, status: 'UNAVAILABLE' } } });
    await sendToUserFcm(v, PAYLOAD);
    await new Promise((r) => setTimeout(r, 200));
    expect(await tokenExists(alive)).toBe(true);
  });
});
