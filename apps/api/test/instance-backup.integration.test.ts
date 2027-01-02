import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, isNull } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { nextSnowflake } from '../src/snowflake';
import { adminRouter } from '../src/routes/admin';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { png } from './helpers/pictures';
import { createUser, createGuild, createRole, createChannel, cleanupAll } from './seed';
import { exportGuild } from '../src/services/guildBackup';
import { exportInstance, importInstance } from '../src/services/instanceBackup';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping instance-backup tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/admin', adminRouter);

async function tokenFor(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return signAccessToken({ userId, sessionId: session.id });
}
async function makeAdmin(userId: bigint): Promise<void> {
  await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, userId));
}

async function channelCount(guildId: bigint): Promise<number> {
  const rows = await db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(and(eq(schema.channels.guildId, guildId), isNull(schema.channels.deletedAt)));
  return rows.length;
}

describe.runIf(dbReady)('instance backup / restore', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('exportInstance bundles guilds; round-trips back to new guilds with matching structure', async () => {
    const owner = await createUser();
    const g = await createGuild(owner, 0n);
    await createRole(g, 0n, 1);
    await createChannel(g, { type: 'guild_category' });
    await createChannel(g);
    const srcChannels = await channelCount(g);

    // Export config-only (fast, no image IO).
    const backup = await exportInstance({ includeImages: false });
    expect(backup.format).toBe('zekktris.instance-backup');
    expect(backup.truncated).toBe(false);
    expect(backup.guildCount).toBe(backup.guilds.length);
    const mine = backup.guilds.find((x) => x.sourceGuildId === g.toString());
    expect(mine).toBeDefined();
    expect(mine!.images).toEqual({ icon: null, banner: null }); // includeImages:false
    expect(mine!.channels.length).toBe(srcChannels);

    // Restore the WHOLE bundle as a new admin → each guild rebuilt as new.
    const restorer = await createUser();
    const { created } = await importInstance(restorer, backup);
    expect(created.length).toBe(backup.guilds.length);
    const restoredMine = created.find((r) => r.sourceGuildId === g.toString());
    expect(restoredMine?.ok).toBe(true);
    expect(restoredMine?.guildId).toBeTruthy();

    // The new guild exists, owned by the restorer, with the same channel count.
    const newGuildId = BigInt(restoredMine!.guildId!);
    const [newGuild] = await db
      .select({ ownerId: schema.guilds.ownerId })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, newGuildId))
      .limit(1);
    expect(newGuild?.ownerId).toBe(restorer);
    expect(await channelCount(newGuildId)).toBe(srcChannels);

    // Clean up EVERY guild the import created, not just ours: under
    // parallel test runs the export snapshot bundles other suites'
    // concurrent guilds too, and the imported copies (owned by
    // `restorer`, untracked by seed) would break afterAll's user
    // cleanup with an FK violation if left behind.
    for (const r of created) {
      if (r.ok && r.guildId) {
        await db.delete(schema.guilds).where(eq(schema.guilds.id, BigInt(r.guildId)));
      }
    }
  });

  it('importInstance is per-guild best-effort: a bad entry fails without aborting the rest', async () => {
    const owner = await createUser();
    const g = await createGuild(owner, 0n);
    await createChannel(g);
    const backup = await exportInstance({ includeImages: false });
    // Inject a malformed guild entry alongside the real one.
    const tampered = {
      ...backup,
      guilds: [{ format: 'wrong', version: 1, sourceGuildId: 'x', guild: { name: 'Bad' } }, ...backup.guilds],
    };
    const restorer = await createUser();
    const { created } = await importInstance(restorer, tampered as never);
    expect(created[0]!.ok).toBe(false); // the malformed one
    expect(created.some((r) => r.ok)).toBe(true); // a real one still restored
    // Clean up restored guilds.
    for (const r of created) {
      if (r.ok && r.guildId) await db.delete(schema.guilds).where(eq(schema.guilds.id, BigInt(r.guildId)));
    }
  });

  /** What comes of a backup with these servers in it. Their names as they are
   *  now, and nothing is left behind. */
  async function restored(owner: bigint, guilds: unknown[]) {
    const { created } = await importInstance(owner, { format: 'zekktris.instance-backup', version: 1, guilds });
    const ids = created.flatMap((one) => (one.guildId ? [BigInt(one.guildId)] : []));
    const names = [];
    for (const id of ids) {
      names.push((await db.delete(schema.guilds).where(eq(schema.guilds.id, id)).returning({ name: schema.guilds.name }))[0]!.name);
    }
    return { created, names };
  }

  it('takes no server that could not be brought in by itself, and says so in words', async () => {
    const owner = await createUser();
    const g = await createGuild(owner, 0n);
    await createChannel(g);
    const good = await exportGuild(g, { includeImages: false });
    const link = { ...good.channels[0]!, key: 'link', type: 'guild_link', linkUrl: 'ftp://example.test' };
    const wrong: unknown[] = [
      null, 5, 'text', [], {},
      { ...good, version: 2 },
      { ...good, sourceGuildId: 5, guild: null },
      { ...good, guild: { ...good.guild, name: { no: 'text' } } },
      { ...good, roles: undefined },
      { ...good, channels: [...good.channels, link] },
    ];
    const { created } = await restored(owner, [...wrong, good]);
    for (const one of created.slice(0, -1)) {
      expect(one).toMatchObject({ ok: false, error: 'invalid or wrong-version guild backup' });
      // The admin page shows both as they are.
      expect([typeof one.sourceGuildId, typeof one.name]).toEqual(['string', 'string']);
    }
    expect(created.at(-1)).toMatchObject({ ok: true, sourceGuildId: g.toString(), name: good.guild.name });
  });

  it('says which version it is only if that is a number', async () => {
    const nested = JSON.parse('['.repeat(20_000) + ']'.repeat(20_000)) as unknown;
    for (const [version, said] of [[2, '2'], [1.5, '1.5'], ['1', '?'], [null, '?'], [undefined, '?'], [{}, '?'], [nested, '?']]) {
      await expect(importInstance(1n, { format: 'zekktris.instance-backup', version, guilds: [] })).rejects.toMatchObject({ status: 400, message: `Unsupported instance backup version ${said as string} (expected 1)` });
    }
  });

  it('brings back a server whose name nobody could give any more', async () => {
    const owner = await createUser();
    const good = await exportGuild(await createGuild(owner, 0n), { includeImages: false });
    const called = (name: string) => ({ ...good, guild: { ...good.guild, name } });
    const { created, names } = await restored(owner, ['x', 'two\nlines', '\u200b', 'x'.repeat(101)].map(called));
    expect(created.map((one) => one.ok)).toEqual([true, true, true, true]);
    expect(names).toEqual(['x', 'two lines', 'Server', 'x'.repeat(100)]);
  });

  it('says why a server did not come back, but not what the database said', async () => {
    const owner = await createUser();
    const good = await exportGuild(await createGuild(owner, 0n), { includeImages: false });
    const nobodys = { ...good, roles: good.roles.filter((role) => !role.isEveryone) };
    vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('insert into guilds: no room'));
    const { created } = await restored(owner, [good, nobodys, { ...good, sourceGuildId: 'a\u0000b' }, good]);
    vi.restoreAllMocks();
    expect(created.map((one) => one.error)).toEqual(['Internal server error', 'Backup is missing its base @everyone role', 'This text cannot be stored', undefined]);
  });

  it('is none if a server is missing that is still there', async () => {
    const owner = await createUser();
    await createGuild(owner, 0n);
    const select = db.select.bind(db);
    // First come the ids, then one server after the other.
    vi.spyOn(db, 'select').mockImplementationOnce(select as never).mockImplementationOnce(() => {
      throw new Error('the database is gone');
    });
    await expect(exportInstance({ includeImages: false })).rejects.toThrow('the database is gone');
    vi.restoreAllMocks();
  });

  it('is good without a picture that cannot be read', async () => {
    const owner = await createUser();
    const g = await createGuild(owner, 0n);
    const [id, key] = [String(nextSnowflake()), 'AbCdEfGhIjKlMnOpQrSt-_'];
    const folder = join(env.UPLOAD_DIR, id);
    await mkdir(join(folder, key), { recursive: true });
    await writeFile(join(folder, key, 'a.png'), png(5, 5));
    await db.update(schema.guilds).set({ iconUrl: `/cdn/${id}/${key}/a.png` }).where(eq(schema.guilds.id, g));
    expect((await exportGuild(g)).images.icon?.contentType).toBe('image/png');
    await chmod(join(folder, key, 'a.png'), 0);
    // Root reads everything.
    if (process.getuid?.() !== 0) expect((await exportGuild(g)).images.icon).toBeNull();
    await rm(folder, { recursive: true });
  });

  it('comes back only if they are still an admin once all of it is there', async () => {
    const admin = await createUser();
    await makeAdmin(admin);
    const authorization = `Bearer ${await tokenFor(admin)}`;
    const restore = async (meanwhile: () => Promise<unknown>) => {
      const sent = new ReadableStream<Uint8Array>({
        // Asked for only when the route reads it.
        async pull(controller) {
          await meanwhile();
          controller.enqueue(Buffer.from('{"format":"zekktris.instance-backup","version":1,"guilds":[]}'));
          controller.close();
        },
      }, { highWaterMark: 0 });
      return (await app.request('/admin/backup/restore', { method: 'POST', headers: { authorization }, body: sent, duplex: 'half' } as RequestInit)).status;
    };
    expect(await restore(async () => {})).toBe(200);
    expect(await restore(() => db.update(schema.users).set({ isAdmin: false, isModerator: true }).where(eq(schema.users.id, admin)))).toBe(403);
  });

  it("query flags parse 'false' as false (z.coerce.boolean read it as true)", async () => {
    const admin = await createUser();
    await makeAdmin(admin);
    const auth = { authorization: `Bearer ${await tokenFor(admin)}` };
    const includeImages = async (qs: string) => {
      const res = await app.request(`/admin/backup${qs}`, { headers: auth });
      expect(res.status).toBe(200);
      return ((await res.json()) as { backup: { includeImages: boolean } }).backup.includeImages;
    };
    expect(await includeImages('?includeImages=false')).toBe(false);
    expect(await includeImages('?includeImages=true')).toBe(true);
    expect(await includeImages('')).toBe(true); // default
    expect((await app.request('/admin/backup?includeImages=nope', { headers: auth })).status).toBe(400);

    // bannedOnly=false must not filter to banned users.
    const target = await createUser();
    const [row] = await db.select({ username: schema.users.username }).from(schema.users).where(eq(schema.users.id, target));
    const listed = async (bannedOnly: string) => {
      const res = await app.request(`/admin/users?q=${row!.username}&bannedOnly=${bannedOnly}`, { headers: auth });
      expect(res.status).toBe(200);
      return ((await res.json()) as { users: unknown[] }).users.length;
    };
    expect(await listed('false')).toBe(1);
    expect(await listed('true')).toBe(0);
  });

  it('importInstance rejects a non-instance-backup document', async () => {
    const u = await createUser();
    await expect(importInstance(u, { format: 'nope', version: 1, guilds: [] })).rejects.toThrow();
  });

  it('takes no more servers than one file holds', async () => {
    const u = await createUser();
    const file = (many: number) => ({ format: 'zekktris.instance-backup', version: 1, guilds: Array<number>(many).fill(0) });
    expect((await importInstance(u, file(1000))).created).toHaveLength(1000);
    await expect(importInstance(u, file(1001))).rejects.toMatchObject({ status: 400 });
  });

  it('routes are instance-admin gated', async () => {
    const plain = await createUser();
    const admin = await createUser();
    await makeAdmin(admin);

    // GET /admin/backup
    expect((await app.request('/admin/backup')).status).toBe(401);
    expect(
      (await app.request('/admin/backup', { headers: { authorization: `Bearer ${await tokenFor(plain)}` } })).status,
    ).toBe(403);
    const ok = await app.request('/admin/backup?includeImages=false', {
      headers: { authorization: `Bearer ${await tokenFor(admin)}` },
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { backup: { format: string; guilds: unknown[] } };
    expect(body.backup.format).toBe('zekktris.instance-backup');

    // POST /admin/backup/restore
    const deniedRestore = await app.request('/admin/backup/restore', {
      method: 'POST',
      headers: { authorization: `Bearer ${await tokenFor(plain)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'zekktris.instance-backup', version: 1, guilds: [] }),
    });
    expect(deniedRestore.status).toBe(403);
  });
});
