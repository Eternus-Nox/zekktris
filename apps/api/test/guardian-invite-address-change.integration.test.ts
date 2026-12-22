/**
 * A child's guardian invite by email goes when the invited account's address
 * changes.
 *
 * The child sees an unanswered invite under the address they typed, which is
 * read from the account's current email (pendingGuardianInvite). If the
 * invite outlived an address change, the child's Family view would show the
 * account's new address. So every way an address changes (confirming a
 * verified change, correcting an unverified one, staff setting it) drops the
 * pending child-initiated links where the account is the parent, in the same
 * transaction. Everything else stays: active links, requests the account
 * itself sent, and invites where the account is the child. And an invite sent
 * while the address is changing is only stored if it still matches.
 *
 * Mail is captured instead of sent.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { and, eq, or, sql } from 'drizzle-orm';

vi.mock('../src/services/email', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/email')>();
  return {
    ...real,
    isEmailConfigured: () => true,
    sendEmailVerification: async () => {},
    sendEmailChangedNotice: async () => {},
    sendEmailChangedByStaffNotice: async () => {},
  };
});

import { client, db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { hashPassword } from '../src/auth/passwords';
import { errorHandler } from '../src/middleware';
import { authRouter } from '../src/routes/auth';
import { adminRouter } from '../src/routes/admin';
import { familyRouter } from '../src/routes/family';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn(
    '[integration] skipping guardian-invite address-change tests — no database reachable',
  );
}

const app = new Hono();
app.onError(errorHandler);
app.route('/auth', authRouter);
// Production prefix: the moderator allowlist strips /api/v1/admin.
app.route('/api/v1/admin', adminRouter);
app.route('/', familyRouter);

const PASSWORD = 'correct-horse-battery-staple';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function tokenFor(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: null, ipAddress: null });
  return signAccessToken({ userId, sessionId: session.id });
}

async function emailOf(userId: bigint): Promise<string> {
  const [u] = await db
    .select({ email: schema.users.email })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return u!.email;
}

/**
 * Links around `parent`: a child's unanswered email invite (the one that must
 * go), a child it already supervises, a child it asked to supervise, and a
 * guardian it invited by email itself.
 */
async function plantLinks(parent: bigint) {
  const inviting = await createUser({ dateOfBirth: '2012-01-01' });
  const supervised = await createUser({ dateOfBirth: '2012-01-01' });
  const asked = await createUser({ dateOfBirth: '2012-01-01' });
  const ownGuardian = await createUser();
  await db.insert(schema.parentChildLinks).values([
    { parentId: parent, childId: inviting, status: 'pending', initiatedBy: 'child' },
    {
      parentId: parent,
      childId: supervised,
      status: 'active',
      initiatedBy: 'child',
      acceptedAt: new Date(),
    },
    { parentId: parent, childId: asked, status: 'pending', initiatedBy: 'parent' },
    { parentId: ownGuardian, childId: parent, status: 'pending', initiatedBy: 'child' },
  ]);
  return { inviting, supervised, asked, ownGuardian };
}

/** The account's side of each of its links, and its status. */
async function linksOf(userId: bigint): Promise<string[]> {
  const rows = await db
    .select({
      parentId: schema.parentChildLinks.parentId,
      childId: schema.parentChildLinks.childId,
      status: schema.parentChildLinks.status,
      initiatedBy: schema.parentChildLinks.initiatedBy,
    })
    .from(schema.parentChildLinks)
    .where(
      or(eq(schema.parentChildLinks.parentId, userId), eq(schema.parentChildLinks.childId, userId)),
    );
  return rows
    .map(
      (l) =>
        `${l.parentId === userId ? 'guardian-of' : 'child-of'}:${l.status}:by-${l.initiatedBy}`,
    )
    .sort();
}

const ALL_LINKS = [
  'child-of:pending:by-child',
  'guardian-of:active:by-child',
  'guardian-of:pending:by-child',
  'guardian-of:pending:by-parent',
];
const AFTER_CHANGE = [
  'child-of:pending:by-child',
  'guardian-of:active:by-child',
  'guardian-of:pending:by-parent',
];

/** What the inviting child's Family view lists as their unanswered invites. */
async function childsInvites(childId: bigint): Promise<{ text: string; invites: unknown[] }> {
  const res = await app.request('/family/me', {
    headers: { authorization: `Bearer ${await tokenFor(childId)}` },
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  return {
    text,
    invites: (JSON.parse(text) as { outgoingParentRequests: unknown[] }).outgoingParentRequests,
  };
}

/** Before any change, the child sees the address they typed. */
async function expectInviteShowsOldAddress(childId: bigint, oldEmail: string) {
  const before = await childsInvites(childId);
  expect(before.invites).toHaveLength(1);
  expect(before.invites[0]).toMatchObject({ username: oldEmail });
}

/** After it, the invite is gone and the new address appears nowhere. */
async function expectInviteGone(childId: bigint, newEmail: string) {
  const after = await childsInvites(childId);
  expect(after.invites).toEqual([]);
  expect(after.text).not.toContain(newEmail);
}

describe.runIf(dbReady)('an address change drops the guardian invites sent to the old one', () => {
  afterAll(async () => {
    __setRateLimitRedis(undefined);
    await cleanupAll();
    await closeDb();
  });

  it('confirming a change (and the confirmed address counts as verified)', async () => {
    const parent = await createUser(); // never verified
    const kids = await plantLinks(parent);
    const oldEmail = await emailOf(parent);
    await expectInviteShowsOldAddress(kids.inviting, oldEmail);

    const plain = `ecr-${parent}-${nextSnowflake()}`;
    const newEmail = `confirmed-${parent}@test.local`;
    await db.insert(schema.emailChangeRequests).values({
      id: nextSnowflake(),
      userId: parent,
      tokenHash: sha(plain),
      newEmail,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const res = await app.request('/auth/confirm-email-change', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: plain }),
    });
    expect(res.status).toBe(200);

    const [u] = await db
      .select({ email: schema.users.email, emailVerified: schema.users.emailVerified })
      .from(schema.users)
      .where(eq(schema.users.id, parent));
    expect(u).toEqual({ email: newEmail, emailVerified: true });
    expect(await linksOf(parent)).toEqual(AFTER_CHANGE);
    await expectInviteGone(kids.inviting, newEmail);
  });

  it('correcting an unverified address', async () => {
    __setRateLimitRedis(null);
    const parent = await createUser();
    await db
      .update(schema.users)
      .set({ passwordHash: await hashPassword(PASSWORD) })
      .where(eq(schema.users.id, parent));
    const kids = await plantLinks(parent);
    await expectInviteShowsOldAddress(kids.inviting, await emailOf(parent));

    const newEmail = `corrected-${parent}@test.local`;
    const res = await app.request('/auth/change-unverified-email', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${await tokenFor(parent)}`,
      },
      body: JSON.stringify({ email: newEmail, currentPassword: PASSWORD }),
    });
    expect(res.status).toBe(200);

    expect(await emailOf(parent)).toBe(newEmail);
    expect(await linksOf(parent)).toEqual(AFTER_CHANGE);
    await expectInviteGone(kids.inviting, newEmail);
  });

  it('staff setting it, and only when the change goes through', async () => {
    const admin = await createUser();
    await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, admin));
    const adminToken = await tokenFor(admin);
    const parent = await createUser();
    await db
      .update(schema.users)
      .set({ emailVerified: true, emailProvenAt: new Date() })
      .where(eq(schema.users.id, parent));
    const kids = await plantLinks(parent);
    await expectInviteShowsOldAddress(kids.inviting, await emailOf(parent));

    const setEmail = (email: string) =>
      app.request(`/api/v1/admin/users/${parent}/email`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ email }),
      });

    // Refused (another account has the address): the invite stays.
    const taken = await setEmail(await emailOf(kids.asked));
    expect(taken.status).toBe(400);
    expect(await linksOf(parent)).toEqual(ALL_LINKS);

    const newEmail = `staff-set-${parent}@test.local`;
    expect((await setEmail(newEmail)).status).toBe(200);
    expect(await emailOf(parent)).toBe(newEmail);
    expect(await linksOf(parent)).toEqual(AFTER_CHANGE);
    await expectInviteGone(kids.inviting, newEmail);

    // The other side's links are untouched too.
    const [own] = await db
      .select({ status: schema.parentChildLinks.status })
      .from(schema.parentChildLinks)
      .where(
        and(
          eq(schema.parentChildLinks.parentId, kids.ownGuardian),
          eq(schema.parentChildLinks.childId, parent),
        ),
      );
    expect(own?.status).toBe('pending');
  });

  it('an invite racing an address change is stored only if the address still matches', async () => {
    // The interleaving: the child's request has looked the guardian up by the
    // address it typed, then the guardian's address changes before the invite
    // is written. Played out deterministically: this transaction holds the
    // guardian's row (as an address change does) until the request waits on
    // it, then changes the address and commits.
    __setRateLimitRedis(null);
    const guardian = await createUser();
    await db
      .update(schema.users)
      .set({ emailVerified: true, emailProvenAt: new Date() })
      .where(eq(schema.users.id, guardian));
    const typed = await emailOf(guardian);
    const child = await createUser({ dateOfBirth: `${new Date().getUTCFullYear() - 15}-01-01` });
    const childToken = await tokenFor(child);
    const moved = `moved-${guardian}@test.local`;

    let request!: Promise<Response>;
    await client.begin(async (tx) => {
      const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx`SELECT 1 FROM users WHERE id = ${guardian.toString()}::bigint FOR UPDATE`;
      request = Promise.resolve(
        app.request('/family/request-parent', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${childToken}` },
          body: JSON.stringify({ email: typed }),
        }),
      );
      await vi.waitFor(
        async () => {
          // From another connection: pg_stat_activity is snapshotted once per
          // transaction, so polling it inside `tx` would never change.
          const w = await db.execute<{ n: number }>(sql`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE ${me!.pid}::int = ANY(pg_blocking_pids(pid))`);
          expect(w[0]!.n).toBe(1);
        },
        { timeout: 5000, interval: 20 },
      );
      await tx`UPDATE users SET email = ${moved} WHERE id = ${guardian.toString()}::bigint`;
    });

    // The same answer as any other address, and nothing stored.
    const res = await request;
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ status: 'pending' });
    expect(await linksOf(guardian)).toEqual([]);
    expect((await childsInvites(child)).invites).toEqual([]);
  });
});
