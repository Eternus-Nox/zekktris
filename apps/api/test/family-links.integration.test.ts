import { afterAll, describe, expect, it } from 'vitest';
import { eq, or } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { adultCutoffDob } from '../src/lib/age';
import { errorHandler } from '../src/middleware';
import { familyRouter } from '../src/routes/family';
import { eventBus, type PublishedEvent } from '../src/gateway/bus';
import { createBot } from '../src/services/bots';
import { addWatchWord, approveRequest, denyRequest, listBlockedGuildIds, listFlags, listParentRequests, listWatchWords, markFlagReviewed, removeLinkBetween, removeWatchWord, requestLink, supervisionSummary } from '../src/services/supervision';
import { endLinksOfBots } from '../src/services/supervisionAgeSweep';
import { cleanupAll, createDmChannel, createGuild, createMessage, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) console.warn('[integration] skipping family-links tests: no database reachable');

type Link = Partial<typeof schema.parentChildLinks.$inferInsert>;
const link = (parentId: bigint, childId: bigint, more: Link = {}) => db.insert(schema.parentChildLinks).values({ parentId, childId, status: 'active', ...more });
const linksOf = (id: bigint) => db.select().from(schema.parentChildLinks).where(or(eq(schema.parentChildLinks.childId, id), eq(schema.parentChildLinks.parentId, id)));
const usernameOf = (id: bigint) => `u_${id}`;

describe.runIf(dbReady)('guardians and their children', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('shows nothing of somebody who is 18 by now, and leaves room for another child', async () => {
    const guardian = await createUser();
    const grown = await createUser({ dateOfBirth: adultCutoffDob() });
    await link(guardian, grown);
    for (let n = 0; n < 5; n++) await link(guardian, await createUser());
    await db.insert(schema.childRequests).values({ id: nextSnowflake(), childId: grown, type: 'friend' });
    expect(await listParentRequests(guardian)).toEqual([]);

    const sixth = await createUser();
    await requestLink(guardian, usernameOf(sixth));
    await db.update(schema.parentChildLinks).set({ status: 'active' }).where(eq(schema.parentChildLinks.childId, sixth));
    await expect(requestLink(guardian, usernameOf(await createUser()))).rejects.toThrow('up to 6');
  });

  it('is asked for by the guardian, also where the child had asked for it once', async () => {
    const [guardian, child] = [await createUser(), await createUser()];
    await link(guardian, child, { status: 'revoked', initiatedBy: 'child', acceptedAt: new Date(), revokedAt: new Date() });
    await requestLink(guardian, usernameOf(child));
    const { incomingRequests, outgoingParentRequests } = await supervisionSummary(child);
    expect([incomingRequests.map((one) => one.id), outgoingParentRequests]).toEqual([[String(guardian)], []]);
    expect((await linksOf(child))[0]).toMatchObject({ status: 'pending', acceptedAt: null, revokedAt: null });
  });

  it('is asked for in one direction by two who ask each other at the same moment', async () => {
    for (let n = 0; n < 10; n++) {
      const [a, b] = [await createUser(), await createUser()];
      const asked = await Promise.allSettled([requestLink(a, usernameOf(b)), requestLink(b, usernameOf(a))]);
      expect(asked.map((one) => one.status).toSorted()).toEqual(['fulfilled', 'rejected']);
      expect(await linksOf(a)).toHaveLength(1);
    }
  });

  it('is not asked for with an account that is deleted', async () => {
    const gone = await createUser();
    await db.update(schema.users).set({ deletedAt: new Date() }).where(eq(schema.users.id, gone));
    await expect(requestLink(await createUser(), usernameOf(gone))).rejects.toThrow('No account with that username');
    expect(await linksOf(gone)).toEqual([]);
  });

  it('is nothing for a bot: a child could make its own guardian', async () => {
    const owner = await createUser({ dateOfBirth: '2012-01-01' });
    const { token } = await createBot({ ownerId: owner, username: `mum_${owner}`, displayName: 'Mum' });
    const app = new Hono();
    app.onError(errorHandler);
    app.route('/', familyRouter);
    const routes = new Set(familyRouter.routes.filter((one) => one.method !== 'ALL').map((one) => `${one.method} ${one.path.replaceAll(/:\w+/g, '1')}`));
    expect(routes.size).toBeGreaterThan(20);
    for (const route of routes) {
      const [method, path] = route.split(' ') as [string, string];
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bot ${token}`, 'content-type': 'application/json' },
        ...(route === 'POST /family/links' ? { body: JSON.stringify({ username: usernameOf(owner) }) } : {}),
      });
      expect([route, res.status]).toEqual([route, 403]);
    }
    expect(await linksOf(owner)).toEqual([]);
  });

  it('is over where a bot has it, from before it was nothing for a bot', async () => {
    const young = { dateOfBirth: `${new Date().getUTCFullYear() - 15}-01-01` };
    const [owner, friend, guardian] = [await createUser(young), await createUser(young), await createUser()];
    const { bot } = await createBot({ ownerId: owner, username: `dad_${owner}`, displayName: 'Dad' });
    await link(bot.id, owner);
    await link(bot.id, friend, { status: 'pending' });
    await link(guardian, friend);
    const heard: PublishedEvent[] = [];
    const stop = eventBus().subscribe((event) => void heard.push(event));
    await endLinksOfBots();
    stop();
    expect((await linksOf(bot.id)).map((one) => one.status)).toEqual(['revoked', 'revoked']);
    expect(await linksOf(friend)).toContainEqual(expect.objectContaining({ parentId: guardian, status: 'active' }));
    // Whoever had nobody else may do nothing from now on, and their apps know.
    expect(heard).toContainEqual({ t: 'FAMILY_SUPERVISION_UPDATE', d: expect.objectContaining({ supervised: false, restrictedHeavily: true }), audience: { kind: 'user', userId: owner } });
  });

  it('stays when the child wants to be rid of it while they accept it', async () => {
    const [guardian, child] = [await createUser(), await createUser()];
    await link(guardian, child, { status: 'pending' });
    const [accepted, commit] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const accepting = db.transaction(async (tx) => {
      await tx.update(schema.parentChildLinks).set({ status: 'active' }).where(eq(schema.parentChildLinks.childId, child));
      accepted.resolve();
      await commit.promise;
    });
    await accepted.promise;
    const ending = expect(removeLinkBetween(child, guardian)).rejects.toThrow('Only a guardian can remove');
    await new Promise((resolve) => setTimeout(resolve, 100));
    commit.resolve();
    await Promise.all([accepting, ending]);
    expect(await linksOf(child)).toMatchObject([{ status: 'active' }]);
  });

  it('is ended, not the one the other way round that is over already', async () => {
    const [a, b] = [await createUser(), await createUser()];
    await link(a, b, { status: 'revoked' });
    await link(b, a, { status: 'pending' });
    await removeLinkBetween(a, b);
    expect(await linksOf(a)).toMatchObject([{ parentId: a, status: 'revoked' }]);
  });

  it('is never ended by the child together with a request of their own', async () => {
    // From before there was one at a time.
    const [guardian, child] = [await createUser(), await createUser()];
    await link(guardian, child);
    await link(child, guardian, { status: 'pending' });
    for (let n = 0; n < 2; n++) await removeLinkBetween(child, guardian).catch(() => undefined);
    expect(await linksOf(child)).toContainEqual(expect.objectContaining({ parentId: guardian, status: 'active' }));
  });

  it('leaves nobody else knowing what is flagged or asked for', async () => {
    const [guardian, child, stranger, former] = [await createUser(), await createUser(), await createUser(), await createUser()];
    await link(guardian, child);
    await link(former, child, { status: 'revoked' });
    const channelId = await createDmChannel([stranger, child]);
    const [flag, request] = [nextSnowflake(), nextSnowflake()];
    await db.insert(schema.flaggedMessages).values({ id: flag, childId: child, messageId: await createMessage(channelId), channelId, matchedWord: 'x', direction: 'received' });
    await db.insert(schema.childRequests).values({ id: request, childId: child, type: 'friend', targetUserId: stranger });
    for (const who of [stranger, former, child]) {
      for (const id of [flag, nextSnowflake()]) await expect(markFlagReviewed(who, id)).rejects.toThrow('Flag not found');
      for (const id of [request, nextSnowflake()]) {
        await expect(approveRequest(who, id)).rejects.toThrow('Request not found');
        await expect(denyRequest(who, id)).rejects.toThrow('Request not found');
      }
    }
    await markFlagReviewed(guardian, flag);
    await denyRequest(guardian, request);
    expect([await listFlags(guardian, child), await listParentRequests(guardian)]).toEqual([[], []]);
  });

  it('listens for up to 500 words, also when two of them add some at the same moment', async () => {
    const [mum, dad, child] = [await createUser(), await createUser(), await createUser()];
    for (const one of [mum, dad]) await link(one, child);
    const words = (from: number, to: number) => Array.from({ length: to - from }, (_, n) => `word ${from + n}`).join();
    await addWatchWord(mum, child, words(0, 490));
    const added = await Promise.allSettled([addWatchWord(mum, child, words(490, 498)), addWatchWord(dad, child, words(498, 506))]);
    expect(added.map((one) => one.status).toSorted()).toEqual(['fulfilled', 'rejected']);
    expect(await listWatchWords(mum, child)).toHaveLength(498);
    // None of them, if there is no room for all.
    for (let n = 0; n < 2; n++) await expect(addWatchWord(dad, child, words(600, 603))).rejects.toThrow('You can watch for up to 500 words');
    expect(await addWatchWord(dad, child, words(600, 602))).toHaveLength(500);
    await expect(addWatchWord(mum, child, 'one more')).rejects.toThrow('You can watch for up to 500 words');
    // One that is there already takes no room.
    expect(await addWatchWord(mum, child, 'word 0')).toHaveLength(500);
    await removeWatchWord(mum, child, 'word 0');
    expect(await addWatchWord(mum, child, 'one more')).toHaveLength(500);
  });

  it('has an order for what happened at the same moment', async () => {
    const [guardian, child] = [await createUser(), await createUser()];
    await link(guardian, child);
    const createdAt = new Date();
    const ids = [nextSnowflake(), nextSnowflake(), nextSnowflake()];
    const [first, second, third] = ids as [bigint, bigint, bigint];
    const channelId = await createDmChannel([guardian, child]);
    const messageId = await createMessage(channelId, { authorId: child });
    const guilds = [await createGuild(guardian), await createGuild(guardian), await createGuild(guardian)];
    for (const n of [1, 2, 0]) {
      await db.insert(schema.childRequests).values({ id: ids[n]!, childId: child, type: 'friend', createdAt });
      await db.insert(schema.flaggedMessages).values({ id: ids[n]!, childId: child, messageId, channelId, matchedWord: 'x', direction: 'sent', createdAt });
      await db.insert(schema.childBlockedGuilds).values({ childId: child, guildId: guilds[n]! });
    }
    const newestFirst = [third, second, first].map(String);
    expect((await listParentRequests(guardian)).map((one) => one.id)).toEqual(newestFirst);
    expect((await listFlags(guardian, child)).map((one) => one.id)).toEqual(newestFirst);
    expect(await listBlockedGuildIds(child)).toEqual(guilds.map(String));
  });
});
