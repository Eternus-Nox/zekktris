import { describe, it, expect, afterAll, vi } from 'vitest';

const h = vi.hoisted(() => ({ posts: [] as string[] }));
vi.mock('../src/lib/publicPost', () => ({
  postPublic: async (url: string) => (h.posts.push(url), 204),
}));

import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { Permissions as P } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { usersRouter } from '../src/routes/users';
import { adminRouter } from '../src/routes/admin';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import {
  addBotToGuild,
  createBot,
  deliverMessageEventToBots,
  invokeBotCommand,
  listCommandsForGuild,
  resolveBotByToken,
} from '../src/services/bots';
import { getInstanceMute } from '../src/services/instanceMutes';
import { enforceScheduledFireGates } from '../src/services/messageGates';
import { transferGuildOwnership } from '../src/services/guilds';
import { executeWebhook } from '../src/services/webhooks';
import { nextSnowflake } from '../src/snowflake';
import { addMember, createChannel, createGuild, createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping bot-ownership tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/users', usersRouter);
// Production prefix: the moderator allowlist strips /api/v1/admin.
app.route('/api/v1/admin', adminRouter);

const call = (method: string, path: string, authorization: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { authorization, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

/**
 * POST /users/@me/bots took any token, a bot's too. A bot's bot answered to
 * nobody: banning the person at the top, or a password reset that takes their
 * bots away, left it working, and with no end to how many there could be,
 * neither did the limits a person's bots share.
 */
describe.runIf(dbReady)('bots belong to people', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('refuses a bot at every bot-management route, and lets its owner through', async () => {
    const owner = await createUser();
    const { session } = await createSession({ userId: owner, userAgent: 'test', ipAddress: null });
    const person = `Bearer ${await signAccessToken({ userId: owner, sessionId: session.id })}`;
    const made = await call('POST', '/users/@me/bots', person, {
      username: `own_${owner}`,
      displayName: 'Mine',
    });
    expect(made.status).toBe(200);
    const { bot, token } = (await made.json()) as { bot: { id: string }; token: string };
    const asBot = `Bot ${token}`;
    // One it made before: it owns that one, so nothing else stands in the way.
    const its = await createBot({ ownerId: BigInt(bot.id), username: `its_${owner}`, displayName: 'Its' });
    const of = `/users/@me/bots/${its.bot.id}`;
    // The token itself works.
    expect((await call('GET', '/users/@me', asBot)).status).toBe(200);
    for (const [method, path, body] of [
      ['POST', '/users/@me/bots', { username: `sub_${owner}`, displayName: 'Sub' }],
      ['GET', '/users/@me/bots', undefined],
      ['POST', `${of}/token`, {}],
      ['PATCH', of, { displayName: 'New' }],
      ['PUT', `${of}/event-config`, { url: 'https://bot.example/events' }],
      ['POST', `${of}/commands`, { name: 'ping', description: 'p' }],
      ['GET', `${of}/commands`, undefined],
      ['DELETE', `${of}/commands/1`, undefined],
      ['DELETE', of, undefined],
      ['DELETE', '/users/@me', { password: 'it has none' }],
    ] as const) {
      expect([path, (await call(method, path, asBot, body)).status]).toEqual([path, 403]);
    }
    const rows = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.botOwnerId, BigInt(bot.id)));
    expect(rows).toEqual([{ id: its.bot.id }]);
    expect((await call('GET', '/users/@me/bots', person)).status).toBe(200);
  });

  // guilds.owner_id is ON DELETE RESTRICT: this was a 500.
  it('keeps a bot that owns a server', async () => {
    const owner = await createUser();
    const { session } = await createSession({ userId: owner, userAgent: 'test', ipAddress: null });
    const person = `Bearer ${await signAccessToken({ userId: owner, sessionId: session.id })}`;
    const { bot } = await createBot({ ownerId: owner, username: `heir_${owner}`, displayName: 'Heir' });
    const g = await createGuild(owner, P.VIEW_CHANNEL);
    for (const u of [owner, bot.id]) await addMember(g, u);
    await expect(transferGuildOwnership(g, owner, bot.id)).rejects.toThrow('own a server');
    // From before that was refused.
    await db.update(schema.guilds).set({ ownerId: bot.id }).where(eq(schema.guilds.id, g));
    const refused = await call('DELETE', `/users/@me/bots/${bot.id}`, person);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { message: expect.stringContaining('owns a server') } });
    await transferGuildOwnership(g, bot.id, owner);
    expect((await call('DELETE', `/users/@me/bots/${bot.id}`, person)).status).toBe(200);
  });

  // The second of two clicks looked before the first one's row was there: a 500.
  it('may be added twice at the same time', async () => {
    const owner = await createUser();
    const { bot } = await createBot({ ownerId: owner, username: `twice_${owner}`, displayName: 'Twice' });
    const g = await createGuild(owner, P.VIEW_CHANNEL);
    await addMember(g, owner);
    const { second } = await db.transaction(async (first) => {
      const [me] = await first.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      await first.insert(schema.guildMembers).values({ guildId: g, userId: bot.id });
      const second = addBotToGuild({ botId: bot.id, guildId: g, actorId: owner });
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`SELECT 1 FROM pg_stat_activity WHERE ${me!.pid}::int = ANY(pg_blocking_pids(pid))`);
        expect(waiting).toHaveLength(1);
      });
      return { second };
    });
    await second;
  });

  // Only the token looked at the owner. The callback went on getting every
  // message, what the bot had queued was posted, and its webhooks worked.
  it('once their person is banned, or was never one, bots get nothing and post nothing', async () => {
    const person = await createUser();
    const host = await createUser();
    const g = await createGuild(host, P.VIEW_CHANNEL | P.SEND_MESSAGES | P.READ_MESSAGE_HISTORY);
    for (const u of [host, person]) await addMember(g, u);
    const channelId = await createChannel(g);
    const { bot } = await createBot({ ownerId: person, username: `mine_${person}`, displayName: 'Mine' });
    const nested = await createBot({ ownerId: bot.id, username: `its_${person}`, displayName: 'Its' });
    for (const id of [bot.id, nested.bot.id]) {
      await addMember(g, id);
      await db
        .update(schema.users)
        .set({ botEventUrl: `https://bot.example/${id}`, botEventSecret: 'zkbsec_test' })
        .where(eq(schema.users.id, id));
    }
    await db.insert(schema.botCommands).values({ id: nextSnowflake(), botId: bot.id, name: 'ping', description: 'p' });
    const webhook = { id: nextSnowflake(), token: `hook-${person}` };
    await db.insert(schema.webhooks).values({ ...webhook, channelId, guildId: g, name: 'Hook', createdBy: bot.id });

    const channel = (await db.select().from(schema.channels).where(eq(schema.channels.id, channelId)))[0]!;
    const event = { type: 'message.create', message: { id: '1', content: 'hi' } };
    const attempts = async () => {
      h.posts.length = 0;
      await deliverMessageEventToBots({ guildId: g, channelId, authorId: host, authorIsBot: false, event });
      const [author] = await db.select().from(schema.users).where(eq(schema.users.id, bot.id));
      const outcome = (p: Promise<unknown>) => p.then(() => 'works', () => 'refused');
      return {
        callbacks: [...h.posts],
        listed: (await listCommandsForGuild(g)).map((c) => c.name),
        command: await outcome(invokeBotCommand({ invokerId: host, guildId: g, channelId, name: 'ping', argText: '' })),
        scheduled: await outcome(
          enforceScheduledFireGates({ channel, authorId: bot.id, author: author!, content: 'later' }),
        ),
        webhook: await outcome(executeWebhook({ webhookId: webhook.id, token: webhook.token, content: 'from the hook' })),
      };
    };
    expect(await attempts()).toEqual({
      callbacks: [`https://bot.example/${bot.id}`],
      listed: ['ping'],
      command: 'works',
      scheduled: 'works',
      webhook: 'works',
    });
    await db.update(schema.users).set({ bannedAt: new Date() }).where(eq(schema.users.id, person));
    const nothing = { callbacks: [], listed: [], command: 'refused', scheduled: 'refused', webhook: 'refused' };
    expect(await attempts()).toEqual(nothing);
    // A timed ban that ran out is none.
    await db
      .update(schema.users)
      .set({ bannedUntil: new Date(Date.now() - 1000) })
      .where(eq(schema.users.id, person));
    expect((await attempts()).command).toBe('works');

    // Nor does the bot get or post anything once it is banned itself, or the
    // person's account is being deleted.
    await db.update(schema.users).set({ bannedAt: new Date() }).where(eq(schema.users.id, bot.id));
    expect(await attempts()).toEqual(nothing);
    await db.update(schema.users).set({ bannedAt: null }).where(eq(schema.users.id, bot.id));
    await db.update(schema.users).set({ deletedAt: new Date() }).where(eq(schema.users.id, person));
    expect(await attempts()).toEqual(nothing);
    await db.update(schema.users).set({ deletedAt: null }).where(eq(schema.users.id, person));

    // Muted by staff, the person can read and not post, and so can the bot.
    await db.update(schema.users).set({ mutedAt: new Date() }).where(eq(schema.users.id, person));
    expect(await attempts()).toEqual({
      callbacks: [`https://bot.example/${bot.id}`],
      listed: ['ping'],
      command: 'works',
      scheduled: 'refused',
      webhook: 'refused',
    });
    expect((await getInstanceMute(bot.id))?.until).toBeNull();
    await db
      .update(schema.users)
      .set({ mutedUntil: new Date(Date.now() - 1000) })
      .where(eq(schema.users.id, person));
    expect((await attempts()).webhook).toBe('works');
  });

  it('a person staff ban, mute or delete is taken out of voice with their bots', async () => {
    const staff = await createUser();
    await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, staff));
    const { session } = await createSession({ userId: staff, userAgent: 'test', ipAddress: null });
    const token = `Bearer ${await signAccessToken({ userId: staff, sessionId: session.id })}`;
    const g = await createGuild(staff);
    const channelId = await createChannel(g, { type: 'guild_voice' });
    const other = await createUser();
    const join = async (userId: bigint) => {
      await addMember(g, userId);
      await db.insert(schema.voiceStates).values({ userId, channelId, guildId: g, sessionId: 'test' });
    };
    await join(other);
    for (const [method, path, body] of [
      ['POST', '/ban', {}],
      ['POST', '/mute', { duration: '1h' }],
      ['DELETE', '', undefined],
    ] as const) {
      const person = await createUser();
      const { bot } = await createBot({ ownerId: person, username: `talks_${person}`, displayName: 'Talks' });
      await join(person);
      await join(bot.id);
      const res = await call(method, `/api/v1/admin/users/${person}${path}`, token, body);
      expect([path, res.status]).toEqual([path, 200]);
      const still = await db
        .select({ userId: schema.voiceStates.userId })
        .from(schema.voiceStates)
        .where(eq(schema.voiceStates.channelId, channelId));
      expect([path, still]).toEqual([path, [{ userId: other }]]);
    }
  });

  // A ban and a mute count at once. An account being deleted is one until the
  // very end, and so its bot may join again after it was taken out.
  it('the bot of a deleted account doesn’t get back into the call on the way', async () => {
    const [person, staff] = [await createUser(), await createUser()];
    await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, staff));
    const { session } = await createSession({ userId: staff, userAgent: 'test', ipAddress: null });
    const g = await createGuild(staff);
    const channelId = await createChannel(g, { type: 'guild_voice' });
    const { bot } = await createBot({ ownerId: person, username: `back_${person}`, displayName: 'Back' });
    let joined = 0;
    let deleting = true;
    const joining = (async () => {
      while (deleting) {
        const rows = await db.execute(sql`
          INSERT INTO voice_states (user_id, channel_id, guild_id, session_id)
          SELECT ${bot.id.toString()}::bigint, ${channelId.toString()}::bigint, ${g.toString()}::bigint, 'test'
          WHERE EXISTS (SELECT 1 FROM users WHERE id = ${person.toString()}::bigint AND deleted_at IS NULL)
          ON CONFLICT DO NOTHING RETURNING user_id`);
        joined += rows.length;
      }
    })();
    await vi.waitFor(() => expect(joined).toBe(1));
    const token = `Bearer ${await signAccessToken({ userId: staff, sessionId: session.id })}`;
    const res = await call('DELETE', `/api/v1/admin/users/${person}`, token);
    deleting = false;
    await joining;
    expect(res.status).toBe(200);
    expect(joined).toBeGreaterThan(1);
    expect(await db.select().from(schema.voiceStates).where(eq(schema.voiceStates.userId, bot.id))).toEqual([]);
  });

  it("a bot's bot made before that can no longer sign in", async () => {
    const owner = await createUser();
    const { bot, token } = await createBot({ ownerId: owner, username: `top_${owner}`, displayName: 'Top' });
    const nested = await createBot({ ownerId: bot.id, username: `sub_${owner}`, displayName: 'Sub' });
    expect((await resolveBotByToken(token))?.id).toBe(bot.id);
    expect(await resolveBotByToken(nested.token)).toBeNull();
    expect((await call('GET', '/users/@me', `Bot ${nested.token}`)).status).toBe(401);
  });
});
