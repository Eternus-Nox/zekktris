/**
 * Self-service email change: POST /users/@me/email/change-request, then
 * POST /auth/confirm-email-change.
 *
 *  - The request answers the same whether or not another account already has
 *    the address. The work that differs (token write, SMTP send) runs
 *    detached, so neither the response time nor an SMTP failure tells them
 *    apart.
 *  - A domain that can't receive mail (.invalid, .local, …) is refused up
 *    front: the server's own placeholder addresses live there.
 *  - Confirming tells the OLD address, and a failed notice never fails the
 *    change. The confirmed address counts as verified.
 *  - An address the account leaves, by its owner or by staff, takes the links
 *    mailed to it along: a password reset asked for there no longer works, nor
 *    does a change someone else asked for. A new password cancels a pending
 *    change too, and so does signing the session that asked for it out.
 *
 * Mail is captured instead of sent.
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, isNull, sql } from 'drizzle-orm';

const { mail } = vi.hoisted(() => ({
  mail: {
    failVerification: false,
    failNotice: false,
    /** While set, the verification send waits on it: a slow SMTP server. */
    hold: null as Promise<void> | null,
    verifications: [] as Array<{ to: string; confirmUrl: string }>,
    notices: [] as Array<{ to: string; newEmail: string }>,
  },
}));

vi.mock('../src/services/email', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/email')>();
  return {
    ...real,
    isEmailConfigured: () => true,
    sendEmailChangeVerification: async (args: { to: string; confirmUrl: string }) => {
      if (mail.hold) await mail.hold;
      if (mail.failVerification) throw new Error('smtp down');
      mail.verifications.push({ to: args.to, confirmUrl: args.confirmUrl });
    },
    // Mailed on the way by the staff reset and the unverified-address change.
    sendPasswordResetEmail: async () => {},
    sendEmailVerification: async () => {},
    sendEmailChangedNotice: async (args: { to: string; newEmail: string }) => {
      if (mail.failNotice) throw new Error('smtp down');
      mail.notices.push({ to: args.to, newEmail: args.newEmail });
    },
  };
});

import { db, schema } from '../src/db';
import { usersRouter } from '../src/routes/users';
import { adminRouter } from '../src/routes/admin';
import { authRouter } from '../src/routes/auth';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { hashRefreshToken, signAccessToken } from '../src/auth/tokens';
import { hashPassword } from '../src/auth/passwords';
import { REFRESH_COOKIE_NAME } from '../src/auth/cookies';
import { confirmEmailChange, issueEmailChange } from '../src/services/accountChanges';
import { purgeAccount } from '../src/services/purge';
import { nextSnowflake } from '../src/snowflake';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import { createChannel, createGuild, createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping email-change tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/users', usersRouter);
app.route('/auth', authRouter);
// Production prefix: the moderator allowlist strips /api/v1/admin.
app.route('/api/v1/admin', adminRouter);

const PASSWORD = 'correct-horse-battery-staple';

/** A signed-in account with a real password hash and an address on an
 *  ordinary domain (seed users get test.local, a reserved one). */
async function account(): Promise<{ id: bigint; email: string; token: string; sessionId: bigint }> {
  const id = await createUser();
  const email = `old-${id}@example.com`;
  await db
    .update(schema.users)
    .set({ email, passwordHash: await hashPassword(PASSWORD) })
    .where(eq(schema.users.id, id));
  const { session } = await createSession({ userId: id, userAgent: 'test', ipAddress: null });
  return {
    id,
    email,
    sessionId: session.id,
    token: await signAccessToken({ userId: id, sessionId: session.id }),
  };
}

/** Another signed-in device of theirs: a thief's, with a stolen session. */
async function secondSession(id: bigint): Promise<{ token: string; sessionId: bigint }> {
  const { session } = await createSession({ userId: id, userAgent: 'stolen', ipAddress: null });
  return {
    sessionId: session.id,
    token: await signAccessToken({ userId: id, sessionId: session.id }),
  };
}

function changeRequest(token: string, newEmail: string) {
  return app.request('/users/@me/email/change-request', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ newEmail, currentPassword: PASSWORD }),
  });
}

function confirm(token: string) {
  return app.request('/auth/confirm-email-change', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
}

async function liveRequests(userId: bigint) {
  return db
    .select({ newEmail: schema.emailChangeRequests.newEmail })
    .from(schema.emailChangeRequests)
    .where(
      and(eq(schema.emailChangeRequests.userId, userId), isNull(schema.emailChangeRequests.usedAt)),
    );
}

async function emailOf(userId: bigint): Promise<string> {
  const [row] = await db
    .select({ email: schema.users.email })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return row!.email;
}

const linkTo = (to: string) => mail.verifications.find((v) => v.to === to);
const tokenIn = (confirmUrl: string) => new URL(confirmUrl).searchParams.get('token')!;
/** The token write and the send run detached from the response; like the
 *  forgot-password tests, give them a generous window. */
const DETACHED = { timeout: 5000 };

describe.runIf(dbReady)('email change', () => {
  beforeEach(() => {
    __setRateLimitRedis(null); // the in-memory limiter
    mail.failVerification = false;
    mail.failNotice = false;
    mail.hold = null;
  });

  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('answers the same whether or not the address is registered', async () => {
    const me = await account();
    const other = await account();
    const free = `new-${me.id}@example.com`;

    const taken = await changeRequest(me.token, other.email);
    const open = await changeRequest(me.token, free);
    expect(taken.status).toBe(200);
    expect(open.status).toBe(200);
    expect(await taken.json()).toEqual(await open.json());

    // The free address gets its link, off the response path; the taken one
    // never gets a token.
    await vi.waitFor(() => expect(linkTo(free)).toBeDefined(), DETACHED);
    expect(await liveRequests(me.id)).toEqual([{ newEmail: free }]);
  });

  it('responds before the verification mail goes out', async () => {
    const me = await account();
    const next = `slow-${me.id}@example.com`;
    let release!: () => void;
    mail.hold = new Promise<void>((r) => {
      release = r;
    });

    // The SMTP send is still waiting, yet the answer is already here: a
    // registered address (no send at all) can't answer measurably faster.
    const res = await changeRequest(me.token, next);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, expiresInMinutes: 60 });
    expect(linkTo(next)).toBeUndefined();

    release();
    await vi.waitFor(() => expect(linkTo(next)).toBeDefined(), DETACHED);
  });

  it('stores nothing and mails nothing for an address another account has', async () => {
    const me = await account();
    const other = await account();
    await issueEmailChange(me.id, other.email);
    expect(await liveRequests(me.id)).toHaveLength(0);
    expect(linkTo(other.email)).toBeUndefined();
  });

  it('keeps an SMTP failure out of the response', async () => {
    const me = await account();
    mail.failVerification = true;
    const res = await changeRequest(me.token, `smtp-${me.id}@example.com`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, expiresInMinutes: 60 });
    // The token is written before the send; the user can simply ask again.
    await vi.waitFor(async () => expect(await liveRequests(me.id)).toHaveLength(1), DETACHED);
  });

  it('refuses a domain that cannot receive mail, before any work', async () => {
    const me = await account();
    for (const newEmail of [`x-${me.id}@deleted.invalid`, `bot-${me.id}@bots.zekktris.local`]) {
      expect((await changeRequest(me.token, newEmail)).status).toBe(400);
    }
    expect(await liveRequests(me.id)).toHaveLength(0);
  });

  it('a newer request replaces the older one', async () => {
    const me = await account();
    const first = `first-${me.id}@example.com`;
    const second = `second-${me.id}@example.com`;
    await issueEmailChange(me.id, first);
    await issueEmailChange(me.id, second);
    expect(await liveRequests(me.id)).toEqual([{ newEmail: second }]);
  });

  it('tells the old address once the change is confirmed', async () => {
    const me = await account();
    const next = `moved-${me.id}@example.com`;
    expect((await changeRequest(me.token, next)).status).toBe(200);
    await vi.waitFor(() => expect(linkTo(next)).toBeDefined(), DETACHED);

    const res = await confirm(tokenIn(linkTo(next)!.confirmUrl));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, newEmail: next });
    expect(await emailOf(me.id)).toBe(next);

    await vi.waitFor(
      () => expect(mail.notices).toContainEqual({ to: me.email, newEmail: next }),
      DETACHED,
    );
    // Nothing goes to the new address beyond its confirmation link.
    expect(mail.notices.some((n) => n.to === next)).toBe(false);
  });

  it('confirming marks the new address verified and proven, even on a never-verified account', async () => {
    // Left unproven, a later reset from the new inbox would count as its
    // first proof and reclaim the account, removing the 2FA and passkeys of
    // whoever made the change.
    const me = await account(); // seed accounts start unverified
    const next = `proven-${me.id}@example.com`;
    await changeRequest(me.token, next);
    await vi.waitFor(() => expect(linkTo(next)).toBeDefined(), DETACHED);

    expect((await confirm(tokenIn(linkTo(next)!.confirmUrl))).status).toBe(200);
    const [row] = await db
      .select({
        email: schema.users.email,
        emailVerified: schema.users.emailVerified,
        emailProvenAt: schema.users.emailProvenAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, me.id));
    expect(row).toEqual({ email: next, emailVerified: true, emailProvenAt: expect.any(Date) });
  });

  describe('what an address the account leaves takes along', () => {
    /** A reset link mailed to the account's address, not opened yet. */
    async function resetLink(userId: bigint): Promise<string> {
      const plain = `reset-${userId}-${nextSnowflake()}`;
      await db.insert(schema.passwordResets).values({
        id: nextSnowflake(),
        userId,
        tokenHash: createHash('sha256').update(plain).digest('hex'),
        expiresAt: new Date(Date.now() + 3600_000),
      });
      return plain;
    }
    const reset = (token: string) =>
      app.request('/auth/reset-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, newPassword: 'Chosen-by-the-old-inbox-1' }),
      });
    async function passwordHashOf(userId: bigint): Promise<string> {
      const [row] = await db
        .select({ passwordHash: schema.users.passwordHash })
        .from(schema.users)
        .where(eq(schema.users.id, userId));
      return row!.passwordHash;
    }
    async function staffChange(userId: bigint, email: string) {
      const staff = await account();
      await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, staff.id));
      return app.request(`/api/v1/admin/users/${userId}/email`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${staff.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ email }),
      });
    }

    it('a reset link its old inbox still holds, when the owner moves the account', async () => {
      const me = await account();
      const next = `moved-owner-${me.id}@example.com`;
      const oldLink = await resetLink(me.id);
      await issueEmailChange(me.id, next);
      expect((await confirm(tokenIn(linkTo(next)!.confirmUrl))).status).toBe(200);

      const before = await passwordHashOf(me.id);
      expect((await reset(oldLink)).status).toBe(400);
      expect(await passwordHashOf(me.id)).toBe(before);
    });

    it('the same when staff move it, and a change an intruder had asked for', async () => {
      const me = await account();
      const theirs = `intruder-${me.id}@example.com`;
      const next = `moved-staff-${me.id}@example.com`;
      const oldLink = await resetLink(me.id);
      await issueEmailChange(me.id, theirs);
      expect((await staffChange(me.id, next)).status).toBe(200);
      expect(await emailOf(me.id)).toBe(next);

      const before = await passwordHashOf(me.id);
      expect((await reset(oldLink)).status).toBe(400);
      expect(await passwordHashOf(me.id)).toBe(before);
      // The link mailed to the intruder's address confirms nothing any more.
      expect((await confirm(tokenIn(linkTo(theirs)!.confirmUrl))).status).toBe(400);
      expect(await emailOf(me.id)).toBe(next);
    });

    it('a change cancelled while its link is being confirmed is refused, not reported as done', async () => {
      const me = await account();
      const theirs = `racing-${me.id}@example.com`;
      const next = `kept-${me.id}@example.com`;
      await issueEmailChange(me.id, theirs);
      const token = tokenIn(linkTo(theirs)!.confirmUrl);
      // Staff hold the account row while the confirm is on its way.
      let confirming!: Promise<unknown>;
      await db.transaction(async (tx) => {
        await tx.update(schema.users).set({ email: next }).where(eq(schema.users.id, me.id));
        confirming = confirmEmailChange(token).then(
          () => 'confirmed',
          (err: { code?: string }) => err.code,
        );
        await new Promise((r) => setTimeout(r, 150));
        await tx
          .update(schema.emailChangeRequests)
          .set({ usedAt: new Date() })
          .where(eq(schema.emailChangeRequests.userId, me.id));
      });
      expect(await confirming).toBe('BAD_REQUEST');
      expect(await emailOf(me.id)).toBe(next);
    });

    it('a new password cancels a change asked for with the old one', async () => {
      const me = await account();
      const theirs = `old-password-${me.id}@example.com`;
      await issueEmailChange(me.id, theirs);
      const res = await app.request('/users/@me/password', {
        method: 'POST',
        headers: { authorization: `Bearer ${me.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ currentPassword: PASSWORD, newPassword: 'a-brand-new-passphrase' }),
      });
      expect(res.status).toBe(200);
      expect((await confirm(tokenIn(linkTo(theirs)!.confirmUrl))).status).toBe(400);
      expect(await emailOf(me.id)).toBe(me.email);
    });

    // The link works signed out, for an hour, and never asks for a second
    // factor: a thief locked out by 2FA could still take the account with it.
    it('signing the session that asked out cancels it, whichever way that is done', async () => {
      for (const signOut of [
        (me: { token: string }) =>
          app.request('/users/@me/sessions', { method: 'DELETE', headers: { authorization: `Bearer ${me.token}` } }),
        (me: { token: string }, thief: { sessionId: bigint }) =>
          app.request(`/users/@me/sessions/${thief.sessionId}`, {
            method: 'DELETE',
            headers: { authorization: `Bearer ${me.token}` },
          }),
        async (me: { id: bigint }) => {
          const admin = await account();
          await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, admin.id));
          return app.request(`/api/v1/admin/users/${me.id}/password-reset`, {
            method: 'POST',
            headers: { authorization: `Bearer ${admin.token}` },
          });
        },
        // By the server itself, when a refresh token that was replaced long
        // ago turns up again: one of the two holders stole it.
        async (_me: { id: bigint }, thief: { sessionId: bigint }) => {
          const copied = `copied-${thief.sessionId}-`.padEnd(43, 'x');
          await db
            .update(schema.sessions)
            .set({
              previousRefreshTokenHash: hashRefreshToken(copied),
              lastUsedAt: new Date(Date.now() - 10 * 60_000),
            })
            .where(eq(schema.sessions.id, thief.sessionId));
          const refused = await app.request('/auth/refresh', {
            method: 'POST',
            headers: { cookie: `${REFRESH_COOKIE_NAME}=${copied}` },
          });
          return new Response(null, { status: refused.status === 401 ? 200 : 500 });
        },
      ]) {
        const me = await account();
        const thief = await secondSession(me.id);
        const theirs = `thief-${me.id}@example.com`;
        expect((await changeRequest(thief.token, theirs)).status).toBe(200);
        await vi.waitFor(() => expect(linkTo(theirs)).toBeDefined(), DETACHED);
        expect((await signOut(me, thief)).status).toBe(200);
        expect((await confirm(tokenIn(linkTo(theirs)!.confirmUrl))).status).toBe(400);
        expect(await emailOf(me.id)).toBe(me.email);
      }
    });

    it('but logging out yourself does not: the link may be opened on another device', async () => {
      const me = await account();
      const next = `elsewhere-${me.id}@example.com`;
      await changeRequest(me.token, next);
      await vi.waitFor(() => expect(linkTo(next)).toBeDefined(), DETACHED);
      const { revokeSession } = await import('../src/auth/sessions');
      await revokeSession(me.sessionId);
      expect((await confirm(tokenIn(linkTo(next)!.confirmUrl))).status).toBe(200);
      expect(await emailOf(me.id)).toBe(next);
    });

    // The route answers first and stores the link after, so each of these can
    // happen in between: the account row is held here until it has.
    it('one still on its way is not stored once the password, the address or the session is gone', async () => {
      const meanwhile = {
        password: (me: { id: bigint }) =>
          db.update(schema.users).set({ passwordHash: 'another' }).where(eq(schema.users.id, me.id)),
        address: (me: { id: bigint }) =>
          db.update(schema.users).set({ email: `staff-${me.id}@example.com` }).where(eq(schema.users.id, me.id)),
        session: (me: { sessionId: bigint }) =>
          db.update(schema.sessions).set({ revokedAt: new Date() }).where(eq(schema.sessions.id, me.sessionId)),
        nothing: () => Promise.resolve(),
      };
      for (const [what, change] of Object.entries(meanwhile)) {
        const me = await account();
        const late = `late-${what}-${me.id}@example.com`;
        const lockKey = 'email-change:' + me.id.toString();
        await db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
          expect((await changeRequest(me.token, late)).status).toBe(200);
          await new Promise((r) => setTimeout(r, 100));
          await change(me);
        });
        if (what === 'nothing') {
          await vi.waitFor(() => expect(linkTo(late)).toBeDefined(), DETACHED);
          continue;
        }
        await new Promise((r) => setTimeout(r, 200));
        expect([what, linkTo(late)]).toEqual([what, undefined]);
        expect(await liveRequests(me.id)).toEqual([]);
      }
    });

    it('a verification link, however the address is left', async () => {
      const open = async (token: string, me: { token: string }) =>
        (await app.request('/auth/verify-email', {
          method: 'POST',
          headers: { authorization: `Bearer ${me.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ token }),
        })).status;
      const verifyLink = async (userId: bigint) => {
        const token = `verify-${userId}-${nextSnowflake()}`;
        await db.insert(schema.emailVerifications).values({
          id: nextSnowflake(),
          userId,
          tokenHash: createHash('sha256').update(token).digest('hex'),
          expiresAt: new Date(Date.now() + 60_000),
        });
        return token;
      };
      const ways = {
        owner: async (me: { id: bigint; token: string }, next: string) => {
          await issueEmailChange(me.id, next);
          return confirm(tokenIn(linkTo(next)!.confirmUrl));
        },
        staff: (me: { id: bigint }, next: string) => staffChange(me.id, next),
        signup: async (me: { id: bigint; token: string }, next: string) => {
          await db.update(schema.users).set({ emailVerified: false }).where(eq(schema.users.id, me.id));
          return app.request('/auth/change-unverified-email', {
            method: 'POST',
            headers: { authorization: `Bearer ${me.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ email: next, currentPassword: PASSWORD }),
          });
        },
      };
      for (const [way, move] of Object.entries(ways)) {
        const me = await account();
        const old = await verifyLink(me.id);
        expect([way, (await move(me, `next-${way}-${me.id}@example.com`)).status]).toEqual([way, 200]);
        expect([way, await open(old, me)]).toEqual([way, 400]);
      }
    });

    it('an earlier link of your own never tells whether the next address you ask for is taken', async () => {
      const other = await account();
      for (const target of [other.email, `free-${other.id}@example.com`]) {
        const me = await account();
        const mine = `mine-${me.id}@example.com`;
        await issueEmailChange(me.id, mine);
        await issueEmailChange(me.id, target);
        expect((await confirm(tokenIn(linkTo(mine)!.confirmUrl))).status).toBe(400);
      }
    });

    // Both check the same password, and both used to be told 200: the last to
    // finish hashing won, so an intruder's own change could undo the owner's.
    it('two password changes at once: one wins, and the other is told so', async () => {
      const me = await account();
      const thief = await secondSession(me.id);
      const change = (token: string, newPassword: string) =>
        app.request('/users/@me/password', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ currentPassword: PASSWORD, newPassword }),
        });
      const answers = await Promise.all([change(me.token, 'the-owner-picks-this'), change(thief.token, 'the-thief-picks-this')]);
      expect(answers.map((r) => r.status).sort()).toEqual([200, 401]);
      const winner = answers[0]!.status === 200 ? 'the-owner-picks-this' : 'the-thief-picks-this';
      const { verifyPassword } = await import('../src/auth/passwords');
      expect(await verifyPassword(winner, await passwordHashOf(me.id))).toBe(true);
    });

    it('a completed reset voids every other reset link', async () => {
      const me = await account();
      const [kept, used] = [await resetLink(me.id), await resetLink(me.id)];
      expect((await reset(used)).status).toBe(200);
      const hash = await passwordHashOf(me.id);
      expect((await reset(kept)).status).toBe(400);
      expect(await passwordHashOf(me.id)).toBe(hash);
    });
  });

  // The deletion took its locks in the opposite order to everything else here,
  // so one of the two failed with a 500, and a change could be stored for an
  // account about to be a tombstone.
  it('a link opened while the account is being deleted neither breaks the deletion nor revives the account', async () => {
    const me = await account();
    const next = `after-deletion-${me.id}@example.com`;
    await issueEmailChange(me.id, next);
    const token = tokenIn(linkTo(next)!.confirmUrl);
    // Half-way through the deletion, which has the links behind it and waits
    // for a row we hold, the link is opened.
    const channelId = await createChannel(await createGuild(await createUser()));
    await db.insert(schema.readStates).values({ userId: me.id, channelId });
    let purged!: Promise<unknown>;
    let opened!: Promise<Response>;
    await db.transaction(async (tx) => {
      await tx.select().from(schema.readStates).where(eq(schema.readStates.userId, me.id)).for('update');
      purged = purgeAccount(me.id);
      await new Promise((r) => setTimeout(r, 150));
      opened = Promise.resolve(confirm(token));
      await new Promise((r) => setTimeout(r, 150));
    });
    await purged;
    expect((await opened).status).toBe(400);
    const [row] = await db
      .select({ email: schema.users.email, deletedAt: schema.users.deletedAt })
      .from(schema.users)
      .where(eq(schema.users.id, me.id));
    expect(row!.deletedAt).not.toBeNull();
    expect([next, me.email]).not.toContain(row!.email);
    // Staff changing the address of an account deleted in the meantime.
    const gone = await account();
    const staff = await account();
    await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, staff.id));
    await purgeAccount(gone.id);
    const res = await app.request(`/api/v1/admin/users/${gone.id}/email`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${staff.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: `revived-${gone.id}@example.com` }),
    });
    expect(res.status).toBe(404);
  });

  // The account is there when each of these looks, and gone by the time it
  // writes: a tombstone given an address would keep it from being used again.
  it('an account deleted while a change of its address is under way keeps none', async () => {
    const staff = await account();
    await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, staff.id));
    const send = (method: string, path: string, token: string, body: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    type Me = { id: bigint; token: string };
    const ways: Record<string, (me: Me, next: string) => unknown> = {
      'by staff': (me, email) => send('PATCH', `/api/v1/admin/users/${me.id}/email`, staff.token, { email }),
      'before it was ever confirmed': (me, email) =>
        send('POST', '/auth/change-unverified-email', me.token, { email, currentPassword: PASSWORD }),
      'by a link on its way': (me, email) => issueEmailChange(me.id, email),
    };
    for (const [how, change] of Object.entries(ways)) {
      const me = await account();
      await db.update(schema.users).set({ emailVerified: false }).where(eq(schema.users.id, me.id));
      const next = `too-late-${me.id}@example.com`;
      const tombstone = `deleted-${me.id}@deleted.invalid`;
      let changing!: Promise<unknown>;
      await db.transaction(async (tx) => {
        await tx
          .update(schema.users)
          .set({ email: tombstone, deletedAt: new Date() })
          .where(eq(schema.users.id, me.id));
        const [self] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        changing = Promise.resolve(change(me, next));
        await vi.waitFor(async () => {
          const [waiting] = await db.execute<{ n: number }>(sql`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE ${self!.pid}::int = ANY(pg_blocking_pids(pid))`);
          expect(waiting!.n, how).toBe(1);
        }, DETACHED);
      });
      await changing;
      expect([how, await emailOf(me.id)]).toEqual([how, tombstone]);
      expect(await liveRequests(me.id), how).toEqual([]);
      expect(linkTo(next), how).toBeUndefined();
    }
  });

  it('never fails the change when the notice cannot be sent', async () => {
    const me = await account();
    const next = `moved-again-${me.id}@example.com`;
    await changeRequest(me.token, next);
    await vi.waitFor(() => expect(linkTo(next)).toBeDefined(), DETACHED);

    mail.failNotice = true;
    const res = await confirm(tokenIn(linkTo(next)!.confirmUrl));
    expect(res.status).toBe(200);
    expect(await emailOf(me.id)).toBe(next);
  });
});
