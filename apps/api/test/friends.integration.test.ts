import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../src/db';
import * as push from '../src/services/push';
import { acceptFriendRequest, blockUser, removeFriendOrRequest, sendFriendRequest } from '../src/services/relationships';
import { cleanupAll, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping friends tests — no database reachable');
}

const { relationships: rel } = schema;

/** What each of the two has written down about the other. */
async function between(a: bigint, b: bigint) {
  const rows = await db.select().from(rel).where(and(inArray(rel.userId, [a, b]), inArray(rel.targetId, [a, b])));
  return [a, b].map((id) => rows.find((row) => row.userId === id)?.type ?? null);
}

describe.runIf(dbReady)('friends', () => {
  const rings = vi.spyOn(push, 'sendToUser').mockResolvedValue(0);
  beforeEach(() => void rings.mockClear());
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('asking again doesn’t ring again', async () => {
    const [ana, ben] = [await createUser(), await createUser()];
    for (let n = 0; n < 3; n++) expect(await sendFriendRequest(ana, ben)).toBe('outgoing_request');
    await vi.waitFor(() => expect(rings).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(rings.mock.calls.map(([to]) => to)).toEqual([ben]);
    // Taken back, and asked anew.
    await removeFriendOrRequest(ana, ben);
    await sendFriendRequest(ana, ben);
    await vi.waitFor(() => expect(rings).toHaveBeenCalledTimes(2));
  });

  it('two who ask each other at the same moment are friends', async () => {
    for (let round = 0; round < 10; round++) {
      const [ana, ben] = [await createUser(), await createUser()];
      const said = await Promise.all([sendFriendRequest(ana, ben), sendFriendRequest(ben, ana)]);
      expect(said.sort()).toEqual(['friend', 'outgoing_request']);
      expect(await between(ana, ben)).toEqual(['friend', 'friend']);
    }
  });

  it('a double tap on Block blocks', async () => {
    const [ana, ben] = [await createUser(), await createUser()];
    await Promise.all(Array.from({ length: 5 }, () => blockUser(ana, ben)));
    expect(await between(ana, ben)).toEqual(['blocked', null]);
    // Of friends, and each the other.
    const [cleo, dora] = [await createUser(), await createUser()];
    await sendFriendRequest(cleo, dora);
    await acceptFriendRequest(dora, cleo);
    await Promise.all([blockUser(cleo, dora), blockUser(dora, cleo)]);
    expect(await between(cleo, dora)).toEqual(['blocked', 'blocked']);
  });

  it('nothing overtakes a block', async () => {
    for (let round = 0; round < 10; round++) {
      const [ana, ben] = [await createUser(), await createUser()];
      if (round % 2) await sendFriendRequest(ana, ben);
      const [blocked] = await Promise.allSettled([blockUser(ana, ben), sendFriendRequest(ben, ana), acceptFriendRequest(ben, ana), sendFriendRequest(ana, ben)]);
      expect(blocked.status).toBe('fulfilled');
      expect(await between(ana, ben)).toEqual(['blocked', null]);
    }
  });

  it('a request that was undone on one side only can be made again', async () => {
    const [ana, ben] = [await createUser(), await createUser()];
    await db.insert(rel).values({ userId: ben, targetId: ana, type: 'outgoing_request' });
    expect(await sendFriendRequest(ana, ben)).toBe('outgoing_request');
    expect(await between(ana, ben)).toEqual(['outgoing_request', 'incoming_request']);
  });

  it('someone blocked already stays so, since when they were', async () => {
    const [ana, ben] = [await createUser(), await createUser()];
    await blockUser(ana, ben);
    const since = () => db.select({ at: rel.createdAt }).from(rel).where(eq(rel.userId, ana));
    const before = await since();
    await blockUser(ana, ben);
    expect(await since()).toEqual(before);
  });
});
