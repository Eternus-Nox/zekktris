/**
 * POST /auth/reset-password: what a completed reset takes away.
 *
 * Every reset drops the account's push registrations and pending email
 * changes. A reset on a never-verified account also reclaims it for the
 * inbox's owner: someone who registered the address first can't keep a
 * passkey, 2FA, push sinks, bot credentials or supervision requests in flight
 * past it (pre-account hijack). Active supervision stays, both ways: most such
 * resets are a real family member who forgot a password, and a reset must not
 * be a child's way out of a guardian. The verified address is then told what
 * went, in counts. Verifying the address with the signup link doesn't
 * reclaim. A quick-login code minted before a reset dies with it. And a reset
 * link only ever works for the address it was mailed to.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { eq, or } from 'drizzle-orm';

const { mail } = vi.hoisted(() => ({
  mail: {
    configured: true,
    removals: [] as Array<{ to: string; removed: unknown }>,
  },
}));

// Mail is captured instead of sent. The reclaim notice goes out detached from
// the response; the other sends just mustn't reach a real SMTP server.
vi.mock('../src/services/email', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/email')>();
  return {
    ...real,
    isEmailConfigured: () => mail.configured,
    sendResetRemovalsNotice: async (args: { to: string; removed: unknown }) => {
      mail.removals.push({ to: args.to, removed: args.removed });
    },
    sendEmailVerification: async () => {},
    sendEmailChangedNotice: async () => {},
  };
});

import { db, schema } from '../src/db';
import { hashPassword } from '../src/auth/passwords';
import { nextSnowflake } from '../src/snowflake';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { errorHandler } from '../src/middleware';
import { authRouter } from '../src/routes/auth';
import { issuePasswordReset } from '../src/services/passwordReset';
import { __resetBlacklistStoreToMemory } from '../src/auth/session-blacklist';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping password-reset reclaim tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/auth', authRouter);

const SEED_HASH = 'scrypt-v1$00$00';
const created: bigint[] = [];

async function emailOf(userId: bigint): Promise<string> {
  const [u] = await db
    .select({ email: schema.users.email })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return u!.email;
}

/** The reclaim notice runs detached from the response. */
const DETACHED = { timeout: 5000 };
/** Long enough for a detached notice that was going to be sent to have been. */
const settle = () => new Promise((r) => setTimeout(r, 200));

/** `verified` accounts have proven their address too unless `proven: false`:
 *  one the server auto-verified while it had no mail (email_proven_at NULL). */
async function mkUser(
  opts: { verified?: boolean; proven?: boolean; tag?: string } = {},
): Promise<bigint> {
  const id = nextSnowflake();
  const tag = opts.tag ?? 'u';
  const verified = opts.verified ?? false;
  await db.insert(schema.users).values({
    id,
    email: `${tag}-${id}@test.local`,
    username: `${tag}_${id}`,
    displayName: 'Reset Test',
    passwordHash: SEED_HASH,
    emailVerified: verified,
    emailProvenAt: verified && (opts.proven ?? true) ? new Date() : null,
  });
  created.push(id);
  return id;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function seedResetToken(userId: bigint, expiresInMs = 3600_000): Promise<string> {
  const plain = `reset-${userId}-${nextSnowflake()}`;
  await db.insert(schema.passwordResets).values({
    id: nextSnowflake(),
    userId,
    tokenHash: sha(plain),
    expiresAt: new Date(Date.now() + expiresInMs),
  });
  return plain;
}

function reset(token: string) {
  return app.request('/auth/reset-password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, newPassword: 'Sup3rSecret!reset' }),
  });
}

type Planted = { botId: bigint; emailChangeId: bigint };

/** Everything someone holding the account could set up before its owner got
 *  in. `guardian: false` leaves out the active guardian over the account. */
async function plantEverything(
  userId: bigint,
  opts: { guardian?: boolean } = {},
): Promise<Planted> {
  const guardian = await mkUser({ verified: true, tag: 'guardian' });
  const child = await mkUser({ verified: true, tag: 'child' });
  const invited = await mkUser({ verified: true, tag: 'invited' });
  const asker = await mkUser({ verified: true, tag: 'asker' });
  const inviter = await mkUser({ verified: true, tag: 'inviter' });
  const target = await mkUser({ verified: true, tag: 'target' });

  await db
    .update(schema.users)
    .set({
      totpSecret: 'enc-secret',
      totpEnabled: true,
      totpVerifiedAt: new Date(),
      totpLastStep: 123n,
    })
    .where(eq(schema.users.id, userId));
  await db.insert(schema.webauthnCredentials).values({
    id: nextSnowflake(),
    userId,
    credentialId: `cred-${userId}`,
    publicKey: 'pk',
  });
  await db.insert(schema.userRecoveryCodes).values({ userId, codeHash: `rc-${userId}` });
  await db.insert(schema.pushSubscriptions).values({
    id: nextSnowflake(),
    userId,
    endpoint: `https://sink.example/${userId}`,
    p256dh: 'p',
    auth: 'a',
    label: 'Safari on iPhone',
  });
  await db.insert(schema.apnsDeviceTokens).values([
    { id: nextSnowflake(), userId, token: `apns-${userId}`, platform: 'ios' },
    { id: nextSnowflake(), userId, token: `voip-${userId}`, platform: 'ios_voip' },
    { id: nextSnowflake(), userId, token: `fcm:${userId}`, platform: 'android' },
  ]);
  // A guardian over the account and the account as a guardian (both active),
  // plus requests nobody answered yet, both ways: the account asked to
  // supervise someone, a child asked it by email to be their guardian, and
  // someone asked to supervise it.
  await db
    .insert(schema.parentChildLinks)
    .values([
      ...(opts.guardian === false
        ? []
        : [
            {
              parentId: guardian,
              childId: userId,
              status: 'active' as const,
              acceptedAt: new Date(),
            },
          ]),
      { parentId: userId, childId: child, status: 'active', acceptedAt: new Date() },
      { parentId: userId, childId: invited, status: 'pending' },
      { parentId: userId, childId: asker, status: 'pending', initiatedBy: 'child' },
      { parentId: inviter, childId: userId, status: 'pending' },
    ]);
  await db.insert(schema.childRequests).values([
    { id: nextSnowflake(), childId: userId, type: 'friend', targetUserId: target },
    {
      id: nextSnowflake(),
      childId: userId,
      type: 'friend',
      targetUserId: target,
      status: 'approved',
      resolvedAt: new Date(),
    },
  ]);
  // A bot it owns (deleted with its owner: bot_owner_id cascades).
  const botId = nextSnowflake();
  await db.insert(schema.users).values({
    id: botId,
    email: `bot-${botId}@bots.zekktris.local`,
    emailVerified: true,
    username: `bot_${botId}`,
    displayName: 'Bot',
    passwordHash: 'bot-account-no-password-login',
    isBot: true,
    botOwnerId: userId,
    botTokenHash: sha(`zkbot_${botId}`),
    botEventUrl: 'https://sink.example/events',
    botEventSecret: 'event-secret',
  });
  // An email change asked for with the old password, not yet confirmed.
  const emailChangeId = nextSnowflake();
  await db.insert(schema.emailChangeRequests).values({
    id: emailChangeId,
    userId,
    tokenHash: sha(`ecr-${emailChangeId}`),
    newEmail: `elsewhere-${emailChangeId}@test.local`,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  return { botId, emailChangeId };
}

async function state(userId: bigint, planted: Planted) {
  const [u] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
  const passkeys = await db
    .select({ id: schema.webauthnCredentials.id })
    .from(schema.webauthnCredentials)
    .where(eq(schema.webauthnCredentials.userId, userId));
  const recoveryCodes = await db
    .select({ codeHash: schema.userRecoveryCodes.codeHash })
    .from(schema.userRecoveryCodes)
    .where(eq(schema.userRecoveryCodes.userId, userId));
  const pushSubs = await db
    .select({ id: schema.pushSubscriptions.id })
    .from(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.userId, userId));
  const deviceTokens = await db
    .select({ id: schema.apnsDeviceTokens.id })
    .from(schema.apnsDeviceTokens)
    .where(eq(schema.apnsDeviceTokens.userId, userId));
  const links = await db
    .select({ parentId: schema.parentChildLinks.parentId, status: schema.parentChildLinks.status })
    .from(schema.parentChildLinks)
    .where(
      or(eq(schema.parentChildLinks.parentId, userId), eq(schema.parentChildLinks.childId, userId)),
    );
  const requests = await db
    .select({ status: schema.childRequests.status })
    .from(schema.childRequests)
    .where(eq(schema.childRequests.childId, userId));
  const [bot] = await db
    .select({
      botTokenHash: schema.users.botTokenHash,
      botEventUrl: schema.users.botEventUrl,
      botEventSecret: schema.users.botEventSecret,
    })
    .from(schema.users)
    .where(eq(schema.users.id, planted.botId));
  const [emailChange] = await db
    .select({ usedAt: schema.emailChangeRequests.usedAt })
    .from(schema.emailChangeRequests)
    .where(eq(schema.emailChangeRequests.id, planted.emailChangeId));
  return {
    passwordHash: u!.passwordHash,
    emailVerified: u!.emailVerified,
    totpEnabled: u!.totpEnabled,
    totpSecret: u!.totpSecret,
    totpLastStep: u!.totpLastStep,
    passkeys: passkeys.length,
    recoveryCodes: recoveryCodes.length,
    pushSubs: pushSubs.length,
    deviceTokens: deviceTokens.length,
    /** The account's side of each link, and its status. */
    links: links
      .map((l) => `${l.parentId === userId ? 'guardian-of' : 'child-of'}:${l.status}`)
      .sort(),
    requests: requests.map((r) => r.status).sort(),
    bot,
    emailChangePending: emailChange!.usedAt === null,
  };
}

describe.runIf(dbReady)('password reset takes back what the old holder set up', () => {
  beforeAll(() => {
    __resetBlacklistStoreToMemory();
    __setRateLimitRedis(null); // in-memory limiter, independent of REDIS_URL
  });
  beforeEach(() => {
    mail.configured = true;
    mail.removals.length = 0;
  });
  afterAll(async () => {
    __setRateLimitRedis(undefined);
    // Every row seeded here hangs off these users by ON DELETE CASCADE
    // (bots via bot_owner_id).
    for (const id of created.reverse()) {
      await db.delete(schema.users).where(eq(schema.users.id, id));
    }
    await closeDb();
  });

  it('a reset on a never-verified account reclaims it for the inbox owner', async () => {
    const owner = await mkUser();
    const planted = await plantEverything(owner);
    const { session } = await createSession({ userId: owner, userAgent: null, ipAddress: null });

    const before = await state(owner, planted);
    expect(before).toMatchObject({
      emailVerified: false,
      totpEnabled: true,
      passkeys: 1,
      recoveryCodes: 1,
      pushSubs: 1,
      deviceTokens: 3,
      links: [
        'child-of:active',
        'child-of:pending',
        'guardian-of:active',
        'guardian-of:pending',
        'guardian-of:pending',
      ],
      requests: ['approved', 'pending'],
      emailChangePending: true,
    });

    expect((await reset(await seedResetToken(owner))).status).toBe(200);

    const after = await state(owner, planted);
    expect(after.passwordHash).not.toBe(SEED_HASH);
    expect(after).toMatchObject({
      emailVerified: true,
      totpEnabled: false,
      totpSecret: null,
      totpLastStep: null,
      passkeys: 0,
      recoveryCodes: 0,
      pushSubs: 0,
      deviceTokens: 0,
      // Requests nobody answered go, both ways; active supervision stays,
      // both ways.
      links: ['child-of:active', 'guardian-of:active'],
      // With a guardian still there, the approval request waiting for them
      // stays too.
      requests: ['approved', 'pending'],
      emailChangePending: false,
    });
    // The bot stays (its owner can mint a new token), but its token and event
    // callback are gone.
    expect(after.bot).toEqual({ botTokenHash: null, botEventUrl: null, botEventSecret: null });

    const [s] = await db
      .select({ revokedAt: schema.sessions.revokedAt })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, session.id));
    expect(s?.revokedAt).not.toBeNull();

    // The address the link went to (now verified) is told what went, in
    // counts.
    await vi.waitFor(() => expect(mail.removals).toHaveLength(1), DETACHED);
    expect(mail.removals[0]).toEqual({
      to: await emailOf(owner),
      removed: { passkeys: 1, twoFactor: true, botTokens: 1, pendingFamilyInvites: 3 },
    });
  });

  it("drops the child's pending approval requests when no guardian is left to answer them", async () => {
    const owner = await mkUser();
    const planted = await plantEverything(owner, { guardian: false });

    expect((await reset(await seedResetToken(owner))).status).toBe(200);

    const after = await state(owner, planted);
    expect(after.links).toEqual(['guardian-of:active']);
    // Resolved history stays.
    expect(after.requests).toEqual(['approved']);
  });

  it('mails no notice when the reclaim removed nothing, or the server has no mail', async () => {
    // A never-verified account with nothing set up: nothing to report.
    const bare = await mkUser();
    expect((await reset(await seedResetToken(bare))).status).toBe(200);

    // Something removed, but no SMTP.
    mail.configured = false;
    const owner = await mkUser();
    await plantEverything(owner);
    expect((await reset(await seedResetToken(owner))).status).toBe(200);

    await settle();
    expect(mail.removals).toEqual([]);
  });

  it('leaves every other account alone', async () => {
    const owner = await mkUser();
    const other = await mkUser();
    await plantEverything(owner);
    const otherPlanted = await plantEverything(other);
    const before = await state(other, otherPlanted);

    expect((await reset(await seedResetToken(owner))).status).toBe(200);

    expect(await state(other, otherPlanted)).toEqual(before);
  });

  it('a reset on an account verified only because the server had no mail reclaims it too', async () => {
    // Signed up while the server had no mail (auto-verified, nothing
    // proven), then the operator set mail up: whoever registered the address
    // may not own it, so this reset is the first proof, as for a
    // never-verified account.
    const owner = await mkUser({ verified: true, proven: false });
    const planted = await plantEverything(owner);

    expect((await reset(await seedResetToken(owner))).status).toBe(200);

    expect(await state(owner, planted)).toMatchObject({
      emailVerified: true,
      totpEnabled: false,
      passkeys: 0,
      recoveryCodes: 0,
      links: ['child-of:active', 'guardian-of:active'],
    });
    const [u] = await db
      .select({ emailProvenAt: schema.users.emailProvenAt })
      .from(schema.users)
      .where(eq(schema.users.id, owner));
    expect(u?.emailProvenAt).toBeInstanceOf(Date);
    await vi.waitFor(() => expect(mail.removals).toHaveLength(1), DETACHED);

    // Proven now, so the next reset keeps what the owner sets up.
    await db
      .update(schema.users)
      .set({ totpEnabled: true, totpSecret: 'enc-secret-2' })
      .where(eq(schema.users.id, owner));
    expect((await reset(await seedResetToken(owner))).status).toBe(200);
    const [again] = await db
      .select({ totpEnabled: schema.users.totpEnabled })
      .from(schema.users)
      .where(eq(schema.users.id, owner));
    expect(again?.totpEnabled).toBe(true);
  });

  it('a reset on a verified account keeps its factors and links but drops push and email changes', async () => {
    const owner = await mkUser({ verified: true });
    const planted = await plantEverything(owner);

    expect((await reset(await seedResetToken(owner))).status).toBe(200);

    const after = await state(owner, planted);
    expect(after).toMatchObject({
      emailVerified: true,
      totpEnabled: true,
      totpSecret: 'enc-secret',
      passkeys: 1,
      recoveryCodes: 1,
      links: [
        'child-of:active',
        'child-of:pending',
        'guardian-of:active',
        'guardian-of:pending',
        'guardian-of:pending',
      ],
      requests: ['approved', 'pending'],
      pushSubs: 0,
      deviceTokens: 0,
      emailChangePending: false,
    });
    expect(after.bot?.botTokenHash).not.toBeNull();
    expect(after.bot?.botEventUrl).toBe('https://sink.example/events');
    // No reclaim, so nothing to report.
    await settle();
    expect(mail.removals).toEqual([]);
  });

  it('verifying the address keeps what the account set up: only a reset reclaims', async () => {
    // The apps let an unverified account set all of this up, so the signup
    // link must not take it away (see /verify-email).
    const owner = await mkUser();
    const planted = await plantEverything(owner);
    const plain = `verify-${owner}-${nextSnowflake()}`;
    await db.insert(schema.emailVerifications).values({
      id: nextSnowflake(),
      userId: owner,
      tokenHash: sha(plain),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const before = await state(owner, planted);
    // From the account's own session, as /verify-email requires.
    const { session } = await createSession({ userId: owner, userAgent: null, ipAddress: null });
    const access = await signAccessToken({ userId: owner, sessionId: session.id });

    const res = await app.request('/auth/verify-email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access}` },
      body: JSON.stringify({ token: plain }),
    });
    expect(res.status).toBe(200);

    expect(await state(owner, planted)).toEqual({ ...before, emailVerified: true });
  });

  it('an expired link is refused and changes nothing', async () => {
    const owner = await mkUser();
    const planted = await plantEverything(owner);
    const before = await state(owner, planted);

    expect((await reset(await seedResetToken(owner, -60_000))).status).toBe(400);

    expect(await state(owner, planted)).toEqual(before);
  });

  it('a link works once', async () => {
    const owner = await mkUser();
    const token = await seedResetToken(owner);
    expect((await reset(token)).status).toBe(200);
    expect((await reset(token)).status).toBe(400);
  });

  it('a quick-login code minted before the reset no longer logs a device in', async () => {
    const owner = await mkUser({ verified: true });
    const { session } = await createSession({ userId: owner, userAgent: null, ipAddress: null });
    const access = await signAccessToken({ userId: owner, sessionId: session.id });
    const minted = await app.request('/auth/quick-login/create', {
      method: 'POST',
      headers: { authorization: `Bearer ${access}` },
    });
    expect(minted.status).toBe(200);
    const { code } = (await minted.json()) as { code: string };

    expect((await reset(await seedResetToken(owner))).status).toBe(200);

    const redeemed = await app.request('/auth/quick-login/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(redeemed.status).toBe(400);
  });

  // A bot's address is a placeholder at a domain that receives no mail.
  it('forgot-password answers the same for a placeholder address, and does nothing', async () => {
    const owner = await mkUser();
    const { createBot } = await import('../src/services/bots');
    const { bot } = await createBot({ ownerId: owner, username: `fp_${owner}`, displayName: 'Bot' });
    const res = await app.request('/auth/forgot-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: bot.email }),
    });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    const rows = await db
      .select({ id: schema.passwordResets.id })
      .from(schema.passwordResets)
      .where(eq(schema.passwordResets.userId, bot.id));
    expect(rows).toHaveLength(0);
  });

  it('a link mailed before /change-unverified-email no longer works afterwards', async () => {
    const owner = await mkUser();
    // The change needs the current password, so give the account a real one.
    const passwordHash = await hashPassword('owner-password-1');
    await db.update(schema.users).set({ passwordHash }).where(eq(schema.users.id, owner));
    const token = await seedResetToken(owner);
    const { session } = await createSession({ userId: owner, userAgent: null, ipAddress: null });
    const access = await signAccessToken({ userId: owner, sessionId: session.id });

    const change = await app.request('/auth/change-unverified-email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access}` },
      body: JSON.stringify({
        email: `moved-${owner}@test.local`,
        currentPassword: 'owner-password-1',
      }),
    });
    expect(change.status).toBe(200);

    // The old inbox's link can't verify the new address (or set a password).
    expect((await reset(token)).status).toBe(400);
    const [u] = await db
      .select({
        emailVerified: schema.users.emailVerified,
        passwordHash: schema.users.passwordHash,
      })
      .from(schema.users)
      .where(eq(schema.users.id, owner));
    expect(u).toEqual({ emailVerified: false, passwordHash });
  });

  it('issuePasswordReset stores no link when the address changed since it was read', async () => {
    const owner = await mkUser();
    await issuePasswordReset({ id: owner, email: `stale-${owner}@test.local` });
    const rows = await db
      .select({ id: schema.passwordResets.id })
      .from(schema.passwordResets)
      .where(eq(schema.passwordResets.userId, owner));
    expect(rows).toHaveLength(0);
  });
});
