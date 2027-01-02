import { describe, it, expect, afterAll, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, inArray, sql } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { adminRouter } from '../src/routes/admin';
import { messagesRouter } from '../src/routes/messages';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { getInstanceMute } from '../src/services/instanceMutes';
import { createUser, createDmChannel, addRelationship, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';
import { meanwhile } from './helpers/meanwhile';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping admin account-info tests — no database reachable');
}

// Production prefixes: the moderator allowlist strips /api/v1/admin.
const app = new Hono();
app.onError(errorHandler);
app.route('/api/v1/admin', adminRouter);
app.route('/api/v1/channels', messagesRouter);

async function tokenFor(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return signAccessToken({ userId, sessionId: session.id });
}

function req(method: string, path: string, token: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
const admin = (m: string, p: string, t: string, b?: unknown) => req(m, `/api/v1/admin${p}`, t, b);

async function setFlags(userId: bigint, flags: Partial<typeof schema.users.$inferInsert>) {
  await db.update(schema.users).set(flags).where(eq(schema.users.id, userId));
}
/** Ask for all of it while somebody else holds the rows of `held`, let everyone
 *  come as far as that, and do `then` before they go on. */
async function atOnce(held: bigint[], ask: Array<() => Promise<Response>>, then?: (tx: Tx) => Promise<unknown>): Promise<Response[]> {
  const { asked } = await db.transaction(async (tx) => {
    const [me] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
    for (const id of held) await tx.select().from(schema.users).where(eq(schema.users.id, id)).for('update');
    const asked = ask.map((one) => one());
    await vi.waitFor(async () => {
      const [waiting] = await db.execute<{ n: number }>(sql`
        WITH RECURSIVE waiting AS (
          SELECT pid FROM pg_stat_activity WHERE ${me!.pid}::int = ANY(pg_blocking_pids(pid))
          UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
        ) SELECT count(*)::int AS n FROM waiting`);
      expect(waiting!.n).toBe(ask.length);
    }, 5000);
    await then?.(tx);
    return { asked };
  });
  return Promise.all(asked);
}
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function userRow(userId: bigint) {
  const [u] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
  return u!;
}

describe.runIf(dbReady)('admin account info', () => {
  // Both got through, and nobody was left to run the instance.
  it('of two admins who take each other\'s rights at the same moment, one keeps theirs', async () => {
    for (const [method, path, body] of [
      ['POST', '/role', { role: 'none' }],
      ['POST', '/ban', {}],
      ['DELETE', ''],
    ] as const) {
      const both = [await createUser(), await createUser()];
      for (const id of both) await setFlags(id, { isAdmin: true });
      const tokens = [await tokenFor(both[0]!), await tokenFor(both[1]!)];
      const answers = await atOnce(both, [
        () => admin(method, `/users/${both[1]}${path}`, tokens[0]!, body),
        () => admin(method, `/users/${both[0]}${path}`, tokens[1]!, body),
      ]);
      expect(answers.map((a) => a.status).sort(), method + path).toEqual([200, 403]);
      const rows = [await userRow(both[0]!), await userRow(both[1]!)];
      expect(rows.filter((u) => u.isAdmin && !u.bannedAt && !u.deletedAt), method + path).toHaveLength(1);
    }
  });

  // Each waited for the other, and one of them got an error.
  it('a message that names both of them is in nobody\'s way', async () => {
    const [adminId, target] = [await createUser(), await createUser()];
    await setFlags(adminId, { isAdmin: true });
    const token = await tokenFor(adminId);
    await db.transaction(async (tx) => {
      await tx.select().from(schema.users).where(inArray(schema.users.id, [adminId, target])).for('key share');
      const answer = await Promise.race([
        admin('POST', `/users/${target}/role`, token, { role: 'moderator' }),
        tx.execute(sql`SELECT pg_sleep(4)`),
      ]);
      expect(answer).toMatchObject({ status: 200 });
    });
  });

  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  // What had been checked before was then written to what is left of them.
  it('nothing is changed of an account that is deleted at the same moment', async () => {
    const adminId = await createUser();
    await setFlags(adminId, { isAdmin: true });
    const token = await tokenFor(adminId);
    for (const [method, path, body] of [
      ['PATCH', 'username', { username: 'after_all' }],
      ['PATCH', 'date-of-birth', { dateOfBirth: '1990-01-01' }],
      ['POST', 'mute', { duration: '1h' }],
      ['POST', 'subscription', { tier: 'scout', duration: '1m' }],
    ] as const) {
      const target = await createUser();
      const before = await userRow(target);
      const deletedAt = new Date();
      const [answer] = await atOnce([target], [() => admin(method, `/users/${target}/${path}`, token, body)], (tx) =>
        tx.update(schema.users).set({ deletedAt }).where(eq(schema.users.id, target)),
      );
      expect(answer!.status, path).toBe(404);
      expect(await userRow(target), path).toEqual({ ...before, deletedAt });
      expect(await db.select().from(schema.subscriptions).where(eq(schema.subscriptions.userId, target))).toEqual([]);
    }
  });

  // And not only when all the rest is done.
  it('whoever is deleted is out at once', async () => {
    const [adminId, target] = [await createUser(), await createUser()];
    await setFlags(adminId, { isAdmin: true });
    const token = await tokenFor(adminId);
    await tokenFor(target);
    const answer = await meanwhile(
      (tx) => tx.select().from(schema.sessions).where(eq(schema.sessions.userId, target)).for('update'),
      () => admin('DELETE', `/users/${target}`, token),
      async () => expect(await userRow(target)).toMatchObject({ bannedAt: expect.any(Date), bannedUntil: null, deletedAt: null }),
    );
    expect(answer.status).toBe(200);
    expect(await userRow(target)).toMatchObject({ bannedAt: null, deletedAt: expect.any(Date) });
  });

  it('account info + contacts are admin-only; moderators get 403', async () => {
    const adminId = await createUser();
    await setFlags(adminId, { isAdmin: true });
    const mod = await createUser();
    await setFlags(mod, { isModerator: true });
    const target = await createUser({ dateOfBirth: '1990-05-01' });

    const info = await admin('GET', `/users/${target}`, await tokenFor(adminId));
    expect(info.status).toBe(200);
    const { account } = (await info.json()) as { account: Record<string, unknown> };
    expect(account.email).toBe(`u-${target}@test.local`);
    expect(account.dateOfBirth).toBe('1990-05-01');
    expect(account.muted).toBe(false);

    const modToken = await tokenFor(mod);
    expect((await admin('GET', `/users/${target}`, modToken)).status).toBe(403);
    expect((await admin('GET', `/users/${target}/contacts`, modToken)).status).toBe(403);
    expect((await admin('PATCH', `/users/${target}/username`, modToken, { username: 'x_mod' })).status).toBe(403);
    expect((await admin('PATCH', `/users/${target}/email`, modToken, { email: 'm@x.test' })).status).toBe(403);
    expect((await admin('PATCH', `/users/${target}/date-of-birth`, modToken, { dateOfBirth: '1991-01-01' })).status).toBe(403);
    expect((await admin('POST', `/users/${target}/password-reset`, modToken)).status).toBe(403);
  });

  it('moderators see no email or DOB in the user list, and cannot search by email', async () => {
    const mod = await createUser();
    await setFlags(mod, { isModerator: true });
    const target = await createUser({ dateOfBirth: '1990-05-01' });
    const modToken = await tokenFor(mod);

    const byName = await admin('GET', `/users?q=u_${target}`, modToken);
    const { users } = (await byName.json()) as { users: Array<Record<string, unknown>> };
    const row = users.find((u) => u.id === target.toString())!;
    expect(row).toBeDefined();
    expect(row.email).toBeNull();
    expect(row.dateOfBirth).toBeNull();

    const byEmail = await admin('GET', `/users?q=u-${target}@test.local`, modToken);
    const found = ((await byEmail.json()) as { users: Array<{ id: string }> }).users;
    expect(found.some((u) => u.id === target.toString())).toBe(false);
  });

  it('a muted account cannot send; unmute restores it; moderators can mute non-staff only', async () => {
    const mod = await createUser();
    await setFlags(mod, { isModerator: true });
    const alice = await createUser();
    const bob = await createUser();
    await addRelationship(alice, bob, 'friend');
    await addRelationship(bob, alice, 'friend');
    const dm = await createDmChannel([alice, bob]);
    const modToken = await tokenFor(mod);
    const aliceToken = await tokenFor(alice);

    const muted = await admin('POST', `/users/${alice}/mute`, modToken, { duration: '1d' });
    expect(muted.status).toBe(200);
    expect(await getInstanceMute(alice)).not.toBeNull();

    const blocked = await req('POST', `/api/v1/channels/${dm}/messages`, aliceToken, { content: 'hi' });
    expect(blocked.status).toBe(403);
    const err = (await blocked.json()) as { error: { code: string } };
    expect(err.error.code).toBe('INSTANCE_MUTED');

    expect((await admin('POST', `/users/${alice}/unmute`, modToken)).status).toBe(200);
    const sent = await req('POST', `/api/v1/channels/${dm}/messages`, aliceToken, { content: 'hi again' });
    expect(sent.status).toBeLessThan(300);

    // Moderators may not mute staff (same guard as ban).
    const otherMod = await createUser();
    await setFlags(otherMod, { isModerator: true });
    expect((await admin('POST', `/users/${otherMod}/mute`, modToken, { duration: '1h' })).status).toBe(403);
  });

  it('an expired timed mute is not a mute', async () => {
    const u = await createUser();
    await setFlags(u, { mutedAt: new Date(Date.now() - 2 * 3600_000), mutedUntil: new Date(Date.now() - 3600_000) });
    expect(await getInstanceMute(u)).toBeNull();
    await setFlags(u, { mutedAt: new Date(), mutedUntil: null });
    expect(await getInstanceMute(u)).toEqual({ until: null }); // permanent
  });

  it('notes: moderators add and list, delete only their own; admins delete any', async () => {
    const adminId = await createUser();
    await setFlags(adminId, { isAdmin: true });
    const modA = await createUser();
    const modB = await createUser();
    await setFlags(modA, { isModerator: true });
    await setFlags(modB, { isModerator: true });
    const target = await createUser();
    const tA = await tokenFor(modA);
    const tB = await tokenFor(modB);

    const created = await admin('POST', `/users/${target}/notes`, tA, { body: 'Warned about spam' });
    expect(created.status).toBe(200);
    const { note } = (await created.json()) as { note: { id: string } };

    const list = await admin('GET', `/users/${target}/notes`, tB);
    const { notes } = (await list.json()) as {
      notes: Array<{ id: string; body: string; author: { id: string } | null }>;
    };
    expect(notes[0]!.body).toBe('Warned about spam');
    expect(notes[0]!.author!.id).toBe(modA.toString());

    expect((await admin('DELETE', `/users/${target}/notes/${note.id}`, tB)).status).toBe(403);
    expect((await admin('DELETE', `/users/${target}/notes/${note.id}`, await tokenFor(adminId))).status).toBe(200);
    expect((await admin('POST', `/users/${target}/notes`, tA, { body: '   ' })).status).toBe(400);
  });

  it('contacts lists friends, requests, blocks and DM partners', async () => {
    const adminId = await createUser();
    await setFlags(adminId, { isAdmin: true });
    const target = await createUser();
    const friend = await createUser();
    const blocked = await createUser();
    const requester = await createUser();
    const dmPeer = await createUser();
    await addRelationship(target, friend, 'friend');
    await addRelationship(target, blocked, 'blocked');
    await addRelationship(target, requester, 'incoming_request');
    await createDmChannel([target, dmPeer]);

    const res = await admin('GET', `/users/${target}/contacts`, await tokenFor(adminId));
    expect(res.status).toBe(200);
    const c = (await res.json()) as Record<string, Array<{ id: string }>>;
    expect(c.friends!.map((p) => p.id)).toEqual([friend.toString()]);
    expect(c.blocked!.map((p) => p.id)).toEqual([blocked.toString()]);
    expect(c.incomingRequests!.map((p) => p.id)).toEqual([requester.toString()]);
    expect(c.outgoingRequests).toEqual([]);
    expect(c.dmPartners!.map((p) => p.id)).toEqual([dmPeer.toString()]);
  });

  it('what is from the same moment comes in the same order each time', async () => {
    const adminId = await createUser();
    await setFlags(adminId, { isAdmin: true });
    const target = await createUser();
    const others: bigint[] = [];
    for (let n = 0; n < 6; n++) others.push(await createUser());
    const newestFirst = others.toReversed().map(String);
    const since = new Date(Date.now() - 60_000);
    // Written down in another order than the one they are to come in.
    for (const n of [3, 0, 5, 1, 4, 2]) {
      await addRelationship(target, others[n]!, 'friend');
      const id = BigInt(n + 1);
      await db.insert(schema.staffNotes).values({ id: target + id, userId: target, authorId: adminId, body: `${n}`, createdAt: since });
    }
    const chats: bigint[] = [];
    for (const other of others) chats.push(await createDmChannel([target, other]));
    await db.update(schema.relationships).set({ createdAt: since }).where(eq(schema.relationships.userId, target));
    await db.update(schema.dmRecipients).set({ joinedAt: since }).where(eq(schema.dmRecipients.userId, target));

    const t = await tokenFor(adminId);
    const contacts = (await (await admin('GET', `/users/${target}/contacts`, t)).json()) as Record<string, Array<{ id: string }>>;
    expect(contacts.friends!.map((p) => p.id)).toEqual(newestFirst);
    expect(contacts.dmPartners!.map((p) => p.id)).toEqual(newestFirst);
    const { peers } = (await (await admin('GET', `/users/${target}/dm-peers`, t)).json()) as { peers: Array<{ channelId: string }> };
    expect(peers.map((p) => p.channelId)).toEqual(chats.toSorted((a, b) => (a < b ? 1 : -1)).map(String));
    const { notes } = (await (await admin('GET', `/users/${target}/notes`, t)).json()) as { notes: Array<{ body: string }> };
    expect(notes.map((n) => n.body)).toEqual(['5', '4', '3', '2', '1', '0']);
  });

  it('admin edits: username (taken → 400), email (verified), DOB (13+ only, re-locks)', async () => {
    const adminId = await createUser();
    await setFlags(adminId, { isAdmin: true });
    const t = await tokenFor(adminId);
    const target = await createUser();
    const other = await createUser();

    const renamed = `renamed_${target}`.slice(0, 32);
    expect((await admin('PATCH', `/users/${target}/username`, t, { username: renamed })).status).toBe(200);
    const after = await userRow(target);
    expect(after.username).toBe(renamed);
    expect(after.usernameChangedAt).toBeNull(); // staff fix doesn't use the owner's allowance
    expect((await admin('PATCH', `/users/${target}/username`, t, { username: `u_${other}` })).status).toBe(400);

    await setFlags(target, { emailVerified: false });
    expect((await admin('PATCH', `/users/${target}/email`, t, { email: `new-${target}@test.local` })).status).toBe(200);
    const mailed = await userRow(target);
    expect(mailed.email).toBe(`new-${target}@test.local`);
    expect(mailed.emailVerified).toBe(true);

    const tooYoung = new Date();
    tooYoung.setUTCFullYear(tooYoung.getUTCFullYear() - 10);
    const young = tooYoung.toISOString().slice(0, 10);
    expect((await admin('PATCH', `/users/${target}/date-of-birth`, t, { dateOfBirth: young })).status).toBe(400);
    await setFlags(target, { dobLocked: false });
    expect((await admin('PATCH', `/users/${target}/date-of-birth`, t, { dateOfBirth: '1985-02-03' })).status).toBe(200);
    const dob = await userRow(target);
    expect(dob.dateOfBirth).toBe('1985-02-03');
    expect(dob.dobLocked).toBe(true);
  });

  it('audit rows for email and DOB changes never contain the values', async () => {
    const adminId = await createUser();
    await setFlags(adminId, { isAdmin: true });
    const t = await tokenFor(adminId);
    const target = await createUser();
    await admin('PATCH', `/users/${target}/email`, t, { email: `secret-${target}@test.local` });
    await admin('PATCH', `/users/${target}/date-of-birth`, t, { dateOfBirth: '1977-07-07' });
    const events = await db
      .select({ kind: schema.securityEvents.kind, detail: schema.securityEvents.detail })
      .from(schema.securityEvents)
      .where(eq(schema.securityEvents.userId, target));
    const text = JSON.stringify(events);
    expect(events.map((e) => e.kind)).toEqual(expect.arrayContaining(['staff_email_change', 'staff_dob_set']));
    expect(text).not.toContain('secret-');
    expect(text).not.toContain('1977');
  });
});
