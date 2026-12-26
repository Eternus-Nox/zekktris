import { describe, it, expect, afterAll } from 'vitest';
import { Hono } from 'hono';
import { and, desc, eq } from 'drizzle-orm';
import {
  Permissions as P,
  ALL_PERMISSIONS,
  DEFAULT_EVERYONE_PERMISSIONS,
  hasPermission,
} from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { channelsRouter, guildChannelsRouter } from '../src/routes/channels';
import { messagesRouter } from '../src/routes/messages';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { createChannel, deleteChannel, reorderChannels, updateChannel } from '../src/services/channels';
import { createWebhook } from '../src/services/webhooks';
import {
  computeMemberChannelPermissions,
  computeMemberGuildChannelAccess,
  listViewableGuildChannelIds,
} from '../src/services/permissions';
import {
  createUser,
  createGuild,
  addMember,
  createRole,
  assignRole,
  addOverride,
  createMessage,
  cleanupAll,
} from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping channel-view-deny tests — no database reachable');
}

// A member who can't VIEW a channel holds no permissions in it (the
// resolver's implicit deny). Before that rule, a moderator kept out of a
// private channel still had MANAGE_ROLES / MANAGE_CHANNELS there: they could
// grant themselves a way in, delete the @everyone deny, move the channel out
// of its private category, or delete it. These cover those routes, and that
// an ordinary moderator still gets their work done.

const app = new Hono();
app.onError(errorHandler);
app.route('/channels', channelsRouter);
app.route('/channels', messagesRouter);
app.route('/guilds', guildChannelsRouter);

const tokens = new Map<bigint, string>();
async function tokenFor(userId: bigint): Promise<string> {
  const cached = tokens.get(userId);
  if (cached) return cached;
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const token = `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
  tokens.set(userId, token);
  return token;
}
async function req(method: string, path: string, userId: bigint, body?: unknown) {
  return app.request(path, {
    method,
    headers: { authorization: await tokenFor(userId), 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function channel(
  guildId: bigint,
  opts: {
    type?: 'guild_text' | 'guild_category' | 'public_thread';
    parentId?: bigint | null;
    position?: number;
  } = {},
): Promise<bigint> {
  const id = nextSnowflake();
  await db.insert(schema.channels).values({
    id,
    guildId,
    type: opts.type ?? 'guild_text',
    parentId: opts.parentId ?? null,
    position: opts.position ?? 0,
    name: `ch-${id}`,
  });
  return id;
}
async function channelRow(id: bigint) {
  const [row] = await db.select().from(schema.channels).where(eq(schema.channels.id, id));
  return row!;
}
async function overridesOf(channelId: bigint) {
  return db
    .select()
    .from(schema.permissionOverrides)
    .where(eq(schema.permissionOverrides.channelId, channelId));
}
const positions = (
  guildId: bigint,
  userId: bigint,
  rows: Array<{ id: bigint; position: number; parentId?: bigint | null }>,
) =>
  req('PATCH', `/guilds/${guildId}/channels/positions`, userId, {
    channels: rows.map((r) => ({
      id: r.id.toString(),
      position: r.position,
      ...(r.parentId === undefined ? {} : { parentId: r.parentId === null ? null : r.parentId.toString() }),
    })),
  });

/**
 * A server with the usual @everyone defaults, a Moderator role (MANAGE_ROLES,
 * MANAGE_CHANNELS, MANAGE_WEBHOOKS) above a plain role, and:
 *   #general          visible to everyone (top level, position 0)
 *   #staff            hidden by its own @everyone VIEW deny (top level, 1)
 *   Staff (category)  hidden by an @everyone VIEW deny, holding #modlog,
 *                     which is hidden only because of its category
 */
async function fixture() {
  const owner = await createUser();
  const g = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
  await addMember(g, owner);
  const modRole = await createRole(g, P.MANAGE_ROLES | P.MANAGE_CHANNELS | P.MANAGE_WEBHOOKS, 5);
  const plainRole = await createRole(g, 0n, 1);
  const mod = await createUser();
  await addMember(g, mod);
  await assignRole(g, mod, modRole);

  const general = await channel(g, { position: 0 });
  const staff = await channel(g, { position: 1 });
  await addOverride(staff, 'role', g, 0n, P.VIEW_CHANNEL);
  const staffCat = await channel(g, { type: 'guild_category', position: 2 });
  await addOverride(staffCat, 'role', g, 0n, P.VIEW_CHANNEL);
  const modlog = await channel(g, { parentId: staffCat });
  return { owner, g, modRole, plainRole, mod, general, staff, staffCat, modlog };
}

// One teardown for every suite below: closing the pool after the first suite
// would break the ones after it.
afterAll(async () => {
  if (!dbReady) return;
  await cleanupAll();
  await closeDb();
});

describe.runIf(dbReady)('a moderator denied VIEW_CHANNEL on a channel', () => {
  it('cannot read, grant themselves, or delete the overrides of the channel', async () => {
    const f = await fixture();

    for (const hidden of [f.staff, f.modlog, f.staffCat]) {
      expect((await req('GET', `/channels/${hidden}/permissions`, f.mod)).status).toBe(403);
    }

    // Self-grant: a member override letting themselves in.
    const selfGrant = await req('PUT', `/channels/${f.staff}/permissions/${f.mod}`, f.mod, {
      type: 'member',
      allow: (P.VIEW_CHANNEL | P.READ_MESSAGE_HISTORY).toString(),
    });
    expect(selfGrant.status).toBe(403);
    // Same through the category that hides #modlog.
    const catGrant = await req('PUT', `/channels/${f.staffCat}/permissions/${f.mod}`, f.mod, {
      type: 'member',
      allow: P.VIEW_CHANNEL.toString(),
    });
    expect(catGrant.status).toBe(403);
    // Opening it to everyone, by rewriting or by deleting the @everyone deny.
    const openUp = await req('PUT', `/channels/${f.staff}/permissions/${f.g}`, f.mod, {
      type: 'role',
      allow: P.VIEW_CHANNEL.toString(),
    });
    expect(openUp.status).toBe(403);
    expect((await req('DELETE', `/channels/${f.staff}/permissions/${f.g}?type=role`, f.mod)).status).toBe(403);
    expect((await req('DELETE', `/channels/${f.staffCat}/permissions/${f.g}?type=role`, f.mod)).status).toBe(403);

    // Nothing changed, and the history stays closed.
    for (const hiddenBy of [f.staff, f.staffCat]) {
      const rows = await overridesOf(hiddenBy);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.deny).toBe(P.VIEW_CHANNEL);
      expect(rows[0]!.allow).toBe(0n);
    }
    expect((await req('GET', `/channels/${f.staff}/messages`, f.mod)).status).toBe(404);
    expect((await req('GET', `/channels/${f.modlog}/messages`, f.mod)).status).toBe(404);
  });

  it('cannot rename, re-parent or delete the channel', async () => {
    const f = await fixture();

    expect((await req('PATCH', `/channels/${f.staff}`, f.mod, { name: 'renamed' })).status).toBe(403);
    expect((await req('PATCH', `/channels/${f.modlog}`, f.mod, { parentId: null })).status).toBe(403);
    expect((await req('DELETE', `/channels/${f.staff}`, f.mod)).status).toBe(403);
    expect((await req('DELETE', `/channels/${f.modlog}`, f.mod)).status).toBe(403);
    expect((await req('DELETE', `/channels/${f.staffCat}`, f.mod)).status).toBe(403);

    const staff = await channelRow(f.staff);
    expect(staff.name).toBe(`ch-${f.staff}`);
    expect(staff.deletedAt).toBeNull();
    const modlog = await channelRow(f.modlog);
    expect(modlog.parentId).toBe(f.staffCat);
    expect(modlog.deletedAt).toBeNull();
    expect((await channelRow(f.staffCat)).deletedAt).toBeNull();
  });

  it('cannot move it through the bulk reorder, which answers as for a missing channel', async () => {
    const f = await fixture();

    // Pulling #modlog out of the category that hides it.
    expect((await positions(f.g, f.mod, [{ id: f.modlog, position: 0, parentId: null }])).status).toBe(404);
    // A position-only move, and even an unchanged row, naming a hidden channel.
    expect((await positions(f.g, f.mod, [{ id: f.staff, position: 7 }])).status).toBe(404);
    expect((await positions(f.g, f.mod, [{ id: f.staff, position: 1 }])).status).toBe(404);
    // Dropping a visible channel into the hidden category.
    const into = await positions(f.g, f.mod, [{ id: f.general, position: 0, parentId: f.staffCat }]);
    expect(into.status).toBe(404);
    const intoBody = (await into.json()) as { error: { message: string } };
    expect(intoBody.error.message).toBe('Parent channel not found');
    expect(
      (await req('PATCH', `/channels/${f.general}`, f.mod, { parentId: f.staffCat.toString() })).status,
    ).toBe(404);

    expect((await channelRow(f.modlog)).parentId).toBe(f.staffCat);
    expect((await channelRow(f.staff)).position).toBe(1);
    expect((await channelRow(f.general)).parentId).toBeNull();
  });

  it('makes channels only in a category they manage, as they move them only there', async () => {
    const f = await fixture();
    const make = (userId: bigint, parentId: bigint) =>
      req('POST', `/guilds/${f.g}/channels`, userId, { type: 'guild_text', name: 'new', parentId: parentId.toString() });
    const inside = async (parentId: bigint) =>
      (await db.select().from(schema.channels).where(eq(schema.channels.parentId, parentId))).filter((c) => c.name === 'new').length;

    const hidden = await make(f.mod, f.staffCat);
    expect(hidden.status).toBe(404);
    expect(((await hidden.json()) as { error: { message: string } }).error.message).toBe('Parent channel not found');
    const theirs = await channel(f.g, { type: 'guild_category', position: 3 });
    expect((await make(f.mod, theirs)).status).toBe(201);
    const others = await channel(f.g, { type: 'guild_category', position: 4 });
    await addOverride(others, 'role', f.modRole, 0n, P.MANAGE_CHANNELS);
    const refused = await make(f.mod, others);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('MISSING_PERMISSIONS');
    expect((await make(f.owner, f.staffCat)).status).toBe(201);
    expect([await inside(f.staffCat), await inside(theirs), await inside(others)]).toEqual([1, 1, 0]);
  });

  it('cannot type, mint invites or create webhooks in it', async () => {
    const f = await fixture();
    expect((await req('POST', `/channels/${f.staff}/typing`, f.mod)).status).toBe(403);
    expect((await req('POST', `/channels/${f.staff}/invites`, f.mod, {})).status).toBe(403);
    await expect(createWebhook({ channelId: f.staff, actorId: f.mod, name: 'Hook' })).rejects.toMatchObject({
      code: 'MISSING_PERMISSIONS',
    });
    // ...while a visible channel still works.
    const hook = await createWebhook({ channelId: f.general, actorId: f.mod, name: 'Hook' });
    expect(hook.channelId).toBe(f.general);
  });

  it('cannot delete a visible category that holds a channel they cannot see', async () => {
    const f = await fixture();
    const cat = await channel(f.g, { type: 'guild_category', position: 3 });
    const pub = await channel(f.g, { parentId: cat });
    const priv = await channel(f.g, { parentId: cat, position: 1 });
    await addOverride(priv, 'role', f.g, 0n, P.VIEW_CHANNEL);

    const res = await req('DELETE', `/channels/${cat}`, f.mod);
    expect(res.status).toBe(403);
    for (const id of [cat, pub, priv]) expect((await channelRow(id)).deletedAt).toBeNull();

    // A category whose channels they can all manage still deletes.
    const cat2 = await channel(f.g, { type: 'guild_category', position: 4 });
    const inside = await channel(f.g, { parentId: cat2 });
    expect((await req('DELETE', `/channels/${cat2}`, f.mod)).status).toBe(200);
    expect((await channelRow(cat2)).deletedAt).not.toBeNull();
    expect((await channelRow(inside)).deletedAt).not.toBeNull();
  });
});

describe.runIf(dbReady)('an ordinary moderator still can', () => {
  it('manage overrides, rename and reorder in channels they can see', async () => {
    const f = await fixture();

    expect((await req('GET', `/channels/${f.general}/permissions`, f.mod)).status).toBe(200);
    const put = await req('PUT', `/channels/${f.general}/permissions/${f.plainRole}`, f.mod, {
      type: 'role',
      allow: P.EMBED_LINKS.toString(),
      deny: P.SEND_MESSAGES.toString(),
    });
    expect(put.status).toBe(200);
    const [ov] = await overridesOf(f.general);
    expect(ov).toMatchObject({ targetType: 'role', targetId: f.plainRole, allow: P.EMBED_LINKS, deny: P.SEND_MESSAGES });
    expect(
      (await req('DELETE', `/channels/${f.general}/permissions/${f.plainRole}?type=role`, f.mod)).status,
    ).toBe(200);
    expect(await overridesOf(f.general)).toHaveLength(0);

    expect((await req('PATCH', `/channels/${f.general}`, f.mod, { name: 'lobby' })).status).toBe(200);
    expect((await channelRow(f.general)).name).toBe('lobby');

    const reorder = await positions(f.g, f.mod, [{ id: f.general, position: 4 }]);
    expect(reorder.status).toBe(200);
    const body = (await reorder.json()) as { channels: Array<{ id: string; position: number }> };
    expect(body.channels).toEqual([expect.objectContaining({ id: f.general.toString(), position: 4 })]);
  });

  it('let a role do what @everyone may not, in the channel or through its category', async () => {
    const f = await fixture();
    // Announcements: read-only for everyone, the moderator included.
    const ann = await channel(f.g, { position: 3 });
    await addOverride(ann, 'role', f.g, 0n, P.SEND_MESSAGES);
    expect(hasPermission(await computeMemberChannelPermissions(ann, f.mod), P.SEND_MESSAGES)).toBe(false);

    // Letting one role post anyway is what the override is for. (They could
    // lift the @everyone deny for the whole server just as well.)
    const posters = await req('PUT', `/channels/${ann}/permissions/${f.plainRole}`, f.mod, {
      type: 'role',
      allow: P.SEND_MESSAGES.toString(),
    });
    expect(posters.status).toBe(200);
    expect((await overridesOf(ann)).find((o) => o.targetId === f.plainRole)).toMatchObject({
      targetType: 'role',
      allow: P.SEND_MESSAGES,
      deny: 0n,
    });
    // Themselves too: a narrower grant than lifting that deny opens nothing new.
    const self = await req('PUT', `/channels/${ann}/permissions/${f.mod}`, f.mod, {
      type: 'member',
      allow: P.SEND_MESSAGES.toString(),
    });
    expect(self.status).toBe(200);

    // The same when the deny comes from the category.
    const readOnly = await channel(f.g, { type: 'guild_category', position: 4 });
    await addOverride(readOnly, 'role', f.g, 0n, P.SEND_MESSAGES | P.ADD_REACTIONS);
    const news = await channel(f.g, { parentId: readOnly });
    expect(hasPermission(await computeMemberChannelPermissions(news, f.mod), P.SEND_MESSAGES)).toBe(false);
    const viaCategory = await req('PUT', `/channels/${news}/permissions/${f.plainRole}`, f.mod, {
      type: 'role',
      allow: (P.SEND_MESSAGES | P.ADD_REACTIONS).toString(),
    });
    expect(viaCategory.status).toBe(200);
    expect((await overridesOf(news))[0]).toMatchObject({ allow: P.SEND_MESSAGES | P.ADD_REACTIONS });
  });

  it('only grant past a deny they could lift themselves, and only bits they hold', async () => {
    const f = await fixture();
    const sendTo = (channelId: bigint, target: bigint, type: 'role' | 'member') =>
      req('PUT', `/channels/${channelId}/permissions/${target}`, f.mod, {
        type,
        allow: P.SEND_MESSAGES.toString(),
      });

    // A deny on their own top role, which they can't lift...
    const quiet = await channel(f.g, { position: 3 });
    await addOverride(quiet, 'role', f.modRole, 0n, P.SEND_MESSAGES);
    expect((await req('DELETE', `/channels/${quiet}/permissions/${f.modRole}?type=role`, f.mod)).status).toBe(403);
    // ...so they can't hand the bit out instead, to a role or to themselves.
    expect((await sendTo(quiet, f.plainRole, 'role')).status).toBe(403);
    expect((await sendTo(quiet, f.mod, 'member')).status).toBe(403);
    expect(await overridesOf(quiet)).toHaveLength(1);

    // The same for a deny on a role they hold above their moderator role.
    const muted = await createRole(f.g, 0n, 7);
    await assignRole(f.g, f.mod, muted);
    const stage = await channel(f.g, { position: 4 });
    await addOverride(stage, 'role', muted, 0n, P.SEND_MESSAGES);
    expect((await sendTo(stage, f.plainRole, 'role')).status).toBe(403);
    expect((await sendTo(stage, f.mod, 'member')).status).toBe(403);
    expect(await overridesOf(stage)).toHaveLength(1);

    // And a bit they hold nowhere at all.
    const everyonePing = await req('PUT', `/channels/${f.general}/permissions/${f.plainRole}`, f.mod, {
      type: 'role',
      allow: P.MENTION_EVERYONE.toString(),
    });
    expect(everyonePing.status).toBe(403);
    expect(await overridesOf(f.general)).toHaveLength(0);

    // An admin-made allow of it can still be edited around: the clients
    // resend the whole allow set with every save.
    await addOverride(f.general, 'role', f.plainRole, P.MENTION_EVERYONE, 0n);
    const resave = await req('PUT', `/channels/${f.general}/permissions/${f.plainRole}`, f.mod, {
      type: 'role',
      allow: P.MENTION_EVERYONE.toString(),
      deny: P.ADD_REACTIONS.toString(),
    });
    expect(resave.status).toBe(200);
    const [row] = await overridesOf(f.general);
    expect(row).toMatchObject({ allow: P.MENTION_EVERYONE, deny: P.ADD_REACTIONS });
  });

  it('use a permission an override here gives their role, but not hand it on', async () => {
    const f = await fixture();
    // An admin lets the Moderators ping everyone in #announcements.
    const ann = await channel(f.g, { position: 3 });
    await addOverride(ann, 'role', f.modRole, P.MENTION_EVERYONE, 0n);
    expect(hasPermission(await computeMemberChannelPermissions(ann, f.mod), P.MENTION_EVERYONE)).toBe(true);
    const allow = P.MENTION_EVERYONE.toString();

    // Not to @everyone, not to a lower role, and not to themselves, where it
    // would outlive the admin taking the role's back.
    for (const [target, type] of [[f.g, 'role'], [f.plainRole, 'role'], [f.mod, 'member']] as const) {
      const res = await req('PUT', `/channels/${ann}/permissions/${target}`, f.mod, { type, allow });
      expect(res.status).toBe(403);
    }
    expect(await overridesOf(ann)).toHaveLength(1);
    // What they have across the server they still can.
    const embeds = await req('PUT', `/channels/${ann}/permissions/${f.plainRole}`, f.mod, {
      type: 'role',
      allow: P.EMBED_LINKS.toString(),
    });
    expect(embeds.status).toBe(200);
  });

  it('not hand it on by a detour through a category that allows it to everyone', async () => {
    const f = await fixture();
    const say = async (on: bigint, who: bigint) =>
      (await req('POST', `/channels/${on}/messages`, who, { content: '@everyone hello' })).status;
    const put = async (on: bigint, target: bigint, type: 'role' | 'member', by: bigint, allow: bigint) =>
      (await req('PUT', `/channels/${on}/permissions/${target}`, by, { type, allow: allow.toString(), deny: '0' })).status;
    const member = await createUser();
    await addMember(f.g, member);
    const news = await channel(f.g, { type: 'guild_category', position: 3 });
    await addOverride(news, 'role', f.modRole, P.MENTION_EVERYONE, 0n);
    const party = await channel(f.g, { type: 'guild_category', position: 4 });
    await addOverride(party, 'role', f.g, P.MENTION_EVERYONE, 0n);
    const ann = await channel(f.g, { parentId: news });
    // The moderators may ping in News, everyone may in Party. Allowing it on
    // the channel while it is in Party would go back to News with it.
    expect(await put(ann, f.g, 'role', f.mod, P.MENTION_EVERYONE)).toBe(403);
    expect((await req('PATCH', `/channels/${ann}`, f.mod, { parentId: party.toString() })).status).toBe(200);
    expect(await put(ann, f.g, 'role', f.mod, P.MENTION_EVERYONE)).toBe(403);
    expect(await put(ann, f.mod, 'member', f.mod, P.MENTION_EVERYONE)).toBe(403);
    expect((await req('PATCH', `/channels/${ann}`, f.mod, { parentId: news.toString() })).status).toBe(200);
    expect(await say(ann, member)).toBe(403);
    // Nor where the channel itself takes back what its category allows.
    const quiet = await channel(f.g, { parentId: party });
    await addOverride(quiet, 'role', f.g, 0n, P.MENTION_EVERYONE);
    const helper = await createUser();
    await addMember(f.g, helper);
    await assignRole(f.g, helper, f.plainRole);
    await addOverride(quiet, 'role', f.plainRole, P.MENTION_EVERYONE | P.MANAGE_ROLES, 0n);
    expect(await put(quiet, helper, 'member', helper, P.MENTION_EVERYONE)).toBe(403);
  });

  it('not keep a power that everyone has here for a while', async () => {
    const f = await fixture();
    const member = await createUser();
    await addMember(f.g, member);
    const event = await channel(f.g, { position: 3 });
    const put = async (target: bigint, type: 'role' | 'member', by: bigint, allow: bigint) =>
      (await req('PUT', `/channels/${event}/permissions/${target}`, by, { type, allow: allow.toString(), deny: '0' })).status;
    // Everyone may ping in #event for an evening.
    expect(await put(f.g, 'role', f.owner, P.MENTION_EVERYONE)).toBe(200);
    // Handed on, it would outlast that.
    for (const [target, type] of [[f.mod, 'member'], [member, 'member'], [f.plainRole, 'role']] as const) {
      expect(await put(target, type, f.mod, P.MENTION_EVERYONE)).toBe(403);
    }
    // Saving @everyone's override with it still in there, and one thing more.
    expect(await put(f.g, 'role', f.mod, P.MENTION_EVERYONE | P.ATTACH_FILES)).toBe(200);
  });

  it('not grant, with Manage Roles in this channel only, what it denies everyone or a role of theirs', async () => {
    async function serverWithHelper(everyone: bigint) {
      const owner = await createUser();
      const g = await createGuild(owner, everyone);
      const helper = await createUser();
      for (const u of [owner, helper]) await addMember(g, u);
      const helpers = await createRole(g, 0n, 2);
      await assignRole(g, helper, helpers);
      const letThemselvesWrite = async (on: bigint) =>
        (await req('PUT', `/channels/${on}/permissions/${helper}`, helper, { type: 'member', allow: P.SEND_MESSAGES.toString(), deny: '0' })).status;
      return { g, helper, helpers, letThemselvesWrite };
    }
    // Everyone may only read, but write in this category, except in this
    // channel, where the helpers may.
    const quiet = await serverWithHelper(P.VIEW_CHANNEL);
    const open = await channel(quiet.g, { type: 'guild_category' });
    await addOverride(open, 'role', quiet.g, P.SEND_MESSAGES, 0n);
    const news = await channel(quiet.g, { parentId: open });
    await addOverride(news, 'role', quiet.g, 0n, P.SEND_MESSAGES);
    await addOverride(news, 'role', quiet.helpers, P.MANAGE_ROLES | P.SEND_MESSAGES, 0n);
    expect(await quiet.letThemselvesWrite(news)).toBe(403);
    // Everyone may write, but not a role in this channel that ranks below the
    // helpers' and that this one holds too.
    const usual = await serverWithHelper(DEFAULT_EVERYONE_PERMISSIONS);
    const readers = await createRole(usual.g, 0n, 1);
    await assignRole(usual.g, usual.helper, readers);
    const forReaders = await channel(usual.g);
    await addOverride(forReaders, 'role', readers, 0n, P.SEND_MESSAGES);
    await addOverride(forReaders, 'role', usual.helpers, P.MANAGE_ROLES, 0n);
    expect(await usual.letThemselvesWrite(forReaders)).toBe(403);
  });

  it('grant what a category lets everyone in with, and let a role past a deny on one they outrank', async () => {
    // Nobody can do anything until a category lets them.
    const owner = await createUser();
    const g = await createGuild(owner, 0n);
    await addMember(g, owner);
    const modRole = await createRole(g, P.MANAGE_ROLES | P.MANAGE_CHANNELS, 5);
    const memberRole = await createRole(g, P.VIEW_CHANNEL | P.SEND_MESSAGES, 1);
    const announcers = await createRole(g, 0n, 2);
    const mod = await createUser();
    await addMember(g, mod);
    for (const r of [modRole, memberRole]) await assignRole(g, mod, r);
    const put = async (on: bigint, target: bigint, allow: bigint, deny: bigint) =>
      (await req('PUT', `/channels/${on}/permissions/${target}`, mod, { type: 'role', allow: allow.toString(), deny: deny.toString() })).status;
    const open = await channel(g, { type: 'guild_category' });
    await addOverride(open, 'role', g, P.VIEW_CHANNEL | P.SEND_MESSAGES | P.ATTACH_FILES, 0n);
    const chat = await channel(g, { parentId: open });
    expect(await put(chat, announcers, P.ATTACH_FILES, 0n)).toBe(200);
    // Read-only for members, and then one role may post.
    const ann = await channel(g);
    expect(await put(ann, memberRole, 0n, P.SEND_MESSAGES)).toBe(200);
    expect(await put(ann, announcers, P.SEND_MESSAGES, 0n)).toBe(200);
    // A deny on their own top role stays binding.
    await addOverride(ann, 'role', modRole, 0n, P.ATTACH_FILES);
    expect(await put(ann, announcers, P.ATTACH_FILES, 0n)).toBe(403);
  });

  it('grant in a channel @everyone sees only through an allow on it', async () => {
    // A server where nobody sees anything by default, and #lobby is opened
    // to everyone by its own override.
    const owner = await createUser();
    const g = await createGuild(owner, P.READ_MESSAGE_HISTORY | P.SEND_MESSAGES);
    await addMember(g, owner);
    const modRole = await createRole(g, P.MANAGE_ROLES, 5);
    const plainRole = await createRole(g, 0n, 1);
    const mod = await createUser();
    await addMember(g, mod);
    await assignRole(g, mod, modRole);
    const lobby = await channel(g);
    await addOverride(lobby, 'role', g, P.VIEW_CHANNEL, P.SEND_MESSAGES);

    // The @everyone override's allow still counts. Its deny doesn't, for a
    // moderator who could edit that override.
    const res = await req('PUT', `/channels/${lobby}/permissions/${plainRole}`, mod, {
      type: 'role',
      allow: (P.VIEW_CHANNEL | P.SEND_MESSAGES).toString(),
    });
    expect(res.status).toBe(200);
  });

  it('move a channel between categories they manage, with the move in the audit log', async () => {
    const f = await fixture();
    const catA = await channel(f.g, { type: 'guild_category', position: 3 });
    const catB = await channel(f.g, { type: 'guild_category', position: 4 });
    const x = await channel(f.g, { parentId: catA });

    const res = await positions(f.g, f.mod, [{ id: x, position: 0, parentId: catB }]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { channels: Array<{ id: string; parentId: string | null }> };
    expect(body.channels).toEqual([expect.objectContaining({ id: x.toString(), parentId: catB.toString() })]);
    expect((await channelRow(x)).parentId).toBe(catB);

    const [entry] = await db
      .select()
      .from(schema.auditLogEntries)
      .where(and(eq(schema.auditLogEntries.guildId, f.g), eq(schema.auditLogEntries.action, 'channel.reorder')))
      .orderBy(desc(schema.auditLogEntries.id))
      .limit(1);
    expect(entry!.changes).toMatchObject({
      changed: 1,
      channelIds: [x.toString()],
      reparented: [{ id: x.toString(), from: catA.toString(), to: catB.toString() }],
    });

    // And back again through the single-channel route.
    expect((await req('PATCH', `/channels/${x}`, f.mod, { parentId: catA.toString() })).status).toBe(200);
    expect((await channelRow(x)).parentId).toBe(catA);
  });

  it('reorder from a phone, which sends the whole visible list, past a category heading they cannot open', async () => {
    const f = await fixture();
    const general2 = await channel(f.g, { position: 2 });
    // Admin category hidden from @everyone; the moderators may read one
    // channel in it, so their list shows the heading over that channel.
    const adminCat = await channel(f.g, { type: 'guild_category', position: 0 });
    await addOverride(adminCat, 'role', f.g, 0n, P.VIEW_CHANNEL);
    const reports = await channel(f.g, { parentId: adminCat });
    await addOverride(reports, 'role', f.modRole, P.VIEW_CHANNEL, 0n);

    // What iOS / Android send after swapping the two top-level channels:
    // every row, each with its parent spelled out.
    const swap = await positions(f.g, f.mod, [
      { id: general2, position: 0, parentId: null },
      { id: f.general, position: 1, parentId: null },
      { id: adminCat, position: 0, parentId: null },
      { id: reports, position: 0, parentId: adminCat },
    ]);
    expect(swap.status).toBe(200);
    expect((await channelRow(general2)).position).toBe(0);
    expect((await channelRow(f.general)).position).toBe(1);

    // But the heading itself, and what it holds, stay out of their hands: a
    // new position for the heading is left out rather than saved...
    const heading = await positions(f.g, f.mod, [{ id: adminCat, position: 5, parentId: null }]);
    expect(heading.status).toBe(200);
    expect(((await heading.json()) as { channels: unknown[] }).channels).toEqual([]);
    expect((await channelRow(adminCat)).position).toBe(0);
    // ...and taking a channel out of it is refused.
    expect((await positions(f.g, f.mod, [{ id: reports, position: 0, parentId: null }])).status).toBe(403);
    expect((await req('PATCH', `/channels/${reports}`, f.mod, { parentId: null })).status).toBe(403);
    expect((await channelRow(reports)).parentId).toBe(adminCat);
  });

  it('reorder from a phone that numbers a heading they cannot open differently from the server', async () => {
    const owner = await createUser();
    const g = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    await addMember(g, owner);
    const modRole = await createRole(g, P.MANAGE_CHANNELS, 5);
    const mod = await createUser();
    await addMember(g, mod);
    await assignRole(g, mod, modRole);
    // Stored as the API numbers new rows: top-level channels and categories
    // share one sequence.
    const generalCat = await channel(g, { type: 'guild_category', position: 0 });
    const general = await channel(g, { parentId: generalCat });
    const welcome = await channel(g, { position: 1 });
    const staffCat = await channel(g, { type: 'guild_category', position: 2 });
    await addOverride(staffCat, 'role', g, 0n, P.VIEW_CHANNEL);
    const modQueue = await channel(g, { parentId: staffCat });
    await addOverride(modQueue, 'role', modRole, P.VIEW_CHANNEL, 0n);

    // Moving #welcome to the top. The phone numbers each group 0..n-1, so
    // the Staff heading (shown only over #mod-queue) goes out as 1.
    const res = await positions(g, mod, [
      { id: welcome, position: 0, parentId: null },
      { id: generalCat, position: 0, parentId: null },
      { id: general, position: 0, parentId: generalCat },
      { id: staffCat, position: 1, parentId: null },
      { id: modQueue, position: 0, parentId: staffCat },
    ]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { channels: Array<{ id: string; position: number }> };
    expect(body.channels).toEqual([expect.objectContaining({ id: welcome.toString(), position: 0 })]);
    expect((await channelRow(welcome)).position).toBe(0);
    expect((await channelRow(staffCat)).position).toBe(2);
  });

  it('save the rest of an order while a channel they cannot manage keeps its place', async () => {
    const f = await fixture();
    // #rules: they can read it, but managing it is taken away.
    const rules = await channel(f.g, { position: 3 });
    await addOverride(rules, 'role', f.modRole, 0n, P.MANAGE_CHANNELS);

    const res = await positions(f.g, f.mod, [
      { id: rules, position: 0, parentId: null },
      { id: f.general, position: 1, parentId: null },
    ]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { channels: Array<{ id: string; position: number }> };
    expect(body.channels).toEqual([expect.objectContaining({ id: f.general.toString(), position: 1 })]);
    expect((await channelRow(rules)).position).toBe(3);
    expect((await channelRow(f.general)).position).toBe(1);
    const [entry] = await db
      .select()
      .from(schema.auditLogEntries)
      .where(and(eq(schema.auditLogEntries.guildId, f.g), eq(schema.auditLogEntries.action, 'channel.reorder')))
      .orderBy(desc(schema.auditLogEntries.id))
      .limit(1);
    expect(entry!.changes).toMatchObject({ changed: 1, channelIds: [f.general.toString()] });

    // Moving it into a category is still refused outright.
    const cat = await channel(f.g, { type: 'guild_category', position: 5 });
    expect((await positions(f.g, f.mod, [{ id: rules, position: 0, parentId: cat }])).status).toBe(403);
    expect((await channelRow(rules)).parentId).toBeNull();
  });
});

// Manage Roles can be allowed on one channel or category alone (both mobile
// override editors offer it). That lets a member edit the member overrides
// there, their own and those of members ranked below them, but not the
// @everyone override, which needs Manage Roles across the server. So what the
// channel denies everyone binds them: they must not hand it out instead.
describe.runIf(dbReady)('a member who manages roles only through a channel override', () => {
  const GRANT_REFUSED = 'You cannot grant permissions you do not have yourself';

  /** The fixture, plus Helpers (position 3, nothing server-wide) with one
      member in it, and a plain member ranked below them. */
  async function helperFixture() {
    const f = await fixture();
    const helpers = await createRole(f.g, 0n, 3);
    const helper = await createUser();
    await addMember(f.g, helper);
    await assignRole(f.g, helper, helpers);
    const member = await createUser();
    await addMember(f.g, member);
    return { ...f, helpers, helper, member };
  }
  async function errorOf(res: Response) {
    const body = (await res.json()) as { error?: { message: string } };
    return { status: res.status, message: body.error?.message };
  }
  const memberOverrides = async (channelId: bigint) =>
    (await overridesOf(channelId)).filter((o) => o.targetType === 'member');

  it('cannot give themselves, or a member below them, what the channel denies everyone', async () => {
    const f = await helperFixture();
    // #rules: read-only for everyone, its overrides open to Helpers.
    const rules = await channel(f.g, { position: 3 });
    await addOverride(rules, 'role', f.g, 0n, P.SEND_MESSAGES);
    await addOverride(rules, 'role', f.helpers, P.MANAGE_ROLES, 0n);
    const thread = await channel(f.g, { type: 'public_thread', parentId: rules });
    const held = await computeMemberChannelPermissions(rules, f.helper);
    expect(hasPermission(held, P.MANAGE_ROLES)).toBe(true);
    expect(hasPermission(held, P.SEND_MESSAGES)).toBe(false);

    // The deny itself is out of their reach...
    const rewrite = await req('PUT', `/channels/${rules}/permissions/${f.g}`, f.helper, { type: 'role' });
    expect(rewrite.status).toBe(403);
    expect((await req('DELETE', `/channels/${rules}/permissions/${f.g}?type=role`, f.helper)).status).toBe(403);

    // ...so they can't hand the bit out past it: to themselves, to a member
    // ranked below them, or in a thread of the channel.
    for (const [where, who] of [
      [rules, f.helper],
      [rules, f.member],
      [thread, f.helper],
    ] as const) {
      const res = await req('PUT', `/channels/${where}/permissions/${who}`, f.helper, {
        type: 'member',
        allow: P.SEND_MESSAGES.toString(),
      });
      expect(await errorOf(res)).toEqual({ status: 403, message: GRANT_REFUSED });
    }
    expect(await overridesOf(rules)).toHaveLength(2);
    expect(await overridesOf(thread)).toHaveLength(0);
    expect(hasPermission(await computeMemberChannelPermissions(rules, f.helper), P.SEND_MESSAGES)).toBe(false);

    // A moderator with Manage Roles across the server, who could lift the
    // deny, still lets a role post.
    const posters = await req('PUT', `/channels/${rules}/permissions/${f.plainRole}`, f.mod, {
      type: 'role',
      allow: P.SEND_MESSAGES.toString(),
    });
    expect(posters.status).toBe(200);
  });

  it('cannot do it through the category either', async () => {
    const f = await helperFixture();
    // Where the Manage Roles allow and the @everyone deny sit, at least one
    // of them on the category.
    const cases = [
      { manage: 'category', deny: 'category' },
      { manage: 'channel', deny: 'category' },
      { manage: 'category', deny: 'channel' },
    ] as const;
    for (const [i, c] of cases.entries()) {
      const label = `Manage Roles on the ${c.manage}, deny on the ${c.deny}`;
      const cat = await channel(f.g, { type: 'guild_category', position: 3 + i });
      const news = await channel(f.g, { parentId: cat });
      await addOverride(c.manage === 'category' ? cat : news, 'role', f.helpers, P.MANAGE_ROLES, 0n);
      await addOverride(c.deny === 'category' ? cat : news, 'role', f.g, 0n, P.SEND_MESSAGES);
      const held = await computeMemberChannelPermissions(news, f.helper);
      expect(hasPermission(held, P.MANAGE_ROLES), label).toBe(true);
      expect(hasPermission(held, P.SEND_MESSAGES), label).toBe(false);

      for (const who of [f.helper, f.member]) {
        const res = await req('PUT', `/channels/${news}/permissions/${who}`, f.helper, {
          type: 'member',
          allow: P.SEND_MESSAGES.toString(),
        });
        expect(await errorOf(res), label).toEqual({ status: 403, message: GRANT_REFUSED });
      }
      expect(await memberOverrides(news), label).toHaveLength(0);

      // The server-wide moderator still can, past the category's deny too.
      const posters = await req('PUT', `/channels/${news}/permissions/${f.plainRole}`, f.mod, {
        type: 'role',
        allow: P.SEND_MESSAGES.toString(),
      });
      expect(posters.status, label).toBe(200);
    }
  });

  it('cannot keep or spread what the override gives their role', async () => {
    const f = await helperFixture();
    // Helpers run #rules through its override: Manage Roles and Manage Messages.
    const rules = await channel(f.g, { position: 3 });
    const given = P.MANAGE_ROLES | P.MANAGE_MESSAGES;
    await addOverride(rules, 'role', f.helpers, given, 0n);
    for (const target of [f.helper, f.member]) {
      const res = await req('PUT', `/channels/${rules}/permissions/${target}`, f.helper, {
        type: 'member',
        allow: given.toString(),
      });
      expect(await errorOf(res)).toEqual({ status: 403, message: GRANT_REFUSED });
    }
    expect(await memberOverrides(rules)).toEqual([]);
  });

  it('can still grant what nothing denies everyone, and take bits away', async () => {
    const f = await helperFixture();
    const rules = await channel(f.g, { position: 3 });
    await addOverride(rules, 'role', f.g, 0n, P.SEND_MESSAGES);
    await addOverride(rules, 'role', f.helpers, P.MANAGE_ROLES, 0n);

    // Embeds and reactions: they hold both, and no one is denied them here.
    const self = await req('PUT', `/channels/${rules}/permissions/${f.helper}`, f.helper, {
      type: 'member',
      allow: P.EMBED_LINKS.toString(),
    });
    expect(self.status).toBe(200);
    // A deny takes nothing they would need to hold.
    const other = await req('PUT', `/channels/${rules}/permissions/${f.member}`, f.helper, {
      type: 'member',
      allow: P.ADD_REACTIONS.toString(),
      deny: (P.ATTACH_FILES | P.MENTION_EVERYONE).toString(),
    });
    expect(other.status).toBe(200);
    const rows = await memberOverrides(rules);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ targetId: f.helper, allow: P.EMBED_LINKS, deny: 0n }),
        expect.objectContaining({
          targetId: f.member,
          allow: P.ADD_REACTIONS,
          deny: P.ATTACH_FILES | P.MENTION_EVERYONE,
        }),
      ]),
    );

    // The same in a channel whose category grants them Manage Roles and
    // denies everyone the right to post.
    const cat = await channel(f.g, { type: 'guild_category', position: 4 });
    await addOverride(cat, 'role', f.g, 0n, P.SEND_MESSAGES);
    await addOverride(cat, 'role', f.helpers, P.MANAGE_ROLES, 0n);
    const news = await channel(f.g, { parentId: cat });
    const viaCategory = await req('PUT', `/channels/${news}/permissions/${f.helper}`, f.helper, {
      type: 'member',
      allow: P.EMBED_LINKS.toString(),
    });
    expect(viaCategory.status).toBe(200);
    expect(await memberOverrides(news)).toEqual([
      expect.objectContaining({ targetId: f.helper, allow: P.EMBED_LINKS, deny: 0n }),
    ]);
  });
});

describe.runIf(dbReady)('re-parenting is a permission change', () => {
  it('needs only MANAGE_CHANNELS between categories without overrides, as it changes no one’s permissions', async () => {
    const f = await fixture();
    const catA = await channel(f.g, { type: 'guild_category', position: 3 });
    const catB = await channel(f.g, { type: 'guild_category', position: 4 });
    const x = await channel(f.g, { parentId: catA });
    const helperRole = await createRole(f.g, P.MANAGE_CHANNELS, 3);
    const helper = await createUser();
    await addMember(f.g, helper);
    await assignRole(f.g, helper, helperRole);

    expect((await positions(f.g, helper, [{ id: x, position: 0, parentId: catB }])).status).toBe(200);
    expect((await channelRow(x)).parentId).toBe(catB);
    expect((await req('PATCH', `/channels/${x}`, helper, { parentId: null })).status).toBe(200);
    expect((await req('PATCH', `/channels/${x}`, helper, { parentId: catA.toString() })).status).toBe(200);
    expect((await channelRow(x)).parentId).toBe(catA);
    // The same where @everyone itself manages channels and roles: no role of
    // theirs is above @everyone, and there is nothing to outrank here.
    await db
      .update(schema.roles)
      .set({ permissions: DEFAULT_EVERYONE_PERMISSIONS | P.MANAGE_CHANNELS | P.MANAGE_ROLES })
      .where(eq(schema.roles.id, f.g));
    const anyone = await createUser();
    await addMember(f.g, anyone);
    expect((await req('PATCH', `/channels/${x}`, anyone, { parentId: catB.toString() })).status).toBe(200);
    // With overrides there they can't move it, as they can't edit those ...
    await addOverride(catA, 'role', f.plainRole, 0n, P.SEND_MESSAGES);
    expect((await req('PATCH', `/channels/${x}`, anyone, { parentId: catA.toString() })).status).toBe(403);
    // ... unless @everyone is an administrator, whom none of it binds.
    await db.update(schema.roles).set({ permissions: P.ADMINISTRATOR }).where(eq(schema.roles.id, f.g));
    expect((await req('PATCH', `/channels/${x}`, anyone, { parentId: catA.toString() })).status).toBe(200);
  });

  it('needs MANAGE_ROLES too once a category has overrides, but only for an actual move', async () => {
    const f = await fixture();
    const helperRole = await createRole(f.g, P.MANAGE_CHANNELS, 3);
    const helper = await createUser();
    await addMember(f.g, helper);
    await assignRole(f.g, helper, helperRole);
    const catA = await channel(f.g, { type: 'guild_category', position: 3 });
    const catB = await channel(f.g, { type: 'guild_category', position: 4 });
    await addOverride(catB, 'role', f.plainRole, P.EMBED_LINKS, 0n);
    await addOverride(catA, 'role', f.plainRole, 0n, P.ADD_REACTIONS);
    const x = await channel(f.g, { parentId: catA });

    expect((await positions(f.g, helper, [{ id: x, position: 0, parentId: catB }])).status).toBe(403);
    expect((await req('PATCH', `/channels/${x}`, helper, { parentId: catB.toString() })).status).toBe(403);
    expect((await req('PATCH', `/channels/${x}`, helper, { parentId: null })).status).toBe(403);
    expect((await channelRow(x)).parentId).toBe(catA);

    // The edit screens resend the current parent; that is not a move.
    expect(
      (await req('PATCH', `/channels/${x}`, helper, { name: 'renamed', parentId: catA.toString() })).status,
    ).toBe(200);
    // Position-only moves need no MANAGE_ROLES.
    expect((await positions(f.g, helper, [{ id: x, position: 3, parentId: catA }])).status).toBe(200);
    const row = await channelRow(x);
    expect(row).toMatchObject({ name: 'renamed', position: 3, parentId: catA });
  });

  it('needs what the @everyone override needs: managing it through overrides alone is not enough', async () => {
    const f = await fixture();
    const helpers = await createRole(f.g, 0n, 3);
    const helper = await createUser();
    await addMember(f.g, helper);
    await assignRole(f.g, helper, helpers);
    const member = await createUser();
    await addMember(f.g, member);
    // Staff: private to everyone; Helpers see it, and manage its channels and
    // who gets into them, through its override only.
    const staff = await channel(f.g, { type: 'guild_category', position: 3 });
    await addOverride(staff, 'role', f.g, 0n, P.VIEW_CHANNEL | P.SEND_MESSAGES);
    await addOverride(
      staff,
      'role',
      helpers,
      P.VIEW_CHANNEL | P.MANAGE_CHANNELS | P.MANAGE_ROLES,
      0n,
    );
    await addOverride(staff, 'role', f.modRole, P.VIEW_CHANNEL, 0n);
    const notes = await channel(f.g, { parentId: staff });
    const memberSees = async () =>
      hasPermission(await computeMemberChannelPermissions(notes, member), P.VIEW_CHANNEL);
    expect(await memberSees()).toBe(false);

    // They can't lift the deny where it is ...
    expect(
      (await req('DELETE', `/channels/${staff}/permissions/${f.g}?type=role`, helper)).status,
    ).toBe(403);
    // ... nor by moving the channel out from under it. (The bulk route needs
    // Manage Channels server-wide first; the next test covers it.)
    expect((await req('PATCH', `/channels/${notes}`, helper, { parentId: null })).status).toBe(403);
    expect((await channelRow(notes)).parentId).toBe(staff);
    expect(await memberSees()).toBe(false);

    // A moderator with Manage Roles server-wide could lift it, so may move it.
    expect((await req('PATCH', `/channels/${notes}`, f.mod, { parentId: null })).status).toBe(200);
    expect(await memberSees()).toBe(true);
  });

  it('nor is Manage Channels server-wide with Manage Roles only through the channel', async () => {
    const f = await fixture();
    const helpers = await createRole(f.g, P.MANAGE_CHANNELS, 3);
    const helper = await createUser();
    await addMember(f.g, helper);
    await assignRole(f.g, helper, helpers);
    const member = await createUser();
    await addMember(f.g, member);
    const staff = await channel(f.g, { type: 'guild_category', position: 3 });
    await addOverride(staff, 'role', f.g, 0n, P.VIEW_CHANNEL);
    await addOverride(staff, 'role', helpers, P.VIEW_CHANNEL, 0n);
    const plans = await channel(f.g, { parentId: staff });
    // The owner let Helpers manage who joins #plans.
    await addOverride(plans, 'role', helpers, P.MANAGE_ROLES, 0n);

    expect(
      (await req('PUT', `/channels/${plans}/permissions/${f.g}`, helper, {
        type: 'role',
        allow: P.VIEW_CHANNEL.toString(),
      })).status,
    ).toBe(403);
    expect((await positions(f.g, helper, [{ id: plans, position: 0, parentId: null }])).status).toBe(
      403,
    );
    expect((await req('PATCH', `/channels/${plans}`, helper, { parentId: null })).status).toBe(403);
    expect((await channelRow(plans)).parentId).toBe(staff);
    expect(
      hasPermission(await computeMemberChannelPermissions(plans, member), P.VIEW_CHANNEL),
    ).toBe(false);
    // Reordering inside the category is still theirs.
    expect((await positions(f.g, helper, [{ id: plans, position: 2, parentId: staff }])).status).toBe(
      200,
    );
    expect((await channelRow(plans)).position).toBe(2);
  });

  it('can’t lift what a category denies the mover’s own role', async () => {
    const f = await fixture();
    // Records: moderators may read, not write or delete.
    const records = await channel(f.g, { type: 'guild_category', position: 3 });
    await addOverride(records, 'role', f.modRole, 0n, P.SEND_MESSAGES | P.MANAGE_MESSAGES);
    const logs = await channel(f.g, { parentId: records });
    await db
      .update(schema.roles)
      .set({ permissions: P.MANAGE_ROLES | P.MANAGE_CHANNELS | P.MANAGE_MESSAGES })
      .where(eq(schema.roles.id, f.modRole));
    // They can't edit that override, nor get out of it by moving the channel.
    expect((await req('DELETE', `/channels/${records}/permissions/${f.modRole}?type=role`, f.mod)).status).toBe(403);
    for (const res of [
      await req('PATCH', `/channels/${logs}`, f.mod, { parentId: null }),
      await positions(f.g, f.mod, [{ id: logs, position: 0, parentId: null }]),
    ]) {
      expect(res.status).toBe(403);
    }
    expect((await channelRow(logs)).parentId).toBe(records);
    // The owner can move it.
    expect((await req('PATCH', `/channels/${logs}`, f.owner, { parentId: null })).status).toBe(200);
  });

  it('can’t bring the mover a moderation permission the joined category gives their role', async () => {
    const f = await fixture();
    const events = await channel(f.g, { type: 'guild_category', position: 3 });
    await addOverride(events, 'role', f.modRole, P.MENTION_EVERYONE, 0n);
    const res = await req('PATCH', `/channels/${f.general}`, f.mod, { parentId: events.toString() });
    expect(res.status).toBe(403);
    expect((await positions(f.g, f.mod, [{ id: f.general, position: 0, parentId: events }])).status).toBe(403);
    expect((await channelRow(f.general)).parentId).toBeNull();
    // Nor one a role below theirs is allowed there: they could move the
    // channel first, and give themselves that role after.
    const hosted = await channel(f.g, { type: 'guild_category', position: 4 });
    await addOverride(hosted, 'role', f.plainRole, P.MANAGE_MESSAGES, 0n);
    expect((await req('PATCH', `/channels/${f.general}`, f.mod, { parentId: hosted.toString() })).status).toBe(403);
    // Nor through @everyone's allow there, which they could then hand on.
    const party = await channel(f.g, { type: 'guild_category', position: 4 });
    await addOverride(party, 'role', f.g, P.MENTION_EVERYONE, 0n);
    expect((await req('PATCH', `/channels/${f.general}`, f.mod, { parentId: party.toString() })).status).toBe(403);
  });

  // The check compared what they hold at the moment, so a deny of their own
  // hid the gain while the channel moved, and was lifted after.
  it('can’t be got past with a deny the mover can lift later, or a role they can take later', async () => {
    const f = await fixture();
    const MODS = P.MANAGE_ROLES | P.MANAGE_CHANNELS;
    const setMods = (permissions: bigint) =>
      db.update(schema.roles).set({ permissions }).where(eq(schema.roles.id, f.modRole));
    const move = async (id: bigint, to: bigint | null) =>
      (await req('PATCH', `/channels/${id}`, f.mod, { parentId: to?.toString() ?? null })).status;
    const put = async (on: bigint, target: bigint, type: 'role' | 'member', allow: bigint, deny: bigint) =>
      (await req('PUT', `/channels/${on}/permissions/${target}`, f.mod, { type, allow: allow.toString(), deny: deny.toString() })).status;

    // Out of a category that denies their role something.
    await setMods(MODS | P.MANAGE_MESSAGES);
    const records = await channel(f.g, { type: 'guild_category', position: 3 });
    await addOverride(records, 'role', f.modRole, 0n, P.MANAGE_MESSAGES);
    const logs = await channel(f.g, { parentId: records });
    expect(await put(logs, f.mod, 'member', 0n, P.MANAGE_MESSAGES)).toBe(200);
    expect(await move(logs, null)).toBe(403);
    expect((await positions(f.g, f.mod, [{ id: logs, position: 0, parentId: null }])).status).toBe(403);
    const mine = await channel(f.g, { type: 'guild_category', position: 9 });
    expect(await put(mine, f.g, 'role', 0n, P.MANAGE_MESSAGES)).toBe(200);
    expect(await move(logs, mine)).toBe(403);
    // Plain participation too, when it is their own role that is denied it.
    const archive = await channel(f.g, { type: 'guild_category', position: 3 });
    await addOverride(archive, 'role', f.modRole, 0n, P.SEND_MESSAGES);
    expect(await move(await channel(f.g, { parentId: archive }), null)).toBe(403);
    const muted = await channel(f.g);
    await addOverride(muted, 'member', f.mod, 0n, P.SEND_MESSAGES);
    expect(await move(muted, mine)).toBe(200); // their own to lift anyway

    // Into one that allows their role, a role below it, or everyone more.
    await setMods(MODS);
    const events = await channel(f.g, { type: 'guild_category', position: 3 });
    await addOverride(events, 'role', f.modRole, P.MENTION_EVERYONE | P.MANAGE_MESSAGES, 0n);
    const hosted = await channel(f.g, { type: 'guild_category', position: 4 });
    await addOverride(hosted, 'role', f.plainRole, P.MANAGE_MESSAGES, 0n);
    const party = await channel(f.g, { type: 'guild_category', position: 5 });
    await addOverride(party, 'role', f.g, P.MENTION_EVERYONE, 0n);
    expect(await put(f.general, f.mod, 'member', 0n, P.MENTION_EVERYONE | P.MANAGE_MESSAGES)).toBe(200);
    for (const to of [events, hosted, party]) expect(await move(f.general, to)).toBe(403);
    expect((await channelRow(f.general)).parentId).toBeNull();

    // With a role below theirs that carries the bit server-wide, they could
    // take that role instead, so the move brings nothing new.
    await db.update(schema.roles).set({ permissions: P.MANAGE_MESSAGES }).where(eq(schema.roles.id, f.plainRole));
    expect(await move(f.general, hosted)).toBe(200);
  });

  // In servers that let people in with a Member role, that role has what
  // @everyone has elsewhere, and moderators hold it too.
  it('nor with a deny on @everyone that the mover parks on the channel first', async () => {
    const f = await fixture();
    const hosted = await channel(f.g, { type: 'guild_category', position: 3 });
    const helpers = await createRole(f.g, 0n, 1);
    await addOverride(hosted, 'role', helpers, P.MANAGE_MESSAGES, 0n);
    const x = await channel(f.g, { position: 4 });
    const move = async () => (await req('PATCH', `/channels/${x}`, f.mod, { parentId: hosted.toString() })).status;
    const before = await move();
    const everyone = `/channels/${x}/permissions/${f.g}`;
    const parked = { type: 'role', allow: '0', deny: P.MANAGE_MESSAGES.toString() };
    await req('PUT', everyone, f.mod, parked);
    expect(await move()).toBe(before);
    await req('DELETE', `${everyone}?type=role`, f.mod);
    // The mover can take the Helpers role: it ranks below theirs.
    await assignRole(f.g, f.mod, helpers);
    expect(before).toBe(403);
    expect(hasPermission(await computeMemberChannelPermissions(x, f.mod), P.MANAGE_MESSAGES)).toBe(false);
  });

  it('is no different where a Member role stands in for @everyone', async () => {
    const f = await fixture();
    const memberRole = await createRole(f.g, DEFAULT_EVERYONE_PERMISSIONS, 1);
    await assignRole(f.g, f.mod, memberRole);
    const lounge = await channel(f.g, { type: 'guild_category', position: 3 });
    const news = await channel(f.g, { type: 'guild_category', position: 4 });
    await addOverride(news, 'role', memberRole, 0n, P.SEND_MESSAGES);
    const readOnly = await channel(f.g, { type: 'guild_category', position: 5 });
    await addOverride(readOnly, 'role', f.g, 0n, P.SEND_MESSAGES);
    const x = await channel(f.g, { parentId: news });
    // Two categories that allow a role below theirs the same thing.
    const [dj1, dj2] = [
      await channel(f.g, { type: 'guild_category', position: 6 }),
      await channel(f.g, { type: 'guild_category', position: 7 }),
    ];
    for (const c of [dj1, dj2]) await addOverride(c, 'role', f.plainRole, P.MOVE_MEMBERS | P.MENTION_EVERYONE, 0n);
    const y = await channel(f.g, { parentId: dj1 });
    for (const [id, to] of [[x, lounge], [x, readOnly], [x, lounge], [x, news], [y, dj2], [y, dj1]] as const) {
      const res = await req('PATCH', `/channels/${id}`, f.mod, { parentId: to.toString() });
      expect([to, res.status]).toEqual([to, 200]);
    }
  });

  it('stays an ordinary moderator’s job, in open servers and in ones that let roles in by category', async () => {
    const CHAT = P.VIEW_CHANNEL | P.SEND_MESSAGES | P.READ_MESSAGE_HISTORY;
    for (const everyone of [DEFAULT_EVERYONE_PERMISSIONS, 0n]) {
      const owner = await createUser();
      const g = await createGuild(owner, everyone);
      await addMember(g, owner);
      const modRole = await createRole(g, P.MANAGE_ROLES | P.MANAGE_CHANNELS, 5);
      const mod = await createUser();
      await addMember(g, mod);
      await assignRole(g, mod, modRole);
      const lounge = await channel(g, { type: 'guild_category', position: 0 });
      const staff = await channel(g, { type: 'guild_category', position: 1 });
      const news = await channel(g, { type: 'guild_category', position: 2 });
      await addOverride(staff, 'role', g, 0n, P.VIEW_CHANNEL);
      // What each category lets moderators do differs a little.
      await addOverride(staff, 'role', modRole, CHAT | P.ATTACH_FILES, 0n);
      await addOverride(news, 'role', g, 0n, P.SEND_MESSAGES);
      await addOverride(news, 'role', modRole, CHAT | P.EMBED_LINKS, 0n);
      if (everyone === 0n) await addOverride(lounge, 'role', modRole, CHAT, 0n);
      const x = await channel(g, { parentId: lounge });
      for (const to of [staff, news, lounge, news, staff, lounge]) {
        expect((await req('PATCH', `/channels/${x}`, mod, { parentId: to.toString() })).status).toBe(200);
        expect((await channelRow(x)).parentId).toBe(to);
      }
      // A phone's drag sends the whole list, every row naming its parent.
      const drag = await positions(g, mod, [
        { id: lounge, position: 0, parentId: null },
        { id: staff, position: 1, parentId: null },
        { id: x, position: 0, parentId: staff },
        { id: news, position: 2, parentId: null },
      ]);
      expect(drag.status).toBe(200);
      expect((await channelRow(x)).parentId).toBe(staff);
    }
  });

  it('never takes a thread out of its channel', async () => {
    const f = await fixture();
    const readOnly = await channel(f.g, { position: 3 });
    await addOverride(readOnly, 'role', f.g, 0n, P.SEND_MESSAGES);
    const thread = await channel(f.g, { type: 'public_thread', parentId: readOnly });
    for (const who of [f.mod, f.owner]) {
      expect((await req('PATCH', `/channels/${thread}`, who, { parentId: null })).status).toBe(400);
      expect((await positions(f.g, who, [{ id: thread, position: 0, parentId: null }])).status).toBe(400);
    }
    expect((await channelRow(thread)).parentId).toBe(readOnly);
  });

  it('a save that only names the current parent can’t undo a move made in the meantime', async () => {
    const f = await fixture();
    const open = await channel(f.g, { type: 'guild_category', position: 3 });
    const x = await channel(f.g, { parentId: open });
    const intoStaff = () =>
      db.update(schema.channels).set({ parentId: f.staffCat }).where(eq(schema.channels.id, x));

    // The owner moves #x into the private category between the check and the
    // write of a moderator's reorder, which named its old parent.
    await reorderChannels({
      guildId: f.g,
      actorId: f.mod,
      updates: [{ channelId: x, position: 7, parentId: open }],
      authorize: async () => {
        await intoStaff();
      },
    });
    expect(await channelRow(x)).toMatchObject({ parentId: f.staffCat, position: 7 });

    // A real move that was checked against the old parent doesn't apply either,
    // nor does anything sent along with it.
    await db.update(schema.channels).set({ parentId: open }).where(eq(schema.channels.id, x));
    const other = await channel(f.g, { type: 'guild_category', position: 4 });
    await expect(
      reorderChannels({
        guildId: f.g,
        actorId: f.mod,
        updates: [
          { channelId: x, position: 1, parentId: other },
          { channelId: f.general, position: 9 },
        ],
        authorize: async () => {
          await intoStaff();
        },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await channelRow(x)).parentId).toBe(f.staffCat);
    expect((await channelRow(f.general)).position).toBe(0);
    await expect(
      updateChannel({ channelId: x, actorId: f.mod, parentId: other, fromParentId: open }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await channelRow(x)).parentId).toBe(f.staffCat);
  });

  it('nor can the channel’s own settings page, which sends the parent it knew', async () => {
    const f = await fixture();
    const open = await channel(f.g, { type: 'guild_category', position: 3 });
    const x = await channel(f.g, { parentId: open });
    // The owner's move is under way when the moderator's save reads the
    // channel, and is stored before that writes.
    let saved!: Promise<Response>;
    await db.transaction(async (tx) => {
      await tx.update(schema.channels).set({ parentId: f.staffCat }).where(eq(schema.channels.id, x));
      saved = Promise.resolve(req('PATCH', `/channels/${x}`, f.mod, { name: 'renamed', parentId: open.toString() }));
      await new Promise((r) => setTimeout(r, 150));
    });
    await saved;
    expect((await channelRow(x)).parentId).toBe(f.staffCat);
  });

  it('into a category being deleted never leaves a live channel under it', async () => {
    const f = await fixture();
    for (let i = 0; i < 12; i++) {
      const doomed = await channel(f.g, { type: 'guild_category', position: 3 });
      const x = await channel(f.g, { position: 3 });
      await Promise.allSettled([
        deleteChannel(doomed, f.owner),
        i % 2 === 0
          ? updateChannel({ channelId: x, actorId: f.owner, parentId: doomed, fromParentId: null })
          : reorderChannels({
              guildId: f.g,
              actorId: f.owner,
              updates: [{ channelId: x, position: 0, parentId: doomed }],
            }),
      ]);
      const row = await channelRow(x);
      // Moved in first and deleted with it, or never moved.
      expect(row.deletedAt === null ? row.parentId : 'deleted with it').toBe(
        row.deletedAt === null ? null : 'deleted with it',
      );
    }
    // One left behind before this can be taken out again.
    const gone = await channel(f.g, { type: 'guild_category', position: 3 });
    const orphan = await channel(f.g, { parentId: gone });
    await db.update(schema.channels).set({ deletedAt: new Date() }).where(eq(schema.channels.id, gone));
    expect((await req('PATCH', `/channels/${orphan}`, f.mod, { parentId: null })).status).toBe(200);
  });

  it('nor does creating a channel in a category as it is deleted', async () => {
    const f = await fixture();
    for (let i = 0; i < 20; i++) {
      const doomed = await channel(f.g, { type: 'guild_category', position: 3 });
      const [, made] = await Promise.allSettled([
        deleteChannel(doomed, f.owner),
        createChannel({ guildId: f.g, actorId: f.owner, type: 'guild_text', name: `late-${i}`, parentId: doomed }),
      ]);
      if (made.status === 'fulfilled') expect((await channelRow(made.value.id)).deletedAt).not.toBeNull();
      else expect(made.reason).toMatchObject({ code: 'NOT_FOUND' });
    }
  });

  // Each takes the server's layout in turn. They used to lock the category
  // headings, which every phone drag renumbers, and then wait for each other:
  // one of the two failed with a 500 a second later.
  it('two layout changes at the same moment both go through', async () => {
    const f = await fixture();
    const a = await channel(f.g, { type: 'guild_category', position: 3 });
    const b = await channel(f.g, { type: 'guild_category', position: 4 });
    const [x, y] = [await channel(f.g, { position: 5 }), await channel(f.g, { position: 6 })];
    const drag = (id: bigint, to: bigint, round: number) =>
      positions(f.g, f.owner, [
        { id: a, position: 10 + round },
        { id: b, position: 40 - round },
        { id, position: round, parentId: to },
      ]);
    for (let round = 0; round < 8; round++) {
      const [into, out] = round % 2 === 0 ? [a, b] : [b, a];
      const same = await Promise.all([drag(x, into, round), drag(y, into, round + 1)]);
      expect(same.map((r) => r.status)).toEqual([200, 200]);
      const crossed = await Promise.all([
        drag(x, out, round + 2),
        req('PATCH', `/channels/${y}`, f.owner, { parentId: out.toString() }),
      ]);
      expect(crossed.map((r) => r.status)).toEqual([200, 200]);
      expect((await channelRow(x)).parentId).toBe(out);
      expect((await channelRow(y)).parentId).toBe(out);
    }
  });

  it('answers only with channels the caller can still see after the move', async () => {
    const owner = await createUser();
    const g = await createGuild(owner, 0n); // nobody sees anything by default
    await addMember(g, owner);
    const role = await createRole(g, P.MANAGE_CHANNELS | P.MANAGE_ROLES, 5);
    const mod = await createUser();
    await addMember(g, mod);
    await assignRole(g, mod, role);
    // The category is what lets everyone see the channels in it.
    const open = await channel(g, { type: 'guild_category' });
    await addOverride(open, 'role', g, P.VIEW_CHANNEL, 0n);
    const inside = await channel(g, { parentId: open });

    const res = await positions(g, mod, [{ id: inside, position: 0, parentId: null }]);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { channels: unknown[] }).channels).toEqual([]);
    expect((await channelRow(inside)).parentId).toBeNull();
  });
});

describe.runIf(dbReady)('GET /channels/:id/pins', () => {
  it('needs READ_MESSAGE_HISTORY like the message list, answering an empty list without it', async () => {
    const owner = await createUser();
    const g = await createGuild(owner, P.VIEW_CHANNEL | P.SEND_MESSAGES | P.READ_MESSAGE_HISTORY);
    await addMember(g, owner);
    const ch = await channel(g);
    const pinned = await createMessage(ch, { authorId: owner, content: 'launch date is friday' });
    await db.update(schema.messages).set({ pinned: true }).where(eq(schema.messages.id, pinned));
    const reader = await createUser();
    await addMember(g, reader);
    const noHistory = await createUser();
    await addMember(g, noHistory);
    await addOverride(ch, 'member', noHistory, 0n, P.READ_MESSAGE_HISTORY);

    const ok = await req('GET', `/channels/${ch}/pins`, reader);
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as { messages: Array<{ id: string }> };
    expect(okBody.messages.map((m) => m.id)).toEqual([pinned.toString()]);

    const denied = await req('GET', `/channels/${ch}/pins`, noHistory);
    expect(denied.status).toBe(200);
    const text = await denied.text();
    expect(JSON.parse(text)).toEqual({ messages: [] });
    expect(text).not.toContain('launch date');
    // The gate it now matches.
    expect((await req('GET', `/channels/${ch}/messages`, noHistory)).status).toBe(403);

    // Who reacted is told to the same people as the message.
    await db.insert(schema.reactions).values({ messageId: pinned, userId: owner, emoji: '👍' });
    const reacted = `/channels/${ch}/messages/${pinned}/reactions/${encodeURIComponent('👍')}`;
    expect((await req('GET', reacted, reader)).status).toBe(200);
    expect((await req('GET', reacted, noHistory)).status).toBe(403);
  });
});

describe.runIf(dbReady)('computeMemberGuildChannelAccess', () => {
  it('agrees with the per-channel resolver and with the channel list', async () => {
    const owner = await createUser();
    const g = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    await addMember(g, owner);
    const role = await createRole(g, P.MANAGE_CHANNELS, 2);
    const member = await createUser();
    await addMember(g, member);
    await assignRole(g, member, role);
    const outsider = await createUser();

    const hiddenCat = await channel(g, { type: 'guild_category' });
    await addOverride(hiddenCat, 'role', g, 0n, P.VIEW_CHANNEL);
    const a = await channel(g, { parentId: hiddenCat });
    const b = await channel(g, { parentId: hiddenCat, position: 1 });
    await addOverride(b, 'role', role, P.VIEW_CHANNEL, 0n);
    const threadInA = await channel(g, { type: 'public_thread', parentId: a });
    const threadInB = await channel(g, { type: 'public_thread', parentId: b });
    const openCat = await channel(g, { type: 'guild_category', position: 1 });
    const c = await channel(g, { parentId: openCat });
    await addOverride(c, 'member', member, 0n, P.VIEW_CHANNEL);
    const d = await channel(g, { parentId: openCat, position: 1 });
    await addOverride(d, 'role', g, 0n, P.SEND_MESSAGES);
    const e = await channel(g);
    await addOverride(e, 'role', role, 0n, P.MANAGE_CHANNELS);
    const all = [hiddenCat, a, b, threadInA, threadInB, openCat, c, d, e];

    const access = await computeMemberGuildChannelAccess(g, member);
    for (const id of all) {
      expect(access.perms.get(id), `channel ${id}`).toBe(await computeMemberChannelPermissions(id, member));
    }
    expect([...access.listed].sort()).toEqual((await listViewableGuildChannelIds(g, member)).sort());
    // The hidden category shows as the heading over #b, but holds nothing.
    expect(access.listed.has(hiddenCat)).toBe(true);
    expect(access.perms.get(hiddenCat)).toBe(0n);
    expect(access.listed.has(a)).toBe(false);
    expect(access.perms.get(threadInB)).toBe(access.perms.get(b));

    const ownerAccess = await computeMemberGuildChannelAccess(g, owner);
    for (const id of all) expect(ownerAccess.perms.get(id)).toBe(ALL_PERMISSIONS);
    expect(ownerAccess.listed.size).toBe(all.length);

    const none = await computeMemberGuildChannelAccess(g, outsider);
    expect(none.perms.size).toBe(0);
    expect(none.listed.size).toBe(0);
  });
});
