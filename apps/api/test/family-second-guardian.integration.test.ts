/**
 * A child that has a guardian gets another one only if that one says yes too.
 * Until then whoever waits sees and may nothing.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, schema, type Tx } from '../src/db';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { eventBus, setEventBus } from '../src/gateway/bus';
import { errorHandler } from '../src/middleware';
import { familyRouter } from '../src/routes/family';
import { acceptChildInitiatedLink, acceptLink, acceptOtherGuardian, getActiveParentIds, refuseOtherGuardian, removeLinkBetween, requestLink, supervisionSummary } from '../src/services/supervision';
import { cleanupAll, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

vi.mock('../src/services/email', async (original) => ({ ...(await original<object>()), isEmailConfigured: () => true }));

const dbReady = await probeDb();
if (!dbReady) console.warn('[integration] skipping second guardians: no database reachable');

const app = new Hono();
app.onError(errorHandler);
app.route('/', familyRouter);

const links = schema.parentChildLinks;
type Link = Partial<typeof links.$inferInsert>;
const link = (parentId: bigint, childId: bigint, more: Link = {}) => db.insert(links).values({ parentId, childId, ...more });
const linkOf = async (parentId: bigint, childId: bigint) => (await db.select().from(links).where(and(eq(links.parentId, parentId), eq(links.childId, childId))))[0];
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nobody = { status: 400, message: 'No pending request from that account' };

/** What comes of it if somebody else has changed something and isn't done yet. */
async function during<T>(change: (tx: Tx) => Promise<unknown>, what: () => Promise<T>) {
  const [changed, goes] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const other = db.transaction(async (tx) => {
    await change(tx);
    changed.resolve();
    await goes.promise;
  });
  await changed.promise;
  const outcome = Promise.allSettled([what()]);
  await Promise.race([outcome, later(150)]);
  goes.resolve();
  await other;
  return (await outcome)[0];
}
const brief = (id: bigint) => ({ id: String(id), username: `u_${id}`, displayName: 'Seed User', avatarUrl: null });

describe.runIf(dbReady)('a second guardian', () => {
  const before = eventBus();
  let told: Array<{ t: string; d: unknown; to: unknown }>;

  beforeEach(() => {
    told = [];
    setEventBus({ publish: (e) => void told.push({ t: e.t, d: e.d, to: e.audience }), publishRemote: () => {}, subscribe: () => () => {} });
  });
  afterEach(() => setEventBus(before));
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  /** Of whom it was, in the order they were told. */
  const heard = (t: string) => told.filter((one) => one.t === t).map((one) => (one.to as { userId?: bigint; userIds?: bigint[] }).userIds ?? (one.to as { userId: bigint }).userId);

  async function call(userId: bigint, method: string, path: string) {
    const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
    const res = await app.request(path, { method, headers: { authorization: `Bearer ${await signAccessToken({ userId, sessionId: session.id })}` } });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  /** A child whose guardian is mum, and dad, who has asked to be one too. */
  async function scene() {
    const [mum, dad, child] = [await createUser(), await createUser(), await createUser()];
    await link(mum, child, { status: 'active' });
    await link(dad, child);
    return { mum, dad, child };
  }

  it('waits for the first one, who hears of it once, and then holds', async () => {
    const { mum, dad, child } = await scene();
    for (let times = 0; times < 2; times++) {
      expect(await call(child, 'POST', `/family/links/${dad}/accept`)).toEqual({ status: 200, body: { ok: true, waitsForGuardian: true } });
    }
    expect(told).toEqual([
      { t: 'FAMILY_REQUEST_CREATE', d: { childId: String(child), childName: 'Seed User', kind: 'guardian', label: 'have Seed User as another guardian' }, to: { kind: 'users', userIds: [mum] } },
    ]);
    const { agreedAt } = (await linkOf(dad, child))!;
    expect(await linkOf(dad, child)).toMatchObject({ status: 'pending', agreedAt: expect.any(Date), acceptedAt: null });

    const [forMum, forDad, forChild] = [await supervisionSummary(mum), await supervisionSummary(dad), await supervisionSummary(child)];
    expect(forMum.children).toEqual([expect.objectContaining({ id: String(child), guardians: [], askingGuardians: [brief(dad)] })]);
    expect(forDad).toMatchObject({ children: [], incomingChildRequests: [], outgoingRequests: [{ id: String(child), waitsForGuardian: true }] });
    expect(forChild).toMatchObject({ incomingRequests: [], supervisedBy: [{ id: String(mum) }], outgoingParentRequests: [{ id: String(dad), username: `u_${dad}`, waitsForGuardian: true }] });

    // It is theirs in nothing yet: every route about a child says no.
    for (const { method, path } of familyRouter.routes.filter((one) => one.path.startsWith('/family/children/:childId') && one.method === 'GET')) {
      expect([path, (await call(dad, method, path.replace(':childId', String(child)).replace(':channelId', '1'))).status]).toEqual([path, 403]);
    }

    told = [];
    expect(await call(mum, 'POST', `/family/children/${child}/guardians/${dad}/accept`)).toEqual({ status: 200, body: { ok: true } });
    expect(await getActiveParentIds(child)).toEqual([mum, dad]);
    expect(await linkOf(dad, child)).toMatchObject({ status: 'active', agreedAt, acceptedAt: expect.any(Date) });
    expect(heard('FAMILY_SUPERVISION_UPDATE')).toEqual([child, mum, dad]);
    expect((await supervisionSummary(mum)).children).toEqual([expect.objectContaining({ guardians: [brief(dad)], askingGuardians: [] })]);
    expect((await supervisionSummary(dad)).children).toEqual([expect.objectContaining({ guardians: [brief(mum)], askingGuardians: [] })]);
  });

  it('is none after a no, and asks anew from the beginning', async () => {
    const { mum, dad, child } = await scene();
    await acceptLink(child, dad);
    told = [];
    expect(await call(mum, 'DELETE', `/family/children/${child}/guardians/${dad}`)).toEqual({ status: 200, body: { ok: true } });
    expect([await linkOf(dad, child), heard('FAMILY_SUPERVISION_UPDATE')]).toEqual([undefined, [child, mum, dad]]);
    await requestLink(dad, `u_${child}`);
    // The child has to say yes to that one, too.
    await expect(acceptOtherGuardian(mum, child, dad)).rejects.toMatchObject(nobody);
    expect((await supervisionSummary(child)).incomingRequests).toMatchObject([{ id: String(dad) }]);
    // What was over once begins anew as well, whatever is left in it.
    await db.update(links).set({ status: 'revoked', agreedAt: new Date() }).where(and(eq(links.parentId, dad), eq(links.childId, child)));
    await requestLink(dad, `u_${child}`);
    expect(await linkOf(dad, child)).toMatchObject({ status: 'pending', agreedAt: null });
  });

  it('waits as well if the child asked them both, by their address', async () => {
    const [mum, dad, child] = [await createUser(), await createUser(), await createUser({ dateOfBirth: '2012-01-01' })];
    await db.update(schema.users).set({ emailProvenAt: new Date() }).where(inArray(schema.users.id, [mum, dad]));
    for (const parent of [mum, dad]) await link(parent, child, { initiatedBy: 'child' });
    // At the same moment: one is the first.
    const yeses = await Promise.all([mum, dad].map((one) => call(one, 'POST', `/family/child-requests/${child}/accept`)));
    expect(yeses.map((one) => one.body).toSorted((a) => (a.waitsForGuardian ? 1 : -1))).toEqual([{ ok: true }, { ok: true, waitsForGuardian: true }]);
    const [first] = await getActiveParentIds(child);
    const second = first === mum ? dad : mum;
    expect(await getActiveParentIds(child)).toEqual([first]);
    expect(await supervisionSummary(second)).toMatchObject({ children: [], incomingChildRequests: [], outgoingRequests: [{ id: String(child), waitsForGuardian: true }] });
    // The child still knows only the address.
    const [shown] = (await supervisionSummary(child)).outgoingParentRequests;
    expect(shown).toMatchObject({ username: `u-${second}@test.local`, waitsForGuardian: true });
    expect(shown!.id).not.toBe(String(second));
    // It takes that back, and the guardian hears it.
    told = [];
    await removeLinkBetween(child, BigInt(shown!.id));
    expect([await linkOf(second, child), heard('FAMILY_SUPERVISION_UPDATE')]).toEqual([undefined, [child, first]]);
  });

  it('is nobody who has only waited until the first one left', async () => {
    const { mum, dad, child } = await scene();
    await acceptLink(child, dad);
    // Neither has the child said yes to this one, nor does that one wait any more.
    await link(await createUser(), child);
    await link(await createUser(), child, { agreedAt: new Date(Date.now() - 31 * 24 * 3_600_000) });
    told = [];
    await removeLinkBetween(mum, child);
    expect(await getActiveParentIds(child)).toEqual([]);
    expect(heard('FAMILY_SUPERVISION_UPDATE')).toEqual([child, dad]);
    await db.delete(links).where(and(eq(links.childId, child), ne(links.parentId, dad)));
    // It is as if the child had never answered.
    expect(await supervisionSummary(child)).toMatchObject({ outgoingParentRequests: [], incomingRequests: [{ id: String(dad) }] });
    expect((await supervisionSummary(dad)).outgoingRequests[0]).not.toHaveProperty('waitsForGuardian');
    expect(await acceptLink(child, dad)).toBe(false);
    expect(await getActiveParentIds(child)).toEqual([dad]);
  });

  it('waits for nobody who is banned for good, but for one who comes back', async () => {
    const { mum, dad, child } = await scene();
    const [aunt, bannedAt] = [await createUser(), new Date()];
    await link(aunt, child);
    const ban = (bannedUntil: Date | null) => db.update(schema.users).set({ bannedAt, bannedUntil }).where(eq(schema.users.id, mum));
    await ban(new Date(Date.now() + 3_600_000));
    expect(await acceptLink(child, dad)).toBe(true);
    await ban(null);
    // That one is there again with nobody's yes.
    expect(await supervisionSummary(child)).toMatchObject({ outgoingParentRequests: [], incomingRequests: [{ id: String(dad) }, { id: String(aunt) }] });
    expect(await acceptLink(child, dad)).toBe(false);
    // She is still one of two.
    await expect(acceptLink(child, aunt)).rejects.toThrow('You already have the maximum of 2 guardians');
    expect(await getActiveParentIds(child)).toEqual([mum, dad]);
  });

  it('waits also as long as the child is grown up by a date that is not its own', async () => {
    const { mum, dad, child } = await scene();
    const born = (dateOfBirth: string) => db.update(schema.users).set({ dateOfBirth }).where(eq(schema.users.id, child));
    await born('2000-01-01');
    expect(await acceptLink(child, dad)).toBe(true);
    await born('2012-01-01');
    expect(await getActiveParentIds(child)).toEqual([mum]);
    expect((await supervisionSummary(mum)).children).toMatchObject([{ askingGuardians: [brief(dad)] }]);
    await acceptOtherGuardian(mum, child, dad);
    // Nor is there room for a third one then.
    await born('2000-01-01');
    const aunt = await createUser();
    await expect(requestLink(aunt, `u_${child}`)).rejects.toThrow('That account already has the maximum of 2 guardians');
    await link(aunt, child);
    await expect(acceptLink(child, aunt)).rejects.toThrow('You already have the maximum of 2 guardians');
  });

  it('is told of to the first one only so often', async () => {
    const { mum, child } = await scene();
    const adults = await Promise.all(Array.from({ length: 31 }, () => createUser()));
    const answers = [];
    for (const adult of adults) {
      await link(adult, child);
      answers.push((await call(child, 'POST', `/family/links/${adult}/accept`)).status);
    }
    expect(answers).toEqual([...Array(30).fill(200), 429]);
    expect(heard('FAMILY_REQUEST_CREATE')).toEqual(Array(30).fill([mum]));
  });

  it('gets one and the same no wherever nobody waits', async () => {
    const { mum, dad, child } = await scene();
    const [other, stranger, third] = [await createUser(), await createUser(), await createUser()];
    const grown = await createUser({ dateOfBirth: '1990-01-01' });
    const young = await createUser({ dateOfBirth: '2012-01-01' });
    await link(mum, grown, { status: 'active' });
    for (const one of [grown, other]) await link(third, one, { agreedAt: new Date() });
    await link(young, child, { agreedAt: new Date() });
    for (const [who, of, whom] of [
      [mum, child, dad], // hasn't heard the child's yes yet
      [mum, child, mum],
      [mum, child, stranger],
      [mum, child, 1n],
      [mum, 1n, dad],
      [mum, other, third], // of somebody else
      [stranger, child, dad],
      [mum, grown, third], // is a child no more
    ] as const) {
      await expect(acceptOtherGuardian(who, of, whom), `${who} ${of} ${whom}`).rejects.toMatchObject(nobody);
      await expect(refuseOtherGuardian(who, of, whom), `${who} ${of} ${whom}`).rejects.toMatchObject(nobody);
    }
    await acceptLink(child, dad);
    // Not by those who have said yes already, nor by one who is no adult.
    for (const who of [dad, child]) await expect(acceptOtherGuardian(who, child, dad)).rejects.toMatchObject(nobody);
    await expect(acceptOtherGuardian(mum, child, young)).rejects.toMatchObject(nobody);
    expect((await supervisionSummary(mum)).children.map((one) => one.askingGuardians)).toEqual([[brief(dad)], []]);
    await acceptOtherGuardian(mum, child, dad);
    // Who is a guardian is taken out by nobody.
    for (const answer of [acceptOtherGuardian, refuseOtherGuardian]) await expect(answer(mum, child, dad)).rejects.toMatchObject(nobody);
    expect(await getActiveParentIds(child)).toEqual([mum, dad]);
  });

  it('is never one too many', async () => {
    const { mum, dad, child } = await scene();
    const [aunt, busy] = [await createUser(), await createUser()];
    for (let n = 0; n < 6; n++) await link(busy, await createUser(), { status: 'active' });
    for (const one of [aunt, busy]) await link(one, child);
    await expect(acceptLink(child, busy)).rejects.toThrow('That guardian is already supervising the maximum of 6 accounts');
    await db.update(links).set({ agreedAt: new Date() }).where(eq(links.childId, child));
    await expect(acceptOtherGuardian(mum, child, busy)).rejects.toThrow('That guardian is already supervising the maximum of 6 accounts');
    await acceptOtherGuardian(mum, child, dad);
    await expect(acceptOtherGuardian(dad, child, aunt)).rejects.toThrow('That account already has the maximum of 2 guardians');
    expect(await linkOf(aunt, child)).toMatchObject({ status: 'pending' });
  });

  // ── At the same moment ─────────────────────────────────────────────────

  it('has no more children than they may, whoever says yes at that moment', async () => {
    const { mum, dad, child } = await scene();
    await acceptLink(child, dad);
    for (let n = 0; n < 5; n++) await link(dad, await createUser(), { status: 'active' });
    const sixth = await createUser();
    const yes = await during(
      async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`supparent:${dad}`}))`);
        await tx.insert(links).values({ parentId: dad, childId: sixth, status: 'active' });
      },
      () => acceptOtherGuardian(mum, child, dad),
    );
    expect(yes).toMatchObject({ reason: { status: 400, message: 'That guardian is already supervising the maximum of 6 accounts' } });
    expect(await getActiveParentIds(child)).toEqual([mum]);
  });

  it('is one of two who get their yes at once', async () => {
    for (let n = 0; n < 20; n++) {
      const { mum, dad, child } = await scene();
      const aunt = await createUser();
      await link(aunt, child);
      for (const one of [dad, aunt]) await acceptLink(child, one);
      const yeses = await Promise.allSettled([dad, aunt].map((one) => acceptOtherGuardian(mum, child, one)));
      expect(yeses.map((one) => one.status).toSorted()).toEqual(['fulfilled', 'rejected']);
      expect(await getActiveParentIds(child)).toHaveLength(2);
    }
  });

  it('has the yes of somebody who was a guardian when it counted', async () => {
    const { mum, dad, child } = await scene();
    await acceptLink(child, dad);
    const late = await during((tx) => tx.delete(links).where(eq(links.parentId, mum)), () => acceptOtherGuardian(mum, child, dad));
    expect(late).toMatchObject({ reason: nobody });
    expect(await getActiveParentIds(child)).toEqual([]);

    const ends = new Set<string>();
    // So many milliseconds the yes is ahead. Whoever was first begins later the
    // next time: so it stays close, also on a slow machine.
    for (let n = 0, ahead = 4; n < 40; n++) {
      const { mum, dad, child } = await scene();
      await acceptLink(child, dad);
      const [yes, left] = await Promise.allSettled([
        later(Math.max(-ahead, 0)).then(() => acceptOtherGuardian(mum, child, dad)),
        later(Math.max(ahead, 0)).then(() => removeLinkBetween(mum, child)),
      ]);
      ahead += yes.status === 'fulfilled' ? -2 : 2;
      expect([n, left.status, await getActiveParentIds(child)]).toEqual([n, 'fulfilled', yes.status === 'fulfilled' ? [dad] : []]);
      if (yes.status === 'rejected') expect(yes.reason).toMatchObject(nobody);
      ends.add(yes.status);
    }
    expect(ends.size).toBe(2);
  });

  it('has the first of a yes and a no', async () => {
    for (let n = 0; n < 40; n++) {
      const { mum, dad, child } = await scene();
      await acceptLink(child, dad);
      const [yes, no] = await Promise.allSettled([acceptOtherGuardian(mum, child, dad), later(n % 8).then(() => refuseOtherGuardian(mum, child, dad))]);
      const holds = (await getActiveParentIds(child)).includes(dad);
      expect([n, yes.status, no.status]).toEqual([n, ...(holds ? ['fulfilled', 'rejected'] : ['rejected', 'fulfilled'])]);
      for (const one of [yes, no]) if (one.status === 'rejected') expect(one.reason).toMatchObject(nobody);
    }
  });

  it('comes or not while the account of the child is deleted, and neither waits for good', async () => {
    const { mum, dad, child } = await scene();
    await acceptLink(child, dad);
    const [holds, goes] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const deletion = db.transaction(async (tx) => {
      await tx.select().from(schema.users).where(eq(schema.users.id, child)).for('update');
      holds.resolve();
      await goes.promise;
      await tx.delete(links).where(and(eq(links.childId, child), eq(links.parentId, dad)));
      await tx.delete(links).where(eq(links.childId, child));
    });
    await holds.promise;
    const yes = expect(acceptOtherGuardian(mum, child, dad)).rejects.toMatchObject(nobody);
    await later(150);
    goes.resolve();
    await Promise.all([deletion, yes]);
  });

  it('may be waiting for a yes that the child gives while the first one leaves', async () => {
    for (let n = 0; n < 30; n++) {
      const { mum, dad, child } = await scene();
      const [waits] = await Promise.all([acceptLink(child, dad), later(n % 6).then(() => removeLinkBetween(mum, child))]);
      expect([n, await getActiveParentIds(child)]).toEqual([n, waits ? [] : [dad]]);
      // Once more, and it holds: nobody else is there.
      if (waits) expect(await acceptLink(child, dad)).toBe(false);
    }
  });

  it('is asked for again only by whoever has asked', async () => {
    const { dad, child } = await scene();
    await acceptLink(child, dad);
    // Dad can't say yes to it in the name of the child.
    await db.update(schema.users).set({ emailProvenAt: new Date() }).where(eq(schema.users.id, dad));
    await expect(acceptChildInitiatedLink(dad, child)).rejects.toMatchObject(nobody);
    await expect(requestLink(dad, `u_${child}`)).rejects.toMatchObject({ status: 409 });
  });
});
