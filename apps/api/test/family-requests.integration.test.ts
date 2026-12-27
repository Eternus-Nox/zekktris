/**
 * What a child asks its guardian for: how often, and for how long a yes to it
 * still means something.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { errorHandler } from '../src/middleware';
import { familyRouter } from '../src/routes/family';
import { kickMember } from '../src/services/members';
import { cleanupAll, createChannel, createGuild, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping what children ask for — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/', familyRouter);

type Asked = Partial<typeof schema.childRequests.$inferInsert>;

describe.runIf(dbReady)('what a child asks for', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  /** A child that may add no friends, and what it and its guardian say. */
  async function family() {
    const [guardian, child] = [await createUser(), await createUser()];
    await db.insert(schema.parentChildLinks).values({ parentId: guardian, childId: child, status: 'active' });
    await db.insert(schema.childRestrictions).values({ childId: child, canAddFriends: false });
    const says = async (who: bigint) => {
      const { session } = await createSession({ userId: who, userAgent: 'test', ipAddress: null });
      const authorization = `Bearer ${await signAccessToken({ userId: who, sessionId: session.id })}`;
      return async (path: string, body?: unknown) => {
        const res = await app.request(`/family/requests${path}`, {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: res.status, ...((await res.json()) as { id?: string; error?: { message: string } }) };
      };
    };
    const asked = async (...wishes: Asked[]): Promise<bigint[]> => {
      const rows = wishes.map((wish) => ({ id: nextSnowflake(), childId: child, type: 'friend' as const, ...wish }));
      await db.insert(schema.childRequests).values(rows);
      return rows.map((row) => row.id);
    };
    return { guardian, child, asks: await says(child), says: await says(guardian), asked };
  }

  const open = async (child: bigint) =>
    (await db.select().from(schema.childRequests).where(and(eq(schema.childRequests.childId, child), eq(schema.childRequests.status, 'pending')))).length;

  it('has to wait when it asks too often, for friends and servers together', async () => {
    const { child, asks } = await family();
    const friend = String(await createUser());
    for (let n = 0; n < 30; n++) {
      const { status } = n % 2 ? await asks('/friend', { targetId: friend }) : await asks('/guild', { inviteCode: 'x' });
      expect([n, status]).toEqual([n, 201]);
    }
    for (const again of [asks('/friend', { targetId: friend }), asks('/guild', { inviteCode: 'x' })]) expect((await again).status).toBe(429);
    expect(await open(child)).toBe(30);
    expect((await (await family()).asks('/friend', { targetId: friend })).status).toBe(201);
  });

  it('waits for an answer to what it has asked for already', async () => {
    const { child, asks, says, asked } = await family();
    const targetUserId = await createUser();
    const [first] = await asked(...Array.from({ length: 50 }, () => ({ targetUserId })));
    const tooMany = { status: 400, error: { message: '50 of your requests are still waiting for an answer' } };
    expect(await asks('/friend', { targetId: String(targetUserId) })).toMatchObject(tooMany);
    expect(await asks('/guild', { inviteCode: 'x' })).toMatchObject(tooMany);
    expect((await says(`/${first}/deny`)).status).toBe(200);
    expect((await asks('/guild', { inviteCode: 'x' })).status).toBe(201);
    expect(await open(child)).toBe(50);
  });

  it('is nothing for somebody who may do it all', async () => {
    const { guardian, says } = await family();
    expect(await says('/friend', { targetId: String(await createUser()) })).toMatchObject({ status: 400 });
    expect(await says('/guild', { inviteCode: 'x' })).toMatchObject({ status: 400, error: { message: 'You can join this server yourself' } });
    expect(await open(guardian)).toBe(0);
  });

  it('counts like what it does itself, once the guardian says yes', async () => {
    const { child, says, asked } = await family();
    const friends = await Promise.all(Array.from({ length: 31 }, () => createUser()));
    const wishes = await asked(...friends.map((targetUserId) => ({ targetUserId })));
    const answers: number[] = [];
    for (const id of wishes) answers.push((await says(`/${id}/approve`)).status);
    expect(answers).toEqual([...Array<number>(30).fill(200), 429]);
    // That one is still open.
    expect(await open(child)).toBe(1);

    const owner = await createUser();
    const servers = await Promise.all(Array.from({ length: 31 }, () => createGuild(owner)));
    const doors = await asked(...servers.map((guildId) => ({ type: 'guild' as const, guildId })));
    answers.length = 0;
    for (const id of doors) answers.push((await says(`/${id}/approve`)).status);
    expect(answers).toEqual([...Array<number>(30).fill(200), 429]);
  });

  it('is over for a server that the child has left', async () => {
    const { child, says, asked } = await family();
    const [owner, friend] = [await createUser(), await createUser()];
    const [guildId, other] = [await createGuild(owner), await createGuild(owner)];
    await createChannel(guildId);
    const [first, second, elsewhere, wanted] = await asked({ type: 'guild', guildId }, { type: 'guild', guildId }, { type: 'guild', guildId: other }, { targetUserId: friend });
    expect((await says(`/${first}/approve`)).status).toBe(200);
    await kickMember({ guildId, userId: child, actorId: owner });
    expect(await says(`/${second}/approve`)).toMatchObject({ status: 400, error: { message: 'Request not found' } });
    expect(await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.guildId, guildId))).toEqual([]);
    const left = await db.select({ id: schema.childRequests.id, status: schema.childRequests.status }).from(schema.childRequests).where(inArray(schema.childRequests.id, [first!, second!, elsewhere!, wanted!])).orderBy(schema.childRequests.id);
    expect(left).toEqual([{ id: first, status: 'approved' }, { id: elsewhere, status: 'pending' }, { id: wanted, status: 'pending' }]);
  });
});
