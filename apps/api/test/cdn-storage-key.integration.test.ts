import { describe, it, expect, afterAll } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { errorHandler } from '../src/middleware';
import { cdnRouter, CDN_CACHE_CONTROL } from '../src/routes/cdn';
import { nextSnowflake } from '../src/snowflake';
import { exportGuild, importGuild } from '../src/services/guildBackup';
import {
  compressStorageItem,
  newStorageKey,
  parseCdnAttachmentId,
  saveUploadedFile,
  storageKeyOfCdnUrl,
} from '../src/services/uploads';
import { listStorageItems, measureStorage } from '../src/services/storageWeights';
import { createUser, createGuild, createChannel, createMessage, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';
import { canShrinkPictures } from '../src/lib/media';
import { gif as makeGif, png as makePng } from './helpers/pictures';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping cdn storage-key tests — no database reachable');
}

// The CDN is public-read by URL. Files saved now live at
// /cdn/<id>/<key>/<name> with a random key, and the API (which answers every
// /cdn request in dev, and Caddy's misses in production) must serve a keyed
// file ONLY at that exact URL: never at the guessable /cdn/<id>/<name>.
// Older keyless files keep working where they are. Everything it serves is
// `private` (browsers cache, Cloudflare doesn't).
describe.runIf(dbReady)('cdn: random storage keys + private caching', () => {
  const app = new Hono();
  app.route('/cdn', cdnRouter);
  app.onError(errorHandler);

  const dirs: string[] = [];
  const track = (id: bigint) => dirs.push(path.join(env.UPLOAD_DIR, id.toString()));

  afterAll(async () => {
    for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
    await cleanupAll();
    await closeDb();
  });

  async function newMessage(): Promise<bigint> {
    const owner = await createUser();
    const g = await createGuild(owner);
    const ch = await createChannel(g);
    return createMessage(ch, { authorId: owner, content: 'file' });
  }

  async function insertRow(
    messageId: bigint,
    s: { attachmentId: bigint; filename: string; contentType: string; size: number; url: string },
    extra: { isThumbnail?: boolean; thumbnailUrl?: string | null } = {},
  ) {
    await db.insert(schema.attachments).values({
      id: s.attachmentId,
      messageId,
      filename: s.filename,
      contentType: s.contentType,
      size: s.size,
      url: s.url,
      thumbnailUrl: extra.thumbnailUrl ?? null,
      isThumbnail: extra.isThumbnail ?? false,
    });
  }

  it('serves a keyed attachment at its stored URL only', async () => {
    const messageId = await newMessage();
    const saved = await saveUploadedFile(new File(['private notes'], 'notes.txt', { type: 'text/plain' }));
    track(saved.attachmentId);
    await insertRow(messageId, saved);
    const key = storageKeyOfCdnUrl(saved.url)!;
    expect(key).not.toBeNull();

    const res = await app.request(saved.url);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(CDN_CACHE_CONTROL);
    expect(res.headers.get('cache-control')).toMatch(/^private,/);
    expect(res.headers.get('content-type')).toBe('text/plain');
    expect(await res.text()).toBe('private notes');

    // The guessable keyless URL, another key, another name: all 404.
    expect((await app.request(`/cdn/${saved.attachmentId}/notes.txt`)).status).toBe(404);
    expect((await app.request(`/cdn/${saved.attachmentId}/${newStorageKey()}/notes.txt`)).status).toBe(404);
    expect((await app.request(`/cdn/${saved.attachmentId}/${key}/other.txt`)).status).toBe(404);

    // The admin storage preview sends "<key>/<name>" with the slash encoded.
    const viaEncodedSlash = await app.request(`/cdn/${saved.attachmentId}/${key}%2Fnotes.txt`);
    expect(viaEncodedSlash.status).toBe(200);
    expect(await viaEncodedSlash.text()).toBe('private notes');
  });

  it('keeps serving an older keyless attachment at its old URL', async () => {
    const messageId = await newMessage();
    const id = nextSnowflake();
    track(id);
    await fs.mkdir(path.join(env.UPLOAD_DIR, id.toString()), { recursive: true });
    await fs.writeFile(path.join(env.UPLOAD_DIR, id.toString(), 'old photo.txt'), 'legacy');
    await insertRow(messageId, {
      attachmentId: id,
      filename: 'old photo.txt',
      contentType: 'text/plain',
      size: 6,
      url: `/cdn/${id}/old%20photo.txt`,
    });

    const res = await app.request(`/cdn/${id}/old%20photo.txt`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(CDN_CACHE_CONTROL);
    expect(await res.text()).toBe('legacy');
    // A key that was never stored for it doesn't find it.
    expect((await app.request(`/cdn/${id}/${newStorageKey()}/old%20photo.txt`)).status).toBe(404);
  });

  it('serves a keyed avatar (no attachment row) only at its stored URL', async () => {
    const user = await createUser();
    const saved = await saveUploadedFile(
      new File([new Uint8Array([71, 73, 70, 56, 57, 97])], 'me.gif', { type: 'image/gif' }),
    );
    track(saved.attachmentId);
    await db.update(schema.users).set({ avatarUrl: saved.url }).where(eq(schema.users.id, user));

    const res = await app.request(saved.url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/gif');
    expect(res.headers.get('cache-control')).toBe(CDN_CACHE_CONTROL);
    expect((await app.request(`/cdn/${saved.attachmentId}/me.gif`)).status).toBe(404);
  });

  it('keeps serving an older keyless avatar at its old URL', async () => {
    const user = await createUser();
    const id = nextSnowflake();
    track(id);
    await fs.mkdir(path.join(env.UPLOAD_DIR, id.toString()), { recursive: true });
    await fs.writeFile(path.join(env.UPLOAD_DIR, id.toString(), 'old me.gif'), 'GIF89a');
    await db
      .update(schema.users)
      .set({ avatarUrl: `/cdn/${id}/old%20me.gif` })
      .where(eq(schema.users.id, user));

    const res = await app.request(`/cdn/${id}/old%20me.gif`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/gif');
    expect(res.headers.get('cache-control')).toBe(CDN_CACHE_CONTROL);
    expect(await res.text()).toBe('GIF89a');
    expect((await app.request(`/cdn/${id}/${newStorageKey()}/old%20me.gif`)).status).toBe(404);
  });

  // guildBackup reads an icon from its stored URL and restores it through
  // saveUploadedFile, so a keyed icon must survive the round trip: readable
  // on export, and stored again under a fresh key with its plain name.
  it('guild backups carry a keyed icon across export and import', async () => {
    const owner = await createUser();
    const g = await createGuild(owner);
    const bytes = new Uint8Array(makeGif(3, 2, 2));
    const saved = await saveUploadedFile(new File([bytes], 'server icon.gif', { type: 'image/gif' }));
    track(saved.attachmentId);
    await db.update(schema.guilds).set({ iconUrl: saved.url }).where(eq(schema.guilds.id, g));

    const backup = await exportGuild(g);
    expect(backup.images.icon).not.toBeNull();
    expect(Buffer.from(backup.images.icon!.dataBase64, 'base64').equals(Buffer.from(bytes))).toBe(true);
    expect(backup.images.icon!.contentType).toBe('image/gif');

    const { guildId: cloneId } = await importGuild(owner, backup);
    try {
      const [clone] = await db
        .select({ iconUrl: schema.guilds.iconUrl })
        .from(schema.guilds)
        .where(eq(schema.guilds.id, cloneId));
      const iconUrl = clone!.iconUrl!;
      const iconId = parseCdnAttachmentId(iconUrl)!;
      track(iconId);
      const key = storageKeyOfCdnUrl(iconUrl);
      expect(key).not.toBeNull();
      expect(key).not.toBe(storageKeyOfCdnUrl(saved.url));
      expect(iconUrl).toBe(`/cdn/${iconId}/${key}/server%20icon.gif`);

      const res = await app.request(iconUrl);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/gif');
      expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
    } finally {
      // Owned by `owner`, whose delete in cleanupAll is restricted while it exists.
      await db.delete(schema.guilds).where(eq(schema.guilds.id, cloneId));
    }
  });

  it.runIf(canShrinkPictures())('serves a server thumbnail at its keyed URL, not at /cdn/<id>/thumb.webp', async () => {
    const png = makePng(800, 600, () => [0, 90, 200]);
    const messageId = await newMessage();
    const saved = await saveUploadedFile(new File([new Uint8Array(png)], 'photo.png', { type: 'image/png' }), {
      makeServerThumbnail: true,
    });
    track(saved.attachmentId);
    const t = saved.thumbnail!;
    track(t.attachmentId);
    // Rows as routes/messages.ts writes them: the main + its own thumbnail row.
    await insertRow(messageId, saved, { thumbnailUrl: t.url });
    await insertRow(messageId, t, { isThumbnail: true });

    const res = await app.request(t.url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(res.headers.get('cache-control')).toBe(CDN_CACHE_CONTROL);
    expect((await app.request(`/cdn/${t.attachmentId}/thumb.webp`)).status).toBe(404);
    expect((await app.request(saved.url)).status).toBe(200);
  });

  it('lists a keyed file with its key so admin previews build a working URL', async () => {
    const name = `listing-${nextSnowflake()}.txt`;
    const saved = await saveUploadedFile(new File(['12345'], name, { type: 'text/plain' }));
    track(saved.attachmentId);
    await measureStorage(); // the last one is from before it
    const listing = await listStorageItems({ q: name });
    const item = listing.items.find((i) => i.id === saved.attachmentId.toString());
    expect(item).toBeDefined();
    const key = storageKeyOfCdnUrl(saved.url)!;
    expect(item!.filename).toBe(`${key}/${name}`);
    expect(item!.format).toBe('txt');
    expect(item!.sizeBytes).toBe(5);
    // The web admin panel builds /cdn/<id>/<encodeURIComponent(filename)>.
    expect(`/cdn/${item!.id}/${encodeURIComponent(item!.filename!)}`).toBe(
      `/cdn/${saved.attachmentId}/${key}%2F${name}`,
    );
  });

  it.runIf(canShrinkPictures())('admin compress keeps the key in the rewritten URL', async () => {
    const png = makePng(640, 480, () => [20, 160, 60]);
    // A keyed PNG on disk as an older client might have left it (the upload
    // path would already have converted it).
    const messageId = await newMessage();
    const id = nextSnowflake();
    const name = 'x'.repeat(250); // as long as one can be
    const key = newStorageKey();
    track(id);
    const dir = path.join(env.UPLOAD_DIR, id.toString(), key);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${name}.png`), png);
    await insertRow(messageId, {
      attachmentId: id,
      filename: `${name}.png`,
      contentType: 'image/png',
      size: png.length,
      url: `/cdn/${id}/${key}/${name}.png`,
    });

    const result = await compressStorageItem(id);
    expect(result.changed).toBe(true);
    const [row] = await db.select().from(schema.attachments).where(eq(schema.attachments.id, id));
    expect(row!.url).toBe(`/cdn/${id}/${key}/${name}.webp`);
    expect(row!.filename).toBe(`${name}.webp`);
    await expect(fs.stat(path.join(dir, `${name}.png`))).rejects.toThrow();
    const res = await app.request(row!.url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
  });

  it.runIf(canShrinkPictures())('admin compress of a thumbnail: its message still has one', async () => {
    const png = makePng(640, 480, () => [20, 160, 60]);
    const messageId = await newMessage();
    // As a bot could send them while zk-media wasn't there.
    const put = async (name: string, more: Parameters<typeof insertRow>[2]) => {
      const id = nextSnowflake();
      track(id);
      const url = `/cdn/${id}/${newStorageKey()}/${name}`;
      const file = path.join(env.UPLOAD_DIR, url.slice('/cdn/'.length));
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, png);
      await insertRow(messageId, { attachmentId: id, filename: name, contentType: 'image/png', size: png.length, url }, more);
      return { id, url };
    };
    const small = await put('small.png', { isThumbnail: true });
    const large = await put('pic.png', { thumbnailUrl: small.url });
    const other = await put('other.png', { thumbnailUrl: large.url });

    expect((await compressStorageItem(small.id)).changed).toBe(true);
    const thumbnailOf = async ({ id }: { id: bigint }) =>
      (await db.select().from(schema.attachments).where(eq(schema.attachments.id, id)))[0]!.thumbnailUrl;
    expect(await thumbnailOf(large)).toBe(small.url.replace(/png$/, 'webp'));
    expect(await thumbnailOf(other)).toBe(large.url);
    expect((await app.request((await thumbnailOf(large))!)).status).toBe(200);
  });
});
