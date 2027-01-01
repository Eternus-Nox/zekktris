/**
 * What a guardian blocks for a child: servers, and people. A block wins over
 * whatever else is going on, also at the same moment.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { Permissions } from '@zekktris/shared/permissions';
import { db, schema, type Tx } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { eventBus, setEventBus } from '../src/gateway/bus';
import { errorHandler } from '../src/middleware';
import { familyRouter } from '../src/routes/family';
import { guildsRouter } from '../src/routes/guilds';
import { usersRouter } from '../src/routes/users';
import { banMember } from '../src/services/bans';
import { createBot } from '../src/services/bots';
import { joinPublic } from '../src/services/discovery';
import { transferGuildOwnership } from '../src/services/guilds';
import { acceptInvite } from '../src/services/invites';
import { getMember, holdMembership } from '../src/services/members';
import { blockUser } from '../src/services/relationships';
import { approveRequest, denyRequest, listBlockedGuildIds, listParentRequests, setGuildBlocked } from '../src/services/supervision';
import { createWebhook, executeWebhook } from '../src/services/webhooks';
import { addMember, addRelationship, cleanupAll, createChannel, createGuild, createUser } from './seed';
import { closeDb, probeDb } from './db-available';
import { meanwhile, untilWaiting } from './helpers/meanwhile';

const dbReady = await probeDb();
if (!dbReady) console.warn('[integration] skipping what guardians block: no database reachable');

const app = new Hono();
app.onError(errorHandler);
app.route('/', familyRouter);
app.route('/guilds', guildsRouter);
app.route('/users', usersRouter);

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const blocked = { status: 409, code: 'CONFLICT', message: 'This is blocked for them. Lift the block first.', details: { reason: 'blocked' } };

describe.runIf(dbReady)('what guardians block for a child', () => {
  const before = eventBus();
  let told: string[];

  beforeEach(() => {
    told = [];
    setEventBus({ publish: (e) => void told.push(e.t), publishRemote: (e) => void told.push((e.d as { op: string }).op), subscribe: () => () => {} });
  });
  afterEach(() => setEventBus(before));
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  /** A child of two, and a server that everybody can find, with an invite. */
  async function scene() {
    const [mum, dad, child, owner] = [await createUser(), await createUser(), await createUser(), await createUser()];
    for (const parentId of [mum, dad]) await db.insert(schema.parentChildLinks).values({ parentId, childId: child, status: 'active' });
    const guildId = await createGuild(owner, 0x400n);
    await addMember(guildId, owner);
    await db.update(schema.guilds).set({ discoverable: true }).where(eq(schema.guilds.id, guildId));
    const code = `block-${guildId}`;
    await db.insert(schema.invites).values({ code, guildId, channelId: await createChannel(guildId), inviterId: owner });
    return { mum, dad, child, owner, guildId, code };
  }
  type Scene = Awaited<ReturnType<typeof scene>>;

  const asks = async (childId: bigint, wish: Partial<typeof schema.childRequests.$inferInsert>) => {
    const id = nextSnowflake();
    await db.insert(schema.childRequests).values({ id, childId, type: 'guild', ...wish });
    return id;
  };
  const answerTo = async (id: bigint) => (await db.select({ status: schema.childRequests.status }).from(schema.childRequests).where(eq(schema.childRequests.id, id)))[0]?.status;
  const isIn = async ({ guildId, child }: Scene) => (await getMember(guildId, child)) !== null;
  const isBlocked = async ({ guildId, child }: Scene) => (await listBlockedGuildIds(child)).includes(String(guildId));

  async function call(userId: bigint, method: string, path: string, body?: unknown) {
    const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
    const headers = { authorization: `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`, 'content-type': 'application/json' };
    const res = await app.request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  /** Every way into a server that there is for a person: `INSERT INTO guild_members`
   *  stands nowhere else, but for the owner of a new one and for bots. */
  const ways: Record<string, (s: Scene) => Promise<unknown>> = {
    'with an invite': (s) => acceptInvite(s.code, s.child),
    'from the list of all servers': (s) => joinPublic({ guildId: s.guildId, userId: s.child }),
    'with a yes to what it asked for': async (s) => approveRequest(s.dad, await asks(s.child, { guildId: s.guildId, inviteCode: s.code })),
    'with a yes to an invite': async (s) => approveRequest(s.dad, await asks(s.child, { inviteCode: s.code })),
  };

  it('are servers that it goes out of, for everybody as if it had left, and comes into by no way', async () => {
    for (const [way, join] of Object.entries(ways)) {
      const s = await scene();
      await join(s);
      expect([way, await isIn(s)]).toEqual([way, true]);
      const wish = await asks(s.child, { guildId: s.guildId });
      told = [];
      await setGuildBlocked(s.mum, s.child, s.guildId, true);
      expect(told).toEqual(['FAMILY_SUPERVISION_UPDATE', 'GUILD_MEMBER_REMOVE', 'GUILD_DELETE', 'guild_remove']);
      const [noted] = await db.select().from(schema.auditLogEntries).where(and(eq(schema.auditLogEntries.guildId, s.guildId), eq(schema.auditLogEntries.action, 'member.leave')));
      expect(noted).toMatchObject({ actorId: s.child, targetId: s.child, changes: null });
      expect(await answerTo(wish)).toBeUndefined();

      const no = way.startsWith('with a yes') ? blocked : { status: 403, details: { supervisionRestricted: 'guild' } };
      await expect(join(s), way).rejects.toMatchObject(no);
      expect([await isIn(s), await isBlocked(s)]).toEqual([false, true]);
      // The other one lifts it.
      await setGuildBlocked(s.dad, s.child, s.guildId, false);
      await join(s);
      expect([way, await isIn(s)]).toEqual([way, true]);
    }
  });

  const newBot = async (ownerId: bigint, guildId: bigint) => {
    const { bot } = await createBot({ ownerId, username: `b${nextSnowflake()}`, displayName: 'B' });
    await addMember(guildId, bot.id);
    return bot.id;
  };

  it('are kept also where it stays: in a server of its own, until it hands that on', async () => {
    const s = await scene();
    await addMember(s.guildId, s.child);
    await transferGuildOwnership(s.guildId, s.owner, s.child);
    const bot = await newBot(s.child, s.guildId);
    const { id, token } = await createWebhook({ channelId: await createChannel(s.guildId), actorId: s.child, name: 'Hook' });
    const post = () => executeWebhook({ webhookId: id, token, content: 'hi' });
    told = [];
    await setGuildBlocked(s.mum, s.child, s.guildId, true);
    expect([await isIn(s), await isBlocked(s), told]).toEqual([true, true, ['FAMILY_SUPERVISION_UPDATE']]);
    await post();
    told = [];
    expect(await call(s.child, 'POST', `/guilds/${s.guildId}/transfer`, { newOwnerId: String(s.owner) })).toMatchObject({ status: 200 });
    expect([await isIn(s), await isBlocked(s), await getMember(s.guildId, bot)]).toEqual([false, true, null]);
    await expect(post()).rejects.toMatchObject({ status: 401 });
    const goes = ['GUILD_MEMBER_REMOVE', 'GUILD_DELETE', 'guild_remove'];
    expect(told.slice(-6)).toEqual([...goes, ...goes]);
    // Whoever is kept out of nothing stays.
    await addMember(s.guildId, s.child);
    await setGuildBlocked(s.mum, s.child, s.guildId, false);
    await transferGuildOwnership(s.guildId, s.owner, s.child);
    expect(await transferGuildOwnership(s.guildId, s.child, s.owner)).toMatchObject({ gone: [] });
    expect(await isIn(s)).toBe(true);
  });

  it('take its bots along, and shut the webhooks that it or they have made', async () => {
    const s = await scene();
    await addMember(s.guildId, s.child);
    const [bot, theirs] = [await newBot(s.child, s.guildId), await newBot(s.owner, s.guildId)];
    const channelId = await createChannel(s.guildId);
    await db.update(schema.roles).set({ permissions: Permissions.ADMINISTRATOR }).where(eq(schema.roles.id, s.guildId));
    const posts = async (actorId: bigint) => {
      const { id, token } = await createWebhook({ channelId, actorId, name: 'Hook' });
      return () => executeWebhook({ webhookId: id, token, content: 'hi' }).then(() => 'written', (e: { status: number }) => e.status);
    };
    const [ofChild, ofBot, ofOwner] = [await posts(s.child), await posts(bot), await posts(s.owner)];
    const all = async () => [await ofChild(), await ofBot(), await ofOwner()];
    expect(await all()).toEqual(['written', 'written', 'written']);

    told = [];
    await setGuildBlocked(s.mum, s.child, s.guildId, true);
    const goes = ['GUILD_MEMBER_REMOVE', 'GUILD_DELETE', 'guild_remove'];
    expect(told).toEqual(['FAMILY_SUPERVISION_UPDATE', ...goes, ...goes]);
    expect([await isIn(s), await getMember(s.guildId, bot)]).toEqual([false, null]);
    expect(await getMember(s.guildId, theirs)).not.toBeNull();
    const noted = await db.select({ actorId: schema.auditLogEntries.actorId, reason: schema.auditLogEntries.reason }).from(schema.auditLogEntries).where(and(eq(schema.auditLogEntries.guildId, s.guildId), eq(schema.auditLogEntries.action, 'member.leave'))).orderBy(schema.auditLogEntries.id);
    expect(noted).toEqual([s.child, bot].map((actorId) => ({ actorId, reason: null })));
    expect(await all()).toEqual([401, 401, 'written']);

    // It may be out already, and its bot not.
    await addMember(s.guildId, bot);
    await setGuildBlocked(s.mum, s.child, s.guildId, true);
    expect(await getMember(s.guildId, bot)).toBeNull();
    await setGuildBlocked(s.dad, s.child, s.guildId, false);
    expect(await all()).toEqual(['written', 'written', 'written']);
  });

  it('take it out of what belongs to a bot of its own', async () => {
    const s = await scene();
    const { bot } = await createBot({ ownerId: s.child, username: `b${nextSnowflake()}`, displayName: 'B' });
    const guildId = await createGuild(bot.id);
    for (const one of [bot.id, s.child]) await addMember(guildId, one);
    await setGuildBlocked(s.mum, s.child, guildId, true);
    expect([await getMember(guildId, s.child), (await getMember(guildId, bot.id))?.userId]).toEqual([null, bot.id]);
  });

  it('are no way to learn of a server that a guardian knows nothing of', async () => {
    const s = await scene();
    const path = `/family/children/${s.child}`;
    const block = (guildId: bigint) => call(s.mum, 'POST', `${path}/blocked-guilds`, { guildId: String(guildId) });
    const hidden = () => createGuild(s.owner);
    const no = await block(nextSnowflake());
    expect(no).toMatchObject({ status: 404, body: { error: { message: 'This was just deleted' } } });
    // Nor from what somebody else, or a guardian who isn't in it, has to do with it.
    const [unknown, deleted, dads] = [await hidden(), await hidden(), await hidden()];
    await addMember(dads, s.dad);
    await addMember(deleted, s.child);
    await db.update(schema.guilds).set({ deletedAt: new Date() }).where(eq(schema.guilds.id, deleted));
    for (const guildId of [unknown, deleted, dads]) expect(await block(guildId)).toEqual(no);
    expect((await call(s.mum, 'GET', `${path}/guilds`)).body.guilds).toEqual([]);

    const [mums, its, wished, left] = [await hidden(), await hidden(), await hidden(), await hidden()];
    await addMember(mums, s.mum);
    for (const guildId of [its, left]) await addMember(guildId, s.child);
    await asks(s.child, { guildId: wished, status: 'denied' });
    expect(await call(s.child, 'POST', `/guilds/${left}/leave`)).toMatchObject({ status: 200 });
    for (const guildId of [s.guildId, mums, its, wished, left]) {
      expect(await block(guildId)).toMatchObject({ status: 200 });
      // Whoever lifts it by mistake can do it again.
      await setGuildBlocked(s.mum, s.child, guildId, false);
    }
    expect(await block(its)).toMatchObject({ status: 200 });
    // One that the other guardian has blocked is in the list of both.
    await setGuildBlocked(s.dad, s.child, dads, true);
    expect(await block(dads)).toMatchObject({ status: 200 });
  });

  it('are named to every guardian, also those that it is not in', async () => {
    const [s, other] = [await scene(), await scene()];
    await addMember(s.guildId, s.child);
    for (const guildId of [other.guildId, s.guildId]) await setGuildBlocked(s.mum, s.child, guildId, true);
    await addMember(s.guildId, s.child);
    const gone = await createGuild(s.owner);
    await addMember(gone, s.child);
    await setGuildBlocked(s.mum, s.child, gone, true);
    await db.update(schema.guilds).set({ deletedAt: new Date() }).where(eq(schema.guilds.id, gone));
    const { body } = await call(s.dad, 'GET', `/family/children/${s.child}/guilds`);
    expect(body.guilds).toEqual([s, other].map((one) => ({ id: String(one.guildId), name: expect.any(String), iconUrl: null, blocked: true })));
  });

  it('win over a yes, unless it lifts them: both or neither', async () => {
    const s = await scene();
    const wish = await asks(s.child, { inviteCode: s.code });
    const before = await asks(s.child, { guildId: s.guildId });
    await setGuildBlocked(s.mum, s.child, s.guildId, true);
    expect(await listParentRequests(s.dad)).toMatchObject([before, wish].map((id) => ({ id: String(id), isBlocked: true })));
    const path = `/family/requests/${wish}/approve`;
    for (const body of [undefined, {}, [], { unblock: false }]) {
      expect(await call(s.dad, 'POST', path, body)).toMatchObject({ status: 409, body: { error: { code: 'CONFLICT', message: blocked.message, details: blocked.details } } });
    }
    expect(await call(s.dad, 'POST', path, { unblock: 'yes' })).toMatchObject({ status: 400 });
    // It is banned there, so the yes can't be, and the block stays.
    await banMember({ guildId: s.guildId, userId: s.child, actorId: s.owner });
    const again = await asks(s.child, { guildId: s.guildId });
    expect(await call(s.dad, 'POST', `/family/requests/${again}/approve`, { unblock: true })).toMatchObject({ status: 403 });
    expect([await isIn(s), await isBlocked(s), await answerTo(again)]).toEqual([false, true, 'pending']);
    await db.delete(schema.bans).where(eq(schema.bans.guildId, s.guildId));
    told = [];
    expect(await call(s.dad, 'POST', path, { unblock: true })).toEqual({ status: 200, body: { ok: true } });
    expect([await isIn(s), await isBlocked(s), await answerTo(wish)]).toEqual([true, false, 'approved']);
    // Its apps know that it may before it is there.
    expect(told.slice(0, 2)).toEqual(['FAMILY_SUPERVISION_UPDATE', 'guild_add']);
    expect((await listParentRequests(s.dad))[0]).not.toHaveProperty('isBlocked');
  });

  it('are people, on the side of the child. Nobody learns that the other one has blocked it', async () => {
    const { mum, child } = await scene();
    const [mine, theirs, both] = [await createUser(), await createUser(), await createUser()];
    for (const one of [mine, both]) await blockUser(child, one);
    for (const one of [theirs, both]) await blockUser(one, child);
    const wishes = await Promise.all([mine, theirs, both].map((targetUserId) => asks(child, { type: 'friend', targetUserId })));
    const [ofMine, ofTheirs, ofBoth] = wishes as [bigint, bigint, bigint];
    const shown = Object.fromEntries((await listParentRequests(mum)).map((one) => [one.id, 'isBlocked' in one]));
    expect(shown).toEqual({ [String(ofMine)]: true, [String(ofTheirs)]: false, [String(ofBoth)]: true });

    const silent = { status: 403, message: 'This user is not accepting friend requests', details: undefined };
    await expect(approveRequest(mum, ofMine)).rejects.toMatchObject(blocked);
    await expect(approveRequest(mum, ofTheirs)).rejects.toMatchObject(silent);
    await expect(approveRequest(mum, ofBoth)).rejects.toMatchObject(blocked);
    await expect(approveRequest(mum, ofBoth, true)).rejects.toMatchObject(silent);
    await approveRequest(mum, ofMine, true);
    const ties = await db.select({ to: schema.relationships.targetId, type: schema.relationships.type }).from(schema.relationships).where(eq(schema.relationships.userId, child));
    expect(ties.toSorted((a, b) => Number(a.to - b.to))).toEqual([{ to: mine, type: 'outgoing_request' }, { to: both, type: 'blocked' }]);
    expect(await Promise.all(wishes.map(answerTo))).toEqual(['approved', 'pending', 'pending']);
  });

  it('never have the child in them, whatever it does at that moment', async () => {
    const all = Object.entries(ways);
    for (let n = 0; n < 60; n++) {
      const s = await scene();
      const [way, join] = all[n % all.length]!;
      const [, block] = await Promise.allSettled([join(s), later(n % 9).then(() => setGuildBlocked(s.mum, s.child, s.guildId, true))]);
      expect([way, n, block.status, await isIn(s), await isBlocked(s)]).toEqual([way, n, 'fulfilled', false, true]);
    }
  });

  it('go with a yes that lifts them, or come after it', async () => {
    for (let n = 0; n < 30; n++) {
      const s = await scene();
      const wish = await asks(s.child, { guildId: s.guildId });
      const both = await Promise.allSettled([approveRequest(s.dad, wish, true), later(n % 9).then(() => setGuildBlocked(s.mum, s.child, s.guildId, true))]);
      expect([n, both.map((one) => one.status)]).toEqual([n, ['fulfilled', 'fulfilled']]);
      expect([n, await isBlocked(s)]).toEqual([n, !(await isIn(s))]);
    }
  });

  it('are blocked also while the server is handed to the child', async () => {
    for (let n = 0; n < 20; n++) {
      const s = await scene();
      await addMember(s.guildId, s.child);
      const [handed, block] = await Promise.allSettled([transferGuildOwnership(s.guildId, s.owner, s.child), later(n % 5).then(() => setGuildBlocked(s.mum, s.child, s.guildId, true))]);
      expect([n, block.status, await isBlocked(s), await isIn(s)]).toEqual([n, 'fulfilled', true, handed.status === 'fulfilled']);
    }
  });

  it('is not what a no is: of a yes and a no at the same moment one counts, and the other hears it', async () => {
    const { childRequests, relationships } = schema;
    for (const [type, counts] of [['guild', 'approved'], ['guild', 'denied'], ['friend', 'approved'], ['friend', 'denied']] as const) {
      const s = await scene();
      const friend = await createUser();
      const wish = await asks(s.child, type === 'guild' ? { guildId: s.guildId } : { type, targetUserId: friend });
      const both = [() => approveRequest(s.mum, wish), () => denyRequest(s.dad, wish)];
      const [faster, slower] = counts === 'approved' ? both : both.reverse();
      // Both have found it open by then. They come to it one after the other.
      let late: Promise<unknown>;
      await meanwhile((tx) => tx.select().from(childRequests).where(eq(childRequests.id, wish)).for('update'), faster!, async (tx) => {
        late = expect(slower!()).rejects.toMatchObject({ status: 400, message: 'Request not found' });
        await untilWaiting(tx, 2);
      });
      await late!;
      const isTied = type === 'guild' ? await isIn(s) : (await db.$count(relationships, eq(relationships.targetId, friend))) > 0;
      expect([type, await answerTo(wish), isTied]).toEqual([type, counts, counts === 'approved']);
    }
  });

  it('stay for whoever a child has blocked itself, until a guardian lifts it', async () => {
    const { mum, child, owner } = await scene();
    const alone = await createUser();
    for (const who of [child, alone]) await addRelationship(who, owner, 'blocked');
    const own = `/users/@me/relationships/blocks/${owner}`;
    const rel = schema.relationships;
    const left = async (who: bigint) => (await db.select().from(rel).where(and(eq(rel.userId, who), eq(rel.type, 'blocked')))).length;

    const refused = await call(child, 'DELETE', own);
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).toContain('Only your guardian can unblock someone');
    expect(await left(child)).toBe(1);
    expect((await call(mum, 'DELETE', `/family/children/${child}/blocked-users/${owner}`)).status).toBe(200);
    expect(await left(child)).toBe(0);
    expect((await call(alone, 'DELETE', own)).status).toBe(200);
    expect(await left(alone)).toBe(0);
  });

  it('is asked for by nobody whose account goes at that moment', async () => {
    const s = await scene();
    await addRelationship(s.child, s.mum, 'friend');
    const [holds, goes] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const deletion = db.transaction(async (tx) => {
      await tx.select().from(schema.users).where(eq(schema.users.id, s.child)).for('update');
      holds.resolve();
      await goes.promise;
      await tx.delete(schema.childBlockedGuilds).where(eq(schema.childBlockedGuilds.childId, s.child));
      await tx.update(schema.users).set({ deletedAt: new Date() }).where(eq(schema.users.id, s.child));
    });
    await holds.promise;
    const block = expect(setGuildBlocked(s.mum, s.child, s.guildId, true)).rejects.toMatchObject({ status: 404 });
    await later(150);
    goes.resolve();
    await Promise.all([deletion, block]);
    expect(await isBlocked(s)).toBe(false);
  });

  /** What becomes of `ours` when somebody else has done `first` by then, and
   *  does `then` while it waits. Neither may keep the other from its end. */
  async function between(first: (tx: Tx) => Promise<unknown>, ours: () => Promise<unknown>, then: (tx: Tx) => Promise<unknown>) {
    const [holds, goes] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const theirs = db.transaction(async (tx) => {
      await first(tx);
      holds.resolve();
      await goes.promise;
      await then(tx);
    });
    await holds.promise;
    const said = ours().then(() => 'done', (e: { message: string }) => e.message);
    await later(150);
    goes.resolve();
    await theirs;
    return said;
  }

  it('is not lifted for an account that goes at that moment, nor does the lift hold that up', async () => {
    const { guildMembers, users, childBlockedGuilds, childRequests } = schema;
    for (const [isAlreadyIn, pauseAfter, says] of [[false, 2, 'User not found'], [true, 1, 'done'], [true, 2, 'done']] as const) {
      const s = await scene();
      const wish = await asks(s.child, { guildId: s.guildId });
      await setGuildBlocked(s.mum, s.child, s.guildId, true);
      if (isAlreadyIn) await addMember(s.guildId, s.child);
      // In the order of purge.ts.
      const steps = [
        (tx: Tx) => tx.delete(guildMembers).where(eq(guildMembers.userId, s.child)),
        (tx: Tx) => tx.select().from(users).where(eq(users.id, s.child)).for('update'),
        (tx: Tx) => tx.delete(childBlockedGuilds).where(eq(childBlockedGuilds.childId, s.child)),
        (tx: Tx) => tx.delete(childRequests).where(eq(childRequests.childId, s.child)),
        (tx: Tx) => tx.update(users).set({ deletedAt: new Date() }).where(eq(users.id, s.child)),
      ];
      const all = (some: typeof steps) => async (tx: Tx) => {
        for (const step of some) await step(tx);
      };
      expect(await between(all(steps.slice(0, pauseAfter)), () => approveRequest(s.dad, wish, true), all(steps.slice(pauseAfter)))).toBe(says);
      expect(await isIn(s)).toBe(false);
    }
  });

  it('and the deletion of a bot of its own let each other through', async () => {
    const s = await scene();
    await addMember(s.guildId, s.child);
    const bot = eq(schema.users.id, await newBot(s.child, s.guildId));
    const said = await between((tx) => tx.select().from(schema.users).where(bot).for('update'), () => setGuildBlocked(s.mum, s.child, s.guildId, true), (tx) => tx.delete(schema.users).where(bot));
    expect([said, await isIn(s)]).toEqual(['done', false]);
  });

  it('do not take out whoever hands a server on while a guardian lets them back in', async () => {
    const s = await scene();
    for (const parting of [true, false]) {
      await addMember(s.guildId, s.child);
      await db.update(schema.guilds).set({ ownerId: s.child }).where(eq(schema.guilds.id, s.guildId));
      await setGuildBlocked(s.mum, s.child, s.guildId, true);
      const lift = async (tx: Tx) => {
        await holdMembership(tx, s.guildId, s.child);
        if (!parting) await tx.delete(schema.childBlockedGuilds).where(eq(schema.childBlockedGuilds.childId, s.child));
      };
      expect(await between(lift, () => transferGuildOwnership(s.guildId, s.child, s.owner), async () => {})).toBe('done');
      expect(await isIn(s)).toBe(!parting);
    }
  });
});
