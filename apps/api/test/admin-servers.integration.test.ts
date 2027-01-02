import { describe, it, expect, afterAll } from 'vitest';
import { Hono } from 'hono';
import { eq, inArray } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { adminRouter } from '../src/routes/admin';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { nextSnowflake } from '../src/snowflake';
import { createUser, createGuild, createMessage, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();

const app = new Hono();
app.onError(errorHandler);
app.route('/api/v1/admin', adminRouter);

async function createAdmin(): Promise<(path: string) => Promise<any>> {
  const userId = await createUser();
  await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, userId));
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const headers = { authorization: `Bearer ${await signAccessToken({ userId, sessionId: session.id })}` };
  return async (path) => {
    const res = await app.request(`/api/v1/admin${path}`, { headers });
    expect(res.status, path).toBe(200);
    return res.json();
  };
}

const idsOf = (rows: Array<{ id: string }>) => rows.map(({ id }) => id);
const newestFirst = (ids: string[]) => ids.toSorted((a, b) => Number(BigInt(b) - BigInt(a)));

describe.runIf(dbReady)('admin: the servers there are, and what is in them', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('a list has the same order each time, also of things from the same moment', async () => {
    const get = await createAdmin();
    const at = new Date();
    const owner = await createUser();
    const users = [await createUser(), await createUser(), await createUser()];
    await db.update(schema.users).set({ createdAt: at }).where(inArray(schema.users.id, users));
    const guilds = [await createGuild(owner), await createGuild(owner), await createGuild(owner)];
    const name = `same moment ${guilds[0]}`;
    await db.update(schema.guilds).set({ createdAt: at, name }).where(inArray(schema.guilds.id, guilds));

    const listed = await get(`/guilds?q=${encodeURIComponent(name)}`);
    expect(idsOf(listed.guilds)).toEqual(guilds.map(String).reverse());
    const { activity } = await get('/activity');
    for (const list of [activity.recentUsers, activity.recentGuilds]) expect(idsOf(list)).toEqual(newestFirst(idsOf(list)));
  });

  it('channels at the same place, and reactions, have one as well', async () => {
    const get = await createAdmin();
    const owner = await createUser();
    const other = await createUser();
    const guildId = await createGuild(owner);
    const [first, second, third] = [nextSnowflake(), nextSnowflake(), nextSnowflake()];
    for (const [id, position] of [[third, 1], [second, 1], [first, 2]] as const) {
      await db.insert(schema.channels).values({ id, guildId, type: 'guild_text', name: `c${position}`, position });
    }
    const peek = await get(`/guilds/${guildId}/peek`);
    expect(idsOf(peek.channels)).toEqual([second, third, first].map(String));

    const messageId = await createMessage(first, { authorId: owner, content: 'hi' });
    const at = (ms: number) => new Date(Date.now() + ms);
    await db.insert(schema.reactions).values([
      { messageId, userId: other, emoji: 'last', createdAt: at(0) },
      { messageId, userId: owner, emoji: 'first', createdAt: at(-1000) },
      { messageId, userId: owner, emoji: 'last', createdAt: at(-500) },
    ]);
    const { messages } = await get(`/channels/${first}/peek/messages`);
    expect(messages[0].reactions).toEqual([{ emoji: 'first', count: 1 }, { emoji: 'last', count: 2 }]);
  });
});
