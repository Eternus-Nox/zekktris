import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// This file's own throwaway upload folder, set before src/env reads it (the
// hoisted block runs ahead of the imports below). Created in beforeAll.
const uploads = vi.hoisted(() => {
  const previous = process.env.UPLOAD_DIR;
  const base = (process.env.TMPDIR || '/tmp').replace(/\/+$/, '');
  const dir = `${base}/zekktris-rekey-test-${process.pid}-${Date.now()}`;
  process.env.UPLOAD_DIR = dir;
  return { dir, previous };
});

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { SNOWFLAKE_EPOCH_MS } from '@zekktris/shared/snowflake';
import { client, db, schema } from '../src/db';
import { env } from '../src/env';
import { errorHandler } from '../src/middleware';
import { cdnRouter } from '../src/routes/cdn';
import { minSnowflakeForDate } from '../src/snowflake';
import {
  CDN_REKEY_COVERED_SETTING,
  CDN_REKEY_LOCK,
  runCdnRekey,
  startCdnRekey,
} from '../src/services/cdnRekey';
import { runCompressionSweep } from '../src/services/imageCompression';
import {
  compressStorageItem,
  newStorageKey,
  storageKeyOfCdnUrl,
  withStoredFileLock,
} from '../src/services/uploads';
import {
  createUser,
  createGuild,
  createChannel,
  createMessage,
  createDmChannel,
  cleanupAll,
} from './seed';
import { probeDb, closeDb } from './db-available';
import { canShrinkPictures } from '../src/lib/media';
import { png as makePng } from './helpers/pictures';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping cdn re-key tests — no database reachable');
}

// Attachment ids from 2060: far above anything another test file mints while
// this one runs. Each pass here starts at that range (the covered mark is set
// to it), so it re-keys this file's rows and never another file's fixtures.
const ID_BASE =
  BigInt(Date.UTC(2060, 0, 1) - SNOWFLAKE_EPOCH_MS + Math.floor(Math.random() * 86_400_000)) << 22n;
let idSeq = 0n;
const nextId = (): bigint => ID_BASE + ++idSeq;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Message attachments saved before storage keys sit at the guessable
// /cdn/<id>/<name>, and Caddy serves any file on disk without asking the API.
// The re-key moves each under a random key and rewrites every stored copy of
// its URL, leaving public files (avatars...) where they are; afterwards the
// old URL is a 404.
describe.runIf(dbReady)('cdn: re-key of older message attachments', () => {
  const app = new Hono();
  app.route('/cdn', cdnRouter);
  app.onError(errorHandler);

  let previousMark: string | null = null;

  beforeAll(async () => {
    expect(env.UPLOAD_DIR).toBe(uploads.dir);
    await fs.mkdir(uploads.dir, { recursive: true });
    const [prev] = await db
      .select({ value: schema.instanceSettings.value })
      .from(schema.instanceSettings)
      .where(eq(schema.instanceSettings.key, CDN_REKEY_COVERED_SETTING));
    previousMark = prev?.value ?? null;
    await putMark(ID_BASE.toString());
  });

  afterAll(async () => {
    await putMark(previousMark);
    await cleanupAll();
    await closeDb();
    await fs.rm(uploads.dir, { recursive: true, force: true });
    if (uploads.previous === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = uploads.previous;
  });

  /** Set (or with null, remove) the covered mark outright. */
  async function putMark(value: string | null) {
    await db
      .delete(schema.instanceSettings)
      .where(eq(schema.instanceSettings.key, CDN_REKEY_COVERED_SETTING));
    if (value !== null) {
      await db.insert(schema.instanceSettings).values({ key: CDN_REKEY_COVERED_SETTING, value });
    }
  }

  const idDir = (id: bigint) => path.join(env.UPLOAD_DIR, id.toString());

  async function legacyFile(id: bigint, name: string, body: string | Buffer) {
    await fs.mkdir(idDir(id), { recursive: true });
    await fs.writeFile(path.join(idDir(id), name), body);
  }

  async function insertRow(
    messageId: bigint,
    r: {
      id: bigint;
      filename: string;
      url: string;
      contentType?: string;
      size?: number;
      thumbnailUrl?: string | null;
      isThumbnail?: boolean;
      createdAt?: Date;
    },
  ) {
    await db.insert(schema.attachments).values({
      id: r.id,
      messageId,
      filename: r.filename,
      contentType: r.contentType ?? 'image/webp',
      size: r.size ?? 10,
      url: r.url,
      thumbnailUrl: r.thumbnailUrl ?? null,
      isThumbnail: r.isThumbnail ?? false,
      ...(r.createdAt ? { createdAt: r.createdAt } : {}),
    });
  }

  async function row(id: bigint) {
    const [r] = await db.select().from(schema.attachments).where(eq(schema.attachments.id, id));
    return r!;
  }

  /** Everything under an attachment's folder, as relative paths. */
  async function tree(id: bigint): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string, rel: string) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path.join(dir, e.name), p);
        else out.push(p);
      }
    };
    await walk(idDir(id), '');
    return out.sort();
  }

  async function newMessage(): Promise<{ owner: bigint; channel: bigint; message: bigint }> {
    const owner = await createUser();
    const g = await createGuild(owner);
    const channel = await createChannel(g);
    const message = await createMessage(channel, { authorId: owner, content: 'file' });
    return { owner, channel, message };
  }

  it('leaves every address as it is while none of the files is there', async () => {
    const { message } = await newMessage();
    const id = nextId();
    const url = `/cdn/${id}/photo.webp`;
    await insertRow(message, { id, filename: 'photo.webp', url });
    // A disk of its own may have this from the start.
    const other = path.join(uploads.dir, 'lost+found');
    await fs.mkdir(other);
    await runCdnRekey();
    expect((await row(id)).url).toBe(url);
    await fs.rmdir(other);
    await fs.rmdir(uploads.dir);
    await runCdnRekey();
    expect((await row(id)).url).toBe(url);
    // Somebody has sent something since.
    await legacyFile(nextId(), 'new.webp', 'n');
    await runCdnRekey();
    expect((await row(id)).url).toBe(url);

    // And once it is there.
    await legacyFile(id, 'photo.webp', 'p');
    expect(await runCdnRekey()).toMatchObject({ status: 'done', moved: 1 });
    expect(storageKeyOfCdnUrl((await row(id)).url)).not.toBeNull();
  });

  // Shared by the next two tests.
  const ids = {} as Record<'a' | 't' | 'd' | 'x' | 'e' | 'c' | 'v' | 'k', bigint>;
  let owner = 0n;
  let forward = 0n;
  let crashKey = '';
  let keyedUrl = '';

  it('moves every older message attachment under a key and rewrites each copy of its URL', async () => {
    const seeded = await newMessage();
    owner = seeded.owner;
    const m = seeded.message;

    // A photo and its thumbnail as routes/messages.ts wrote them before keys,
    // the thumbnail with a compression's leftover temp file beside it.
    ids.a = nextId();
    ids.t = nextId();
    await legacyFile(ids.a, 'photo.webp', 'photo bytes');
    await legacyFile(ids.t, 'thumb.webp', 'thumb bytes');
    await fs.writeFile(path.join(idDir(ids.t), '.thumb.webp.compress.tmp'), 'half');
    await insertRow(m, {
      id: ids.a,
      filename: 'photo.webp',
      url: `/cdn/${ids.a}/photo.webp`,
      thumbnailUrl: `/cdn/${ids.t}/thumb.webp`,
    });
    await insertRow(m, {
      id: ids.t,
      filename: 'thumb.webp',
      url: `/cdn/${ids.t}/thumb.webp`,
      isThumbnail: true,
    });

    // A forward of that message, holding its snapshot of the photo.
    forward = await createMessage(seeded.channel, { authorId: owner, content: '' });
    await db
      .update(schema.messages)
      .set({
        forwardedFromMessageId: m,
        forwardedAttachments: [
          {
            id: ids.a.toString(),
            url: `/cdn/${ids.a}/photo.webp`,
            filename: 'photo.webp',
            contentType: 'image/webp',
            size: 11,
          },
          { id: '1', url: '/cdn/1/elsewhere.png', filename: 'elsewhere.png', contentType: 'image/png', size: 3 },
        ],
      })
      .where(eq(schema.messages.id, forward));

    // End-to-end encrypted ciphertext in a DM.
    const friend = await createUser();
    const dm = await createDmChannel([owner, friend]);
    const dmMessage = await createMessage(dm, { authorId: owner, content: 'zkE2EE/3:x' });
    ids.d = nextId();
    await legacyFile(ids.d, 'clip.mp4.zke', 'ciphertext');
    await insertRow(dmMessage, {
      id: ids.d,
      filename: 'clip.mp4.zke',
      contentType: 'application/octet-stream',
      url: `/cdn/${ids.d}/clip.mp4.zke`,
    });

    // A row whose file is already gone.
    ids.x = nextId();
    await insertRow(m, { id: ids.x, filename: 'pasted.webp', url: `/cdn/${ids.x}/pasted.webp` });

    // A name that was encoded in its URL.
    ids.e = nextId();
    await legacyFile(ids.e, 'my photo.webp', 'spaced');
    await insertRow(m, { id: ids.e, filename: 'my photo.webp', url: `/cdn/${ids.e}/my%20photo.webp` });

    // An earlier pass that stopped after moving the file, before its url.
    ids.c = nextId();
    crashKey = newStorageKey();
    await fs.mkdir(path.join(idDir(ids.c), crashKey), { recursive: true });
    await fs.writeFile(path.join(idDir(ids.c), crashKey, 'image.webp'), 'moved already');
    await insertRow(m, { id: ids.c, filename: 'image.webp', url: `/cdn/${ids.c}/image.webp` });

    // A public avatar from before keys (no attachment row), and an
    // attachment that already has a key.
    ids.v = nextId();
    await legacyFile(ids.v, 'avatar.png', 'avatar');
    await db
      .update(schema.users)
      .set({ avatarUrl: `/cdn/${ids.v}/avatar.png` })
      .where(eq(schema.users.id, owner));
    ids.k = nextId();
    const k = newStorageKey();
    keyedUrl = `/cdn/${ids.k}/${k}/new.txt`;
    await fs.mkdir(path.join(idDir(ids.k), k), { recursive: true });
    await fs.writeFile(path.join(idDir(ids.k), k, 'new.txt'), 'new');
    await insertRow(m, { id: ids.k, filename: 'new.txt', contentType: 'text/plain', url: keyedUrl });

    const r = await runCdnRekey();
    expect(r).toEqual({
      status: 'done',
      pending: 6,
      moved: 4,
      resumed: 1,
      missing: 1,
      skipped: 0,
      failed: 0,
    });

    // The photo: under a fresh key, and gone from the old path.
    const a = await row(ids.a);
    const aKey = storageKeyOfCdnUrl(a.url)!;
    expect(aKey).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a.url).toBe(`/cdn/${ids.a}/${aKey}/photo.webp`);
    expect(await tree(ids.a)).toEqual([`${aKey}/photo.webp`]);

    // The thumbnail: moved with its leftover, and the photo's pointer to it follows.
    const t = await row(ids.t);
    const tKey = storageKeyOfCdnUrl(t.url)!;
    expect(t.url).toBe(`/cdn/${ids.t}/${tKey}/thumb.webp`);
    expect(tKey).not.toBe(aKey);
    expect(await tree(ids.t)).toEqual([`${tKey}/.thumb.webp.compress.tmp`, `${tKey}/thumb.webp`]);
    expect(a.thumbnailUrl).toBe(t.url);

    // The forward's snapshot points at the new URL; the rest of it is as it was.
    const [f] = await db
      .select({ snap: schema.messages.forwardedAttachments })
      .from(schema.messages)
      .where(eq(schema.messages.id, forward));
    expect(f!.snap).toEqual([
      { id: ids.a.toString(), url: a.url, filename: 'photo.webp', contentType: 'image/webp', size: 11 },
      { id: '1', url: '/cdn/1/elsewhere.png', filename: 'elsewhere.png', contentType: 'image/png', size: 3 },
    ]);

    const d = await row(ids.d);
    const dKey = storageKeyOfCdnUrl(d.url)!;
    expect(d.url).toBe(`/cdn/${ids.d}/${dKey}/clip.mp4.zke`);
    expect(await tree(ids.d)).toEqual([`${dKey}/clip.mp4.zke`]);

    // No file: a keyed url all the same, and no folder made for it.
    const x = await row(ids.x);
    expect(x.url).toMatch(new RegExp(`^/cdn/${ids.x}/[A-Za-z0-9_-]{22}/pasted\\.webp$`));
    await expect(fs.stat(idDir(ids.x))).rejects.toThrow();

    // The encoded name keeps its encoding.
    const e = await row(ids.e);
    const eKey = storageKeyOfCdnUrl(e.url)!;
    expect(e.url).toBe(`/cdn/${ids.e}/${eKey}/my%20photo.webp`);
    expect(await tree(ids.e)).toEqual([`${eKey}/my photo.webp`]);

    // The interrupted move finishes with the key it had already used.
    expect((await row(ids.c)).url).toBe(`/cdn/${ids.c}/${crashKey}/image.webp`);
    expect(await tree(ids.c)).toEqual([`${crashKey}/image.webp`]);

    // Public and already-keyed files are left as they were.
    const [u] = await db
      .select({ avatarUrl: schema.users.avatarUrl })
      .from(schema.users)
      .where(eq(schema.users.id, owner));
    expect(u!.avatarUrl).toBe(`/cdn/${ids.v}/avatar.png`);
    expect(await tree(ids.v)).toEqual(['avatar.png']);
    expect((await row(ids.k)).url).toBe(keyedUrl);

    // Served: the old guessable URLs are 404s, the new ones work.
    expect((await app.request(`/cdn/${ids.t}/thumb.webp`)).status).toBe(404);
    expect((await app.request(`/cdn/${ids.a}/photo.webp`)).status).toBe(404);
    expect((await app.request(`/cdn/${ids.d}/clip.mp4.zke`)).status).toBe(404);
    const thumb = await app.request(t.url);
    expect(thumb.status).toBe(200);
    expect(await thumb.text()).toBe('thumb bytes');
    const photo = await app.request(a.url);
    expect(photo.status).toBe(200);
    expect(await photo.text()).toBe('photo bytes');
    const spaced = await app.request(e.url);
    expect(spaced.status).toBe(200);
    expect(await spaced.text()).toBe('spaced');
    expect((await app.request((await row(ids.c)).url)).status).toBe(200);
    const avatar = await app.request(`/cdn/${ids.v}/avatar.png`);
    expect(avatar.status).toBe(200);
    expect(await avatar.text()).toBe('avatar');
  });

  it('changes nothing on a second pass', async () => {
    const all = Object.values(ids);
    const snapshot = async () => ({
      rows: await db
        .select({ id: schema.attachments.id, url: schema.attachments.url, thumb: schema.attachments.thumbnailUrl })
        .from(schema.attachments)
        .where(inArray(schema.attachments.id, all))
        .orderBy(schema.attachments.id),
      forward: (
        await db
          .select({ snap: schema.messages.forwardedAttachments })
          .from(schema.messages)
          .where(eq(schema.messages.id, forward))
      )[0],
      files: await Promise.all(all.map((id) => tree(id))),
    });
    const before = await snapshot();
    const r = await runCdnRekey();
    expect(r).toEqual({
      status: 'done',
      pending: 0,
      moved: 0,
      resumed: 0,
      missing: 0,
      skipped: 0,
      failed: 0,
    });
    expect(await snapshot()).toEqual(before);
  });

  it('runs on one replica at a time: a pass that finds the job taken leaves everything', async () => {
    const { message } = await newMessage();
    const id = nextId();
    await legacyFile(id, 'photo.webp', 'p');
    await insertRow(message, { id, filename: 'photo.webp', url: `/cdn/${id}/photo.webp` });

    await client.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${CDN_REKEY_LOCK}, 0))`;
      const r = await runCdnRekey();
      expect(r.status).toBe('busy');
      expect(r.moved + r.missing + r.resumed).toBe(0);
    });
    expect((await row(id)).url).toBe(`/cdn/${id}/photo.webp`);
    expect(await tree(id)).toEqual(['photo.webp']);

    const r = await runCdnRekey();
    expect(r).toMatchObject({ status: 'done', moved: 1 });
    expect(storageKeyOfCdnUrl((await row(id)).url)).not.toBeNull();
  });

  it('waits for the lock of a file that is being compressed', async () => {
    const { message } = await newMessage();
    const id = nextId();
    await legacyFile(id, 'photo.webp', 'p');
    await insertRow(message, { id, filename: 'photo.webp', url: `/cdn/${id}/photo.webp` });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const compressing = withStoredFileLock(id, async () => {
      held();
      await gate;
    });
    await holding;

    const pass = runCdnRekey();
    await sleep(400);
    // Still blocked on the file's lock: nothing has moved.
    expect(await tree(id)).toEqual(['photo.webp']);
    expect((await row(id)).url).toBe(`/cdn/${id}/photo.webp`);

    release();
    await compressing;
    expect(await pass).toMatchObject({ status: 'done', moved: 1 });
    expect(storageKeyOfCdnUrl((await row(id)).url)).not.toBeNull();
  });

  it('stops between rows when asked, and the next pass picks it up', async () => {
    const { message } = await newMessage();
    const id = nextId();
    await legacyFile(id, 'photo.webp', 'p');
    await insertRow(message, { id, filename: 'photo.webp', url: `/cdn/${id}/photo.webp` });

    const stop = new AbortController();
    stop.abort();
    const r = await runCdnRekey({ signal: stop.signal });
    expect(r).toMatchObject({ status: 'stopped', moved: 0 });
    expect(await tree(id)).toEqual(['photo.webp']);

    expect(await runCdnRekey()).toMatchObject({ status: 'done', moved: 1 });
    expect(storageKeyOfCdnUrl((await row(id)).url)).not.toBeNull();
  });

  it('runs in the background after start, looks again after a pass that did work, and stops', async () => {
    const { message } = await newMessage();
    const id = nextId();
    await legacyFile(id, 'photo.webp', 'p');
    await insertRow(message, { id, filename: 'photo.webp', url: `/cdn/${id}/photo.webp` });
    const keyed = async (x: bigint) => storageKeyOfCdnUrl((await row(x)).url) !== null;
    const waitFor = async (x: bigint) => {
      for (let i = 0; i < 50 && !(await keyed(x)); i++) await sleep(100);
    };

    // Stopped before its first pass: nothing runs.
    const cancelled = startCdnRekey({ delayMs: 200 });
    await cancelled.stop();
    await sleep(400);
    expect(await keyed(id)).toBe(false);

    const handle = startCdnRekey({ delayMs: 0, retryMs: 300 });
    try {
      await waitFor(id);
      expect(await keyed(id)).toBe(true);
      // A keyless row written after that pass (a replica still on the
      // previous version, mid-upgrade) is picked up by the next one.
      const late = nextId();
      await legacyFile(late, 'photo.webp', 'p');
      await insertRow(message, { id: late, filename: 'photo.webp', url: `/cdn/${late}/photo.webp` });
      await waitFor(late);
      expect(await keyed(late)).toBe(true);
    } finally {
      await handle.stop();
    }
  });

  it.runIf(canShrinkPictures())(
    "compression doesn't stamp a row whose file an interrupted re-key moved, and does once it's re-keyed",
    async () => {
      const { message } = await newMessage();
      const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      // Old enough for the sweep, and big enough on paper to be worth it.
      const moved = nextId();
      const key = newStorageKey();
      await fs.mkdir(path.join(idDir(moved), key), { recursive: true });
      await fs.writeFile(path.join(idDir(moved), key, 'pic.png'), 'not really a png');
      await insertRow(message, {
        id: moved,
        filename: 'pic.png',
        contentType: 'image/png',
        size: 100_000,
        url: `/cdn/${moved}/pic.png`,
        createdAt: old,
      });
      const gone = nextId();
      await insertRow(message, {
        id: gone,
        filename: 'gone.png',
        contentType: 'image/png',
        size: 100_000,
        url: `/cdn/${gone}/gone.png`,
        createdAt: old,
      });

      await runCompressionSweep();
      // The file is there, under a key its row doesn't name yet: not looked at.
      expect((await row(moved)).compressedAt).toBeNull();
      // Nothing anywhere: settled as before.
      expect((await row(gone)).compressedAt).not.toBeNull();

      expect(await runCdnRekey()).toMatchObject({ status: 'done', resumed: 1, missing: 1 });
      expect((await row(moved)).url).toBe(`/cdn/${moved}/${key}/pic.png`);
      await runCompressionSweep();
      expect((await row(moved)).compressedAt).not.toBeNull();
    },
  );

  it.runIf(canShrinkPictures())('the compression sweep waits for the file lock the re-key holds', async () => {
    const { message } = await newMessage();
    const id = nextId();
    await legacyFile(id, 'pic.png', 'not really a png');
    await insertRow(message, {
      id,
      filename: 'pic.png',
      contentType: 'image/png',
      size: 100_000,
      url: `/cdn/${id}/pic.png`,
      createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
    });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const rekeying = withStoredFileLock(id, async () => {
      held();
      await gate;
    });
    await holding;

    let done = false;
    const sweep = runCompressionSweep().then(() => {
      done = true;
    });
    await sleep(400);
    expect(done).toBe(false);
    expect((await row(id)).compressedAt).toBeNull();

    release();
    await rekeying;
    await sweep;
    expect((await row(id)).compressedAt).not.toBeNull();
    // Leave nothing keyless behind for the passes after this test.
    await runCdnRekey();
  });

  it.runIf(canShrinkPictures())('admin compress waits for the file lock the re-key holds', async () => {
    const png = makePng(640, 480, () => [200, 40, 90]);
    const { message } = await newMessage();
    const id = nextId();
    const key = newStorageKey();
    await fs.mkdir(path.join(idDir(id), key), { recursive: true });
    await fs.writeFile(path.join(idDir(id), key, 'pic.png'), png);
    await insertRow(message, {
      id,
      filename: 'pic.png',
      contentType: 'image/png',
      size: png.length,
      url: `/cdn/${id}/${key}/pic.png`,
    });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const rekeying = withStoredFileLock(id, async () => {
      held();
      await gate;
    });
    await holding;

    let done = false;
    const compress = compressStorageItem(id).then((r) => {
      done = true;
      return r;
    });
    await sleep(400);
    expect(done).toBe(false);
    expect(await tree(id)).toEqual([`${key}/pic.png`]);

    release();
    await rekeying;
    expect((await compress).changed).toBe(true);
    expect((await row(id)).url).toBe(`/cdn/${id}/${key}/pic.webp`);
  });

  it.runIf(canShrinkPictures())(
    "admin compress doesn't copy a file's key into an avatar that only names its id",
    async () => {
      const png = makePng(640, 480, () => [10, 120, 220]);
      const { message } = await newMessage();
      const id = nextId();
      const key = newStorageKey();
      await fs.mkdir(path.join(idDir(id), key), { recursive: true });
      await fs.writeFile(path.join(idDir(id), key, 'pic.png'), png);
      const url = `/cdn/${id}/${key}/pic.png`;
      await insertRow(message, { id, filename: 'pic.png', contentType: 'image/png', size: png.length, url });

      // Anyone may point their avatar at any /cdn/ path. One user guessed the
      // id; another holds the real URL.
      const guesser = await createUser();
      const holder = await createUser();
      await db
        .update(schema.users)
        .set({ avatarUrl: `/cdn/${id}/pic.png` })
        .where(eq(schema.users.id, guesser));
      await db.update(schema.users).set({ avatarUrl: url }).where(eq(schema.users.id, holder));

      expect((await compressStorageItem(id)).changed).toBe(true);
      const users = await db
        .select({ id: schema.users.id, avatarUrl: schema.users.avatarUrl })
        .from(schema.users)
        .where(inArray(schema.users.id, [guesser, holder]));
      const avatarOf = (u: bigint) => users.find((x) => x.id === u)!.avatarUrl;
      expect(avatarOf(guesser)).toBe(`/cdn/${id}/pic.png`);
      expect(avatarOf(holder)).toBe(`/cdn/${id}/${key}/pic.webp`);
    },
  );

  // Last: it moves the covered mark around and puts it back.
  it('leaves a mark half an hour behind its start that later passes start from, and never lowers it', async () => {
    const readMark = async () =>
      (
        await db
          .select({ value: schema.instanceSettings.value })
          .from(schema.instanceSettings)
          .where(eq(schema.instanceSettings.key, CDN_REKEY_COVERED_SETTING))
      )[0]?.value ?? null;
    // Passes so far started from this file's range and computed marks below
    // it (today, less half an hour): none was written over it.
    expect(await readMark()).toBe(ID_BASE.toString());

    // A pass that starts on 2060-01-03 (this file's rows are from 2060-01-01
    // or -02) records how far it got. Only Date is faked, and nothing inside
    // the faked windows mints a snowflake: one from 2060 would leave the
    // generator waiting for that date for real.
    const day3 = Date.UTC(2060, 0, 3);
    vi.useFakeTimers({ toFake: ['Date'], now: day3 });
    try {
      expect(await runCdnRekey()).toMatchObject({ status: 'done', pending: 0 });
    } finally {
      vi.useRealTimers();
    }
    const day3Mark = minSnowflakeForDate(new Date(day3 - 30 * 60_000));
    expect(await readMark()).toBe(day3Mark.toString());

    // Below the mark is not looked at again.
    const { message } = await newMessage();
    const below = nextId();
    expect(below < day3Mark).toBe(true);
    await legacyFile(below, 'photo.webp', 'p');
    await insertRow(message, { id: below, filename: 'photo.webp', url: `/cdn/${below}/photo.webp` });
    expect(await runCdnRekey()).toMatchObject({ status: 'done', pending: 0, moved: 0 });
    expect((await row(below)).url).toBe(`/cdn/${below}/photo.webp`);

    // A higher mark another replica wrote while this pass ran is kept.
    await putMark(ID_BASE.toString());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const busy = withStoredFileLock(below, async () => {
      held();
      await gate;
    });
    await holding;
    vi.useFakeTimers({ toFake: ['Date'], now: day3 });
    try {
      const pass = runCdnRekey();
      await sleep(300);
      const higher = minSnowflakeForDate(new Date(Date.UTC(2060, 0, 5))).toString();
      await putMark(higher);
      release();
      await busy;
      expect(await pass).toMatchObject({ status: 'done', moved: 1 });
      expect(await readMark()).toBe(higher);
    } finally {
      vi.useRealTimers();
    }
    expect(storageKeyOfCdnUrl((await row(below)).url)).not.toBeNull();
  });
});
