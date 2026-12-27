/**
 * Keeping people out who have left, handing a server over, and where whoever
 * comes in lands.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_EVERYONE_PERMISSIONS, Permissions as P } from '@zekktris/shared/permissions';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { db, schema } from '../src/db';
import { eventBus, setEventBus, type PublishedEvent } from '../src/gateway/bus';
import { createApp } from '../src/server';
import { isBanned } from '../src/services/bans';
import { exportGuild, importGuild } from '../src/services/guildBackup';
import { kickMember, getMember, getMemberRoleIds } from '../src/services/members';
import { reorderRoles } from '../src/services/roles';
import { executeWebhook } from '../src/services/webhooks';
import { nextSnowflake } from '../src/snowflake';
import { addMember, addOverride, assignRole, cleanupAll, createChannel, createGuild, createRole, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = createApp();

async function request(method: string, path: string, userId: bigint, body?: object) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const authorization = `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
  const headers = { authorization, 'content-type': 'application/json' };
  const res = await app.request(`/api/v1${path}`, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe.runIf(dbReady)('who runs a server', () => {
  const before = eventBus();
  const events: PublishedEvent[] = [];
  beforeEach(() => {
    events.length = 0;
    setEventBus({ publish: (e) => void events.push(e), publishRemote: () => {}, subscribe: () => () => {} });
  });
  afterEach(() => {
    setEventBus(before);
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  async function server() {
    const [owner, moderator, person] = [await createUser(), await createUser(), await createUser()];
    const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    for (const id of [owner, moderator, person]) await addMember(guildId, id);
    await assignRole(guildId, moderator, await createRole(guildId, P.BAN_MEMBERS | P.MODERATE_MEMBERS | P.MANAGE_ROLES, 5));
    return { owner, moderator, person, guildId };
  }
  type Server = Awaited<ReturnType<typeof server>>;
  const noted = async (s: Server) =>
    (await db.select().from(schema.auditLogEntries).where(eq(schema.auditLogEntries.guildId, s.guildId))).map((e) => e.action);
  const user = (id: bigint, change: Partial<schema.User>) => db.update(schema.users).set(change).where(eq(schema.users.id, id));

  describe('a ban', () => {
    const ban = (s: Server, by: bigint, who: bigint) => request('PUT', `/guilds/${s.guildId}/bans/${who}`, by, {});

    it('is for whoever has left, too, and for whoever was never there', async () => {
      const s = await server();
      await kickMember({ guildId: s.guildId, userId: s.person, actorId: s.owner });
      const stranger = await createUser();
      for (const who of [s.person, stranger]) {
        expect((await ban(s, s.moderator, who)).status).toBe(200);
        expect(await isBanned(s.guildId, who)).toBe(true);
      }
      expect((await noted(s)).filter((action) => action === 'ban.add')).toHaveLength(2);
    });

    it('keeps the ranks', async () => {
      const s = await server();
      const [above, gone] = [await createUser(), await createUser()];
      await addMember(s.guildId, above);
      await assignRole(s.guildId, above, await createRole(s.guildId, 0n, 5));
      for (const who of [above, s.owner]) expect((await ban(s, s.moderator, who)).status).toBe(403);
      // The right to do it, but no rank: over nobody, here or not.
      await db.update(schema.roles).set({ permissions: DEFAULT_EVERYONE_PERMISSIONS | P.BAN_MEMBERS }).where(eq(schema.roles.id, s.guildId));
      for (const who of [s.moderator, gone]) expect((await ban(s, s.person, who)).status).toBe(403);
      expect(await db.$count(schema.bans, eq(schema.bans.guildId, s.guildId))).toBe(0);
      // Only a ban reaches them.
      expect((await request('DELETE', `/guilds/${s.guildId}/members/${gone}`, s.owner)).status).toBe(404);
      const until = new Date(Date.now() + 60_000).toISOString();
      expect((await request('PATCH', `/guilds/${s.guildId}/members/${gone}`, s.moderator, { communicationDisabledUntil: until })).status).toBe(404);
      const deny = { type: 'member', allow: '0', deny: P.SEND_MESSAGES.toString() };
      const channelId = await createChannel(s.guildId);
      expect((await request('PUT', `/channels/${channelId}/permissions/${gone}`, s.moderator, deny)).status).toBe(404);
    });

    it('is refused for an account that doesn’t exist', async () => {
      const s = await server();
      for (const by of [s.owner, s.moderator]) expect((await ban(s, by, nextSnowflake())).status).toBe(404);
      expect(await noted(s)).toEqual([]);
    });

    it('comes out of a report as well, after they left', async () => {
      const s = await server();
      const id = nextSnowflake();
      await db.insert(schema.reports).values({ id, guildId: s.guildId, reporterId: s.owner, targetType: 'user', targetUserId: s.person, reason: 'spam' });
      await kickMember({ guildId: s.guildId, userId: s.person, actorId: s.owner });
      const handled = await request('PATCH', `/guilds/${s.guildId}/reports/${id}`, s.moderator, { action: 'resolve', moderation: 'ban' });
      expect(handled.status).toBe(200);
      expect(await isBanned(s.guildId, s.person)).toBe(true);
    });

    it('stops the webhooks they left behind, and those of their bots', async () => {
      const s = await server();
      const [bot, channelId] = [await createUser(), await createChannel(s.guildId)];
      await user(bot, { isBot: true, botOwnerId: s.person });
      await addMember(s.guildId, bot);
      const hooks = [s.person, bot, s.moderator].map((createdBy) => ({ id: nextSnowflake(), token: `hook-${createdBy}`, createdBy }));
      await db.insert(schema.webhooks).values(hooks.map((hook) => ({ ...hook, channelId, guildId: s.guildId, name: 'Hook' })));
      const post = async () => {
        const all = await Promise.allSettled(hooks.map(({ id, token }) => executeWebhook({ webhookId: id, token, content: 'hi' })));
        return all.map((one) => (one.status === 'fulfilled' ? 'posted' : [one.reason.status, one.reason.message]));
      };
      const refused = [401, 'Invalid webhook id or token'];
      expect(await post()).toEqual(['posted', 'posted', 'posted']);
      expect((await ban(s, s.owner, s.person)).status).toBe(200);
      expect(await post()).toEqual([refused, refused, 'posted']);
      // Banned in another server only: that is none of our business.
      const other = await server();
      expect((await ban(other, other.owner, s.moderator)).status).toBe(200);
      expect(await post()).toEqual([refused, refused, 'posted']);
      expect((await request('DELETE', `/guilds/${s.guildId}/bans/${s.person}`, s.owner)).status).toBe(200);
      expect(await post()).toEqual(['posted', 'posted', 'posted']);
      // The bot itself.
      expect((await ban(s, s.owner, bot)).status).toBe(200);
      expect(await post()).toEqual(['posted', refused, 'posted']);
    });
  });

  it('roles and a time-out in one go: both, or neither', async () => {
    const s = await server();
    const roleId = await createRole(s.guildId, 0n, 1);
    const change = (by: bigint, who: bigint, ms: number) =>
      request('PATCH', `/guilds/${s.guildId}/members/${who}`, by, {
        roleIds: [String(roleId)],
        communicationDisabledUntil: new Date(Date.now() + ms).toISOString(),
      });
    const minute = 60_000;
    expect((await change(s.moderator, s.person, 29 * 24 * 60 * minute)).status).toBe(400);
    expect((await change(s.moderator, s.moderator, minute)).status).toBe(400);
    // They may give the role, but not silence anybody.
    const helper = await createUser();
    await addMember(s.guildId, helper);
    await assignRole(s.guildId, helper, await createRole(s.guildId, P.MANAGE_ROLES, 4));
    expect((await change(helper, s.person, minute)).status).toBe(403);
    expect([await getMemberRoleIds(s.guildId, s.person), await noted(s)]).toEqual([[], []]);
    expect((await getMemberRoleIds(s.guildId, s.moderator))).not.toContain(roleId);

    expect((await change(s.moderator, s.person, minute)).status).toBe(200);
    expect(await getMemberRoleIds(s.guildId, s.person)).toEqual([roleId]);
    expect((await getMember(s.guildId, s.person))!.communicationDisabledUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  describe('handing it over', () => {
    const hand = (s: Server, by: bigint, to: bigint) => request('POST', `/guilds/${s.guildId}/transfer`, by, { newOwnerId: String(to) });
    const ownerOf = async (s: Server) => (await db.select().from(schema.guilds).where(eq(schema.guilds.id, s.guildId)))[0]!.ownerId;

    it('ends the time-out of whoever gets it', async () => {
      const s = await server();
      const until = new Date(Date.now() + 60_000);
      await db.update(schema.guildMembers).set({ communicationDisabledUntil: until }).where(eq(schema.guildMembers.guildId, s.guildId));
      expect((await hand(s, s.owner, s.person)).status).toBe(200);
      expect(await ownerOf(s)).toBe(s.person);
      const left = async (id: bigint) => (await getMember(s.guildId, id))!.communicationDisabledUntil;
      expect([await left(s.person), await left(s.moderator)]).toEqual([null, until]);
      const told = events.filter((e) => e.t === 'GUILD_MEMBER_UPDATE').map((e) => e.d);
      expect(told).toMatchObject([{ userId: String(s.person), communicationDisabledUntil: null }]);

      // Without one there is nothing to tell.
      events.length = 0;
      expect((await hand(s, s.person, s.owner)).status).toBe(200);
      expect(events.filter((e) => e.t === 'GUILD_MEMBER_UPDATE')).toHaveLength(1);
      events.length = 0;
      expect((await hand(s, s.owner, s.person)).status).toBe(200);
      expect(events.map((e) => e.t)).toEqual(['GUILD_UPDATE']);
    });

    it('is only for a person who can use it', async () => {
      const s = await server();
      await user(s.person, { isBot: true, botOwnerId: s.owner });
      expect((await hand(s, s.owner, s.person)).status).toBe(400);
      await user(s.person, { isBot: false, botOwnerId: null, bannedAt: new Date() });
      expect((await hand(s, s.owner, s.person)).status).toBe(400);
      await user(s.person, { bannedAt: null, deletedAt: new Date() });
      expect((await hand(s, s.owner, s.person)).status).toBe(400);
      expect((await hand(s, s.owner, await createUser())).status).toBe(400);
      expect((await hand(s, s.owner, s.owner)).body.error.message).toBe('You already own this guild');
      // Nobody hears that from a server that isn't theirs.
      expect((await hand(s, s.moderator, s.moderator)).status).toBe(403);
      expect([await ownerOf(s), await noted(s), events]).toEqual([s.owner, [], []]);
      // A ban that is over.
      await user(s.person, { deletedAt: null, bannedAt: new Date(0), bannedUntil: new Date(1) });
      expect((await hand(s, s.owner, s.person)).status).toBe(200);
    });
  });

  it('whoever comes in lands where they see something', async () => {
    const s = await server();
    await db.update(schema.guilds).set({ discoverable: true }).where(eq(schema.guilds.id, s.guildId));
    // Not in the order they were made.
    const [second, first, voice, hidden] = [
      await createChannel(s.guildId),
      await createChannel(s.guildId),
      await createChannel(s.guildId, { type: 'guild_voice' }),
      await createChannel(s.guildId),
    ];
    for (const [position, id] of [hidden, voice, first, second].entries()) {
      await db.update(schema.channels).set({ position }).where(eq(schema.channels.id, id));
    }
    await addOverride(hidden, 'role', s.guildId, 0n, P.VIEW_CHANNEL);
    const invite = async (channelId: bigint) => {
      const code = `to-${channelId}`;
      await db.insert(schema.invites).values({ code, guildId: s.guildId, channelId, inviterId: s.owner }).onConflictDoNothing();
      return `/invites/${code}`;
    };
    const land = async (path: string, who?: bigint) => {
      const { status, body } = await request('POST', path, who ?? (await createUser()));
      expect(status).toBe(200);
      expect(body.guildId).toBe(String(s.guildId));
      return body.channelId;
    };
    const discover = `/guilds/${s.guildId}/discovery/join`;
    expect(await land(await invite(second))).toBe(String(second));
    expect(await land(await invite(voice))).toBe(String(voice));
    expect(await land(await invite(hidden))).toBe(String(first));
    expect(await land(discover)).toBe(String(first));
    // In already, and by what each of them sees.
    expect(await land(await invite(hidden), s.person)).toBe(String(first));
    expect(await land(await invite(hidden), s.owner)).toBe(String(hidden));
    expect(await land(discover, s.owner)).toBe(String(hidden));
    for (const id of [first, second]) await addOverride(id, 'role', s.guildId, 0n, P.VIEW_CHANNEL);
    expect(await land(await invite(second))).toBeNull();
    expect(await land(discover)).toBeNull();
  });

  it('a server that was brought in doesn’t offer everyone’s role', async () => {
    const s = await server();
    await createRole(s.guildId, 0n);
    await db.update(schema.roles).set({ permissions: 0n, selfAssignable: true }).where(eq(schema.roles.guildId, s.guildId));
    const { guildId } = await importGuild(s.owner, await exportGuild(s.guildId));
    const roles = await db.select().from(schema.roles).where(eq(schema.roles.guildId, guildId));
    // The moderators' role too: it has no power now.
    expect(roles.map((role) => [role.id === guildId, role.selfAssignable]).toSorted()).toEqual([[false, true], [false, true], [true, false]]);
    await db.delete(schema.guilds).where(eq(schema.guilds.id, guildId));
  });

  it('ordering the roles takes hold of them in the order of their ids', async () => {
    const s = await server();
    const roles: bigint[] = [];
    for (let n = 0; n < 7; n++) roles.push(await createRole(s.guildId, 0n));
    // Not the order they lie in on the disk.
    for (const n of [6, 0, 4, 2, 5, 1, 3]) await db.update(schema.roles).set({ position: n + 10 }).where(eq(schema.roles.id, roles[n]!));
    let order: Promise<unknown>;
    await db.transaction(async (tx) => {
      const held = tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.id, roles[3]!)).for('update');
      expect(await held).toHaveLength(1);
      order = reorderRoles(s.guildId, s.owner, roles.map((id, n) => ({ id, position: 30 - n })));
      const free = async () => {
        const rows = await db.transaction((other) =>
          other.select({ id: schema.roles.id }).from(schema.roles).where(inArray(schema.roles.id, roles)).for('update', { skipLocked: true }),
        );
        return roles.map((id) => rows.some((row) => row.id === id));
      };
      // It waits for the fourth, and has the three before it.
      await expect.poll(free).toEqual([false, false, false, false, true, true, true]);
    });
    await order!;
  });

  it('several who order the roles at once don’t get in each other’s way', async () => {
    const s = await server();
    const roles = await Promise.all(Array.from({ length: 12 }, () => createRole(s.guildId, 0n)));
    const shuffled = (seed: number) => roles.toSorted((a, b) => Number((a * BigInt(seed * 7919)) % 101n) - Number((b * BigInt(seed * 7919)) % 101n));
    for (let round = 0; round < 4; round++) {
      const orders = Array.from({ length: 12 }, (_, n) => shuffled(round * 12 + n + 1).map((id, i) => ({ id, position: i + 1 + n * 20 })));
      const done = await Promise.allSettled(orders.map((order) => reorderRoles(s.guildId, s.owner, order)));
      expect(done.map((one) => (one.status === 'rejected' ? one.reason.code : 'done'))).toEqual(Array(12).fill('done'));
      // What is left is what one of them wanted.
      const now = await db.select().from(schema.roles).where(and(eq(schema.roles.guildId, s.guildId), eq(schema.roles.permissions, 0n)));
      expect(new Set(now.map((role) => Math.floor((role.position - 1) / 20))).size).toBe(1);
    }
  });
});
