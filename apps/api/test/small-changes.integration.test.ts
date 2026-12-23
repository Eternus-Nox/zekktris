import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { Permissions as P } from '@zekktris/shared/permissions';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { db, schema } from '../src/db';
import { eventBus, type PublishedEvent } from '../src/gateway/bus';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import { errorHandler } from '../src/middleware';
import { channelsRouter } from '../src/routes/channels';
import { guildsRouter } from '../src/routes/guilds';
import { messagesRouter } from '../src/routes/messages';
import { usersRouter } from '../src/routes/users';
import { webhooksAdminRouter } from '../src/routes/webhooks';
import { addBannedWord, removeBannedWord } from '../src/services/security';
import { addMember, addOverride, cleanupAll, createChannel, createDmChannel, createGuild, createMessage, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = new Hono();
app.onError(errorHandler);
app.route('/channels', channelsRouter);
app.route('/channels', messagesRouter);
app.route('/guilds', guildsRouter);
app.route('/users', usersRouter);
app.route('/', webhooksAdminRouter);

/** What the server answers, and what the others hear of it. */
async function ask(who: bigint, method: string, path: string, body?: unknown) {
  const { session } = await createSession({ userId: who, userAgent: 'test', ipAddress: null });
  const authorization = `Bearer ${await signAccessToken({ userId: who, sessionId: session.id })}`;
  const heard: PublishedEvent[] = [];
  const stop = eventBus().subscribe((event) => void heard.push(event));
  const res = await app.request(path, {
    method,
    headers: { authorization, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  stop();
  const json = (await res.json().catch(() => null)) as { error?: { message: string }; event?: { id: string } } | null;
  return { status: res.status, message: json?.error?.message, json, heard: heard.map((event) => event.t), events: heard };
}

const { guildMembers: m } = schema;
const them = (guild: bigint, who: bigint) => and(eq(m.guildId, guild), eq(m.userId, who));

async function server() {
  const [owner, member] = [await createUser(), await createUser()];
  const guild = await createGuild(owner, P.VIEW_CHANNEL | P.SEND_MESSAGES);
  for (const who of [owner, member]) await addMember(guild, who);
  return { owner, member, guild, channel: await createChannel(guild) };
}

describe.skipIf(!dbReady)('a small change', () => {
  __setRateLimitRedis(null);
  afterAll(async () => {
    __setRateLimitRedis(undefined);
    await cleanupAll();
    await closeDb();
  });

  it('typing is shown only of who may write there, and not without end', async () => {
    const { guild, member, channel } = await server();
    const type = () => ask(member, 'POST', `/channels/${channel}/typing`);
    await db.update(m).set({ communicationDisabledUntil: new Date(Date.now() + 60_000) }).where(them(guild, member));
    expect(await type()).toMatchObject({ status: 403, heard: [] });
    await db.update(m).set({ communicationDisabledUntil: null }).where(them(guild, member));
    for (let i = 0; i < 10; i++) expect(await type()).toMatchObject({ status: 200, heard: ['TYPING_START'] });
    expect(await type()).toMatchObject({ status: 429, heard: [] });
  });

  it('agreeing to the rules is told once, until they change', async () => {
    const { guild, member } = await server();
    const agree = () => ask(member, 'POST', `/guilds/${guild}/onboarding/acknowledge`);
    const changed = { status: 200, json: { alreadyActive: false }, heard: ['GUILD_MEMBER_UPDATE'] };
    const nothing = { status: 200, json: { alreadyActive: true }, heard: [] };
    await db.update(m).set({ membershipState: 'pending' }).where(them(guild, member));
    expect(await agree()).toMatchObject(changed);
    expect(await agree()).toMatchObject(nothing);
    await db.update(schema.guilds).set({ rulesContent: 'be nice', rulesUpdatedAt: new Date() }).where(eq(schema.guilds.id, guild));
    expect(await agree()).toMatchObject(changed);
    expect(await agree()).toMatchObject(nothing);
  });

  it("of an event doesn't tell what whoever made it has answered", async () => {
    const { guild, owner } = await server();
    const event = { name: 'Picnic', startAt: new Date(Date.now() + 3_600_000).toISOString(), locationKind: 'external', locationText: 'the park' };
    const { json } = await ask(owner, 'POST', `/guilds/${guild}/events`, event);
    const path = `/guilds/${guild}/events/${json!.event!.id}`;
    await ask(owner, 'PUT', `${path}/rsvp`, { status: 'going' });
    const changed = await ask(owner, 'PATCH', path, { name: 'A picnic' });
    expect(changed.json).toMatchObject({ event: { name: 'A picnic', myRsvp: 'going' } });
    expect(changed.heard).toEqual(['SCHEDULED_EVENT_UPDATE']);
    const told = JSON.parse(JSON.stringify(changed.events[0]!.d));
    expect(told).toMatchObject({ name: 'A picnic', rsvpCounts: { going: 1 } });
    expect(told).not.toHaveProperty('myRsvp');
  });

  it("is in the audit log if a moderator deletes somebody's message", async () => {
    const { guild, owner, member, channel } = await server();
    const [own, others] = [await createMessage(channel, { authorId: owner }), await createMessage(channel, { authorId: member })];
    for (const id of [own, others]) expect((await ask(owner, 'DELETE', `/channels/${channel}/messages/${id}`)).status).toBe(200);
    const log = await db.select().from(schema.auditLogEntries).where(eq(schema.auditLogEntries.guildId, guild));
    expect(log).toMatchObject([
      { actorId: owner, action: 'message.delete', targetType: 'message', targetId: others, changes: { channelId: `${channel}`, authorId: `${member}` } },
    ]);
  });

  it('of notifications is for a server they are in, or a channel they see', async () => {
    const { guild, owner, member, channel } = await server();
    const [hidden, dm, stranger] = [await createChannel(guild), await createDmChannel([owner, member]), await createUser()];
    await addOverride(hidden, 'role', guild, 0n, P.VIEW_CHANNEL);
    const set = async (who: bigint, targetType: string, target: bigint, level: string | null) =>
      (await ask(who, 'PUT', '/users/@me/notification-settings', { targetType, targetId: `${target}`, level })).message ?? 'set';
    for (const [type, target] of [['guild', guild], ['channel', channel], ['channel', dm]] as const) {
      expect(await set(member, type, target, 'nothing')).toBe('set');
      expect(await set(stranger, type, target, 'nothing')).toBe(type === 'guild' ? 'Guild not found' : 'Channel not found');
      // Out of the way with what they had.
      expect(await set(stranger, type, target, null)).toBe('set');
    }
    for (const made of [hidden, 12345n]) expect(await set(member, 'channel', made, 'all')).toBe('Channel not found');
  });

  it('of the name of a bot or a webhook keeps to the rules for names', async () => {
    const { guild, owner, channel } = await server();
    const word = 'zksmallchangesword';
    await addBannedWord(word, 'blocked', owner);
    try {
      const made = await ask(owner, 'POST', '/users/@me/bots', { username: `b_${guild}`, displayName: 'Bot' });
      const bot = (made.json as unknown as { bot: { id: string } }).bot.id;
      for (const [method, path, body, message] of [
        ['POST', '/users/@me/bots', { username: word, displayName: 'Bot' }, 'That username'],
        ['POST', '/users/@me/bots', { username: `c_${guild}`, displayName: word }, 'That display name'],
        ['PATCH', `/users/@me/bots/${bot}`, { displayName: `my ${word}` }, 'That display name'],
        ['POST', `/channels/${channel}/webhooks`, { name: word }, 'That webhook name'],
      ] as const) {
        expect(await ask(owner, method, path, body)).toMatchObject({ status: 400, message: `${message} contains a word that isn’t allowed.` });
      }
    } finally {
      await removeBannedWord(word);
    }
    // Nothing invisible in it, and not nothing at all.
    const hook = (name: string) => ask(owner, 'POST', `/channels/${channel}/webhooks`, { name });
    expect(await hook('ad\u200Bmin\u202E')).toMatchObject({ status: 201, json: { webhook: { name: 'admin' } } });
    expect((await hook('\u200B\u2060')).status).toBe(400);
  });
});
