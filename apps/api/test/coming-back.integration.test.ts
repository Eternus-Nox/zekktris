/**
 * What follows someone who leaves a server or is sent away, and comes back: not
 * their roles, nor what was allowed to them alone, but a time-out that is still
 * running, and what was denied to them alone. And what a ban takes along.
 */
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_EVERYONE_PERMISSIONS, Permissions as P } from '@zekktris/shared/permissions';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { db, schema } from '../src/db';
import { eventBus, setEventBus, type PublishedEvent } from '../src/gateway/bus';
import { createApp } from '../src/server';
import { banMember, unbanMember } from '../src/services/bans';
import { joinPublic } from '../src/services/discovery';
import { leaveGuild } from '../src/services/guilds';
import { acceptInvite, joinGuildByApproval } from '../src/services/invites';
import { getActiveTimeout, getMember, getMemberRoleIds, kickMember, setMemberTimeout } from '../src/services/members';
import { purgeAccount } from '../src/services/purge';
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

describe.runIf(dbReady)('coming back', () => {
  const before = eventBus();
  const events: PublishedEvent[] = [];
  beforeEach(() => {
    events.length = 0;
    setEventBus({ publish: (e) => void events.push(e), publishRemote: () => {}, subscribe: () => () => {} });
  });
  afterEach(() => setEventBus(before));
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  async function server() {
    const [owner, person] = [await createUser(), await createUser()];
    const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    for (const id of [owner, person]) await addMember(guildId, id);
    await db.update(schema.guilds).set({ discoverable: true }).where(eq(schema.guilds.id, guildId));
    const channels = [await createChannel(guildId), await createChannel(guildId), await createChannel(guildId)] as const;
    const code = `back-${guildId}`;
    await db.insert(schema.invites).values({ code, guildId, channelId: channels[0], inviterId: owner });
    return { owner, person, guildId, channels, code };
  }
  type Server = Awaited<ReturnType<typeof server>>;

  const out: Record<string, (s: Server) => Promise<unknown>> = {
    left: (s) => leaveGuild(s.guildId, s.person),
    kicked: (s) => kickMember({ guildId: s.guildId, userId: s.person, actorId: s.owner }),
    banned: async (s) => {
      await banMember({ guildId: s.guildId, userId: s.person, actorId: s.owner });
      await unbanMember({ guildId: s.guildId, userId: s.person, actorId: s.owner });
    },
  };
  const back: Record<string, (s: Server) => Promise<unknown>> = {
    'by invite': (s) => acceptInvite(s.code, s.person),
    'from the list': (s) => joinPublic({ guildId: s.guildId, userId: s.person }),
    'with a parent’s yes': (s) => joinGuildByApproval(s.guildId, s.person),
  };
  const timeOut = (s: Server, until: Date | null) =>
    setMemberTimeout({ guildId: s.guildId, userId: s.person, actorId: s.owner, until });
  const theirs = async (s: Server) =>
    (
      await db
        .select()
        .from(schema.permissionOverrides)
        .where(eq(schema.permissionOverrides.targetId, s.person))
        .orderBy(asc(schema.permissionOverrides.channelId))
    ).map(({ channelId, targetType, allow, deny }) => ({ channelId, targetType, allow, deny }));
  const kept = (s: Server) => db.$count(schema.keptRestrictions, eq(schema.keptRestrictions.guildId, s.guildId));

  it.each(Object.keys(out).flatMap((o) => Object.keys(back).map((b) => [o, b])))('%s, and back %s', async (o, b) => {
    const s = await server();
    const [hidden, quiet, special] = s.channels;
    const until = new Date(Date.now() + 3600_000);
    await timeOut(s, until);
    await assignRole(s.guildId, s.person, await createRole(s.guildId, 0n));
    await addOverride(hidden, 'member', s.person, 0n, P.VIEW_CHANNEL);
    await addOverride(quiet, 'member', s.person, P.ATTACH_FILES, P.SEND_MESSAGES | P.CONNECT);
    await addOverride(special, 'member', s.person, P.MANAGE_MESSAGES, 0n);
    // Someone else's, and in another server, stay out of it.
    const other = await server();
    await addOverride(hidden, 'member', other.person, 0n, P.VIEW_CHANNEL);
    await addOverride(other.channels[0], 'member', s.person, 0n, P.CONNECT);

    await out[o]!(s);
    expect([await getMember(s.guildId, s.person), await kept(s)]).toEqual([null, 1]);
    await back[b]!(s);
    expect(await getActiveTimeout(s.guildId, s.person)).toEqual(until);
    expect(await getActiveTimeout(s.guildId, s.owner)).toBeNull();
    expect(await getMemberRoleIds(s.guildId, s.person)).toEqual([]);
    expect(await theirs(s)).toEqual([
      { channelId: hidden, targetType: 'member', allow: 0n, deny: P.VIEW_CHANNEL },
      { channelId: quiet, targetType: 'member', allow: 0n, deny: P.SEND_MESSAGES | P.CONNECT },
      { channelId: other.channels[0], targetType: 'member', allow: 0n, deny: P.CONNECT },
    ]);
    expect(await kept(s)).toBe(0);

    // Lifted, and nothing follows them the next time.
    await timeOut(s, null);
    for (const channelId of [hidden, quiet]) {
      const path = `/channels/${channelId}/permissions/${s.person}?type=member`;
      expect((await request('DELETE', path, s.owner)).status).toBe(200);
    }
    await out[o]!(s);
    expect(await kept(s)).toBe(0);
    await back[b]!(s);
    expect([await getActiveTimeout(s.guildId, s.person), await theirs(s)]).toEqual([
      null,
      [{ channelId: other.channels[0], targetType: 'member', allow: 0n, deny: P.CONNECT }],
    ]);
  });

  it('a ban while they are out does not wipe what is kept', async () => {
    const s = await server();
    await timeOut(s, new Date(Date.now() + 3600_000));
    await out.left!(s);
    await out.banned!(s);
    await back['by invite']!(s);
    expect(await getActiveTimeout(s.guildId, s.person)).not.toBeNull();
  });

  it('what was so when they went last counts', async () => {
    const [s, until] = [await server(), new Date(Date.now() + 3600_000)];
    await timeOut(s, until);
    await out.left!(s);
    // In again on a way that hands nothing back.
    await addMember(s.guildId, s.person);
    await addOverride(s.channels[0], 'member', s.person, 0n, P.VIEW_CHANNEL);
    await out.left!(s);
    await back['by invite']!(s);
    expect(await getActiveTimeout(s.guildId, s.person)).toBeNull();
    expect(await theirs(s)).toHaveLength(1);
  });

  it('a time-out that has run out and a channel that is gone are left behind', async () => {
    const s = await server();
    const [gone, there] = s.channels;
    await timeOut(s, new Date(Date.now() + 400));
    await addOverride(gone, 'member', s.person, 0n, P.VIEW_CHANNEL);
    await addOverride(there, 'member', s.person, 0n, P.VIEW_CHANNEL);
    await out.left!(s);
    await db.delete(schema.channels).where(eq(schema.channels.id, gone));
    await new Promise((resolve) => setTimeout(resolve, 450));
    await back['by invite']!(s);
    expect((await getMember(s.guildId, s.person))!.communicationDisabledUntil).toBeNull();
    expect((await theirs(s)).map((o) => o.channelId)).toEqual([there]);
  });

  it('nothing is kept of a deleted account', async () => {
    const s = await server();
    await timeOut(s, new Date(Date.now() + 3600_000));
    await out.left!(s);
    await purgeAccount(s.person);
    expect(await kept(s)).toBe(0);
  });

  const bot = async (ownerId: bigint, ...guildIds: bigint[]) => {
    const id = await createUser();
    await db.update(schema.users).set({ isBot: true, botOwnerId: ownerId }).where(eq(schema.users.id, id));
    for (const guildId of guildIds) await addMember(guildId, id);
    return id;
  };
  const audit = async (s: Server, action: string) =>
    (
      await db
        .select()
        .from(schema.auditLogEntries)
        .where(and(eq(schema.auditLogEntries.guildId, s.guildId), eq(schema.auditLogEntries.action, action)))
        .orderBy(asc(schema.auditLogEntries.id))
    ).map(({ actorId, targetId, reason }) => ({ actorId, targetId, reason }));

  it('a ban takes the bots of the banned person along, from this server only', async () => {
    const [s, elsewhere] = [await server(), await server()];
    const [first, second] = [await bot(s.person, s.guildId, elsewhere.guildId), await bot(s.person, s.guildId)];
    const someoneElses = await bot(s.owner, s.guildId);
    expect((await request('PUT', `/guilds/${s.guildId}/bans/${s.person}`, s.owner, {})).status).toBe(200);
    const inIt = async (guildId: bigint, ids: bigint[]) => Promise.all(ids.map(async (id) => (await getMember(guildId, id)) !== null));
    expect(await inIt(s.guildId, [s.person, first, second, someoneElses])).toEqual([false, false, false, true]);
    expect(await inIt(elsewhere.guildId, [first])).toEqual([true]);
    const removed = events.filter((e) => e.t === 'GUILD_MEMBER_REMOVE').map((e) => (e.d as { user_id: string }).user_id);
    expect(removed).toEqual([s.person, first, second].map(String));
    expect(await audit(s, 'member.kick')).toEqual(
      [first, second].map((targetId) => ({ actorId: s.owner, targetId, reason: 'Its owner was banned' })),
    );
  });

  it('bringing in a bot is in the audit log, once', async () => {
    const s = await server();
    const mine = await bot(s.owner);
    const add = () => request('POST', `/guilds/${s.guildId}/bots`, s.owner, { botId: `${mine}` });
    expect([(await add()).status, (await add()).status]).toEqual([200, 200]);
    expect(await audit(s, 'bot.add')).toEqual([{ actorId: s.owner, targetId: mine, reason: null }]);
    expect(events.filter((e) => e.t === 'GUILD_MEMBER_ADD')).toHaveLength(1);
  });
});
