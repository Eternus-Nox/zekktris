import { describe, it, expect, afterAll } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { Permissions as P, ALL_PERMISSIONS, DEFAULT_EVERYONE_PERMISSIONS } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { guildChannelsRouter } from '../src/routes/channels';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import {
  computeMemberChannelPermissions, computeMemberGuildPermissions, listViewableGuildChannelIds, listViewableGuildChannelIdsForUsers,
} from '../src/services/permissions';
import { createUser, createGuild, addMember, createRole, assignRole, addOverride, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping channel-list-permissions tests — no database reachable');
}

// The channel list says what the asker may do in each channel, so that the apps show
// an edit button only where editing would be allowed.

const app = new Hono();
app.onError(errorHandler);
app.route('/guilds', guildChannelsRouter);

async function list(guildId: bigint, userId: bigint) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const authorization = `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
  const res = await app.request(`/guilds/${guildId}/channels`, { headers: { authorization } });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { permissions: string; channels: Array<{ id: string; permissions: string }> };
  return { server: BigInt(body.permissions), in: new Map(body.channels.map((c) => [BigInt(c.id), BigInt(c.permissions)])) };
}

async function channel(guildId: bigint, type: 'guild_text' | 'guild_category' | 'public_thread', parentId: bigint | null = null) {
  const id = nextSnowflake();
  await db.insert(schema.channels).values({ id, guildId, type, parentId, name: `ch-${id}` });
  return id;
}

/** Two categories, one of them private, with a channel each, and one with a thread outside of both. */
async function server() {
  const owner = await createUser();
  const g = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
  await addMember(g, owner);
  const member = await createUser();
  await addMember(g, member);
  const open = await channel(g, 'guild_category');
  const general = await channel(g, 'guild_text', open);
  const hidden = await channel(g, 'guild_category');
  await addOverride(hidden, 'role', g, 0n, P.VIEW_CHANNEL);
  const plans = await channel(g, 'guild_text', hidden);
  const loose = await channel(g, 'guild_text');
  const thread = await channel(g, 'public_thread', loose);
  return { owner, g, member, open, general, hidden, plans, loose, thread };
}

afterAll(async () => {
  if (!dbReady) return;
  await cleanupAll();
  await closeDb();
});

describe.runIf(dbReady)('the channel list of a server', () => {
  it('lets its owner and an administrator do everything everywhere', async () => {
    const s = await server();
    await assignRole(s.g, s.member, await createRole(s.g, P.ADMINISTRATOR, 1));
    for (const who of [s.owner, s.member]) {
      const seen = await list(s.g, who);
      expect(seen.server).toBe(ALL_PERMISSIONS);
      expect([...seen.in.values()]).toEqual(Array(6).fill(ALL_PERMISSIONS));
    }
  });

  it('gives an ordinary member nothing to manage', async () => {
    const s = await server();
    const seen = await list(s.g, s.member);
    const manage = P.MANAGE_CHANNELS | P.MANAGE_ROLES | P.MANAGE_WEBHOOKS | P.MANAGE_MESSAGES;
    expect(seen.server).toBe(DEFAULT_EVERYONE_PERMISSIONS);
    expect([...seen.in.keys()].sort()).toEqual([s.open, s.general, s.loose, s.thread].sort());
    for (const may of seen.in.values()) expect(may & manage).toBe(0n);
  });

  it('counts what is set on one channel, or on the category around it', async () => {
    const s = await server();
    const role = await createRole(s.g, P.MANAGE_CHANNELS, 1);
    await assignRole(s.g, s.member, role);
    await addOverride(s.general, 'role', role, 0n, P.MANAGE_CHANNELS);
    await addOverride(s.loose, 'member', s.member, P.MANAGE_WEBHOOKS, 0n);
    await addOverride(s.hidden, 'member', s.member, P.VIEW_CHANNEL | P.MANAGE_ROLES, 0n);
    const seen = await list(s.g, s.member);
    const has = (id: bigint, bit: bigint) => (seen.in.get(id)! & bit) !== 0n;
    expect(seen.server & P.MANAGE_CHANNELS).not.toBe(0n);
    expect([s.open, s.general, s.hidden, s.plans, s.loose].map((id) => has(id, P.MANAGE_CHANNELS))).toEqual([true, false, true, true, true]);
    expect([s.hidden, s.plans, s.loose].map((id) => has(id, P.MANAGE_ROLES))).toEqual([true, true, false]);
    expect([s.general, s.loose, s.thread].map((id) => has(id, P.MANAGE_WEBHOOKS))).toEqual([false, true, true]);
  });

  it('gives no rights in a category that shows only because of a channel in it', async () => {
    const s = await server();
    await assignRole(s.g, s.member, await createRole(s.g, P.MANAGE_CHANNELS, 1));
    await addOverride(s.plans, 'member', s.member, P.VIEW_CHANNEL, 0n);
    const seen = await list(s.g, s.member);
    expect(seen.in.get(s.hidden)).toBe(0n);
    expect(seen.in.get(s.plans)! & P.MANAGE_CHANNELS).not.toBe(0n);
  });

  it('spells out every right of an administrator of one channel or category', async () => {
    const s = await server();
    await addOverride(s.loose, 'member', s.member, P.ADMINISTRATOR, 0n);
    await addOverride(s.open, 'member', s.member, P.ADMINISTRATOR, 0n);
    const seen = await list(s.g, s.member);
    expect(seen.server).toBe(DEFAULT_EVERYONE_PERMISSIONS);
    for (const id of [s.loose, s.thread, s.open, s.general]) expect(seen.in.get(id)).toBe(ALL_PERMISSIONS);
  });

  // Nobody can make such a thread. An old row may be one, and whether it showed went by the
  // order in which the database handed the rows out.
  it('leaves out a thread in a thread, whoever asks', async () => {
    const s = await server();
    const inner = await channel(s.g, 'public_thread', s.thread);
    // Behind the other in the index that is read.
    await db.update(schema.channels).set({ position: 9 }).where(eq(schema.channels.id, inner));
    expect((await list(s.g, s.member)).in.has(inner)).toBe(false);
    const seenBy = await listViewableGuildChannelIdsForUsers(s.g, [s.member]);
    expect([s.thread, inner].map((id) => seenBy.get(s.member)!.has(id))).toEqual([true, false]);
    expect((await listViewableGuildChannelIds(s.g, s.member)).includes(inner)).toBe(false);
  });

  it('says of every channel what the check of a change goes by', async () => {
    const s = await server();
    const role = await createRole(s.g, P.MANAGE_ROLES, 1);
    await assignRole(s.g, s.member, role);
    await addOverride(s.open, 'role', role, P.MANAGE_CHANNELS, P.SEND_MESSAGES);
    await addOverride(s.general, 'role', s.g, P.SEND_MESSAGES, P.ADD_REACTIONS);
    await addOverride(s.plans, 'member', s.member, P.VIEW_CHANNEL, P.MANAGE_ROLES);
    for (const who of [s.owner, s.member]) {
      const seen = await list(s.g, who);
      expect(seen.server).toBe(await computeMemberGuildPermissions(s.g, who));
      expect(seen.in.size).toBe(6);
      for (const [id, may] of seen.in) expect(may).toBe(await computeMemberChannelPermissions(id, who));
    }
  });

  it('leaves deleted channels out', async () => {
    const s = await server();
    await db.update(schema.channels).set({ deletedAt: new Date() }).where(eq(schema.channels.id, s.general));
    expect((await list(s.g, s.owner)).in.has(s.general)).toBe(false);
  });
});
