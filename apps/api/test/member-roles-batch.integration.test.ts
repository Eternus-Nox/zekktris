import { describe, it, expect, afterAll } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { Permissions as P } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { guildsRouter } from '../src/routes/guilds';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { getMemberRoleIds, setMemberRoles } from '../src/services/members';
import { MAX_GUILD_ROLES } from '../src/services/roles';
import { createUser, createGuild, addMember, createRole, assignRole, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

// The member-roles PATCH and the role reorder take client-sized lists of role
// ids. They are capped at the most roles a guild can hold, checked from one
// query whatever their length, and applied all-or-nothing.

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping member-roles batch tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/guilds', guildsRouter);

async function tokenFor(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return signAccessToken({ userId, sessionId: session.id });
}
function patch(path: string, token: string, body: unknown) {
  return app.request(path, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const fakeIds = (n: number) => Array.from({ length: n }, () => nextSnowflake().toString());

async function auditActions(g: bigint, target: bigint): Promise<string[]> {
  const rows = await db
    .select({ action: schema.auditLogEntries.action })
    .from(schema.auditLogEntries)
    .where(and(eq(schema.auditLogEntries.guildId, g), eq(schema.auditLogEntries.targetId, target)));
  return rows.map((r) => r.action).sort();
}

async function rolePosition(id: bigint): Promise<number | undefined> {
  const [r] = await db
    .select({ position: schema.roles.position })
    .from(schema.roles)
    .where(eq(schema.roles.id, id))
    .limit(1);
  return r?.position;
}

describe.runIf(dbReady)('member roles and role reorder take bounded lists (route)', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('refuses an over-long role list before doing any work', async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner);
    await addMember(g, owner);
    await addMember(g, member);
    const token = await tokenFor(owner);

    const res = await patch(`/guilds/${g}/members/${member}`, token, {
      roleIds: fakeIds(MAX_GUILD_ROLES + 1),
    });
    expect(res.status).toBe(400);

    const reorder = await patch(`/guilds/${g}/roles`, token, {
      positions: fakeIds(MAX_GUILD_ROLES + 1).map((id) => ({ id, position: 1 })),
    });
    expect(reorder.status).toBe(400);
  });

  it('applies a role set in one go, with an audit row per change', async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner);
    await addMember(g, owner);
    await addMember(g, member);
    const a = await createRole(g, 0n, 1);
    const b = await createRole(g, 0n, 2);
    const c = await createRole(g, 0n, 3);
    await assignRole(g, member, a);
    const token = await tokenFor(owner);

    // Repeats and @everyone are ignored.
    const res = await patch(`/guilds/${g}/members/${member}`, token, {
      roleIds: [b, b, c, g].map(String),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { member: { roleIds: string[] } };
    expect([...body.member.roleIds].sort()).toEqual([b, c].map(String).sort());
    expect((await getMemberRoleIds(g, member)).sort()).toEqual([b, c].sort());
    expect(await auditActions(g, member)).toEqual([
      'member.role_add',
      'member.role_add',
      'member.role_remove',
    ]);
  });

  it('refuses an unknown or foreign role id and changes nothing', async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner);
    await addMember(g, owner);
    await addMember(g, member);
    const a = await createRole(g, 0n, 1);
    const other = await createGuild(owner);
    const foreign = await createRole(other, 0n, 1);
    const token = await tokenFor(owner);

    for (const bad of [nextSnowflake(), foreign]) {
      const res = await patch(`/guilds/${g}/members/${member}`, token, {
        roleIds: [a, bad].map(String),
      });
      expect(res.status).toBe(404);
    }
    expect(await getMemberRoleIds(g, member)).toEqual([]);
  });

  it('keeps the hierarchy: a manager cannot hand out a role at or above their own', async () => {
    const owner = await createUser();
    const manager = await createUser();
    const member = await createUser();
    const g = await createGuild(owner);
    for (const u of [owner, manager, member]) await addMember(g, u);
    const managerRole = await createRole(g, P.MANAGE_ROLES, 5);
    await assignRole(g, manager, managerRole);
    const low = await createRole(g, 0n, 2);
    const high = await createRole(g, 0n, 7);
    const token = await tokenFor(manager);

    const res = await patch(`/guilds/${g}/members/${member}`, token, {
      roleIds: [low, high].map(String),
    });
    expect(res.status).toBe(403);
    // Nothing applied, not even the role they could hand out.
    expect(await getMemberRoleIds(g, member)).toEqual([]);

    const ok = await patch(`/guilds/${g}/members/${member}`, token, { roleIds: [String(low)] });
    expect(ok.status).toBe(200);
    expect(await getMemberRoleIds(g, member)).toEqual([low]);

    // An admin below the role is held by the hierarchy too; only the owner isn't.
    const admin = await createUser();
    await addMember(g, admin);
    const adminRole = await createRole(g, P.ADMINISTRATOR, 6);
    await assignRole(g, admin, adminRole);
    const asAdmin = await patch(`/guilds/${g}/members/${member}`, await tokenFor(admin), {
      roleIds: [low, high].map(String),
    });
    expect(asAdmin.status).toBe(403);
  });

  it('reorders from one check per request, with the same hierarchy rules', async () => {
    const owner = await createUser();
    const manager = await createUser();
    const g = await createGuild(owner);
    await addMember(g, owner);
    await addMember(g, manager);
    const managerRole = await createRole(g, P.MANAGE_ROLES, 5);
    await assignRole(g, manager, managerRole);
    const low = await createRole(g, 0n, 2);
    const mid = await createRole(g, 0n, 3);
    const high = await createRole(g, 0n, 8);
    const token = await tokenFor(manager);

    // Moving roles below their own top is fine; a repeat counts once.
    const ok = await patch(`/guilds/${g}/roles`, token, {
      positions: [
        { id: String(low), position: 3 },
        { id: String(mid), position: 2 },
        { id: String(low), position: 4 },
      ],
    });
    expect(ok.status).toBe(200);
    expect(await rolePosition(low)).toBe(3);
    expect(await rolePosition(mid)).toBe(2);

    // A role above them, a target at or above them, an unknown id: refused.
    const above = await patch(`/guilds/${g}/roles`, token, {
      positions: [{ id: String(high), position: 1 }],
    });
    expect(above.status).toBe(403);
    const raise = await patch(`/guilds/${g}/roles`, token, {
      positions: [{ id: String(low), position: 6 }],
    });
    expect(raise.status).toBe(403);
    const unknown = await patch(`/guilds/${g}/roles`, token, {
      positions: [{ id: nextSnowflake().toString(), position: 1 }],
    });
    expect(unknown.status).toBe(404);
    expect(await rolePosition(high)).toBe(8);
    expect(await rolePosition(low)).toBe(3);

    // The owner has no ceiling.
    const asOwner = await patch(`/guilds/${g}/roles`, await tokenFor(owner), {
      positions: [{ id: String(high), position: 9 }],
    });
    expect(asOwner.status).toBe(200);
    expect(await rolePosition(high)).toBe(9);
  });

  it('setMemberRoles is idempotent and all-or-nothing', async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner);
    await addMember(g, member);
    const a = await createRole(g, 0n, 1);
    const b = await createRole(g, 0n, 2);

    const first = await setMemberRoles({ guildId: g, userId: member, actorId: owner, add: [a, b], remove: [] });
    expect(first.added.sort()).toEqual([a, b].sort());
    const again = await setMemberRoles({ guildId: g, userId: member, actorId: owner, add: [a], remove: [g] });
    expect(again).toEqual({ added: [], removed: [] });

    const other = await createGuild(owner);
    const foreign = await createRole(other, 0n, 1);
    await expect(
      setMemberRoles({ guildId: g, userId: member, actorId: owner, add: [foreign], remove: [a] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await getMemberRoleIds(g, member)).sort()).toEqual([a, b].sort());

    const stranger = await createUser();
    await expect(
      setMemberRoles({ guildId: g, userId: stranger, actorId: owner, add: [a], remove: [] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
