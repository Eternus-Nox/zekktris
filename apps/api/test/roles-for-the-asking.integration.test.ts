/**
 * Roles that every member can have for the asking, from the list of such roles
 * or by reacting to a message: nobody looks at their rights or their rank then,
 * so these roles carry no power over others and give no rank.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_EVERYONE_PERMISSIONS, Permissions as P } from '@zekktris/shared/permissions';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { db, schema } from '../src/db';
import { eventBus, setEventBus } from '../src/gateway/bus';
import { createApp } from '../src/server';
import { exportGuild, importGuild } from '../src/services/guildBackup';
import { getMemberRoleIds } from '../src/services/members';
import { rankOf } from '../src/services/permissions';
import { addMember, addOverride, assignRole, cleanupAll, createChannel, createGuild, createMessage, createRole, createUser } from './seed';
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

describe.runIf(dbReady)('roles for the asking', () => {
  const before = eventBus();
  let told: string[];
  beforeEach(() => {
    told = [];
    setEventBus({ publish: (e) => void told.push(e.t), publishRemote: () => {}, subscribe: () => () => {} });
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
    const channelId = await createChannel(guildId);
    return { owner, person, guildId, channelId, messageId: await createMessage(channelId, { authorId: owner }) };
  }
  type Server = Awaited<ReturnType<typeof server>>;

  const mapping = (s: Server, roleId: bigint, emoji: string) =>
    ({ messageId: `${s.messageId}`, channelId: `${s.channelId}`, emoji, roleId: `${roleId}` });
  const tie = (s: Server, roleId: bigint, emoji = '👍') =>
    request('PUT', `/guilds/${s.guildId}/reaction-roles`, s.owner, mapping(s, roleId, emoji));
  /** One from before such a role was refused. */
  const tiedLongAgo = (s: Server, roleId: bigint, emoji = '👍') =>
    db.insert(schema.reactionRoles).values({ ...s, roleId, emoji, createdBy: s.owner });
  const react = (s: Server, method: 'PUT' | 'DELETE', emoji = '👍') =>
    request(method, `/channels/${s.channelId}/messages/${s.messageId}/reactions/${encodeURIComponent(emoji)}/@me`, s.person);
  const change = (s: Server, roleId: bigint, body: object) =>
    request('PATCH', `/guilds/${s.guildId}/roles/${roleId}`, s.owner, body);
  const allow = (s: Server, roleId: bigint, bits: bigint) =>
    request('PUT', `/channels/${s.channelId}/permissions/${roleId}`, s.owner, { type: 'role', allow: `${bits}`, deny: '0' });
  const noted = async (s: Server, action: string) =>
    (await db.select().from(schema.auditLogEntries).where(and(eq(schema.auditLogEntries.guildId, s.guildId), eq(schema.auditLogEntries.action, action)))).map(
      ({ actorId, targetId, changes }) => ({ actorId, targetId, changes }),
    );

  it('a role with power is not tied to a reaction, and ties are in the audit log', async () => {
    const s = await server();
    const inOneChannel = await createRole(s.guildId, 0n);
    await addOverride(s.channelId, 'role', inOneChannel, P.MANAGE_MESSAGES, 0n);
    for (const role of [await createRole(s.guildId, P.BAN_MEMBERS), inOneChannel]) {
      expect((await tie(s, role)).status).toBe(400);
    }
    const plain = await createRole(s.guildId, P.SEND_MESSAGES);
    expect((await tie(s, plain)).status).toBe(200);
    const untie = () => request('DELETE', `/guilds/${s.guildId}/reaction-roles?messageId=${s.messageId}&emoji=${encodeURIComponent('👍')}`, s.owner);
    expect([(await untie()).status, (await untie()).status]).toEqual([200, 404]);
    const entry = { actorId: s.owner, targetId: plain, changes: { channelId: `${s.channelId}`, messageId: `${s.messageId}`, emoji: '👍' } };
    expect(await noted(s, 'role.reaction_add')).toEqual([entry]);
    expect(await noted(s, 'role.reaction_remove')).toEqual([entry]);
  });

  it('an old tie of a role with power neither gives nor takes it', async () => {
    const s = await server();
    const role = await createRole(s.guildId, P.KICK_MEMBERS);
    await tiedLongAgo(s, role);
    expect((await react(s, 'PUT')).status).toBe(200);
    expect(await getMemberRoleIds(s.guildId, s.person)).toEqual([]);
    await assignRole(s.guildId, s.person, role);
    expect((await react(s, 'DELETE')).status).toBe(200);
    expect(await getMemberRoleIds(s.guildId, s.person)).toEqual([role]);
    expect(told).not.toContain('GUILD_MEMBER_UPDATE');
  });

  it('a reaction that changes nothing about their roles is not announced', async () => {
    const s = await server();
    const role = await createRole(s.guildId, 0n);
    for (const emoji of ['👍', '🎉']) await tie(s, role, emoji);
    const updates = async (method: 'PUT' | 'DELETE', emoji: string) => {
      told.length = 0;
      await react(s, method, emoji);
      return told.filter((t) => t === 'GUILD_MEMBER_UPDATE').length;
    };
    expect(await updates('PUT', '👍')).toBe(1);
    expect(await updates('PUT', '🎉')).toBe(0);
    expect(await updates('DELETE', '🎉')).toBe(1);
    expect(await updates('DELETE', '👍')).toBe(0);
  });

  it('they get no power later, neither in the server nor in a channel', async () => {
    const s = await server();
    const [listed, tied] = [await createRole(s.guildId, 0n), await createRole(s.guildId, 0n)];
    expect((await change(s, listed, { selfAssignable: true })).status).toBe(200);
    expect((await tie(s, tied)).status).toBe(200);
    for (const role of [listed, tied]) {
      expect((await change(s, role, { permissions: `${P.MANAGE_ROLES}` })).status).toBe(400);
      expect((await allow(s, role, P.MANAGE_CHANNELS)).status).toBe(400);
      expect((await allow(s, role, P.VIEW_CHANNEL)).status).toBe(200);
      expect((await change(s, role, { permissions: `${P.VIEW_CHANNEL}`, name: 'Colour' })).status).toBe(200);
    }
    // Not for the asking any more: free to be anything.
    expect((await change(s, listed, { selfAssignable: false, permissions: `${P.MANAGE_ROLES}` })).status).toBe(200);
    expect((await allow(s, listed, P.MANAGE_CHANNELS)).status).toBe(200);
  });

  it('what was wrong before may stay as it is, and be put right', async () => {
    const s = await server();
    const role = await createRole(s.guildId, 0n);
    await db.update(schema.roles).set({ selfAssignable: true }).where(eq(schema.roles.id, role));
    await addOverride(s.channelId, 'role', role, P.MANAGE_MESSAGES, 0n);
    expect((await change(s, role, { name: 'Helpers' })).status).toBe(200);
    // Apps send the whole set each time.
    expect((await allow(s, role, P.MANAGE_MESSAGES | P.VIEW_CHANNEL)).status).toBe(200);
    expect((await allow(s, role, P.MANAGE_MESSAGES | P.MANAGE_ROLES)).status).toBe(400);
    expect((await request('PUT', `/guilds/${s.guildId}/members/@me/roles/${role}`, s.person)).status).toBe(403);
    expect((await allow(s, role, P.VIEW_CHANNEL)).status).toBe(200);
    expect((await request('PUT', `/guilds/${s.guildId}/members/@me/roles/${role}`, s.person)).status).toBe(200);
  });

  it('a role with power is not put on the list of those that anyone can take', async () => {
    const s = await server();
    const both = await createRole(s.guildId, P.BAN_MEMBERS);
    await addOverride(s.channelId, 'role', both, P.MANAGE_MESSAGES, 0n);
    expect((await change(s, both, { selfAssignable: true })).status).toBe(400);
    // Its power in the server goes in the same step, that in the channel stays.
    expect((await change(s, both, { selfAssignable: true, permissions: '0' })).status).toBe(400);
    await allow(s, both, 0n);
    expect((await change(s, both, { selfAssignable: true, permissions: '0' })).status).toBe(200);
  });

  it('it is one or the other when both are asked for at once', async () => {
    for (let n = 0; n < 25; n++) {
      const s = await server();
      const role = await createRole(s.guildId, 0n);
      const pairs = [
        [() => tie(s, role), () => change(s, role, { permissions: `${P.BAN_MEMBERS}` })],
        [() => tie(s, role), () => allow(s, role, P.MANAGE_MESSAGES)],
        [() => change(s, role, { selfAssignable: true }), () => allow(s, role, P.MANAGE_MESSAGES)],
      ] as const;
      const answers = await Promise.all(pairs[n % 3]!.map((ask) => ask()));
      expect(answers.map((a) => a.status).sort(), `round ${n}`).toEqual([200, 400]);
    }
  });

  it('they give no rank: who takes one that stands high can still be dealt with', async () => {
    const s = await server();
    const [listed, tied, both] = [await createRole(s.guildId, 0n, 10), await createRole(s.guildId, 0n, 11), await createRole(s.guildId, 0n, 12)];
    await change(s, listed, { selfAssignable: true });
    await tie(s, tied);
    await tie(s, both, '🎉');
    await change(s, both, { selfAssignable: true });
    const moderator = await createUser();
    await addMember(s.guildId, moderator);
    await assignRole(s.guildId, moderator, await createRole(s.guildId, P.KICK_MEMBERS | P.MODERATE_MEMBERS | P.MANAGE_ROLES, 5));
    expect((await request('PUT', `/guilds/${s.guildId}/members/@me/roles/${listed}`, s.person)).status).toBe(200);
    for (const emoji of ['👍', '🎉']) expect((await react(s, 'PUT', emoji)).status).toBe(200);
    expect(await getMemberRoleIds(s.guildId, s.person)).toHaveLength(3);
    expect([await rankOf(s.guildId, s.person), await rankOf(s.guildId, moderator)]).toEqual([0, 5]);

    // Nor does it help the moderator to take one: that role stands above theirs.
    expect((await request('PUT', `/guilds/${s.guildId}/members/@me/roles/${listed}`, moderator)).status).toBe(200);
    expect((await request('PATCH', `/guilds/${s.guildId}/roles/${await createRole(s.guildId, 0n, 7)}`, moderator, { name: 'x' })).status).toBe(403);
    expect((await request('DELETE', `/guilds/${s.guildId}/members/${s.person}`, moderator)).status).toBe(200);
  });

  it('roles that are given by hand count, also when an old tie names them', async () => {
    const s = await server();
    const [helper, mod] = [await createRole(s.guildId, 0n, 3), await createRole(s.guildId, P.KICK_MEMBERS, 6)];
    await assignRole(s.guildId, s.person, helper);
    expect(await rankOf(s.guildId, s.person)).toBe(3);
    await tiedLongAgo(s, mod);
    await assignRole(s.guildId, s.person, mod);
    expect(await rankOf(s.guildId, s.person)).toBe(6);
    expect(await rankOf(s.guildId, await createUser())).toBeNull();
  });

  it('a server that is brought back from a file has none with power on that list', async () => {
    const s = await server();
    const open = { selfAssignable: true };
    const roles = { plain: await createRole(s.guildId, P.VIEW_CHANNEL), strong: await createRole(s.guildId, P.ADMINISTRATOR), inOneChannel: await createRole(s.guildId, 0n) };
    for (const [name, id] of Object.entries(roles)) await db.update(schema.roles).set({ ...open, name }).where(eq(schema.roles.id, id));
    await addOverride(s.channelId, 'role', roles.inOneChannel, P.MANAGE_ROLES, 0n);
    const file = JSON.parse(JSON.stringify(await exportGuild(s.guildId)));
    const { guildId } = await importGuild(s.owner, file);
    const back = await db.select().from(schema.roles).where(eq(schema.roles.guildId, guildId));
    expect(Object.fromEntries(back.map((r) => [r.name, r.selfAssignable]))).toMatchObject({ plain: true, strong: false, inOneChannel: false });
    await db.delete(schema.guilds).where(eq(schema.guilds.id, guildId));
  });

  it('only the owner puts a role at or above their own highest one', async () => {
    const [owner, admin] = [await createUser(), await createUser()];
    const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    for (const id of [owner, admin]) await addMember(guildId, id);
    await assignRole(guildId, admin, await createRole(guildId, P.ADMINISTRATOR, 5));
    const mine = await createRole(guildId, 0n, 1);
    const alone = (who: bigint, position: number) => request('PATCH', `/guilds/${guildId}/roles/${mine}`, who, { position });
    const list = (who: bigint, position: number) =>
      request('PATCH', `/guilds/${guildId}/roles`, who, { positions: [{ id: `${mine}`, position }] });
    for (const move of [alone, list]) {
      const answers: number[] = [];
      for (const position of [4, 5, 100]) answers.push((await move(admin, position)).status);
      expect(answers).toEqual([200, 403, 403]);
      expect((await move(owner, 100)).status).toBe(200);
      expect((await move(owner, 1)).status).toBe(200);
    }
  });
});
