import { describe, it, expect, afterAll, afterEach } from 'vitest';
import type { WebSocket } from 'ws';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import {
  Permissions as P,
  DEFAULT_EVERYONE_PERMISSIONS,
  hasPermission,
} from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { channelsRouter } from '../src/routes/channels';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { Connection } from '../src/gateway/connection';
import { registry } from '../src/gateway/registry';
import {
  computeMemberChannelPermissions,
  listViewableGuildChannelIds,
} from '../src/services/permissions';
import {
  createUser,
  createGuild,
  addMember,
  createRole,
  assignRole,
  addOverride,
  cleanupAll,
} from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping channel-overrides-sync tests — no database reachable');
}

// DELETE /channels/:id/permissions removes every override on a channel at
// once (web's "Sync to category"). The web client used to remove them one
// DELETE at a time, in whatever order the list came back: removing a
// moderator's own VIEW allow before the @everyone VIEW deny cut them off
// halfway, and left the channel hidden from them and their staff role.

const app = new Hono();
app.onError(errorHandler);
app.route('/channels', channelsRouter);

const tokens = new Map<bigint, string>();
async function tokenFor(userId: bigint): Promise<string> {
  const cached = tokens.get(userId);
  if (cached) return cached;
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const token = `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
  tokens.set(userId, token);
  return token;
}
async function req(method: string, path: string, userId: bigint) {
  return app.request(path, { method, headers: { authorization: await tokenFor(userId) } });
}
const syncAll = (channelId: bigint, userId: bigint) =>
  req('DELETE', `/channels/${channelId}/permissions`, userId);

async function channel(
  guildId: bigint,
  opts: { type?: 'guild_text' | 'guild_category'; parentId?: bigint | null } = {},
): Promise<bigint> {
  const id = nextSnowflake();
  await db.insert(schema.channels).values({
    id,
    guildId,
    type: opts.type ?? 'guild_text',
    parentId: opts.parentId ?? null,
    position: 0,
    name: `ch-${id}`,
  });
  return id;
}
async function overridesOf(channelId: bigint) {
  return db
    .select()
    .from(schema.permissionOverrides)
    .where(eq(schema.permissionOverrides.channelId, channelId));
}
async function removalsLogged(guildId: bigint, channelId: bigint) {
  return db
    .select()
    .from(schema.auditLogEntries)
    .where(
      and(
        eq(schema.auditLogEntries.guildId, guildId),
        eq(schema.auditLogEntries.action, 'channel.override_delete'),
        eq(schema.auditLogEntries.targetId, channelId),
      ),
    )
    .orderBy(schema.auditLogEntries.id);
}

/**
 * The finding's server: a Moderator (MANAGE_ROLES, top role) who also holds
 * the lower umbrella role Staff, a plain member, and #ops in a public
 * category, kept for staff by two overrides: Staff allow VIEW_CHANNEL and
 * @everyone deny VIEW_CHANNEL.
 */
async function fixture() {
  const owner = await createUser();
  const g = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
  await addMember(g, owner);
  const staffRole = await createRole(g, 0n, 2);
  const modRole = await createRole(g, P.MANAGE_ROLES, 5);
  const mod = await createUser();
  await addMember(g, mod);
  await assignRole(g, mod, modRole);
  await assignRole(g, mod, staffRole);
  const member = await createUser();
  await addMember(g, member);
  const cat = await channel(g, { type: 'guild_category' });
  const ops = await channel(g, { parentId: cat });
  // Staff's row first, as a moderator who isn't an admin has to build it
  // (denying @everyone first would shut them out).
  await addOverride(ops, 'role', staffRole, P.VIEW_CHANNEL, 0n);
  await addOverride(ops, 'role', g, 0n, P.VIEW_CHANNEL);
  return { owner, g, staffRole, modRole, mod, member, cat, ops };
}

const liveConns: Connection[] = [];
/** A registered gateway connection whose sent frames the test can read. */
function connect(userId: bigint, guildId: bigint, viewable: bigint[]) {
  const sent: Array<{ t?: string; d?: { id?: string } }> = [];
  const ws = {
    readyState: 1,
    OPEN: 1,
    send: (s: string) => sent.push(JSON.parse(s)),
  } as unknown as WebSocket;
  const conn = new Connection(ws);
  conn.markAuthenticated(
    userId,
    [guildId],
    [],
    viewable.map((channelId) => ({ channelId, guildId })),
  );
  registry.add(conn);
  registry.index(conn);
  liveConns.push(conn);
  return sent;
}

afterEach(() => {
  for (const c of liveConns) registry.remove(c);
  liveConns.length = 0;
});
afterAll(async () => {
  if (!dbReady) return;
  await cleanupAll();
  await closeDb();
});

describe.runIf(dbReady)('DELETE /channels/:id/permissions', () => {
  it('removes every override at once, so the moderator is never cut off halfway', async () => {
    const f = await fixture();
    const seen = await listViewableGuildChannelIds(f.g, f.member);
    expect(seen).not.toContain(f.ops);
    const memberFrames = connect(f.member, f.g, seen);

    const res = await syncAll(f.ops, f.mod);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, removed: 2 });
    expect(await overridesOf(f.ops)).toEqual([]);

    // One audit entry per override, as the single DELETE writes.
    const logged = await removalsLogged(f.g, f.ops);
    expect(
      logged.map((e) => ({ actorId: e.actorId, targetType: e.targetType, changes: e.changes })),
    ).toEqual([
      {
        actorId: f.mod,
        targetType: 'channel',
        changes: { target: { type: 'role', id: f.g.toString() } },
      },
      {
        actorId: f.mod,
        targetType: 'channel',
        changes: { target: { type: 'role', id: f.staffRole.toString() } },
      },
    ]);

    // The channel now follows its public category: everyone sees it,
    // and connected members are told.
    for (const who of [f.mod, f.member]) {
      expect(hasPermission(await computeMemberChannelPermissions(f.ops, who), P.VIEW_CHANNEL)).toBe(
        true,
      );
    }
    expect(memberFrames.filter((fr) => fr.t === 'CHANNEL_CREATE').map((fr) => fr.d?.id)).toContain(
      f.ops.toString(),
    );
  });

  it('changes nothing when the caller may not remove one of them, answering as that DELETE would', async () => {
    const f = await fixture();
    const adminRole = await createRole(f.g, P.MANAGE_MESSAGES, 9);
    const admin = await createUser();
    await addMember(f.g, admin);
    await assignRole(f.g, admin, adminRole);

    const blockers: Array<[string, 'role' | 'member', bigint]> = [
      ['a role above theirs', 'role', adminRole],
      ['a member who outranks them', 'member', admin],
      ['the owner', 'member', f.owner],
    ];
    for (const [label, type, target] of blockers) {
      await addOverride(f.ops, type, target, 0n, P.ADD_REACTIONS);
      const single = await req(
        'DELETE',
        `/channels/${f.ops}/permissions/${target}?type=${type}`,
        f.mod,
      );
      const all = await syncAll(f.ops, f.mod);
      expect(all.status, label).toBe(403);
      expect(await all.json(), label).toEqual(await single.json());
      expect(await overridesOf(f.ops), label).toHaveLength(3);
      await db
        .delete(schema.permissionOverrides)
        .where(
          and(
            eq(schema.permissionOverrides.channelId, f.ops),
            eq(schema.permissionOverrides.targetType, type),
            eq(schema.permissionOverrides.targetId, target),
          ),
        );
    }
    expect(await removalsLogged(f.g, f.ops)).toEqual([]);
    expect(hasPermission(await computeMemberChannelPermissions(f.ops, f.mod), P.VIEW_CHANNEL)).toBe(
      true,
    );
  });

  it('needs MANAGE_ROLES in the channel, which a moderator kept out of it lacks', async () => {
    const f = await fixture();
    // A moderator whose only way in would be the Staff role.
    const outsider = await createUser();
    await addMember(f.g, outsider);
    await assignRole(f.g, outsider, f.modRole);
    expect((await syncAll(f.ops, outsider)).status).toBe(403);
    // A member who can see the channel but manages nothing.
    const open = await channel(f.g, { parentId: f.cat });
    await addOverride(open, 'role', f.g, 0n, P.ADD_REACTIONS);
    const res = await syncAll(open, f.member);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'MISSING_PERMISSIONS',
    );

    expect(await overridesOf(f.ops)).toHaveLength(2);
    expect(await overridesOf(open)).toHaveLength(1);
  });

  it("removes the caller's own member override and those of members below them", async () => {
    const f = await fixture();
    const general = await channel(f.g, { parentId: f.cat });
    await addOverride(general, 'member', f.mod, 0n, P.ADD_REACTIONS);
    await addOverride(general, 'member', f.member, 0n, P.SEND_MESSAGES);

    const res = await syncAll(general, f.mod);
    expect(await res.json()).toEqual({ ok: true, removed: 2 });
    expect(await overridesOf(general)).toEqual([]);
    // Nothing to remove is not an error.
    expect(await (await syncAll(general, f.mod)).json()).toEqual({ ok: true, removed: 0 });
  });

  // Account purge, the inactivity sweep and bot deletion end a membership
  // but leave its member overrides behind; they apply to nobody, and only
  // the owner could remove them before, so the all-or-nothing sync refused.
  it("clears an override left by someone who is no longer in the server", async () => {
    const f = await fixture();
    const general = await channel(f.g, { parentId: f.cat });
    const gone = await createUser(); // never a member here: its override is orphaned
    await addOverride(general, 'member', gone, 0n, P.SEND_MESSAGES);
    await addOverride(general, 'role', f.g, 0n, P.ADD_REACTIONS);

    const one = await req('DELETE', `/channels/${general}/permissions/${gone}?type=member`, f.mod);
    expect(one.status).toBe(200);
    await addOverride(general, 'member', gone, 0n, P.SEND_MESSAGES);

    const res = await syncAll(general, f.mod);
    expect(await res.json()).toEqual({ ok: true, removed: 2 });
    expect(await overridesOf(general)).toEqual([]);
  });

  it('is not reached by a single-override DELETE that lost its target id', async () => {
    const f = await fixture();
    const res = await req('DELETE', `/channels/${f.ops}/permissions/?type=role`, f.mod);
    expect(res.status).toBe(404);
    expect(await overridesOf(f.ops)).toHaveLength(2);
  });
});

describe.runIf(dbReady)('GET /channels/:id/permissions', () => {
  it('lists roles first, @everyone leading, then members, each by id', async () => {
    const f = await fixture();
    const later = await createRole(f.g, 0n, 1);
    // Written out of order on purpose.
    const general = await channel(f.g, { parentId: f.cat });
    await addOverride(general, 'member', f.member, 0n, P.SEND_MESSAGES);
    await addOverride(general, 'role', later, 0n, P.ADD_REACTIONS);
    await addOverride(general, 'member', f.mod, 0n, P.ADD_REACTIONS);
    await addOverride(general, 'role', f.staffRole, P.MANAGE_MESSAGES, 0n);
    await addOverride(general, 'role', f.g, 0n, P.EMBED_LINKS);

    const res = await req('GET', `/channels/${general}/permissions`, f.mod);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      overrides: Array<{ targetType: string; targetId: string }>;
    };
    expect(body.overrides.map((o) => `${o.targetType}:${o.targetId}`)).toEqual([
      `role:${f.g}`,
      `role:${f.staffRole}`,
      `role:${later}`,
      `member:${f.mod}`,
      `member:${f.member}`,
    ]);
  });

  it('what someone who is gone left behind can be cleared, one by one or all at once', async () => {
    const f = await fixture();
    const [someone, role] = [await createUser(), await createRole(f.g, P.VIEW_CHANNEL, 9)];
    const other = await channel(f.g);
    for (const ch of [f.ops, other]) {
      await addOverride(ch, 'member', someone, P.VIEW_CHANNEL, 0n);
      await addOverride(ch, 'role', role, P.VIEW_CHANNEL, 0n);
    }
    // While the role is there it stands above the moderator.
    expect((await req('DELETE', `/channels/${other}/permissions/${role}?type=role`, f.mod)).status).toBe(403);
    await db.delete(schema.roles).where(eq(schema.roles.id, role));
    for (const [type, id] of [['member', someone], ['role', role]] as const) {
      expect((await req('DELETE', `/channels/${other}/permissions/${id}?type=${type}`, f.mod)).status).toBe(200);
    }
    expect(await overridesOf(other)).toEqual([]);
    expect((await syncAll(f.ops, f.mod)).status).toBe(200);
    expect(await overridesOf(f.ops)).toEqual([]);
  });

});
