/**
 * What a child asks for, or what waits for the yes of a guardian, is over after
 * 30 days: from then on it is no different from none, and a daily job deletes
 * it. What an adult has asked for stays until somebody answers.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { acceptChildInitiatedLink, acceptLink, acceptOtherGuardian, approveRequest, createFriendApproval, denyRequest, getActiveParentIds, guardianInviteHandle, listParentRequests, refuseOtherGuardian, removeLinkBetween, requestLink, requestParentByEmail, supervisionSummary } from '../src/services/supervision';
import { deleteUnanswered } from '../src/services/supervisionAgeSweep';
import { cleanupAll, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

vi.mock('../src/services/email', async (original) => ({ ...(await original<object>()), isEmailConfigured: () => true }));

const dbReady = await probeDb();
if (!dbReady) console.warn('[integration] skipping what is over after 30 days: no database reachable');

const links = schema.parentChildLinks;
const requests = schema.childRequests;
const [MINUTE, DAY] = [60_000, 86_400_000];
const ago = (ms: number) => new Date(Date.now() - ms);
/** A minute before, and a minute after. */
const [justIn, over] = [() => ago(30 * DAY - MINUTE), () => ago(30 * DAY + MINUTE)];
const nobody = { status: 400, message: 'No pending request from that account' };
const noRequest = { status: 400, message: 'Request not found' };

describe.runIf(dbReady)('what nobody has answered for 30 days', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  const link = async (parentId: bigint, childId: bigint, more: Partial<typeof links.$inferInsert> = {}) => {
    await db.insert(links).values({ parentId, childId, ...more });
    return () => linkOf(parentId, childId);
  };
  const linkOf = async (parentId: bigint, childId: bigint) => (await db.select().from(links).where(and(eq(links.parentId, parentId), eq(links.childId, childId))))[0];
  const adult = async () => {
    const id = await createUser();
    await db.update(schema.users).set({ emailProvenAt: new Date() }).where(eq(schema.users.id, id));
    return id;
  };
  const minor = () => createUser({ dateOfBirth: '2012-01-01' });
  const asks = async (childId: bigint, createdAt: Date, more: Partial<typeof requests.$inferInsert> = {}) => {
    const id = nextSnowflake();
    await db.insert(requests).values({ id, childId, type: 'friend', createdAt, ...more });
    return id;
  };

  it('is no request of a child any more: not in the list, not for a yes or a no', async () => {
    const [mum, child] = [await createUser(), await createUser()];
    await link(mum, child, { status: 'active' });
    // The child has blocked them since. That isn't said of what is over.
    const other = await createUser();
    await db.insert(schema.relationships).values({ userId: child, targetId: other, type: 'blocked' });
    const [young, old] = [await asks(child, justIn()), await asks(child, over(), { targetUserId: other })];
    expect((await listParentRequests(mum)).map((one) => one.id)).toEqual([String(young)]);
    await expect(approveRequest(mum, old)).rejects.toMatchObject(noRequest);
    await expect(denyRequest(mum, old)).rejects.toMatchObject(noRequest);
    await approveRequest(mum, young);
    expect(await db.select({ id: requests.id, status: requests.status }).from(requests).where(eq(requests.childId, child)).orderBy(requests.id)).toEqual([{ id: young, status: 'approved' }, { id: old, status: 'pending' }]);
  });

  it('is not one of the 50 that a child can wait for', async () => {
    const [mum, child, friend] = [await createUser(), await createUser(), await createUser()];
    await link(mum, child, { status: 'active' });
    await db.insert(schema.childRestrictions).values({ childId: child, canAddFriends: false });
    for (let n = 0; n < 49; n++) await asks(child, justIn());
    for (let n = 0; n < 3; n++) await asks(child, over());
    await createFriendApproval(child, friend);
    await expect(createFriendApproval(child, friend)).rejects.toThrow('50 of your requests');
  });

  it.each([null, over()])('is no wish of a child for a guardian any more, and it can ask anew (yes: %s)', async (agreedAt) => {
    const [mum, child] = [await adult(), await minor()];
    const wish = await link(mum, child, { initiatedBy: 'child', createdAt: over(), agreedAt });
    expect((await supervisionSummary(child)).outgoingParentRequests).toEqual([]);
    expect((await supervisionSummary(mum)).incomingChildRequests).toEqual([]);
    await expect(acceptChildInitiatedLink(mum, child)).rejects.toMatchObject(nobody);
    // Taking it back, or saying no, does as little as if there were none.
    await removeLinkBetween(child, BigInt(guardianInviteHandle(child, mum)));
    await removeLinkBetween(mum, child);
    expect(await wish()).toBeDefined();

    await requestParentByEmail(child, `u-${mum}@test.local`);
    expect(await wish()).toMatchObject({ agreedAt: null });
    expect((await wish())!.createdAt.getTime()).toBeGreaterThan(Date.now() - MINUTE);
    expect((await supervisionSummary(mum)).incomingChildRequests).toMatchObject([{ id: String(child) }]);
    expect(await acceptChildInitiatedLink(mum, child)).toBe(false);
    expect(await getActiveParentIds(child)).toEqual([mum]);
  });

  it('leaves room for the adult to ask, whoever had asked before', async () => {
    const [mum, child] = [await adult(), await minor()];
    const wish = await link(mum, child, { initiatedBy: 'child', createdAt: justIn() });
    await expect(requestLink(mum, `u_${child}`)).rejects.toMatchObject({ status: 409 });
    await db.update(links).set({ createdAt: over() }).where(eq(links.childId, child));
    await requestLink(mum, `u_${child}`);
    expect(await wish()).toMatchObject({ status: 'pending', initiatedBy: 'parent' });
    // And that one stays for as long as it takes.
    await db.update(links).set({ createdAt: ago(400 * DAY) }).where(eq(links.childId, child));
    expect((await supervisionSummary(child)).incomingRequests).toMatchObject([{ id: String(mum) }]);
    expect(await acceptLink(child, mum)).toBe(false);
  });

  it('is nobody who waits for a guardian, 30 days after the last yes', async () => {
    const [mum, dad, aunt, child] = [await createUser(), await adult(), await createUser(), await minor()];
    // For a year, and that long since the yes: whoever holds stays.
    await link(mum, child, { status: 'active', createdAt: ago(400 * DAY), agreedAt: ago(399 * DAY) });
    await link(aunt, child, { createdAt: ago(100 * DAY), agreedAt: over() });
    // Asked for long ago, but the yes of the one who was asked is younger.
    await link(dad, child, { initiatedBy: 'child', createdAt: ago(59 * DAY), agreedAt: justIn() });
    const { children } = await supervisionSummary(mum);
    expect(children.map((one) => [one.guardians, one.askingGuardians.map((who) => who.id)])).toEqual([[[], [String(dad)]]]);
    expect((await supervisionSummary(aunt)).outgoingRequests).toEqual([]);
    expect((await supervisionSummary(child)).outgoingParentRequests).toMatchObject([{ waitsForGuardian: true }]);
    for (const answer of [acceptOtherGuardian, refuseOtherGuardian]) await expect(answer(mum, child, aunt)).rejects.toMatchObject(nobody);
    await expect(acceptLink(child, aunt)).rejects.toMatchObject(nobody);
    await requestLink(aunt, `u_${child}`);
    expect(await linkOf(aunt, child)).toMatchObject({ agreedAt: null });
    await acceptOtherGuardian(mum, child, dad);
    expect(await getActiveParentIds(child)).toEqual([mum, dad].toSorted((a, b) => Number(a - b)));
  });

  it('is deleted, all of it and nothing else', async () => {
    const [mum, dad, child] = [await createUser(), await createUser(), await createUser()];
    const values = (n: number, createdAt: Date, more = {}) => Array.from({ length: n }, () => ({ id: nextSnowflake(), childId: child, type: 'friend' as const, createdAt, ...more }));
    // More than it takes at once.
    await db.insert(requests).values(values(1203, over()));
    const kept = [...values(2, justIn()), ...values(2, over(), { status: 'denied' }), ...values(1, over(), { status: 'approved' })];
    await db.insert(requests).values(kept);
    const people = await Promise.all(Array.from({ length: 7 }, () => createUser()));
    const [wish, agreed, ...others] = [
      await link(people[0]!, child, { initiatedBy: 'child', createdAt: over() }),
      await link(people[1]!, child, { createdAt: ago(90 * DAY), agreedAt: over() }),
      await link(people[2]!, child, { initiatedBy: 'child', createdAt: justIn() }),
      await link(people[3]!, child, { createdAt: ago(90 * DAY), agreedAt: justIn() }),
      await link(people[4]!, child, { createdAt: ago(900 * DAY) }),
      await link(people[5]!, child, { status: 'revoked', initiatedBy: 'child', createdAt: over() }),
      await link(mum, child, { status: 'active', initiatedBy: 'child', createdAt: over() }),
    ];
    // Somebody asks anew at this moment.
    const anew = await link(dad, child, { initiatedBy: 'child', createdAt: over() });
    const [holds, goes] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const asking = db.transaction(async (tx) => {
      await tx.update(links).set({ createdAt: new Date() }).where(eq(links.parentId, dad));
      holds.resolve();
      await goes.promise;
    });
    await holds.promise;
    expect(await deleteUnanswered()).toBeGreaterThanOrEqual(1205);
    goes.resolve();
    await asking;
    expect([await wish!(), await agreed!()]).toEqual([undefined, undefined]);
    for (const one of [...others, anew]) expect(await one()).toBeDefined();
    const left = await db.select({ id: requests.id }).from(requests).where(eq(requests.childId, child));
    expect(left.map((one) => one.id).toSorted()).toEqual(kept.map((one) => one.id).toSorted());
    expect(await deleteUnanswered()).toBe(0);
    await db.delete(requests).where(inArray(requests.childId, [child]));
  });
});
