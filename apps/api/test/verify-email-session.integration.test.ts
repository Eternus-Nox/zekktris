/**
 * POST /auth/verify-email only verifies from the account's own session.
 *
 * Anyone can register an address they don't own and have a verification link
 * mailed to it. If its owner's click alone verified it, the squatter's account
 * would stop counting as never verified, and the owner's password reset would
 * no longer reclaim it. So: signed out, 401 SIGN_IN_TO_VERIFY; signed in as
 * another account, 403 WRONG_ACCOUNT; neither uses the link up.
 *
 * Also pins what POST /auth/resend-verification answers, which the apps show
 * next to the EMAIL_NOT_VERIFIED error on accepting a guardian request.
 *
 * Mail is captured instead of sent.
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';

const { mail } = vi.hoisted(() => ({
  mail: {
    configured: true,
    fail: false,
    verifications: [] as string[],
    /** Each mail's alreadyVerified: the copy for an account already in use. */
    inUse: [] as boolean[],
  },
}));

vi.mock('../src/services/email', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/email')>();
  return {
    ...real,
    isEmailConfigured: () => mail.configured,
    sendEmailVerification: async (args: { to: string; alreadyVerified?: boolean }) => {
      if (mail.fail) throw new Error('smtp down');
      mail.verifications.push(args.to);
      mail.inUse.push(args.alreadyVerified === true);
    },
  };
});

import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { errorHandler } from '../src/middleware';
import { authRouter } from '../src/routes/auth';
import { createBot } from '../src/services/bots';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping verify-email session tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/auth', authRouter);

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function tokenFor(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: null, ipAddress: null });
  return signAccessToken({ userId, sessionId: session.id });
}

/** A verification link for the account, as issueEmailVerification stores it. */
async function seedLink(userId: bigint, expiresInMs = 3600_000): Promise<string> {
  const plain = `verify-${userId}-${nextSnowflake()}`;
  await db.insert(schema.emailVerifications).values({
    id: nextSnowflake(),
    userId,
    tokenHash: sha(plain),
    expiresAt: new Date(Date.now() + expiresInMs),
  });
  return plain;
}

function verify(token: string, access?: string) {
  return app.request('/auth/verify-email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(access ? { authorization: `Bearer ${access}` } : {}),
    },
    body: JSON.stringify({ token }),
  });
}

async function verified(userId: bigint): Promise<boolean> {
  const [u] = await db
    .select({ emailVerified: schema.users.emailVerified })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return u!.emailVerified;
}

async function linkUsed(plain: string): Promise<boolean> {
  const [row] = await db
    .select({ usedAt: schema.emailVerifications.usedAt })
    .from(schema.emailVerifications)
    .where(eq(schema.emailVerifications.tokenHash, sha(plain)));
  return row!.usedAt !== null;
}

async function errorOf(res: Response): Promise<{ code: string; message: string }> {
  return ((await res.json()) as { error: { code: string; message: string } }).error;
}

function resend(access: string) {
  return app.request('/auth/resend-verification', {
    method: 'POST',
    headers: { authorization: `Bearer ${access}` },
  });
}

describe.runIf(dbReady)('email verification', () => {
  beforeEach(() => {
    __setRateLimitRedis(null); // in-memory limiter, independent of REDIS_URL
    mail.configured = true;
    mail.fail = false;
    mail.verifications.length = 0;
    mail.inUse.length = 0;
  });

  afterAll(async () => {
    __setRateLimitRedis(undefined);
    await cleanupAll();
    await closeDb();
  });

  describe('POST /auth/verify-email', () => {
    it('signed out: asks to sign in, and leaves the link for later', async () => {
      const owner = await createUser();
      const link = await seedLink(owner);

      const res = await verify(link);
      expect(res.status).toBe(401);
      expect(await errorOf(res)).toEqual({
        code: 'SIGN_IN_TO_VERIFY',
        message: 'Sign in to confirm your email.',
      });
      expect(await verified(owner)).toBe(false);
      expect(await linkUsed(link)).toBe(false);

      // Signed in, the same link still works.
      expect((await verify(link, await tokenFor(owner))).status).toBe(200);
      expect(await verified(owner)).toBe(true);
      expect(await linkUsed(link)).toBe(true);
    });

    it('signed in as another account: refuses, and leaves the link for its own account', async () => {
      const owner = await createUser();
      const other = await createUser();
      const link = await seedLink(owner);

      const res = await verify(link, await tokenFor(other));
      expect(res.status).toBe(403);
      expect(await errorOf(res)).toEqual({
        code: 'WRONG_ACCOUNT',
        message: 'This link is for a different account. Sign out, then sign in as that account.',
      });
      expect(await verified(owner)).toBe(false);
      expect(await verified(other)).toBe(false);
      expect(await linkUsed(link)).toBe(false);

      expect((await verify(link, await tokenFor(owner))).status).toBe(200);
      expect(await verified(owner)).toBe(true);
    });

    it('a session that no longer checks out is a plain 401 (the client refreshes on it)', async () => {
      const owner = await createUser();
      const link = await seedLink(owner);
      const res = await verify(link, 'not-a-token');
      expect(res.status).toBe(401);
      expect((await errorOf(res)).code).not.toBe('SIGN_IN_TO_VERIFY');
      expect(await linkUsed(link)).toBe(false);
    });

    it('an unknown, used or expired link is a 400 from the right session, and nothing changes', async () => {
      const owner = await createUser();
      const access = await tokenFor(owner);

      expect((await verify(`nope-${owner}`, access)).status).toBe(400);

      const expired = await seedLink(owner, -60_000);
      expect((await verify(expired, access)).status).toBe(400);
      expect(await linkUsed(expired)).toBe(false);
      expect(await verified(owner)).toBe(false);

      const link = await seedLink(owner);
      expect((await verify(link, access)).status).toBe(200);
      expect((await verify(link, access)).status).toBe(400);
    });
  });

  describe('POST /auth/resend-verification answers', () => {
    it('a signed-in unverified account: 200 { ok: true }, and a link is mailed', async () => {
      const me = await createUser();
      const res = await resend(await tokenFor(me));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(mail.verifications).toEqual([`u-${me}@test.local`]);
      expect(mail.inUse).toEqual([false]); // the signup mail
    });

    // The apps say "Sent" on any 2xx, so the two cases that mail nothing are
    // 400s with words they show as written.
    it('already verified, or no mail on the server: a 400 saying so, nothing mailed', async () => {
      const me = await createUser();
      await db
        .update(schema.users)
        .set({ emailVerified: true, emailProvenAt: new Date() })
        .where(eq(schema.users.id, me));
      const done = await resend(await tokenFor(me));
      expect(done.status).toBe(400);
      expect((await errorOf(done)).message).toBe('Your email address is already confirmed.');

      mail.configured = false;
      const other = await createUser();
      const noSmtp = await resend(await tokenFor(other));
      expect(noSmtp.status).toBe(400);
      expect((await errorOf(noSmtp)).message).toBe(
        "This server can't send email, so there's no link to send.",
      );

      expect(mail.verifications).toEqual([]);
    });

    it('verified only because the server had no mail: a link goes out, and opening it proves the address', async () => {
      // Accepting a child's request by email needs the address proven, and
      // the apps offer this link when that is refused, so an account the
      // server auto-verified before it had mail must still be able to get one.
      const me = await createUser();
      await db.update(schema.users).set({ emailVerified: true }).where(eq(schema.users.id, me));
      const access = await tokenFor(me);
      const res = await resend(access);
      expect(res.status).toBe(200);
      expect(mail.verifications).toEqual([`u-${me}@test.local`]);
      // Not greeted as a new signup: the account is in use already.
      expect(mail.inUse).toEqual([true]);
      const [row] = await db
        .select({ id: schema.emailVerifications.id })
        .from(schema.emailVerifications)
        .where(eq(schema.emailVerifications.userId, me));
      expect(row).toBeDefined();

      // The account opens a link (seeded: the mailed plaintext isn't
      // captured) from its own session: proven from here on.
      expect((await verify(await seedLink(me), access)).status).toBe(200);
      const [u] = await db
        .select({ emailProvenAt: schema.users.emailProvenAt })
        .from(schema.users)
        .where(eq(schema.users.id, me));
      expect(u?.emailProvenAt).toBeInstanceOf(Date);
      const again = await resend(access);
      expect(again.status).toBe(400);
      expect((await errorOf(again)).message).toBe('Your email address is already confirmed.');
    });

    it('a bot token: 403; an address that receives no mail: 400; nothing stored or mailed', async () => {
      // Bots are verified but never proven (bot-<id>@bots.zekktris.local).
      const owner = await createUser();
      const { bot, token } = await createBot({
        ownerId: owner,
        username: `vb_${owner}`,
        displayName: 'Verify Bot',
      });
      const asBot = await app.request('/auth/resend-verification', {
        method: 'POST',
        headers: { authorization: `Bot ${token}` },
      });
      expect(asBot.status).toBe(403);

      // A person on one of the server's placeholder domains (older accounts).
      const me = await createUser();
      await db
        .update(schema.users)
        .set({ email: `old-${me}@deleted.invalid` })
        .where(eq(schema.users.id, me));
      const placeholder = await resend(await tokenFor(me));
      expect(placeholder.status).toBe(400);
      expect((await errorOf(placeholder)).message).toBe(
        "This account's email address can't receive email. Change it to one that can first.",
      );

      expect(mail.verifications).toEqual([]);
      for (const userId of [bot.id, me]) {
        const rows = await db
          .select({ id: schema.emailVerifications.id })
          .from(schema.emailVerifications)
          .where(eq(schema.emailVerifications.userId, userId));
        expect(rows).toEqual([]);
      }
    });

    it('a failed send: 500 INTERNAL', async () => {
      mail.fail = true;
      const me = await createUser();
      const res = await resend(await tokenFor(me));
      expect(res.status).toBe(500);
      expect(await errorOf(res)).toEqual({
        code: 'INTERNAL',
        message: 'Could not send the verification email',
      });
    });

    it('a fourth ask within 10 minutes: 429 RATE_LIMITED with retryAfterSeconds', async () => {
      const me = await createUser();
      const access = await tokenFor(me);
      for (let i = 0; i < 3; i++) expect((await resend(access)).status).toBe(200);
      const res = await resend(access);
      expect(res.status).toBe(429);
      const body = (await res.json()) as {
        error: { code: string; details?: { retryAfterSeconds?: number } };
      };
      expect(body.error.code).toBe('RATE_LIMITED');
      expect(body.error.details?.retryAfterSeconds).toBeGreaterThan(0);
    });
  });
});
