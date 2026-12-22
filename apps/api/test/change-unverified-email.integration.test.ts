/**
 * POST /auth/change-unverified-email: the signup-typo escape hatch.
 *
 * Only for a never-verified account, and only with step-up: the current
 * password, plus a TOTP or recovery code when 2FA is on. A reset mailed to
 * the new address would reclaim the account and remove its 2FA and passkeys,
 * so a session alone must not be enough to move it. The old address is told,
 * as after a verified change.
 *
 * Mail is captured instead of sent.
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';

const { mail } = vi.hoisted(() => ({
  mail: {
    verifications: [] as string[],
    notices: [] as Array<{ to: string; newEmail: string }>,
  },
}));

vi.mock('../src/services/email', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/email')>();
  return {
    ...real,
    isEmailConfigured: () => true,
    sendEmailVerification: async (args: { to: string }) => {
      mail.verifications.push(args.to);
    },
    sendEmailChangedNotice: async (args: { to: string; newEmail: string }) => {
      mail.notices.push({ to: args.to, newEmail: args.newEmail });
    },
  };
});

import { db, schema } from '../src/db';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { hashPassword } from '../src/auth/passwords';
import { encryptField } from '../src/lib/fieldCrypto';
import {
  generateSecret,
  persistRecoveryCodes,
  remainingRecoveryCodes,
  totpCode,
} from '../src/services/twoFactor';
import { errorHandler } from '../src/middleware';
import { authRouter } from '../src/routes/auth';
import { __setRateLimitRedis } from '../src/lib/rateLimit';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping change-unverified-email tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/auth', authRouter);

const PASSWORD = 'correct-horse-battery-staple';
/** Seed users get test.local addresses, which the change accepts. */
const DETACHED = { timeout: 5000 };

/** An unverified, signed-in account with a real password. */
async function account(): Promise<{ id: bigint; email: string; token: string }> {
  const id = await createUser(); // emailVerified defaults to false
  await db
    .update(schema.users)
    .set({ passwordHash: await hashPassword(PASSWORD) })
    .where(eq(schema.users.id, id));
  const { session } = await createSession({ userId: id, userAgent: null, ipAddress: null });
  return {
    id,
    email: await emailOf(id),
    token: await signAccessToken({ userId: id, sessionId: session.id }),
  };
}

/** Turn 2FA on for the account; returns its TOTP secret. */
async function armTwoFactor(userId: bigint): Promise<string> {
  const secret = generateSecret();
  await db
    .update(schema.users)
    .set({ totpEnabled: true, totpSecret: encryptField(secret) })
    .where(eq(schema.users.id, userId));
  return secret;
}

function changeEmail(token: string, body: Record<string, unknown>) {
  return app.request('/auth/change-unverified-email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function emailOf(userId: bigint): Promise<string> {
  const [row] = await db
    .select({ email: schema.users.email })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return row!.email;
}

describe.runIf(dbReady)('POST /auth/change-unverified-email', () => {
  beforeEach(() => {
    // The step-up budget and this route's limit are per user; keep them in
    // memory so earlier tests can't use them up.
    __setRateLimitRedis(null);
    mail.verifications.length = 0;
    mail.notices.length = 0;
  });

  afterAll(async () => {
    __setRateLimitRedis(undefined);
    await cleanupAll();
    await closeDb();
  });

  it('lets an UNVERIFIED account correct its email, with its password', async () => {
    const me = await account();
    const next = `fixed-${me.id}@test.local`;
    const res = await changeEmail(me.token, { email: next, currentPassword: PASSWORD });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, email: next });

    const [row] = await db
      .select({ email: schema.users.email, verified: schema.users.emailVerified })
      .from(schema.users)
      .where(eq(schema.users.id, me.id));
    expect(row?.email).toBe(next);
    // Correcting the address must NOT verify it — it stays unverified until
    // the new address is confirmed.
    expect(row?.verified).toBe(false);

    // The new address gets its link; the old one is told where the account went.
    expect(mail.verifications).toEqual([next]);
    await vi.waitFor(
      () => expect(mail.notices).toEqual([{ to: me.email, newEmail: next }]),
      DETACHED,
    );
  });

  it('refuses without the right password, and changes nothing', async () => {
    const me = await account();
    const next = `nopw-${me.id}@test.local`;

    const missing = await changeEmail(me.token, { email: next });
    expect(missing.status).toBe(400);

    const wrong = await changeEmail(me.token, { email: next, currentPassword: 'not-it' });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as { error: { code: string } }).error.code).toBe(
      'INVALID_CREDENTIALS',
    );

    expect(await emailOf(me.id)).toBe(me.email);
    expect(mail.verifications).toEqual([]);
    expect(mail.notices).toEqual([]);
  });

  it('with 2FA on, also wants a code: a TOTP code works', async () => {
    const me = await account();
    const secret = await armTwoFactor(me.id);
    const next = `totp-${me.id}@test.local`;

    // Right password, no code: asked for one, by flag.
    const noCode = await changeEmail(me.token, { email: next, currentPassword: PASSWORD });
    expect(noCode.status).toBe(400);
    const body = (await noCode.json()) as { error: { details?: { requires2FA?: boolean } } };
    expect(body.error.details?.requires2FA).toBe(true);

    // Right password, wrong code.
    const badCode = await changeEmail(me.token, {
      email: next,
      currentPassword: PASSWORD,
      code: '000000',
    });
    expect(badCode.status).toBe(401);
    expect(await emailOf(me.id)).toBe(me.email);

    // A wrong password with a right code is still a wrong password.
    const code = totpCode(secret, Math.floor(Date.now() / 1000));
    const badPassword = await changeEmail(me.token, {
      email: next,
      currentPassword: 'not-it',
      code,
    });
    expect(badPassword.status).toBe(401);
    expect(await emailOf(me.id)).toBe(me.email);

    const ok = await changeEmail(me.token, { email: next, currentPassword: PASSWORD, code });
    expect(ok.status).toBe(200);
    expect(await emailOf(me.id)).toBe(next);
  });

  it('with 2FA on, a recovery code works once', async () => {
    const me = await account();
    await armTwoFactor(me.id);
    await persistRecoveryCodes(me.id, ['ABCDE-FGHJK']);

    const first = await changeEmail(me.token, {
      email: `rc1-${me.id}@test.local`,
      currentPassword: PASSWORD,
      code: 'ABCDE-FGHJK',
    });
    expect(first.status).toBe(200);
    expect(await remainingRecoveryCodes(me.id)).toBe(0);

    const again = await changeEmail(me.token, {
      email: `rc2-${me.id}@test.local`,
      currentPassword: PASSWORD,
      code: 'ABCDE-FGHJK',
    });
    expect(again.status).toBe(401);
    expect(await emailOf(me.id)).toBe(`rc1-${me.id}@test.local`);
  });

  it('refuses to change a VERIFIED account (must use the password-gated flow)', async () => {
    const me = await account();
    await db.update(schema.users).set({ emailVerified: true }).where(eq(schema.users.id, me.id));
    const res = await changeEmail(me.token, {
      email: `nope-${me.id}@test.local`,
      currentPassword: PASSWORD,
    });
    expect(res.status).toBe(400);
    expect(await emailOf(me.id)).toBe(me.email);
  });

  it('409s when the target email already belongs to another account (no takeover)', async () => {
    const victim = await createUser();
    const me = await account();
    const res = await changeEmail(me.token, {
      email: await emailOf(victim),
      currentPassword: PASSWORD,
    });
    expect(res.status).toBe(409);
    expect(await emailOf(me.id)).toBe(me.email);
  });

  it('rejects an unauthenticated request', async () => {
    const res = await app.request('/auth/change-unverified-email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'x@test.local', currentPassword: PASSWORD }),
    });
    expect(res.status).toBe(401);
  });
});
