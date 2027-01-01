import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { errorHandler } from '../src/middleware';
import { familyRouter } from '../src/routes/family';
import { authRouter } from '../src/routes/auth';
import { eventBus, type PublishedEvent } from '../src/gateway/bus';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import {
  guardianInviteHandle,
  MAX_CHILDREN_PER_PARENT,
  PARENT_INVITES_PER_DAY,
  supervisionStateFor,
} from '../src/services/supervision';

// POST /family/request-parent (a child invites a guardian by email) and the
// parts of /family/me, DELETE /family/links and the guardian's accept that it
// feeds. Mail is stubbed: `configured` is the instance's SMTP state, `sent`
// every guardian invite handed to the mailer (with the confirmation link an
// invite to an unproven account carries). The invite goes out after the
// answer, so a test waits for it.
interface SentInvite {
  to: string;
  childName: string;
  confirm?: { verifyUrl: string; expiresInMinutes: number } | null;
}
const mail = vi.hoisted(() => ({
  configured: true,
  sent: [] as SentInvite[],
}));
vi.mock('../src/services/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/email')>()),
  isEmailConfigured: () => mail.configured,
  sendParentLinkInvitationEmail: async (args: SentInvite) => {
    mail.sent.push(args);
  },
}));

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping family-request-parent tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/', familyRouter);
app.route('/auth', authRouter);

/** A YYYY-MM-DD DOB `years` before now (birthday already passed). */
function dobForAge(years: number): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

const tokens = new Map<bigint, string>();
async function tokenFor(userId: bigint): Promise<string> {
  let token = tokens.get(userId);
  if (!token) {
    const { session } = await createSession({ userId, userAgent: null, ipAddress: null });
    token = await signAccessToken({ userId, sessionId: session.id });
    tokens.set(userId, token);
  }
  return token;
}

async function call(userId: bigint, method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${await tokenFor(userId)}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const invite = (childId: bigint, email: string) =>
  call(childId, 'POST', '/family/request-parent', { email });
const accept = (parentId: bigint, childId: bigint) =>
  call(parentId, 'POST', `/family/child-requests/${childId}/accept`);

interface Row {
  id: string;
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  status?: string;
  customStatus?: string | null;
}
interface Summary {
  outgoingParentRequests: Row[];
  incomingChildRequests: Row[];
  supervisedBy: Row[];
}
async function familyMe(userId: bigint): Promise<Summary> {
  const res = await call(userId, 'GET', '/family/me');
  expect(res.status).toBe(200);
  return (await res.json()) as Summary;
}

const minor = () => createUser({ dateOfBirth: dobForAge(15) });

/** An adult whose seeded address (u-<id>@test.local) is verified and proven
 *  unless told otherwise. `proven: false` with `verified` is an account the
 *  server auto-verified while it had no mail (users.email_proven_at NULL). */
async function adult(
  opts: { verified?: boolean; proven?: boolean } = {},
): Promise<{ id: bigint; email: string }> {
  const id = await createUser({ dateOfBirth: dobForAge(40) });
  const verified = opts.verified ?? true;
  if (verified) {
    const proven = opts.proven ?? true;
    await db
      .update(schema.users)
      .set({ emailVerified: true, emailProvenAt: proven ? new Date() : null })
      .where(eq(schema.users.id, id));
  }
  return { id, email: `u-${id}@test.local` };
}

async function linkBetween(parentId: bigint, childId: bigint) {
  const [row] = await db
    .select({
      status: schema.parentChildLinks.status,
      initiatedBy: schema.parentChildLinks.initiatedBy,
    })
    .from(schema.parentChildLinks)
    .where(
      and(
        eq(schema.parentChildLinks.parentId, parentId),
        eq(schema.parentChildLinks.childId, childId),
      ),
    )
    .limit(1);
  return row ?? null;
}

describe.runIf(dbReady)('guardian invites by email (integration)', () => {
  beforeAll(() => {
    // The in-memory limiter, so each fresh child / address starts with a full budget.
    __setRateLimitRedis(null);
  });
  beforeEach(() => {
    mail.configured = true;
    mail.sent.length = 0;
  });
  afterAll(async () => {
    __setRateLimitRedis(undefined);
    await cleanupAll();
    await closeDb();
  });

  it('an unverified account holding the address is not made the guardian request target', async () => {
    const child = await minor();
    const squatter = await adult({ verified: false });

    const res = await invite(child, squatter.email);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ status: 'pending' });

    // No request row, so the claimant never sees the child or gets to accept.
    expect(await linkBetween(squatter.id, child)).toBeNull();
    expect((await familyMe(squatter.id)).incomingChildRequests).toEqual([]);
    expect((await familyMe(child)).outgoingParentRequests).toEqual([]);
    expect((await accept(squatter.id, child)).status).toBe(403);
    expect(await linkBetween(squatter.id, child)).toBeNull();
    // The mailbox's real owner is mailed instead, with a link that confirms
    // the address for whoever holds the account (signed in to it).
    await vi.waitFor(() => expect(mail.sent.map((m) => m.to)).toEqual([squatter.email]));
    expect(mail.sent[0]!.confirm?.verifyUrl).toMatch(/\/verify-email\?token=/);
  });

  it('a request left on an unverified account before the fix cannot be accepted until verified', async () => {
    const child = await minor();
    const claimant = await adult({ verified: false });
    await db.insert(schema.parentChildLinks).values({
      parentId: claimant.id,
      childId: child,
      status: 'pending',
      initiatedBy: 'child',
    });

    // Its own code, so the apps can offer to resend the verification email;
    // the message older apps match on is unchanged.
    const refused = await accept(claimant.id, child);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: {
        code: 'EMAIL_NOT_VERIFIED',
        message: 'Verify your email address first, then accept the request.',
      },
    });
    expect((await linkBetween(claimant.id, child))?.status).toBe('pending');

    await db
      .update(schema.users)
      .set({ emailVerified: true, emailProvenAt: new Date() })
      .where(eq(schema.users.id, claimant.id));
    expect((await accept(claimant.id, child)).status).toBe(200);
    expect((await linkBetween(claimant.id, child))?.status).toBe('active');
  });

  it('an account verified only because the server had no mail is no proof of the address', async () => {
    // Signed up while the server had no mail (auto-verified), then the
    // operator set mail up: the account still only claims the address.
    const child = await minor();
    const claimant = await adult({ verified: true, proven: false });

    const res = await invite(child, claimant.email);
    expect(res.status).toBe(201);
    expect(await linkBetween(claimant.id, child)).toBeNull();
    expect((await familyMe(claimant.id)).incomingChildRequests).toEqual([]);
    // The address's owner is mailed instead, as for any unproven holder, with
    // a link that proves it.
    await vi.waitFor(() => expect(mail.sent.map((m) => m.to)).toEqual([claimant.email]));
    expect(mail.sent[0]!.confirm?.verifyUrl).toMatch(/\/verify-email\?token=/);

    // A request it already holds (made while the lookup trusted the flag)
    // waits until the address is proven, with the code the apps offer a
    // confirmation link on.
    await db.insert(schema.parentChildLinks).values({
      parentId: claimant.id,
      childId: child,
      status: 'pending',
      initiatedBy: 'child',
    });
    const refused = await accept(claimant.id, child);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
      'EMAIL_NOT_VERIFIED',
    );
    expect((await linkBetween(claimant.id, child))?.status).toBe('pending');

    await db
      .update(schema.users)
      .set({ emailProvenAt: new Date() })
      .where(eq(schema.users.id, claimant.id));
    expect((await accept(claimant.id, child)).status).toBe(200);
    expect((await linkBetween(claimant.id, child))?.status).toBe('active');
  });

  it("the link in that invite proves the address, and the child's next invite reaches the account", async () => {
    const child = await minor();
    const parent = await adult({ verified: true, proven: false });
    expect((await invite(child, parent.email)).status).toBe(201);
    await vi.waitFor(() => expect(mail.sent).toHaveLength(1));
    const token = new URL(mail.sent[0]!.confirm!.verifyUrl).searchParams.get('token')!;
    const proven = async () => {
      const [u] = await db
        .select({ at: schema.users.emailProvenAt })
        .from(schema.users)
        .where(eq(schema.users.id, parent.id));
      return u!.at;
    };

    // Opened signed in to any other account, it proves nothing.
    const stranger = await adult();
    expect((await call(stranger.id, 'POST', '/auth/verify-email', { token })).status).toBe(403);
    expect(await proven()).toBeNull();
    // Opened signed in to the account it was made for, it does.
    expect((await call(parent.id, 'POST', '/auth/verify-email', { token })).status).toBe(200);
    expect(await proven()).toBeInstanceOf(Date);

    // Asked again, the request reaches the account, and no mail goes out.
    mail.sent.length = 0;
    expect((await invite(child, parent.email)).status).toBe(201);
    expect((await linkBetween(parent.id, child))?.status).toBe('pending');
    expect((await accept(parent.id, child)).status).toBe(200);
    expect((await linkBetween(parent.id, child))?.status).toBe('active');
    expect(mail.sent).toEqual([]);
  });

  it('a parent who signs up after the first invite gets the link on the same day', async () => {
    const child = await minor();
    const address = `new-parent-${child}@example.com`;
    expect((await invite(child, address)).status).toBe(201);
    await vi.waitFor(() => expect(mail.sent).toHaveLength(1));
    expect(mail.sent[0]).toMatchObject({ to: address, confirm: null });

    // They sign up in a phone app, which doesn't insist on confirming.
    const parent = await adult({ verified: false });
    await db.update(schema.users).set({ email: address }).where(eq(schema.users.id, parent.id));
    expect((await invite(child, address)).status).toBe(201);
    await vi.waitFor(() => expect(mail.sent).toHaveLength(2));
    const link = mail.sent[1]!.confirm!.verifyUrl;
    const res = await call(parent.id, 'POST', '/auth/verify-email', {
      token: new URL(link).searchParams.get('token'),
    });
    expect(res.status).toBe(200);

    // The third and last of the day reaches the account.
    expect((await invite(child, address)).status).toBe(201);
    expect((await linkBetween(parent.id, child))?.status).toBe('pending');
    expect(mail.sent).toHaveLength(2);
  });

  it('sends nothing when the account moves off the address before the link is made', async () => {
    const child = await minor();
    const parent = await adult({ verified: false });
    await db.transaction(async (tx) => {
      // Its row is held: the invite answers all the same, as the link is made
      // after the answer.
      await tx
        .update(schema.users)
        .set({ email: `moved-off-${parent.id}@example.com` })
        .where(eq(schema.users.id, parent.id));
      expect((await invite(child, parent.email)).status).toBe(201);
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(mail.sent).toEqual([]);
  });

  it('banned, bot and deleted accounts are never the target and get no mail', async () => {
    const child = await minor();
    // Unproven, so that only being banned, a bot or deleted keeps a link from
    // being mailed.
    const banned = await adult({ proven: false });
    await db
      .update(schema.users)
      .set({ bannedAt: new Date(Date.now() - 60_000), bannedUntil: null })
      .where(eq(schema.users.id, banned.id));
    const bot = await adult({ proven: false });
    await db.update(schema.users).set({ isBot: true }).where(eq(schema.users.id, bot.id));
    const gone = await adult({ proven: false });
    await db
      .update(schema.users)
      .set({ deletedAt: new Date() })
      .where(eq(schema.users.id, gone.id));

    for (const holder of [banned, bot, gone]) {
      const res = await invite(child, holder.email);
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ status: 'pending' });
      expect(await linkBetween(holder.id, child)).toBeNull();
    }
    // The mail goes out after the answer: give one time to.
    await new Promise((r) => setTimeout(r, 200));
    expect(mail.sent).toEqual([]);
  });

  it('answers the same whether or not the address has an account', async () => {
    const child = await minor();
    const parent = await adult();

    const known = await invite(child, parent.email);
    const unknown = await invite(child, `nobody-${parent.id}@test.local`);
    expect(known.status).toBe(201);
    expect(unknown.status).toBe(known.status);
    expect(await unknown.json()).toEqual(await known.json());
    // Only the address with no account is mailed: the sign-up invite, with no
    // link to confirm anything.
    await vi.waitFor(() => expect(mail.sent).toHaveLength(1));
    expect(mail.sent[0]!.to).toBe(`nobody-${parent.id}@test.local`);
    expect(mail.sent[0]!.confirm ?? null).toBeNull();

    // Asking again for an address that is already pending used to be a 409.
    const again = await invite(child, parent.email);
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual({ status: 'pending' });
  });

  it("the child's /family/me shows the typed address under a handle, never the account", async () => {
    const child = await minor();
    const parent = await adult();
    // An address that doesn't spell the account id, so the id can't show
    // up in the response by way of the address.
    const address = `guardian-of-${child}@test.local`;
    await db
      .update(schema.users)
      .set({
        email: address,
        displayName: 'Real Guardian Name',
        avatarUrl: 'https://cdn.test/guardian.png',
        status: 'online',
        customStatus: 'at work',
      })
      .where(eq(schema.users.id, parent.id));

    // Typed with spaces and capitals: the lookup normalizes like signup does.
    expect((await invite(child, `  ${address.toUpperCase()} `)).status).toBe(201);
    expect(await linkBetween(parent.id, child)).toEqual({
      status: 'pending',
      initiatedBy: 'child',
    });

    const mine = await familyMe(child);
    expect(mine.outgoingParentRequests).toEqual([
      {
        id: guardianInviteHandle(child, parent.id),
        username: address,
        displayName: address,
        avatarUrl: null,
        status: 'offline',
        customStatus: null,
      },
    ]);
    const raw = JSON.stringify(mine);
    expect(raw).not.toContain(String(parent.id));
    expect(raw).not.toContain('Real Guardian Name');
    expect(raw).not.toContain('guardian.png');
    expect(raw).not.toContain('at work');

    // The guardian still sees who is asking.
    expect((await familyMe(parent.id)).incomingChildRequests.map((u) => u.id)).toEqual([
      String(child),
    ]);
  });

  it('the child cancels by the handle; a raw user id does nothing', async () => {
    const child = await minor();
    const parent = await adult();
    await invite(child, parent.email);

    // A guessed account id must not confirm whose address it was.
    const guess = await call(child, 'DELETE', `/family/links/${parent.id}`);
    expect(guess.status).toBe(200);
    expect((await linkBetween(parent.id, child))?.status).toBe('pending');

    const cancel = await call(
      child,
      'DELETE',
      `/family/links/${guardianInviteHandle(child, parent.id)}`,
    );
    expect(cancel.status).toBe(200);
    expect(await linkBetween(parent.id, child)).toBeNull();
    expect((await familyMe(child)).outgoingParentRequests).toEqual([]);
  });

  it('the invited guardian can still decline or accept', async () => {
    const child = await minor();
    const parent = await adult();

    await invite(child, parent.email);
    expect((await call(parent.id, 'DELETE', `/family/links/${child}`)).status).toBe(200);
    expect(await linkBetween(parent.id, child)).toBeNull();

    await invite(child, parent.email);
    expect((await accept(parent.id, child)).status).toBe(200);
    expect((await linkBetween(parent.id, child))?.status).toBe('active');
    const mine = await familyMe(child);
    expect(mine.outgoingParentRequests).toEqual([]);
    expect(mine.supervisedBy.map((u) => u.id)).toEqual([String(parent.id)]);
  });

  it('everybody hears at once of a second guardian to whom the first one says yes', async () => {
    for (const asks of ['child', 'guardian']) {
      const [child, first, second] = [await minor(), await adult(), await adult()];
      await invite(child, first.email);
      if (asks === 'child') await invite(child, second.email);
      else await call(second.id, 'POST', '/family/links', { username: `u_${child}` });
      await accept(first.id, child);
      await (asks === 'child' ? accept(second.id, child) : call(child, 'POST', `/family/links/${second.id}/accept`));
      const heard: PublishedEvent[] = [];
      const stop = eventBus().subscribe((event) => void heard.push(event));
      const yes = await call(first.id, 'POST', `/family/children/${child}/guardians/${second.id}/accept`);
      stop();
      expect(yes.status).toBe(200);
      // Each of them hears what holds for themselves, and nothing of the others.
      const all = [child, first.id, second.id].map(async (userId) => ({ t: 'FAMILY_SUPERVISION_UPDATE', d: await supervisionStateFor(userId), audience: { kind: 'user', userId } }));
      expect(heard).toEqual(await Promise.all(all));
      expect(heard.map((event) => (event.d as { supervised: boolean }).supervised)).toEqual([true, false, false]);
    }
  });

  it('a child and a guardian who ask each other at the same moment', async () => {
    const child = await minor();
    const parent = await adult();
    // A session names its owner, too: it would have to wait here.
    for (const who of [child, parent.id]) await tokenFor(who);
    const both = await db.transaction(async (tx) => {
      // Both need the guardian's row, and get to it one after the other.
      await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, parent.id)).for('update');
      const byAddress = invite(child, parent.email);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const byName = call(parent.id, 'POST', '/family/links', { username: `u_${child}` });
      await new Promise((resolve) => setTimeout(resolve, 200));
      return () => Promise.all([byAddress, byName]);
    });
    expect((await both()).map((res) => res.status)).toEqual([201, 409]);
    expect(await linkBetween(parent.id, child)).toMatchObject({ status: 'pending', initiatedBy: 'child' });
  });

  it('a link that begins while the child asks stays as it is', async () => {
    const child = await minor();
    const parent = await adult();
    const asked = await db.transaction(async (tx) => {
      await tx.insert(schema.parentChildLinks).values({ parentId: parent.id, childId: child, status: 'active' });
      const byAddress = invite(child, parent.email);
      await new Promise((resolve) => setTimeout(resolve, 200));
      return () => byAddress;
    });
    expect((await asked()).status).toBe(201);
    expect(await linkBetween(parent.id, child)).toMatchObject({ status: 'active', initiatedBy: 'parent' });
  });

  it('a child that deletes its account while it asks has asked nobody', async () => {
    const child = await minor();
    const parent = await adult();
    await tokenFor(child);
    const asked = await db.transaction(async (tx) => {
      const itself = eq(schema.users.id, child);
      await tx.select({ id: schema.users.id }).from(schema.users).where(itself).for('update');
      const byAddress = invite(child, parent.email);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.update(schema.users).set({ deletedAt: new Date() }).where(itself);
      return () => byAddress;
    });
    expect((await asked()).status).toBe(404);
    expect(await linkBetween(parent.id, child)).toBeNull();
  });

  it('only somebody who was asked hears that there is no place left', async () => {
    const child = await minor();
    const [busy, other, stranger] = [await adult(), await adult(), await adult()];
    const link = (parentId: bigint, childId: bigint, more: Partial<typeof schema.parentChildLinks.$inferInsert> = {}) =>
      db.insert(schema.parentChildLinks).values({ parentId, childId, status: 'active', ...more });
    for (const parent of [busy, other]) await link(parent.id, child);
    for (let i = 1; i < MAX_CHILDREN_PER_PARENT; i++) await link(busy.id, await minor());
    const yes = async (who: bigint, path: string) => {
      const res = await call(who, 'POST', `/family/${path}/accept`);
      return [res.status, ((await res.json()) as { error: { message: string } }).error.message];
    };
    for (const path of [`child-requests/${child}`, `links/${busy.id}`]) {
      expect(await yes(stranger.id, path)).toEqual([400, 'No pending request from that account']);
    }

    await link(stranger.id, child, { status: 'pending', initiatedBy: 'child' });
    await link(busy.id, stranger.id, { status: 'pending' });
    expect(await yes(stranger.id, `child-requests/${child}`)).toEqual([400, 'That account already has the maximum of 2 guardians']);
    expect(await yes(stranger.id, `links/${busy.id}`)).toEqual([400, 'That guardian is already supervising the maximum of 6 accounts']);
    for (const [parentId, childId] of [[stranger.id, child], [busy.id, stranger.id]] as const) {
      expect((await linkBetween(parentId, childId))?.status).toBe('pending');
    }
  });

  it(`caps a child at ${PARENT_INVITES_PER_DAY} invites a day and an address at one email a day`, async () => {
    const child = await minor();
    const addresses = Array.from(
      { length: PARENT_INVITES_PER_DAY },
      (_, i) => `cap${i}-${child}@test.local`,
    );
    for (const address of addresses) {
      expect((await invite(child, address)).status).toBe(201);
    }
    const over = await invite(child, `cap-over-${child}@test.local`);
    expect(over.status).toBe(429);
    const err = (await over.json()) as { error: { code: string; message: string } };
    expect(err.error.code).toBe('RATE_LIMITED');
    expect(mail.sent.map((m) => m.to)).toEqual(addresses);

    // Another child asking an address already mailed today gets the same
    // answer, but the address gets no second email.
    const other = await minor();
    const res = await invite(other, addresses[0]!);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ status: 'pending' });
    expect(mail.sent.filter((m) => m.to === addresses[0])).toHaveLength(1);
  });

  it(`siblings can all ask one guardian the same day, up to ${MAX_CHILDREN_PER_PARENT} new requests`, async () => {
    const parent = await adult();
    const children: bigint[] = [];
    for (let i = 0; i < MAX_CHILDREN_PER_PARENT; i++) {
      const child = await minor();
      children.push(child);
      expect((await invite(child, parent.email)).status).toBe(201);
      expect((await linkBetween(parent.id, child))?.status).toBe('pending');
    }
    // Past the daily cap the request is dropped without a different answer.
    const extra = await minor();
    const res = await invite(extra, parent.email);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ status: 'pending' });
    expect(await linkBetween(parent.id, extra)).toBeNull();
    expect((await familyMe(parent.id)).incomingChildRequests).toHaveLength(MAX_CHILDREN_PER_PARENT);
  });

  it('refuses adults, accounts with no birth date and minors who already have a guardian', async () => {
    const target = await adult();
    const grownUp = (await adult()).id;
    const legacy = await createUser(); // no DOB on record
    const supervised = await minor();
    const guardian = await adult();
    await db.insert(schema.parentChildLinks).values({
      parentId: guardian.id,
      childId: supervised,
      status: 'active',
      initiatedBy: 'parent',
    });

    for (const caller of [grownUp, legacy, supervised]) {
      expect((await invite(caller, target.email)).status).toBe(403);
      expect((await invite(caller, `nobody-${caller}@test.local`)).status).toBe(403);
      expect(await linkBetween(target.id, caller)).toBeNull();
    }
    expect(mail.sent).toEqual([]);
  });

  it('refuses the email path on a server with no mail, before looking at the address', async () => {
    mail.configured = false;
    const child = await minor();
    const parent = await adult();

    const known = await invite(child, parent.email);
    const unknown = await invite(child, `nobody-${parent.id}@test.local`);
    expect(known.status).toBe(400);
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual(await known.json());
    expect(await linkBetween(parent.id, child)).toBeNull();

    // A request made earlier can't be accepted there either.
    await db.insert(schema.parentChildLinks).values({
      parentId: parent.id,
      childId: child,
      status: 'pending',
      initiatedBy: 'child',
    });
    expect((await accept(parent.id, child)).status).toBe(400);
    expect((await linkBetween(parent.id, child))?.status).toBe('pending');
    expect(mail.sent).toEqual([]);
  });

  it("refuses the child's own address", async () => {
    const child = await minor();
    expect((await invite(child, `u-${child}@test.local`)).status).toBe(400);
    expect(mail.sent).toEqual([]);
  });
});
