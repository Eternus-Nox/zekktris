import { describe, it, expect, afterAll, vi } from 'vitest';

const h = vi.hoisted(() => ({ posts: [] as string[] }));
vi.mock('../src/lib/publicPost', () => ({
  postPublic: async (url: string) => (h.posts.push(url), 204),
}));

import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { Permissions as P } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { usersRouter } from '../src/routes/users';
import { adminRouter } from '../src/routes/admin';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import {
  createBot,
  deliverMessageEventToBots,
  invokeBotCommand,
  resolveBotByToken,
} from '../src/services/bots';
import { getInstanceMute } from '../src/services/instanceMutes';
import { enforceScheduledFireGates } from '../src/services/messageGates';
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
    // The token itself works.
    expect((await call('GET', '/users/@me', asBot)).status).toBe(200);
    for (const [method, path, body] of [
      ['POST', '/users/@me/bots', { username: `sub_${owner}`, displayName: 'Sub' }],
      ['GET', '/users/@me/bots', undefined],
      ['POST', `/users/@me/bots/${bot.id}/token`, {}],
      ['PATCH', `/users/@me/bots/${bot.id}`, { displayName: 'New' }],
      ['PUT', `/users/@me/bots/${bot.id}/event-config`, { url: 'https://bot.example/events' }],
      ['POST', `/users/@me/bots/${bot.id}/commands`, { name: 'ping', description: 'p' }],
      ['GET', `/users/@me/bots/${bot.id}/commands`, undefined],
      ['DELETE', `/users/@me/bots/${bot.id}/commands/1`, undefined],
      ['DELETE', `/users/@me/bots/${bot.id}`, undefined],
    ] as const) {
      expect([path, (await call(method, path, asBot, body)).status]).toEqual([path, 403]);
    }
    const rows = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.botOwnerId, BigInt(bot.id)));
    expect(rows).toHaveLength(0);
    expect((await call('GET', '/users/@me/bots', person)).status).toBe(200);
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
        command: await outcome(invokeBotCommand({ invokerId: host, guildId: g, channelId, name: 'ping', argText: '' })),
        scheduled: await outcome(
          enforceScheduledFireGates({ channel, authorId: bot.id, author: author!, content: 'later' }),
        ),
        webhook: await outcome(executeWebhook({ webhookId: webhook.id, token: webhook.token, content: 'from the hook' })),
      };
    };
    expect(await attempts()).toEqual({
      callbacks: [`https://bot.example/${bot.id}`],
      command: 'works',
      scheduled: 'works',
      webhook: 'works',
    });
    await db.update(schema.users).set({ bannedAt: new Date() }).where(eq(schema.users.id, person));
    expect(await attempts()).toEqual({ callbacks: [], command: 'refused', scheduled: 'refused', webhook: 'refused' });
    // A timed ban that ran out is none.
    await db
      .update(schema.users)
      .set({ bannedUntil: new Date(Date.now() - 1000) })
      .where(eq(schema.users.id, person));
    expect((await attempts()).command).toBe('works');

    // Nor does the bot get or post anything once it is banned itself, or the
    // person's account is being deleted.
    const nothing = { callbacks: [], command: 'refused', scheduled: 'refused', webhook: 'refused' };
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

  it('a person banned by staff is taken out of voice with their bots', async () => {
    const [person, staff] = [await createUser(), await createUser()];
    await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, staff));
    const g = await createGuild(staff);
    const channelId = await createChannel(g, { type: 'guild_voice' });
    const { bot } = await createBot({ ownerId: person, username: `talks_${person}`, displayName: 'Talks' });
    const other = await createUser();
    for (const userId of [person, bot.id, other]) {
      await addMember(g, userId);
      await db.insert(schema.voiceStates).values({ userId, channelId, guildId: g, sessionId: 'test' });
    }
    const { session } = await createSession({ userId: staff, userAgent: 'test', ipAddress: null });
    const token = await signAccessToken({ userId: staff, sessionId: session.id });
    const res = await call('POST', `/api/v1/admin/users/${person}/ban`, `Bearer ${token}`, {});
    expect(res.status).toBe(200);
    const still = await db
      .select({ userId: schema.voiceStates.userId })
      .from(schema.voiceStates)
      .where(eq(schema.voiceStates.channelId, channelId));
    expect(still).toEqual([{ userId: other }]);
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
