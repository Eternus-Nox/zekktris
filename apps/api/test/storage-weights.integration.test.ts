/**
 * Admin > Storage: what servers and people weigh. Nobody waits for the disk,
 * every file counts for the right ones, and what is deleted is out of the
 * numbers without looking at every folder again.
 */
import { mkdtempSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { canShrinkPictures } from '../src/lib/media';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import { log } from '../src/log';
import { createApp } from '../src/server';
import { runCompressionSweep } from '../src/services/imageCompression';
import { forgetMeasurement, measureStorage } from '../src/services/storageWeights';
import { deleteAttachmentFile, deleteUnusedPictures, newStorageKey, saveUploadedFile, withStoredFileLock } from '../src/services/uploads';
import { minSnowflakeForDate, nextSnowflake } from '../src/snowflake';
import { closeDb, probeDb } from './db-available';
import { png, scene } from './helpers/pictures';
import { addMember, cleanupAll, createChannel, createDmChannel, createGuild, createMessage, createUser } from './seed';

const ready = await probeDb();
const app = createApp();
const DAY = 24 * 60 * 60_000;
const usual = env.UPLOAD_DIR;
const folder = mkdtempSync(path.join(tmpdir(), 'zk-weights-'));
(env as { UPLOAD_DIR: string }).UPLOAD_DIR = folder;

const sessions = new Map<bigint, bigint>();
async function call(userId: bigint, method: string, route: string) {
  let sessionId = sessions.get(userId);
  if (!sessionId) {
    sessionId = (await createSession({ userId, userAgent: 'test', ipAddress: null })).session.id;
    sessions.set(userId, sessionId);
  }
  // A new one each time: they last 15 minutes, and a test moves the clock.
  const token = await signAccessToken({ userId, sessionId });
  const res = await app.request(`/api/v1/admin${route}`, { method, headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

interface Stored {
  id: bigint;
  url: string;
}
/** A file of that many bytes, as an upload leaves it. */
async function store(content: number | Uint8Array, opts: { id?: bigint; name?: string; keyless?: boolean } = {}): Promise<Stored> {
  const id = opts.id ?? nextSnowflake();
  const name = opts.name ?? 'a.png';
  const inside = opts.keyless ? name : `${newStorageKey()}/${name}`;
  const file = path.join(folder, id.toString(), inside);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof content === 'number' ? Buffer.alloc(content) : content);
  return { id, url: `/cdn/${id}/${inside}` };
}
const attach = (messageId: bigint, { id, url }: Stored, size = 1) =>
  db.insert(schema.attachments).values({ id, messageId, url, size, filename: 'a.png', contentType: 'image/png' });
async function send(channelId: bigint, authorId: bigint, bytes: number, more: { deletedAt?: Date; keyless?: boolean } = {}) {
  const file = await store(bytes, { keyless: more.keyless });
  await attach(await createMessage(channelId, { authorId, deletedAt: more.deletedAt }), file);
  return file;
}
const look = (userId: bigint, set: Partial<typeof schema.users.$inferInsert>) =>
  db.update(schema.users).set(set).where(eq(schema.users.id, userId));
const change = (guildId: bigint, set: Partial<typeof schema.guilds.$inferInsert>) =>
  db.update(schema.guilds).set(set).where(eq(schema.guilds.id, guildId));

describe.runIf(ready)('what the stored files weigh', () => {
  let admin: bigint;
  let walks = 0;
  /** What reading the folder with all uploads waits for first. */
  let before: () => Promise<void> = async () => {};
  const realReaddir = fs.readdir as (...args: unknown[]) => Promise<any>;

  const weights = async (query: string) => {
    const res = await call(admin, 'GET', `/storage/weights?${query}`);
    expect(res.status).toBe(200);
    return res.json;
  };
  /** One of them, by its number, wherever it is in the list. */
  const find = async (of: 'servers' | 'users', id: bigint) => {
    for (let page = 1; ; page++) {
      const { rows } = await weights(`of=${of}&page=${page}`);
      const row = rows.find((r: { id: string }) => r.id === id.toString());
      if (row || rows.length === 0) return row;
    }
  };
  const hold = () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    before = () => gate;
    return open;
  };

  beforeAll(async () => {
    __setRateLimitRedis(null);
    admin = await createUser();
    await look(admin, { isAdmin: true });
  });
  beforeEach(async () => {
    await forgetMeasurement();
    walks = 0;
    before = async () => {};
    vi.spyOn(fs, 'readdir').mockImplementation((async (...args: unknown[]) => {
      if (args[0] === folder) {
        walks++;
        await before();
      }
      return realReaddir(...args);
    }) as never);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    __setRateLimitRedis(undefined);
    await cleanupAll();
    await fs.rm(folder, { recursive: true, force: true });
    (env as { UPLOAD_DIR: string }).UPLOAD_DIR = usual;
    await closeDb();
  });

  it('counts each kind of file for its server and its person', async () => {
    const [a, b, idle] = [await createUser(), await createUser(), await createUser()];
    const guild = await createGuild(a);
    const empty = await createGuild(a);
    for (const id of [a, b]) await addMember(guild, id);
    const channel = await createChannel(guild);
    const dm = await createDmChannel([a, b]);
    await send(channel, a, 1);
    await send(channel, a, 2, { keyless: true });
    await send(dm, a, 4);
    await look(a, { avatarUrl: (await store(8)).url, bannerUrl: (await store(16)).url });
    await change(guild, { iconUrl: (await store(32)).url, bannerUrl: (await store(64)).url, name: 'Heavy' });
    await db
      .update(schema.guildMembers)
      .set({ avatarUrl: (await store(128)).url })
      .where(sql`${schema.guildMembers.guildId} = ${guild} AND ${schema.guildMembers.userId} = ${b}`);
    const emoji = await store(256);
    const emojiRow = { guildId: guild, name: 'wave', uploadedBy: b };
    await db.insert(schema.guildEmojis).values({ ...emojiRow, id: emoji.id, url: emoji.url });
    const sticker = await store(512);
    await db.insert(schema.stickers).values({ ...emojiRow, id: sticker.id, url: sticker.url });
    const event = {
      id: nextSnowflake(),
      guildId: guild,
      creatorId: b,
      name: 'Party',
      startAt: new Date(),
      locationKind: 'external',
      imageUrl: (await store(1024)).url,
    };
    await db.insert(schema.scheduledEvents).values(event as never);
    // Nothing shows these: they count for nobody.
    const deleted = await send(channel, a, 100_000, { deletedAt: new Date() });
    await store(200_000);
    // Someone else's photo as one's own picture: it stays the sender's.
    const photo = await send(dm, a, 2048);
    await look(b, { bannerUrl: photo.url });

    await measureStorage();
    expect(await find('servers', guild)).toMatchObject({
      name: 'Heavy',
      handle: null,
      members: 2,
      bytes: 1 + 2 + 32 + 64 + 128 + 256 + 512 + 1024,
      files: 8,
      gone: false,
    });
    expect(await find('users', a)).toMatchObject({
      name: 'Seed User',
      handle: `u_${a}`,
      members: null,
      isBot: false,
      bytes: 1 + 2 + 4 + 8 + 16 + 2048,
      files: 6,
    });
    expect(await find('users', b)).toMatchObject({ bytes: 128 + 256 + 512 + 1024, files: 4 });
    expect(await find('servers', empty)).toMatchObject({ bytes: 0, files: 0, lastActiveAt: null, messages30d: 0 });
    expect(await find('users', idle)).toMatchObject({ bytes: 0, files: 0, lastActiveAt: null, messages30d: 0 });

    // One by one: also for a person, and the lightest first.
    const { json } = await call(admin, 'GET', `/storage/items?userId=${a}&sort=smallest&category=attachment`);
    expect(json.items.map((i: any) => i.sizeBytes)).toEqual([1, 2, 4, 2048]);
    expect(json).toMatchObject({ total: 4, filteredBytes: 2055, measuring: false, measuredAt: expect.any(String) });
    expect(Object.keys(json.items[0]).sort()).toEqual(
      ['category', 'compressed', 'filename', 'format', 'guildId', 'id', 'mtimeMs', 'referenced', 'sizeBytes'].sort(),
    );
    const inGuild = (await call(admin, 'GET', `/storage/items?guildId=${guild}`)).json;
    expect(inGuild.items.map((i: any) => i.sizeBytes)).toEqual([100_000, 1024, 512, 256, 128, 64, 32, 2, 1]);
    expect(inGuild.items[0]).toMatchObject({ id: deleted.id.toString(), referenced: false, category: 'unused' });
  });

  it('counts the kinds of whoever is chosen, whatever is searched for', async () => {
    const [a, b] = [await createUser(), await createUser()];
    const guild = await createGuild(a);
    for (const id of [a, b]) await addMember(guild, id);
    const channel = await createChannel(guild);
    for (const size of [1, 2, 3]) await send(channel, a, size);
    await send(channel, b, 4);
    await send(channel, b, 5, { deletedAt: new Date() });
    await change(guild, { iconUrl: (await store(6)).url });
    await look(b, { avatarUrl: (await store(7)).url });
    await measureStorage();

    const items = async (ask: string) => (await call(admin, 'GET', `/storage/items?${ask}`)).json;
    const none = { attachment: 0, avatar: 0, banner: 0, emoji: 0, sticker: 0, other: 0, unused: 0 };
    const whole = await items('');
    expect(Object.values(whole.categoryCounts as Record<string, number>).reduce((n, c) => n + c, 0)).toBe(whole.totalCount);
    for (const [who, counts] of [
      [`guildId=${guild}`, { ...none, attachment: 4, other: 1, unused: 1 }],
      [`userId=${a}`, { ...none, attachment: 3 }],
      [`userId=${b}`, { ...none, attachment: 1, avatar: 1, unused: 1 }],
      [`guildId=${guild}&userId=${b}`, { ...none, attachment: 1, unused: 1 }],
      [`userId=${nextSnowflake()}`, none],
    ] as const) {
      for (const more of ['', '&category=attachment', '&category=unused', '&q=nothing-is-called-this', '&page=9']) {
        const answer = await items(who + more);
        expect(answer.categoryCounts, who + more).toEqual(counts);
        // The question before "Clean up unused" is about all of them.
        for (const key of ['totalCount', 'totalBytes', 'unusedCount', 'unusedBytes']) expect(answer[key]).toBe(whole[key]);
      }
    }
    expect((await items('q=nothing-is-called-this')).categoryCounts).toEqual(whole.categoryCounts);
  });

  it('lists deleted ones only while files of theirs lie on the disk', async () => {
    const [owner, left, away] = [await createUser(), await createUser(), await createUser()];
    const [full, empty] = [await createGuild(owner), await createGuild(owner)];
    await change(full, { iconUrl: (await store(11)).url, name: 'Secret club', deletedAt: new Date() });
    await change(empty, { deletedAt: new Date() });
    await send(await createDmChannel([left, owner]), left, 22);
    for (const id of [left, away]) await look(id, { deletedAt: new Date() });
    // And one that goes right after the measurement, with its row.
    const nobody = nextSnowflake();
    await db.insert(schema.guilds).values({ id: nobody, name: 'Old', ownerId: owner, iconUrl: (await store(33)).url });
    await measureStorage();
    expect(await find('servers', full)).toMatchObject({ gone: true, name: 'Deleted server', imageUrl: null, bytes: 11 });
    expect(await find('users', left)).toMatchObject({ gone: true, name: 'Deleted account', handle: null, bytes: 22 });
    await db.delete(schema.guilds).where(eq(schema.guilds.id, nobody));
    expect(await find('servers', nobody)).toMatchObject({ gone: true, name: 'Deleted server', bytes: 33 });
    expect(await find('servers', empty)).toBeUndefined();
    expect(await find('users', away)).toBeUndefined();
    // By what is shown, not by what it was called.
    expect((await weights('of=servers&q=Secret%20club')).total).toBe(0);
    const goneOnes = await weights('of=servers&q=deleted%20SERVER');
    expect(goneOnes.rows.map((r: any) => r.id)).toContain(full.toString());
  });

  it('puts them in all four orders, and no page repeats or leaves out anyone', async () => {
    const tag = `pg${nextSnowflake()}`;
    const now = Date.now();
    const made = Array.from({ length: 120 }, (_, i) => ({
      id: nextSnowflake(),
      bytes: i % 40 === 0 ? i + 1 : i % 7 === 0 ? 5 : 0,
      seen: i % 30 === 1 ? now - i * 1000 : i % 9 === 0 ? now - 5 * DAY : null,
    }));
    await db.insert(schema.users).values(
      // Not in the order of their numbers: the database gives them as they came.
      [...made].sort((a, b) => Number((a.id * 7919n) % 1009n) - Number((b.id * 7919n) % 1009n)).map(({ id, bytes, seen }, i) => ({
        id,
        email: `${tag}-${i}@test.local`,
        username: `${tag}_${i}`,
        displayName: 'Many',
        passwordHash: 'x',
        lastSeenAt: seen && new Date(seen),
        avatarUrl: bytes ? `/cdn/${id}/a.png` : null,
      })),
    );
    try {
      for (const { id, bytes } of made) if (bytes) await store(bytes, { id, keyless: true });
      await measureStorage();
      type Made = (typeof made)[number];
      const tie = (a: Made, b: Made) => (a.id < b.id ? -1 : 1);
      const orders = {
        largest: (a: Made, b: Made) => b.bytes - a.bytes,
        smallest: (a: Made, b: Made) => a.bytes - b.bytes,
        active: (a: Made, b: Made) => (b.seen ?? 0) - (a.seen ?? 0),
        quiet: (a: Made, b: Made) => (a.seen ?? 0) - (b.seen ?? 0),
      };
      const sum = made.reduce((n, m) => n + m.bytes, 0);
      for (const [sort, order] of Object.entries(orders)) {
        const ids: string[] = [];
        for (const page of [1, 2, 3, 4]) {
          const answer = await weights(`of=users&sort=${sort}&q=${tag}&page=${page}`);
          expect(answer).toMatchObject({ of: 'users', sort, page, pageSize: 50, total: 120, bytes: sum });
          expect(answer.files).toBe(made.filter((m) => m.bytes).length);
          expect(answer.rows.length).toBe([50, 50, 20, 0][page - 1]);
          ids.push(...answer.rows.map((r: any) => r.id));
        }
        expect(ids, sort).toEqual([...made].sort((a, b) => order(a, b) || tie(a, b)).map((m) => m.id.toString()));
      }
      // The bar is against the biggest of all, whatever is searched for.
      const heavy = await createUser();
      await look(heavy, { avatarUrl: (await store(3_000_000)).url });
      await measureStorage();
      expect((await weights(`of=users&q=${tag}`)).largestBytes).toBe(3_000_000);
      expect((await weights('of=users')).rows[0]).toMatchObject({ id: heavy.toString(), bytes: 3_000_000 });
    } finally {
      await db.delete(schema.users).where(inArray(schema.users.id, made.map((m) => m.id)));
    }
  });

  it('finds part of a name or a handle, and takes % and _ as they are', async () => {
    const tag = nextSnowflake().toString();
    const [first, second] = [await createUser(), await createUser()];
    await look(first, { displayName: `Ann 5%_${tag}` });
    await look(second, { displayName: `Ann 5xx${tag}` });
    const ids = async (of: string, q: string) =>
      (await weights(`of=${of}&q=${encodeURIComponent(q)}`)).rows.map((r: any) => r.id);
    expect(await ids('users', `5%_${tag}`)).toEqual([first.toString()]);
    expect((await ids('users', `ann 5`)).sort()).toEqual(expect.arrayContaining([first.toString(), second.toString()].sort()));
    expect(await ids('users', `U_${second}`)).toEqual([second.toString()]);
    const [one, two] = [await createGuild(first), await createGuild(first)];
    await change(one, { name: `Zoo_${tag}` });
    await change(two, { name: `Zoox${tag}` });
    expect(await ids('servers', `zoo_${tag}`)).toEqual([one.toString()]);
    expect(await ids('servers', 'a\0b')).toEqual([]);
    expect((await call(admin, 'GET', '/storage/weights?of=pets')).status).toBe(400);
    expect((await call(admin, 'GET', '/storage/weights?of=users&sort=name')).status).toBe(400);
  });

  it('knows who was active when, and counts the messages of exactly 30 days', async () => {
    const [writer, reader] = [await createUser(), await createUser()];
    const guild = await createGuild(writer);
    const [channel, thread] = [await createChannel(guild), await createChannel(guild, { type: 'public_thread' })];
    const dm = await createDmChannel([writer, reader]);
    vi.useFakeTimers({ toFake: ['Date'], now: Math.floor(Date.now() / 1000) * 1000 });
    const now = Date.now();
    const daysAgo = (n: number) => minSnowflakeForDate(new Date(now - n * DAY));
    const write = (id: bigint, channelId: bigint, deletedAt?: Date) =>
      db.insert(schema.messages).values({ id, channelId, authorId: writer, deletedAt, createdAt: new Date(now - 3 * DAY) });
    await write(daysAgo(30) - 1n, channel); // just too old
    await write(daysAgo(30), channel);
    await write(daysAgo(29) - 1n, channel);
    await write(daysAgo(29), thread);
    await write(daysAgo(1), thread);
    await write(daysAgo(0) + 1n, dm);
    await write(daysAgo(2), channel, new Date());
    const last = (id: bigint, lastMessageId: bigint) =>
      db.update(schema.channels).set({ lastMessageId }).where(eq(schema.channels.id, id));
    await last(channel, daysAgo(29));
    await last(thread, daysAgo(1));
    const ago = (n: number) => new Date(now - n * DAY).toISOString();
    await look(writer, { lastSeenAt: new Date(now - 9 * DAY) });
    await look(reader, { lastSeenAt: new Date(now - 4 * DAY) });
    await measureStorage();
    expect(await find('servers', guild)).toMatchObject({ messages30d: 4, lastActiveAt: ago(1) });
    expect(await find('users', writer)).toMatchObject({ messages30d: 5, lastActiveAt: ago(3) });
    expect(await find('users', reader)).toMatchObject({ messages30d: 0, lastActiveAt: ago(4) });
    await look(writer, { lastSeenAt: new Date(now) });
    expect(await find('users', writer)).toMatchObject({ lastActiveAt: ago(0) });
  });

  it('answers at once while it measures, and never measures twice at a time', async () => {
    const user = await createUser();
    const tag = `u_${user}`;
    await look(user, { avatarUrl: (await store(70)).url });
    let open = hold();
    const first = await weights(`of=users&q=${tag}`);
    expect(first).toMatchObject({ measuredAt: null, measuring: true, total: 1, bytes: 0, largestBytes: 0 });
    expect(first.rows).toMatchObject([{ id: user.toString(), bytes: 0, messages30d: 0 }]);
    await weights(`of=servers`);
    expect((await call(admin, 'POST', '/storage/measure')).json).toEqual({ measuring: true });
    // The apps in use need full numbers: these two wait for the first one.
    let isIn = false;
    const items = call(admin, 'GET', `/storage/items?userId=${user}`).finally(() => (isIn = true));
    const totals = call(admin, 'GET', '/storage');
    await new Promise((go) => setTimeout(go, 150));
    expect(isIn).toBe(false);
    open();
    expect((await items).json).toMatchObject({ total: 1, filteredBytes: 70 });
    expect((await totals).json.storage.onDisk.totalBytes).toBeGreaterThanOrEqual(70);
    expect(walks).toBe(1);
    const done = await weights(`of=users&q=${tag}`);
    expect(done).toMatchObject({ measuring: false, bytes: 70 });

    // And later on nobody waits: the old numbers stay until the new ones are there.
    open = hold();
    await look(user, { bannerUrl: (await store(7)).url });
    expect((await call(admin, 'POST', '/storage/measure')).json).toEqual({ measuring: true });
    const old = { measuring: true, measuredAt: done.measuredAt };
    expect(await weights(`of=users&q=${tag}`)).toMatchObject({ ...old, bytes: 70 });
    expect((await call(admin, 'GET', `/storage/items?userId=${user}`)).json).toMatchObject({ ...old, total: 1 });
    expect((await call(admin, 'GET', '/storage')).json).toMatchObject(old);
    expect(walks).toBe(2);
    open();
    await expect.poll(async () => (await weights(`of=users&q=${tag}`)).bytes).toBe(77);
    expect(walks).toBe(2);
  });

  it('measures again by itself after 15 minutes', async () => {
    await measureStorage();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 14 * 60_000 });
    expect(await weights('of=users')).toMatchObject({ measuring: false });
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(await weights('of=users')).toMatchObject({ measuring: true });
    await measureStorage();
    expect(walks).toBe(2);
  });

  it('keeps the old numbers when a measurement fails', async () => {
    const user = await createUser();
    await look(user, { avatarUrl: (await store(90)).url });
    await measureStorage();
    const { measuredAt } = await weights('of=users');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    before = () => Promise.reject(Object.assign(new Error(`EIO: ${folder}/secret.png`), { code: 'EIO' }));
    await expect(measureStorage()).rejects.toThrow();
    expect(await weights(`of=users&q=u_${user}`)).toMatchObject({ measuredAt, measuring: false, bytes: 90 });
    expect(warn.mock.calls).toEqual([['measuring the storage failed', { why: 'EIO' }]]);
    // Later it works again.
    before = async () => {};
    await measureStorage();
    expect((await weights('of=users')).measuredAt).not.toBe(measuredAt);
  });

  it('takes out what is deleted without measuring again', async () => {
    const user = await createUser();
    const guild = await createGuild(user);
    const channel = await createChannel(guild);
    const [one] = [await send(channel, user, 1000), await send(channel, user, 100)];
    const [two, avatar] = [await send(channel, user, 10_000), await store(500)];
    await look(user, { avatarUrl: avatar.url });
    const unused = await store(40_000);
    const recent = await store(50_000);
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    await fs.utimes(path.join(folder, unused.id.toString()), old, old);
    await measureStorage();
    const { measuredAt } = await weights('of=users');
    const bytes = async () => {
      const [server, person] = [await find('servers', guild), await find('users', user)];
      const { kinds, ...onDisk } = (await call(admin, 'GET', '/storage')).json.storage.onDisk;
      // The kinds always add up to what lies on the disk.
      const all = Object.values<{ bytes: number; files: number }>(kinds);
      expect(all.reduce((n, kind) => n + kind.bytes, 0)).toBe(onDisk.totalBytes);
      expect(all.reduce((n, kind) => n + kind.files, 0)).toBe(onDisk.totalCount);
      expect(kinds.unused).toEqual({ bytes: onDisk.unusedBytes, files: onDisk.unusedCount });
      return { server: server.bytes, person: person.bytes, files: person.files, ...onDisk };
    };
    let was = await bytes();
    expect(was).toMatchObject({ server: 11_100, person: 11_600, files: 4 });
    const less = async (by: Partial<Record<'server' | 'person' | 'files' | 'totalBytes' | 'totalCount' | 'unusedBytes' | 'unusedCount', number>>) => {
      const is = await bytes();
      for (const key of Object.keys(was)) expect(was[key] - is[key], key).toBe(by[key as keyof typeof by] ?? 0);
      was = is;
    };

    expect((await call(admin, 'DELETE', `/storage/items/${one.id}`)).json).toEqual({ deleted: true });
    await less({ server: 1000, person: 1000, files: 1, totalBytes: 1000, totalCount: 1 });
    await deleteAttachmentFile(two.id);
    await less({ server: 10_000, person: 10_000, files: 1, totalBytes: 10_000, totalCount: 1 });
    await look(user, { avatarUrl: null });
    expect(await deleteUnusedPictures([avatar.url])).toBe(1);
    await less({ person: 500, files: 1, totalBytes: 500, totalCount: 1 });

    const walked = walks;
    const swept = (await call(admin, 'POST', '/storage/gc')).json;
    expect(swept.deleted).toBeGreaterThanOrEqual(1);
    const { items } = (await call(admin, 'GET', '/storage/items?category=unused')).json;
    const left = items.map((i: any) => i.id);
    expect(left).not.toContain(unused.id.toString());
    expect(left).toContain(recent.id.toString());
    expect((await bytes()).unusedCount).toBe(was.unusedCount - swept.deleted);
    expect((await weights('of=users')).measuredAt).toBe(measuredAt);
    // Only the sweep has looked what there is.
    expect(walks).toBe(walked + 1);
  });

  it('forgets nothing that is deleted while a measurement runs', async () => {
    const user = await createUser();
    const [stays, goes] = [await store(300), await store(3)];
    await look(user, { avatarUrl: stays.url, bannerUrl: goes.url });
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    // It has read everything but one folder.
    const spy = vi.mocked(fs.readdir).getMockImplementation()! as (...args: unknown[]) => Promise<any>;
    let isRead = false;
    vi.mocked(fs.readdir).mockImplementation((async (...args: unknown[]) => {
      if (args[0] === path.join(folder, stays.id.toString())) await gate;
      const found = await spy(...args);
      if (args[0] === path.join(folder, goes.id.toString())) isRead = true;
      return found;
    }) as never);
    const measuring = measureStorage();
    await expect.poll(() => isRead).toBe(true);
    await new Promise((go) => setTimeout(go, 50));
    await deleteAttachmentFile(goes.id);
    open();
    await measuring;
    expect(await find('users', user)).toMatchObject({ bytes: 300, files: 1 });
  });

  it('keeps a file that came into use after it was measured', async () => {
    const user = await createUser();
    const channel = await createChannel(await createGuild(user));
    const [sent, worn, seen, loose] = [await store(10), await store(20), await store(40), await store(80)];
    await measureStorage();
    await attach(await createMessage(channel, { authorId: user }), sent);
    await look(user, { avatarUrl: worn.url });
    const there = (file: Stored) => fs.stat(path.join(folder, file.id.toString())).then(() => true, () => false);

    // The page still calls them unused, so nobody was warned.
    for (const file of [sent, worn]) {
      expect((await call(admin, 'DELETE', `/storage/items/${file.id}`)).status).toBe(409);
      expect(await there(file)).toBe(true);
    }
    expect(await find('users', user)).toMatchObject({ bytes: 30, files: 2 });
    // Now it says that they are in use: whoever still wants to may.
    expect((await call(admin, 'DELETE', `/storage/items/${sent.id}`)).json).toEqual({ deleted: true });

    // Measured again since, but the page in front of the admin is an old one.
    await look(user, { bannerUrl: seen.url });
    await measureStorage();
    expect((await call(admin, 'DELETE', `/storage/items/${seen.id}?unused=1`)).status).toBe(409);
    expect(await there(seen)).toBe(true);
    expect((await call(admin, 'DELETE', `/storage/items/${loose.id}?unused=1`)).json).toEqual({ deleted: true });
    expect(await there(loose)).toBe(false);
  });

  /** For a file that we have for ourselves. */
  const someoneWaits = () => {
    const waiting = sql`SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
      WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`;
    return expect.poll(async () => (await db.execute(waiting)).length).toBe(1);
  };

  it('keeps a file that comes into use while it is about to go', async () => {
    const user = await createUser();
    const [shown, swept] = [await store(10), await store(20)];
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    await fs.utimes(path.join(folder, swept.id.toString()), old, old);
    await measureStorage();
    for (const [file, method, route] of [
      [shown, 'DELETE', `/storage/items/${shown.id}?unused=1`],
      [swept, 'POST', '/storage/gc'],
    ] as const) {
      let going!: ReturnType<typeof call>;
      await withStoredFileLock(file.id, async () => {
        going = call(admin, method, route);
        await someoneWaits();
        await look(user, { avatarUrl: file.url });
      });
      expect((await going).status).toBe(method === 'DELETE' ? 409 : 200);
      expect(await fs.readdir(path.join(folder, file.id.toString()))).toHaveLength(1);
    }
  });

  it('takes the files of a sweep in the order of their numbers', async () => {
    // As words they are the other way round.
    const [first, second] = [99_999_999_999_999_999n, 100_000_000_000_000_001n];
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    for (const id of [first, second]) {
      await store(10, { id });
      await fs.utimes(path.join(folder, id.toString()), old, old);
    }
    let going!: ReturnType<typeof call>;
    await withStoredFileLock(first, async () => {
      going = call(admin, 'POST', '/storage/gc');
      await someoneWaits();
      const take = sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`cdnfile:${second}`}, 0)) AS free`;
      expect(await db.execute(take)).toMatchObject([{ free: true }]);
    });
    expect((await going).status).toBe(200);
    const there = await fs.readdir(folder);
    expect([first, second].filter((id) => there.includes(id.toString()))).toEqual([]);
  });

  it.runIf(canShrinkPictures())('keeps the old picture when its new address cannot be stored', async () => {
    const user = await createUser();
    const file = await store(png(300, 200, scene));
    await look(user, { avatarUrl: file.url });
    await measureStorage();
    const before = await find('users', user);
    const stored = async () => (await fs.readdir(path.join(folder, file.id.toString()), { recursive: true })).filter((name) => name.includes('/'));
    const shown = async () => (await db.select({ url: schema.users.avatarUrl }).from(schema.users).where(eq(schema.users.id, user)))[0]!.url;
    const [, , , key] = file.url.split('/');

    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce((work) =>
      transaction(async (tx) => {
        await work(tx);
        throw new Error('the database is gone');
      }),
    );
    expect((await call(admin, 'POST', `/storage/items/${file.id}/compress`)).status).toBe(500);
    expect(await stored()).toContain(`${key}/a.png`);
    expect(await shown()).toBe(file.url);

    const { json } = await call(admin, 'POST', `/storage/items/${file.id}/compress`);
    expect(json).toMatchObject({ changed: true, beforeBytes: before.bytes });
    expect(await stored()).toEqual([`${key}/a.webp`]);
    expect(await shown()).toBe(`/cdn/${file.id}/${key}/a.webp`);
    expect(await find('users', user)).toMatchObject({ bytes: json.afterBytes, files: 1 });
  });

  it('knows the whole size of a file that was being written while it measured', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const write = fs.writeFile as (...args: unknown[]) => Promise<void>;
    let isHalf = false;
    vi.spyOn(fs, 'writeFile').mockImplementation((async (file: string, bytes: Uint8Array) => {
      await write(file, bytes.subarray(0, 100));
      isHalf = true;
      await gate;
      await write(file, bytes);
    }) as never);
    const saving = saveUploadedFile(new File([new Uint8Array(1000)], 'a.bin', { type: 'application/octet-stream' }));
    await expect.poll(() => isHalf).toBe(true);
    await measureStorage();
    open();
    const { attachmentId } = await saving;
    const { items } = (await call(admin, 'GET', '/storage/items?category=unused')).json;
    expect(items.find((i: any) => i.id === attachmentId.toString())).toMatchObject({ sizeBytes: 1000 });
  });

  it("shows how much a person sent in direct chats, not what", async () => {
    const user = await createUser();
    const channel = await createChannel(await createGuild(user));
    const dm = await createDmChannel([user]);
    const [open, direct] = [await send(channel, user, 5), await send(dm, user, 7)];
    const gone = await send(dm, user, 9, { deletedAt: new Date() });
    await look(user, { avatarUrl: (await store(3)).url });
    await measureStorage();
    const of = async (more: string) => (await call(admin, 'GET', `/storage/items?userId=${user}${more}`)).json;
    const { items, filteredBytes } = await of('');
    expect(filteredBytes).toBe(24);
    const name = (file: Stored) => items.find((i: any) => i.id === file.id.toString()).filename;
    expect(name(open)).toMatch(/a\.png$/);
    expect([name(direct), name(gone)]).toEqual([null, null]);
    // Nor can the search be used to guess it.
    expect((await of('&q=a.png')).total).toBe(2);
  });

  it.runIf(canShrinkPictures())('knows the new size of what was compressed', async () => {
    const user = await createUser();
    const channel = await createDmChannel([user]);
    const noise = (seed: number) =>
      png(600, 400, (x: number, y: number) => {
        const n = Math.imul(x * 374761393 + y * 668265263 + seed, 1274126177) >>> 0;
        return [n & 255, (n >> 8) & 255, (n >> 16) & 255] as never;
      });
    const files = [await store(noise(1)), await store(noise(2))];
    const message = await createMessage(channel, { authorId: user });
    const size = (await fs.stat(path.join(folder, files[1]!.url.slice(5)))).size;
    for (const file of files) await attach(message, file, size);
    await measureStorage();
    const before = (await find('users', user)).bytes;
    const { json } = await call(admin, 'POST', `/storage/items/${files[0]!.id}/compress`);
    expect(json).toMatchObject({ changed: true });
    expect((await find('users', user)).bytes).toBe(before - json.beforeBytes + json.afterBytes);
    const { items } = (await call(admin, 'GET', `/storage/items?userId=${user}&sort=smallest`)).json;
    expect(items[0]).toMatchObject({ id: files[0]!.id.toString(), format: 'webp', compressed: true, sizeBytes: json.afterBytes });

    // The nightly one, for this file, whose name is as long as one can be.
    const filename = `${'x'.repeat(250)}.png`;
    const url = files[1]!.url.replace('a.png', filename);
    await fs.rename(path.join(folder, files[1]!.url.slice(5)), path.join(folder, url.slice(5)));
    await db
      .update(schema.attachments)
      .set({ createdAt: new Date(0), filename, url })
      .where(eq(schema.attachments.id, files[1]!.id));
    await db.update(schema.attachments).set({ compressedAt: new Date() }).where(eq(schema.attachments.id, files[0]!.id));
    const was = (await find('users', user)).bytes;
    await runCompressionSweep();
    const [row] = await db.select().from(schema.attachments).where(eq(schema.attachments.id, files[1]!.id));
    expect(row!.size).toBeLessThan(size);
    expect((await find('users', user)).bytes).toBe(was - size + row!.size);
    expect(walks).toBe(1);
  });

  it('reads more files than fit into one page of the database', async () => {
    const user = await createUser();
    const message = await createMessage(await createDmChannel([user]), { authorId: user });
    const first = nextSnowflake();
    await db.execute(sql`
      INSERT INTO attachments (id, message_id, filename, content_type, size, url)
      SELECT ${first.toString()}::bigint + n, ${message.toString()}::bigint, 'a', 'text/plain', 1, '' FROM generate_series(0, 5200) n`);
    for (const n of [0n, 4999n, 5000n, 5200n]) await store(10, { id: first + n });
    await measureStorage();
    expect(await find('users', user)).toMatchObject({ bytes: 40, files: 4 });
  });

  it('is for admins of the instance only', async () => {
    const [mod, person] = [await createUser(), await createUser()];
    await look(mod, { isModerator: true });
    for (const id of [mod, person]) {
      expect((await call(id, 'GET', '/storage/weights?of=users')).status).toBe(403);
      expect((await call(id, 'POST', '/storage/measure')).status).toBe(403);
    }
    expect(walks).toBe(0);
  });
});
