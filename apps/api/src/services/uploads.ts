/**
 * Uploads service
 * ---------------
 * Helpers for saving user-uploaded files to disk and producing the
 * NewAttachmentInput records the message-create flow expects.
 *
 * Storage layout: ${UPLOAD_DIR}/<attachmentId>/<key>/<sanitized-filename>
 *
 *   The per-attachment directory means filenames can repeat without
 *   collision, and lets us nuke an attachment + its file with one rm -rf.
 *
 *   <key> is random (see newStorageKey) and is the only part of the URL
 *   nobody can guess: the id is mostly an upload timestamp and many names
 *   are fixed ("photo.jpg", "image.png", our own "thumb.webp"). The CDN is
 *   public-read, so without it a private image could be fetched by trying
 *   timestamps. Public files saved before the key existed (avatars, banners,
 *   emoji, stickers, server images) sit directly in <attachmentId>/ and keep
 *   working at their old URLs. Message attachments saved then are moved under
 *   a fresh key once, after boot (services/cdnRekey.ts).
 *
 *   Anything that moves or rewrites a stored file holds that file's lock
 *   (withStoredFileLock), so a move never interleaves with a rewrite.
 *
 * The URL stored on the attachment row is /cdn/<attachmentId>/<key>/<filename>.
 * In production Caddy serves /cdn/* directly off the volume; in dev the
 * routes/cdn.ts handler streams from disk.
 */

import { randomBytes } from 'node:crypto';
import { promises as fs, type Dirent } from 'node:fs';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { env } from '../env';
import { errors } from '../errors';
import { nextSnowflake } from '../snowflake';

/** A storage key: 16 CSPRNG bytes as base64url (22 characters). */
export const STORAGE_KEY_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** A fresh key for one stored file. 128 random bits: not guessable. */
export function newStorageKey(): string {
  return randomBytes(16).toString('base64url');
}

export function isStorageKey(s: string): boolean {
  return STORAGE_KEY_PATTERN.test(s);
}

/**
 * The public URL of a stored file. `key` is null only for files saved before
 * keys existed (their URL is /cdn/<id>/<name>).
 */
export function cdnUrlFor(attachmentId: bigint, key: string | null, filename: string): string {
  const name = encodeURIComponent(filename);
  return key ? `/cdn/${attachmentId}/${key}/${name}` : `/cdn/${attachmentId}/${name}`;
}

/** The storage key in a stored /cdn/<id>/<key>/<name> URL, or null for an
 *  older /cdn/<id>/<name> URL (or anything else). */
export function storageKeyOfCdnUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = /^\/cdn\/\d+\/([A-Za-z0-9_-]{22})\/[^/]+$/.exec(url);
  return m ? m[1]! : null;
}

/**
 * The directory that holds an attachment's file, given the URL stored with
 * it: <UPLOAD_DIR>/<id>/<key>, or <UPLOAD_DIR>/<id> for an older keyless URL.
 * For code that opens a file from an attachments row (row.filename is the
 * name inside this directory).
 */
export function storedFileDir(attachmentId: bigint, url: string | null | undefined): string {
  const key = storageKeyOfCdnUrl(url);
  const dir = path.join(env.UPLOAD_DIR, attachmentId.toString());
  return key ? path.join(dir, key) : dir;
}

/**
 * Where `filename` actually sits in an attachment's folder, whatever its row
 * says: <UPLOAD_DIR>/<id> for an older file, <UPLOAD_DIR>/<id>/<key> for a
 * keyed one, or null when it is in neither. Lets a caller that finds no file
 * at the row's location tell a file that is gone from one that a move left
 * under a key the row doesn't name yet (an interrupted re-key, cdnRekey.ts).
 */
export async function findStoredFileDir(
  attachmentId: bigint,
  filename: string,
): Promise<string | null> {
  const idDir = path.join(env.UPLOAD_DIR, attachmentId.toString());
  let entries: Dirent[];
  try {
    entries = await fs.readdir(idDir, { withFileTypes: true });
  } catch {
    return null;
  }
  if (entries.some((e) => !e.isDirectory() && e.name === filename)) return idDir;
  for (const e of entries) {
    if (!e.isDirectory() || !isStorageKey(e.name)) continue;
    try {
      if ((await fs.stat(path.join(idDir, e.name, filename))).isFile()) {
        return path.join(idDir, e.name);
      }
    } catch {
      // not in this one
    }
  }
  return null;
}

type Db = typeof import('../db').db;
/** A transaction from db.transaction (what withStoredFileLock hands over). */
export type StoredFileTx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * Run `fn` holding the lock of one stored file (everything under
 * <UPLOAD_DIR>/<attachmentId>/), inside a transaction it can use.
 *
 * Everything that moves a stored file or rewrites it in place takes this
 * lock: the re-key that moves older attachments under a key (cdnRekey.ts),
 * the compression sweep (imageCompression.ts) and admin compress (below).
 * Without it a compress that read the file at its old path could write the
 * result back there after the re-key had moved it, putting a copy at the
 * guessable URL again, or stamp the row compressed for a file it never found.
 *
 * It is a transaction-scoped Postgres advisory lock, so every API replica
 * agrees on it and a crash releases it. Callers must keep `fn` short: it
 * holds a pooled connection for as long as it runs.
 */
export async function withStoredFileLock<T>(
  attachmentId: bigint,
  fn: (tx: StoredFileTx) => Promise<T>,
): Promise<T> {
  const { db } = await import('../db');
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'cdnfile:' + attachmentId.toString()}, 0))`,
    );
    return fn(tx);
  });
}

export interface SavedFile {
  /** Snowflake id assigned to this attachment. Use as the row id. */
  attachmentId: bigint;
  /** Sanitized filename — what was actually written to disk. */
  filename: string;
  /** Absolute path on disk. Used internally; do NOT serialize to clients. */
  diskPath: string;
  contentType: string;
  size: number;
  /** Public URL to put in the attachment row. */
  url: string;
  /** Image dimensions, set if the file appears to be an image. v1 leaves these null. */
  width: number | null;
  height: number | null;
}

/**
 * Validate and write a single uploaded File to disk. Throws AppError on
 * validation failure (size, suspicious filename); throws Error otherwise.
 */
/**
 * Defense-in-depth at the upload boundary. The CDN serve path
 * (routes/cdn.ts) already gates inline serving on an allow-list and
 * forces attachment-disposition + octet-stream for anything outside
 * it, but ALSO normalizing the stored content-type here means any
 * future code path that reads `attachments.contentType` (e.g. a
 * webhook embed, a search-result thumbnail, a future "preview"
 * endpoint) can't be fooled by an attacker-declared text/html on a
 * .png. Belt and suspenders.
 *
 * Strategy: trust the file extension over the client-declared MIME.
 * Clients have no business uploading a .png with Content-Type
 * application/javascript, and the only legitimate reason to send a
 * surprising MIME is the rare correctly-typed-but-extension-less
 * upload — which gets octet-stream anyway. For known-safe extensions
 * we pin the content-type to the canonical one; for unknown
 * extensions we fall back to octet-stream regardless of what the
 * client claimed.
 */
function normalizeContentType(filename: string, claimed: string): string {
  const lower = filename.toLowerCase();
  // Image types
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.avif')) return 'image/avif';
  // Audio (voice messages are .webm or .ogg from MediaRecorder)
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.ogg') || lower.endsWith('.oga')) return 'audio/ogg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.aac')) return 'audio/aac';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.webm')) {
    // .webm covers both audio and video; trust the client's claim
    // here but only between the two valid types. A prefix match, not
    // equality: browsers declare a recorded voice note WITH its codec
    // ("audio/webm;codecs=opus"), which an exact compare filed as
    // video/webm. MIME types are case-insensitive.
    return claimed.toLowerCase().startsWith('audio/webm') ? 'audio/webm' : 'video/webm';
  }
  // Video
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  // Documents the CDN can safely inline
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.txt') || lower.endsWith('.log') || lower.endsWith('.md')) {
    return 'text/plain';
  }
  // Everything else — including the dangerous-to-render types — gets
  // octet-stream. The CDN's inline-safe allow-list excludes this so
  // browsers will download rather than execute, regardless of what
  // the upload client claimed.
  return 'application/octet-stream';
}

export async function saveUploadedFile(
  file: File,
  opts: {
    encryptedThumb?: File | null;
    makeServerThumbnail?: boolean;
    /** Who is uploading — enables the admin-configured per-tier size cap
     *  (min(env, configured cap for the uploader's membership tier)). Omitted
     *  (webhooks, emojis/stickers, guild assets) → the env cap applies. */
    uploaderId?: bigint | null;
    /** Pre-resolved per-tier cap (MB). When set, the subscription read is
     *  skipped entirely — used by callers saving MANY files for the same
     *  uploader in one request (e.g. a multi-photo message) so the tier is
     *  looked up once instead of per file. Already min'd against the env
     *  ceiling by uploadCapMbForTier, so the env clamp is preserved. */
    capMbOverride?: number;
  } = {},
): Promise<SavedFile & { thumbnail: SavedFile | null }> {
  // Per-file size cap. env.MAX_UPLOAD_SIZE_MB is the hard ceiling; when we
  // know who's uploading, the admin-configured per-tier cap can lower it.
  // The lookup is fail-open ON PURPOSE: a settings/subscription read hiccup
  // must degrade to the env cap, never block uploads outright.
  let capMb = env.MAX_UPLOAD_SIZE_MB;
  if (opts.capMbOverride != null) {
    // Caller already resolved the cap (fail-open to env on their side) and is
    // saving multiple files for the same uploader — skip the per-file read.
    capMb = opts.capMbOverride;
  } else if (opts.uploaderId != null) {
    try {
      const monetization = await import('./monetization');
      const subs = await import('./subscriptions');
      const sub = await subs.getEffectiveSubscription(opts.uploaderId);
      capMb = await monetization.uploadCapMbForTier(sub?.tier ?? 'free');
    } catch (err) {
      console.error('[uploads] per-tier cap lookup failed; falling back to env cap:', err);
      capMb = env.MAX_UPLOAD_SIZE_MB;
    }
  }
  const maxBytes = capMb * 1024 * 1024;
  if (file.size > maxBytes) {
    throw errors.payloadTooLarge(`file "${file.name}" exceeds ${capMb} MB limit`);
  }
  if (file.size === 0) {
    throw errors.badRequest(`file "${file.name}" is empty`);
  }

  let safeName = sanitizeFilename(file.name || 'untitled');

  // Optional per-video size cap (0 = off). Checked from file.size before we
  // read the bytes, using the extension/MIME-derived type — so a single large
  // clip can be rejected without lowering the overall MAX_UPLOAD_SIZE_MB.
  //
  // E2EE uploads arrive as opaque `.zke` ciphertext declared
  // application/octet-stream, so the plain extension check never fired on them
  // and encrypted video skipped this cap entirely. The server can't read those
  // bytes — but it doesn't need to: SIZE needs no key, and every client
  // preserves the original name ahead of the suffix ("video.mov.zke"), so the
  // INNER extension identifies the payload.
  //
  // WARNING: that inner name is CLIENT-SUPPLIED and therefore SPOOFABLE.
  // Anyone can name a huge clip "notes.txt.zke" and dodge this check (they
  // still hit MAX_UPLOAD_SIZE_MB above, which is the real backstop). That is
  // acceptable for a storage cap, where the worst case is a missed
  // enforcement. NEVER treat the inner extension as evidence of what an
  // encrypted blob actually contains for anything security-relevant.
  if (env.MAX_VIDEO_UPLOAD_SIZE_MB > 0) {
    const isE2ee = /\.zke$/i.test(safeName);
    const earlyType = isE2ee
      ? // Peek at the inner extension. The claimed type is octet-stream for
        // every .zke and so can't disambiguate a bare `.webm` (audio or
        // video?) — we resolve that one to AUDIO deliberately, so an
        // encrypted voice note can never be rejected by a *video* cap.
        // Under-enforcing is the safe direction for an advisory cap.
        normalizeContentType(safeName.replace(/\.zke$/i, ''), 'audio/webm')
      : normalizeContentType(safeName, file.type || '');
    // AES-GCM ciphertext is plaintext-length plus a fixed 28-byte envelope
    // (iv 12 || ct || tag 16 — see apps/web/src/lib/e2ee.ts, byte-identical on
    // iOS/Android). Allow a 1 KiB cushion on the encrypted path so a video
    // that was legitimately just under the cap in the clear is never rejected
    // for its own encryption overhead — and so a future envelope tweak can't
    // quietly reintroduce that. 1 KiB is noise against an MB-scale cap.
    const videoMaxBytes =
      env.MAX_VIDEO_UPLOAD_SIZE_MB * 1024 * 1024 + (isE2ee ? 1024 : 0);
    if (/^video\//i.test(earlyType) && file.size > videoMaxBytes) {
      throw errors.payloadTooLarge(
        `video "${file.name}" exceeds the ${env.MAX_VIDEO_UPLOAD_SIZE_MB} MB video limit`,
      );
    }
  }

  const attachmentId = nextSnowflake();
  // Its own key, so the URL can't be guessed from the id (header comment).
  const storageKey = newStorageKey();

  // Read the bytes up front. For files <100MB this is fine in one shot;
  // very large uploads would benefit from a real stream but Hono gives us
  // a Blob/File so we'd need to switch to a multipart streaming parser
  // in stage 6+ if files get bigger. We read BEFORE creating any on-disk
  // directory so the decompression-bomb guard below can reject without
  // leaving a stray dir behind (a flood of bombs would otherwise spray
  // empty directories / exhaust inodes).
  let buf: Buffer = Buffer.from(await file.arrayBuffer());
  let contentType = normalizeContentType(safeName, file.type || '');
  let width: number | null = null;
  let height: number | null = null;

  // Decompression-bomb guard: a tiny file can declare an enormous pixel
  // count that would OOM sharp on decode (and every client on view).
  // Reject abusive images from the HEADER, before we decode or store
  // anything. Only raster images are checked; non-images are opaque blobs
  // we never decode. See assertImageWithinPixelLimit for the cap rationale.
  if (/^image\//i.test(contentType)) {
    await assertImageWithinPixelLimit(buf);
  }

  const dir = path.join(env.UPLOAD_DIR, attachmentId.toString(), storageKey);
  await fs.mkdir(dir, { recursive: true });

  // Server-side WebP backstop. Clients are expected to compress + convert
  // to WebP before upload; this catches anything that didn't (a different
  // client, a direct API call, or a client whose compression was skipped).
  // We only touch NON-WebP raster images, so the common path — an already
  // client-compressed WebP — incurs ZERO server CPU here. Best-effort:
  // any failure (sharp missing, decode error, no size win) just stores
  // the original bytes unchanged.
  // Gate on the NORMALIZED contentType (extension-derived), not the raw
  // client-supplied file.type — so a PNG/JPEG uploaded with a wrong or empty
  // Content-Type still gets the 1920px downscale + WebP re-encode instead of
  // being stored at full resolution.
  if (/^image\/(jpeg|png)$/i.test(contentType)) {
    const webp = await encodeWebp(buf, { maxDim: 1920, quality: 80 });
    if (webp && webp.data.length < buf.length) {
      buf = webp.data;
      safeName = `${safeName.replace(/\.[^.]+$/, '')}.webp`;
      contentType = 'image/webp';
      width = webp.width;
      height = webp.height;
    }
  }

  // Always record pixel dims for a raster image so every client can reserve the
  // layout box (no reflow-on-load that jars a scrolling message list). The
  // re-encode branch above already set them for jpeg/png; an already-webp
  // upload (the common client-compressed path) skips it, so read the header
  // here — sharp.metadata() parses dims WITHOUT decoding pixels, so it's cheap.
  // Clients also send dims (attachmentsMeta) as the primary source; this is the
  // backstop for uploads that don't (a direct API call, another client).
  if (width === null && /^image\//i.test(contentType)) {
    const sharp = await loadSharp();
    if (sharp) {
      try {
        const meta = await sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
        if (meta.width && meta.height) {
          width = meta.width;
          height = meta.height;
        }
      } catch {
        // best-effort — no dims just means the client-sent dims (or none) win
      }
    }
  }

  const diskPath = path.join(dir, safeName);
  await fs.writeFile(diskPath, buf);

  // Inline thumbnail (its OWN attachment id/dir/row so the CDN can serve it +
  // GC keeps it referenced). Two sources:
  //  • E2EE: the client already made + encrypted a thumbnail (.zke) — save it
  //    verbatim (it's octet-stream, so the recursive save skips image work).
  //  • non-E2EE image: generate a ~480px webp from the bytes we already have.
  // Either way it's saved via a nested saveUploadedFile (no further nesting),
  // which gives it its own id AND its own random key: "thumb.webp" is the
  // same name every time, so the key is what keeps its URL unguessable.
  let thumbnail: SavedFile | null = null;
  if (opts.encryptedThumb) {
    thumbnail = await saveUploadedFile(opts.encryptedThumb);
  } else if (opts.makeServerThumbnail && /^image\//i.test(contentType)) {
    const thumb = await encodeWebp(buf, { maxDim: 480, quality: 70 });
    if (thumb) {
      thumbnail = await saveUploadedFile(
        new File([thumb.data], 'thumb.webp', { type: 'image/webp' }),
      );
    }
  }

  return {
    attachmentId,
    filename: safeName,
    diskPath,
    contentType,
    size: buf.length,
    url: cdnUrlFor(attachmentId, storageKey, safeName),
    width,
    height,
    thumbnail,
  };
}

/**
 * Replace path separators, control chars, and other dangerous bytes with
 * underscores. Also trims length so a pathological filename can't blow up
 * directory traversal protections.
 */
export function sanitizeFilename(input: string): string {
  // Drop any path components — even ones that look benign (".." / "/foo").
  const base = input.split(/[\\/]/).pop() ?? '';
  // Replace runs of disallowed characters with underscore.
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f<>:"|?*\\/]+/g, '_')
    .replace(/^\.+/, '_') // no leading dot — refuse hidden files
    .trim();
  const final = cleaned.length === 0 ? 'untitled' : cleaned;
  // Cap at 255 (FAT32-style limit; any modern fs will accept this).
  return final.length > 255 ? final.slice(0, 255) : final;
}

/**
 * Open an attachment for streaming back to a client. Returns null if the
 * file is missing on disk (e.g. row exists but file was nuked manually).
 * `key` is the storage key from the URL (null for an older keyless file);
 * `filename` may also be given as "<key>/<name>", relative to the
 * attachment's directory.
 */
export async function openAttachmentForRead(
  attachmentId: bigint,
  filename: string,
  key: string | null = null,
): Promise<{ stream: NodeJS.ReadableStream; size: number } | null> {
  if (key !== null && !isStorageKey(key)) return null;
  const idDir = path.resolve(env.UPLOAD_DIR, attachmentId.toString());
  const diskPath = key ? path.resolve(idDir, key, filename) : path.resolve(idDir, filename);
  // Defense-in-depth: filenames are sanitized at upload and callers validate
  // against DB-stored values, but refuse any resolved path that escapes this
  // attachment's own directory regardless — guards against a future
  // unsanitized DB write.
  if (!diskPath.startsWith(idDir + path.sep)) return null;
  try {
    const stat = await fs.stat(diskPath);
    if (!stat.isFile()) return null;
    // Use a regular stream — no need to load the full file into memory.
    const { createReadStream } = await import('node:fs');
    return { stream: createReadStream(diskPath), size: stat.size };
  } catch {
    return null;
  }
}

/** Best-effort delete of an attachment's on-disk file. Doesn't throw on miss. */
export async function deleteAttachmentFile(attachmentId: bigint): Promise<void> {
  const dir = path.join(env.UPLOAD_DIR, attachmentId.toString());
  try {
    await fs.rm(dir, { recursive: true, force: true });
  } catch {
    // Already gone, or permission issue. Surfacing the error here would
    // poison every message-delete cleanup; just swallow.
  }
}

/**
 * Extract the attachment id from a `/cdn/<id>/<key>/<filename>` (or older
 * `/cdn/<id>/<filename>`) URL. Returns
 * null if the URL doesn't match the expected shape. Used by replace-
 * style endpoints (avatar/banner/guild-icon/guild-banner) so the old
 * file on disk can be cleaned up after the row's URL column rotates
 * to a new attachment id.
 *
 * Without this cleanup every avatar change leaves the previous file
 * behind on disk forever. For a user who cycles through avatars
 * occasionally that's bounded waste, but a malicious user could
 * upload-replace in a loop and balloon the volume.
 */
export function parseCdnAttachmentId(url: string | null | undefined): bigint | null {
  if (!url) return null;
  // Shape: /cdn/<digits>/<anything>. We only need the leading digit
  // run after /cdn/.
  const m = /^\/cdn\/(\d+)\//.exec(url);
  if (!m) return null;
  try {
    return BigInt(m[1]!);
  } catch {
    return null;
  }
}

/**
 * Periodic GC sweep that deletes on-disk attachment directories
 * that are unreferenced by any entity AND older than the grace
 * period. Source of orphans:
 *
 *   - Pre-create event image uploads where the user abandoned the
 *     form (the file was saved but no event was created to claim it).
 *   - Any future "upload-then-attach" flow where the attach step
 *     fails or is skipped.
 *
 * The on-disk layout is `${UPLOAD_DIR}/<snowflake>/<key>/<filename>` (older
 * files: `${UPLOAD_DIR}/<snowflake>/<filename>`). Every referenced URL starts
 * `/cdn/<snowflake>/`, so the snowflake is the canonical id we cross-reference.
 *
 * Grace period (1 hour) protects in-flight uploads — a user might
 * upload, fill out a form for 10 minutes, then submit. Without the
 * grace window, the GC could race against their successful claim
 * and delete the just-uploaded file before the entity update commits.
 *
 * The referenced set comes from:
 *   - users.avatarUrl, users.bannerUrl
 *   - guilds.iconUrl, guilds.bannerUrl
 *   - guildMembers.avatarUrl  (per-guild override)
 *   - scheduledEvents.imageUrl
 *   - guildEmojis.url
 *   - stickers.url
 *   - webhooks.avatarUrl
 *   - channels.dmIconUrl
 *   - attachments.url  (message attachments — counted only while the owning
 *                       message AND its channel are live; a soft-deleted
 *                       channel/message releases its media for reclamation)
 *
 * Per-entry errors logged but don't poison the batch.
 */
/**
 * Storage category — what a stored file is used for. Mirrors the
 * URL-bearing columns we scan. "unused" = not referenced anywhere.
 */
export type StorageCategory =
  | 'attachment'
  | 'avatar'
  | 'banner'
  | 'emoji'
  | 'sticker'
  | 'other'
  | 'unused';

/**
 * Build a map of attachment id (string) -> category for every file
 * currently referenced anywhere in the DB. Shared by the GC sweep and
 * the admin storage listing so "unused" and the category labels are
 * computed identically. First reference wins if a file is somehow
 * referenced by more than one column.
 */
async function buildReferencedAttachmentMap(): Promise<Map<string, StorageCategory>> {
  const { db, schema } = await import('../db');
  const { and, eq, isNull } = await import('drizzle-orm');
  const map = new Map<string, StorageCategory>();
  const setIf = (id: string, cat: StorageCategory) => {
    if (!map.has(id)) map.set(id, cat);
  };

  // attachments table: each row references a chat-message file. A file counts
  // as referenced only while its message AND the message's channel are still
  // live (not soft-deleted). Deleting a channel soft-deletes it (and its
  // threads) but leaves the message + attachment rows intact for reply-chain
  // integrity; without this join those files would report "in use" forever and
  // never be reclaimable. Joining through messages→channels and filtering on
  // deletedAt makes deleted-channel (and deleted-message) media show as unused
  // and become GC-eligible.
  const attRows = await db
    .select({ id: schema.attachments.id })
    .from(schema.attachments)
    .innerJoin(schema.messages, eq(schema.messages.id, schema.attachments.messageId))
    .innerJoin(schema.channels, eq(schema.channels.id, schema.messages.channelId))
    .where(and(isNull(schema.messages.deletedAt), isNull(schema.channels.deletedAt)));
  for (const r of attRows) setIf(r.id.toString(), 'attachment');

  // URL-bearing columns, each tagged with the category it represents.
  type Puller = {
    cat: StorageCategory;
    run: () => Promise<Array<{ url: string | null }>>;
  };
  const pullers: Puller[] = [
    { cat: 'avatar', run: () => db.select({ url: schema.users.avatarUrl }).from(schema.users) },
    { cat: 'banner', run: () => db.select({ url: schema.users.bannerUrl }).from(schema.users) },
    { cat: 'other', run: () => db.select({ url: schema.guilds.iconUrl }).from(schema.guilds) },
    { cat: 'banner', run: () => db.select({ url: schema.guilds.bannerUrl }).from(schema.guilds) },
    { cat: 'avatar', run: () => db.select({ url: schema.guildMembers.avatarUrl }).from(schema.guildMembers) },
    { cat: 'other', run: () => db.select({ url: schema.scheduledEvents.imageUrl }).from(schema.scheduledEvents) },
    { cat: 'emoji', run: () => db.select({ url: schema.guildEmojis.url }).from(schema.guildEmojis) },
    { cat: 'sticker', run: () => db.select({ url: schema.stickers.url }).from(schema.stickers) },
    { cat: 'avatar', run: () => db.select({ url: schema.webhooks.avatarUrl }).from(schema.webhooks) },
    { cat: 'other', run: () => db.select({ url: schema.channels.dmIconUrl }).from(schema.channels) },
  ];
  for (const p of pullers) {
    try {
      const rows = await p.run();
      for (const r of rows) {
        const id = parseCdnAttachmentId(r.url);
        if (id) setIf(id.toString(), p.cat);
      }
    } catch (err) {
      console.warn('attachment scan: URL puller failed', err);
    }
  }
  return map;
}

/** Set of referenced ids (used by the GC sweep). */
async function buildReferencedAttachmentSet(): Promise<Set<string>> {
  return new Set((await buildReferencedAttachmentMap()).keys());
}

/**
 * Map of attachment-id → owning guild-id, so the admin storage manager can
 * filter files by server. Covers message attachments (via channel→guild) and
 * guild-scoped assets (icon/banner/emoji/sticker/member-avatar/event image).
 * Global files (user avatars/banners, DM attachments, webhook avatars) have no
 * guild and are simply absent from this map.
 */
async function buildAttachmentGuildMap(): Promise<Map<string, string>> {
  const { db, schema } = await import('../db');
  const { eq } = await import('drizzle-orm');
  const m = new Map<string, string>();
  const set = (id: string, gid: bigint | null) => {
    if (gid != null && !m.has(id)) m.set(id, gid.toString());
  };

  // Message attachments → channel → guild (DM channels have a null guildId).
  const att = await db
    .select({ id: schema.attachments.id, guildId: schema.channels.guildId })
    .from(schema.attachments)
    .innerJoin(schema.messages, eq(schema.messages.id, schema.attachments.messageId))
    .innerJoin(schema.channels, eq(schema.channels.id, schema.messages.channelId));
  for (const r of att) set(r.id.toString(), r.guildId);

  // Guild-scoped assets, by parsing the CDN id out of each URL column.
  type GP = { run: () => Promise<Array<{ url: string | null; guildId: bigint | null }>> };
  const pullers: GP[] = [
    { run: () => db.select({ url: schema.guilds.iconUrl, guildId: schema.guilds.id }).from(schema.guilds) },
    { run: () => db.select({ url: schema.guilds.bannerUrl, guildId: schema.guilds.id }).from(schema.guilds) },
    { run: () => db.select({ url: schema.guildEmojis.url, guildId: schema.guildEmojis.guildId }).from(schema.guildEmojis) },
    { run: () => db.select({ url: schema.stickers.url, guildId: schema.stickers.guildId }).from(schema.stickers) },
    { run: () => db.select({ url: schema.guildMembers.avatarUrl, guildId: schema.guildMembers.guildId }).from(schema.guildMembers) },
    { run: () => db.select({ url: schema.scheduledEvents.imageUrl, guildId: schema.scheduledEvents.guildId }).from(schema.scheduledEvents) },
  ];
  for (const p of pullers) {
    try {
      const rows = await p.run();
      for (const r of rows) {
        const id = parseCdnAttachmentId(r.url);
        if (id) set(id.toString(), r.guildId);
      }
    } catch (err) {
      console.warn('guild-map puller failed', err);
    }
  }
  return m;
}

async function dirSizeBytes(dirPath: string, depth = 1): Promise<number> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  let total = 0;
  let names: string[];
  try {
    names = await fs.readdir(dirPath);
  } catch {
    return 0;
  }
  for (const name of names) {
    try {
      const st = await fs.stat(path.join(dirPath, name));
      if (st.isFile()) total += st.size;
      // Keyed files sit one directory down (<id>/<key>/<name>).
      else if (st.isDirectory() && depth > 0) {
        total += await dirSizeBytes(path.join(dirPath, name), depth - 1);
      }
    } catch {
      // skip
    }
  }
  return total;
}

/**
 * The file stored in an attachment directory, as a path relative to it:
 * "<key>/<name>", or "<name>" for a file saved before keys. Null when there
 * is none. Skips dotfiles (a compress temp file); saved names never start
 * with a dot.
 */
async function storedFileRelPath(dirPath: string): Promise<string | null> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const legacy = entries.find((e) => e.isFile() && !e.name.startsWith('.'));
  if (legacy) return legacy.name;
  for (const e of entries) {
    if (!e.isDirectory() || !isStorageKey(e.name)) continue;
    try {
      const inner = await fs.readdir(path.join(dirPath, e.name), { withFileTypes: true });
      const file = inner.find((x) => x.isFile() && !x.name.startsWith('.'));
      if (file) return `${e.name}/${file.name}`;
    } catch {
      // unreadable — try the next one
    }
  }
  return null;
}

/**
 * Heuristic: is this file already in a space-efficient (lossy-
 * compressed) image format? true = jpg/webp/avif, false = png/gif/bmp/
 * tiff (lossless or uncompressed — candidates for compression), null =
 * not an image we reason about.
 */
function compressionState(format: string | null): boolean | null {
  if (!format) return null;
  const f = format.toLowerCase();
  if (['jpg', 'jpeg', 'webp', 'avif'].includes(f)) return true;
  if (['png', 'gif', 'bmp', 'tiff', 'tif'].includes(f)) return false;
  return null;
}

const PAGE_SIZE = 50;

export interface StorageItem {
  /** Attachment snowflake id (string — may exceed JS safe int). */
  id: string;
  /** The stored file, relative to the attachment dir: "<key>/<name>", or
   *  "<name>" for a file saved before keys. Admin clients build the preview
   *  URL as /cdn/<id>/<filename>, which is why the key stays in it. */
  filename: string | null;
  /** Lowercased file extension (no dot), or null. */
  format: string | null;
  /** Format-based compression heuristic (see compressionState). */
  compressed: boolean | null;
  /** What the file is used for. */
  category: StorageCategory;
  /** On-disk size of the attachment directory, in bytes. */
  sizeBytes: number;
  /** Last-modified time (ms epoch) — approx upload / last-written time. */
  mtimeMs: number;
  /** True if still referenced somewhere in the DB. */
  referenced: boolean;
  /** Owning guild id (message attachments via channel, or guild assets), or
   *  null for global files (user avatars/banners, DM attachments, webhooks). */
  guildId: string | null;
}

export interface StorageListing {
  items: StorageItem[];
  page: number;
  pageSize: number;
  /** Count of items matching the current category filter. */
  total: number;
  /** On-disk bytes of the items matching the current filters (incl. guild). */
  filteredBytes: number;
  /** Overall totals across ALL categories (for the summary line). */
  totalBytes: number;
  totalCount: number;
  unusedBytes: number;
  unusedCount: number;
  /** Item count per category (across everything, unfiltered). */
  categoryCounts: Record<StorageCategory, number>;
}

/**
 * Enumerate on-disk attachment directories with size, category, and
 * compression state. Supports category filtering, sort, and 50-per-page
 * pagination. Powers the admin storage manager.
 */
interface StorageScan {
  all: StorageItem[];
  totalBytes: number;
  totalCount: number;
  unusedBytes: number;
  unusedCount: number;
  categoryCounts: Record<StorageCategory, number>;
}

// Short-lived cache of the full disk scan. The scan walks every upload
// directory (stat + readdir each) AND queries every URL-bearing table
// to build the referenced-map — expensive with many files. The admin
// UI hits this repeatedly while paging/filtering/sorting, all of which
// operate on the SAME underlying snapshot, so we cache the snapshot for
// a few seconds and serve those interactions from memory. Mutations
// (delete/compress/gc) call invalidateStorageScan() to force a refresh.
let storageScanCache: { at: number; data: StorageScan } | null = null;
const STORAGE_SCAN_TTL_MS = 20_000;

export function invalidateStorageScan(): void {
  storageScanCache = null;
}

async function scanStorage(): Promise<StorageScan> {
  const now = Date.now();
  if (storageScanCache && now - storageScanCache.at < STORAGE_SCAN_TTL_MS) {
    return storageScanCache.data;
  }
  const fs = await import('node:fs/promises');
  const path = await import('node:path');

  const emptyCounts: Record<StorageCategory, number> = {
    attachment: 0, avatar: 0, banner: 0, emoji: 0, sticker: 0, other: 0, unused: 0,
  };

  let entries: string[];
  try {
    entries = await fs.readdir(env.UPLOAD_DIR);
  } catch {
    const empty: StorageScan = {
      all: [], totalBytes: 0, totalCount: 0, unusedBytes: 0, unusedCount: 0,
      categoryCounts: emptyCounts,
    };
    storageScanCache = { at: now, data: empty };
    return empty;
  }

  const refMap = await buildReferencedAttachmentMap();
  const guildMap = await buildAttachmentGuildMap();
  const all: StorageItem[] = [];
  let totalBytes = 0;
  let unusedBytes = 0;
  let unusedCount = 0;
  const categoryCounts = { ...emptyCounts };

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue; // skip stray non-snowflake names
    const dirPath = path.join(env.UPLOAD_DIR, entry);
    let stat;
    try {
      stat = await fs.stat(dirPath);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;

    const sizeBytes = await dirSizeBytes(dirPath);
    const filename = await storedFileRelPath(dirPath);
    const cat: StorageCategory = refMap.get(entry) ?? 'unused';
    const isReferenced = cat !== 'unused';
    const dot = filename ? filename.lastIndexOf('.') : -1;
    const format = dot > -1 ? filename!.slice(dot + 1).toLowerCase() : null;

    totalBytes += sizeBytes;
    categoryCounts[cat] += 1;
    if (!isReferenced) {
      unusedBytes += sizeBytes;
      unusedCount += 1;
    }
    all.push({
      id: entry,
      filename,
      format,
      compressed: compressionState(format),
      category: cat,
      sizeBytes,
      mtimeMs: stat.mtime.getTime(),
      referenced: isReferenced,
      guildId: guildMap.get(entry) ?? null,
    });
  }

  const data: StorageScan = {
    all, totalBytes, totalCount: all.length, unusedBytes, unusedCount, categoryCounts,
  };
  storageScanCache = { at: now, data };
  return data;
}

export async function listStorageItems(opts?: {
  page?: number;
  category?: StorageCategory | 'all';
  sort?: 'size' | 'recent';
  q?: string;
  /** Restrict to files belonging to one guild (server). */
  guildId?: string;
}): Promise<StorageListing> {
  const page = Math.max(1, Math.floor(opts?.page ?? 1));
  const category = opts?.category ?? 'all';
  const sort = opts?.sort ?? 'size';
  const query = (opts?.q ?? '').trim().toLowerCase();
  const guildId = opts?.guildId?.trim() || undefined;

  const scan = await scanStorage();

  const filtered = scan.all.filter((i) => {
    if (guildId && i.guildId !== guildId) return false;
    if (category !== 'all' && i.category !== category) return false;
    if (query) {
      const hay = (i.filename ?? i.id).toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
  filtered.sort((a, b) =>
    sort === 'recent' ? b.mtimeMs - a.mtimeMs : b.sizeBytes - a.sizeBytes,
  );

  const total = filtered.length;
  const filteredBytes = filtered.reduce((n, i) => n + i.sizeBytes, 0);
  const startIdx = (page - 1) * PAGE_SIZE;
  const items = filtered.slice(startIdx, startIdx + PAGE_SIZE);

  return {
    items,
    page,
    pageSize: PAGE_SIZE,
    total,
    filteredBytes,
    totalBytes: scan.totalBytes,
    totalCount: scan.totalCount,
    unusedBytes: scan.unusedBytes,
    unusedCount: scan.unusedCount,
    categoryCounts: scan.categoryCounts,
  };
}

/**
 * Delete a single stored attachment directory by id (admin action).
 * Returns whether a directory was actually present. Does not touch the
 * DB — if the id is still referenced, the caller has chosen to remove
 * the underlying bytes regardless (the URL will then 404).
 */
export async function deleteStorageItem(attachmentId: bigint): Promise<boolean> {
  invalidateStorageScan();
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const dirPath = path.join(env.UPLOAD_DIR, attachmentId.toString());
  try {
    await fs.stat(dirPath);
  } catch {
    return false;
  }
  await fs.rm(dirPath, { recursive: true, force: true });
  return true;
}

/**
 * Optional sharp loader (mirrors services/imageCompression.ts). The
 * `'sharp' as string` specifier stops the bundler/compiler from trying
 * to resolve the module at build time, so the codebase compiles and the
 * API boots even when sharp isn't installed.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadSharp(): Promise<any | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mod: any = await import(/* @vite-ignore */ ('sharp' as string));
    return mod?.default ?? mod ?? null;
  } catch {
    return null;
  }
}

/**
 * Maximum input pixels (width × height × animation frames) we'll let sharp
 * decode, and the ceiling the upload boundary rejects above. 100 megapixels.
 *
 * Rationale: far above any real avatar/banner/photo — flagship phone and pro
 * camera sensors top out around 48–61 MP, so this leaves generous headroom —
 * yet it blocks gigapixel "decompression bombs" (a few-KB file whose header
 * declares tens of thousands of pixels per side) and caps a single decode at
 * ~400 MB (100 MP × 4 bytes RGBA), well under sharp's ~268 MP / ~1 GB default
 * limitInputPixels. Passed to every sharp() entry point (this file's
 * encodeWebp + the periodic sweep in imageCompression.ts) so decode never
 * allocates beyond the cap; also enforced up-front at the upload boundary.
 */
export const MAX_INPUT_PIXELS = 100_000_000;

/**
 * Total pixels a decoder must allocate for an image of these header
 * dimensions. Animation frames (GIF / APNG / animated WebP) multiply,
 * since each frame is decoded — so a small frame size with a huge frame
 * count is still a bomb.
 */
export function imageTotalPixels(
  width: number,
  height: number,
  pages?: number,
): number {
  const w = width > 0 ? width : 0;
  const h = height > 0 ? height : 0;
  const frames = pages && pages > 0 ? pages : 1;
  return w * h * frames;
}

/**
 * Whether an image of these header dimensions exceeds the pixel cap — i.e.
 * is an abusive decompression bomb we must refuse to decode or store.
 */
export function exceedsPixelLimit(
  width: number,
  height: number,
  pages?: number,
): boolean {
  return imageTotalPixels(width, height, pages) > MAX_INPUT_PIXELS;
}

/**
 * Decompression-bomb guard for the upload boundary. Reads the image HEADER
 * only (sharp.metadata() does not decode pixels) and throws a clear 400 if
 * the declared total pixel count — width × height × animation frames —
 * exceeds MAX_INPUT_PIXELS. The frame multiply also catches many-frame GIF/
 * APNG/animated-WebP bombs, where each frame is modest but the sum is not.
 *
 * Best-effort: if sharp isn't installed we skip — without a decoder there's
 * nothing to exhaust server-side, and we have no way to read dimensions. A
 * header sharp can't parse (corrupt/non-image) is left to the rest of the
 * pipeline, which stores it as an opaque, never-decoded blob.
 */
async function assertImageWithinPixelLimit(buf: Buffer): Promise<void> {
  const sharp = await loadSharp();
  if (!sharp) return;
  let meta: { width?: number; height?: number; pages?: number };
  try {
    // limitInputPixels:false so metadata() can READ the declared dimensions
    // even when they're abusive — metadata is header-only (no pixel decode,
    // no large allocation; ~1ms even on a gigapixel header), so disabling
    // the limit here is safe. We then enforce the cap ourselves below. The
    // numeric cap stays on the actual DECODE paths (encodeWebp, the sweep),
    // where it prevents sharp from ever allocating beyond it. (With the cap
    // set HERE, metadata() would itself throw on a bomb, and the catch would
    // silently treat it as an opaque file instead of rejecting it.)
    meta = await sharp(buf, {
      failOn: 'none',
      limitInputPixels: false,
    }).metadata();
  } catch {
    return; // not a decodable image header — treat as an opaque file
  }
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  const frames = meta.pages && meta.pages > 0 ? meta.pages : 1;
  if (exceedsPixelLimit(w, h, frames)) {
    const mp = Math.round(MAX_INPUT_PIXELS / 1_000_000);
    throw errors.badRequest(
      `image is too large to process (${w}×${h}` +
        `${frames > 1 ? ` × ${frames} frames` : ''} exceeds the ${mp} megapixel limit)`,
    );
  }
}

/**
 * Downscale + re-encode an image (path or buffer) to WebP. Returns null
 * if sharp is unavailable, the source is animated, or anything fails —
 * callers treat null as "leave the original alone". WebP keeps PNG
 * transparency and is dramatically smaller than PNG/JPEG at equivalent
 * quality, so it's our canonical "compressed" target on both the upload
 * backstop and the admin re-compress action.
 */
async function encodeWebp(
  input: string | Buffer,
  opts: { maxDim: number; quality: number },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sharpFn?: any,
): Promise<{ data: Buffer; width: number | null; height: number | null } | null> {
  const sharp = sharpFn ?? (await loadSharp());
  if (!sharp) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let img: any = sharp(input, {
      failOn: 'none',
      limitInputPixels: MAX_INPUT_PIXELS,
    }).rotate();
    const meta = await img.metadata();
    if ((meta.pages ?? 1) > 1) return null; // animated — don't flatten
    if (meta.width && meta.height && Math.max(meta.width, meta.height) > opts.maxDim) {
      img = img.resize({ width: opts.maxDim, height: opts.maxDim, fit: 'inside', withoutEnlargement: true });
    }
    const out = await img.webp({ quality: opts.quality }).toBuffer({ resolveWithObject: true });
    return { data: out.data, width: out.info?.width ?? null, height: out.info?.height ?? null };
  } catch {
    return null;
  }
}

/** `s` as a LIKE pattern that matches only itself (escapes \, % and _). */
function likeLiteral(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * After converting a stored file to a new (WebP) filename, repoint every
 * DB reference from the old CDN URL to the new one. Matched by the file's
 * unique directory prefix, so it's correct regardless of how the filename
 * was encoded. Covers the attachments row (chat files, where we also fix
 * filename/content-type/size) plus every URL-bearing column.
 * `key` is the file's storage key (null for an older keyless file); the new
 * URL keeps it, since the file stays in the same directory.
 *
 * For a keyed file the prefix includes the key. The URL columns below are
 * public and anyone can set their own avatar or banner to any /cdn/ path
 * (lib/validation cdnPathOrNullSchema), so matching on `/cdn/<id>/` alone
 * would copy the key into the avatar of someone who only guessed the id.
 */
async function rewriteFileReferences(
  tx: StoredFileTx,
  id: bigint,
  key: string | null,
  newName: string,
  newSize: number,
  width: number | null,
  height: number | null,
): Promise<void> {
  const { schema } = await import('../db');
  const { eq, like } = await import('drizzle-orm');
  const idStr = id.toString();
  const newUrl = cdnUrlFor(id, key, newName);
  const prefix = `${likeLiteral(key ? `/cdn/${idStr}/${key}/` : `/cdn/${idStr}/`)}%`;

  // Chat attachment row — fix the descriptive columns too, and stamp
  // compressed_at so the periodic same-format sweep skips it.
  await tx
    .update(schema.attachments)
    .set({
      url: newUrl,
      filename: newName,
      contentType: 'image/webp',
      size: newSize,
      width: width ?? undefined,
      height: height ?? undefined,
      compressedAt: new Date(),
    })
    .where(eq(schema.attachments.id, id));

  // URL-bearing columns — same set the referenced-map scanner reads.
  await tx.update(schema.users).set({ avatarUrl: newUrl }).where(like(schema.users.avatarUrl, prefix));
  await tx.update(schema.users).set({ bannerUrl: newUrl }).where(like(schema.users.bannerUrl, prefix));
  await tx.update(schema.guilds).set({ iconUrl: newUrl }).where(like(schema.guilds.iconUrl, prefix));
  await tx.update(schema.guilds).set({ bannerUrl: newUrl }).where(like(schema.guilds.bannerUrl, prefix));
  await tx.update(schema.guildMembers).set({ avatarUrl: newUrl }).where(like(schema.guildMembers.avatarUrl, prefix));
  await tx.update(schema.scheduledEvents).set({ imageUrl: newUrl }).where(like(schema.scheduledEvents.imageUrl, prefix));
  await tx.update(schema.guildEmojis).set({ url: newUrl }).where(like(schema.guildEmojis.url, prefix));
  await tx.update(schema.stickers).set({ url: newUrl }).where(like(schema.stickers.url, prefix));
  await tx.update(schema.webhooks).set({ avatarUrl: newUrl }).where(like(schema.webhooks.avatarUrl, prefix));
  await tx.update(schema.channels).set({ dmIconUrl: newUrl }).where(like(schema.channels.dmIconUrl, prefix));
}

/**
 * Admin "Compress" action: convert a stored image to WebP to reclaim
 * space, then repoint all references so URLs stay valid and the file's
 * "compressed" badge flips. This is the explicit, on-demand counterpart
 * to the periodic same-format sweep — and the backstop for any image
 * that bypassed client-side compression. `sharp` is loaded lazily; if
 * it's missing the action fails with a clear message and nothing else is
 * affected. Writes atomically (tmp + rename) and only commits if smaller.
 *
 * Runs under the file's lock (withStoredFileLock) from the moment it looks
 * for the file until the references are rewritten: the one-time re-key
 * (cdnRekey.ts) could otherwise move an older file under a key while this
 * re-encodes it, and the result would be written back to the old, guessable
 * path and its URL set back to it.
 */
export async function compressStorageItem(
  attachmentId: bigint,
  opts?: { maxDimension?: number; quality?: number },
): Promise<{ changed: boolean; beforeBytes: number; afterBytes: number }> {
  return withStoredFileLock(attachmentId, (tx) => compressStorageItemLocked(tx, attachmentId, opts));
}

async function compressStorageItemLocked(
  tx: StoredFileTx,
  attachmentId: bigint,
  opts?: { maxDimension?: number; quality?: number },
): Promise<{ changed: boolean; beforeBytes: number; afterBytes: number }> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const idDir = path.join(env.UPLOAD_DIR, attachmentId.toString());

  const rel = await storedFileRelPath(idDir);
  if (!rel) throw new Error('File not found');
  // "<key>/<name>" for a keyed file; the converted file stays next to it.
  const slash = rel.indexOf('/');
  const key = slash === -1 ? null : rel.slice(0, slash);
  const name = slash === -1 ? rel : rel.slice(slash + 1);
  const dir = key ? path.join(idDir, key) : idDir;

  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  const SUPPORTED = ['png', 'jpg', 'jpeg', 'webp', 'tiff', 'tif'];
  if (!SUPPORTED.includes(ext)) {
    throw new Error('Only PNG, JPEG, WebP, and TIFF images can be compressed');
  }

  const filePath = path.join(dir, name);
  const before = (await fs.stat(filePath)).size;

  const sharp = await loadSharp();
  if (!sharp) {
    throw new Error('Image compression is unavailable on this server (sharp not installed)');
  }

  const webp = await encodeWebp(
    filePath,
    { maxDim: opts?.maxDimension ?? 1920, quality: opts?.quality ?? 80 },
    sharp,
  );
  // null = animated or a decode failure → leave it untouched.
  if (!webp) return { changed: false, beforeBytes: before, afterBytes: before };
  // No size win (already-optimal webp) → keep the original bytes.
  if (webp.data.length >= before) {
    return { changed: false, beforeBytes: before, afterBytes: before };
  }

  const newName = `${name.replace(/\.[^.]+$/, '')}.webp`;
  const newPath = path.join(dir, newName);
  const tmpPath = path.join(dir, `.${newName}.compress.tmp`);
  await fs.writeFile(tmpPath, webp.data);
  await fs.rename(tmpPath, newPath);
  // Remove the old file if the extension changed (png→webp etc.).
  if (newName !== name) {
    await fs.unlink(filePath).catch(() => {});
  }

  await rewriteFileReferences(tx, attachmentId, key, newName, webp.data.length, webp.width, webp.height);
  invalidateStorageScan();

  return { changed: true, beforeBytes: before, afterBytes: webp.data.length };
}

export async function runAttachmentGcSweep(): Promise<{
  scanned: number;
  deleted: number;
}> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  // 1 hour grace — protects in-flight uploads from being raced by
  // the GC during a long form-fill or slow claim path.
  const graceMs = 60 * 60 * 1000;
  const cutoff = new Date(Date.now() - graceMs);

  let entries: string[];
  try {
    entries = await fs.readdir(env.UPLOAD_DIR);
  } catch {
    // Directory doesn't exist yet (fresh deployment, no uploads).
    return { scanned: 0, deleted: 0 };
  }

  const referenced = await buildReferencedAttachmentSet();

  // Walk the disk entries, delete any that are unreferenced AND old
  // enough. Skip names that aren't snowflake-shaped (defensive against
  // stray files in the upload root).
  let deleted = 0;
  for (const entry of entries) {
    if (referenced.has(entry)) continue;
    if (!/^\d+$/.test(entry)) continue;
    const dirPath = path.join(env.UPLOAD_DIR, entry);
    try {
      const stat = await fs.stat(dirPath);
      if (!stat.isDirectory()) continue;
      if (stat.mtime.getTime() > cutoff.getTime()) continue;
      await fs.rm(dirPath, { recursive: true, force: true });
      deleted++;
    } catch (err) {
      console.warn(`attachment GC: failed to process ${entry}`, err);
    }
  }

  if (deleted > 0) invalidateStorageScan();
  return { scanned: entries.length, deleted };
}

export interface AttachmentRetentionResult {
  /** Rows the sweep looked at this run (reapable + skipped). */
  candidates: number;
  /** Rows whose full-size object was removed and stamped `blobExpiredAt`.
   *  Always 0 on a dry run. */
  expired: number;
  /** Bytes actually reclaimed. On a dry run: bytes that WOULD be reclaimed. */
  bytes: number;
  /** Rows left alone because no live thumbnail could be proven for them —
   *  reaping those would destroy the only copy. This is the number the
   *  operator needs to see: it is exactly what retention is NOT reaching,
   *  and why. */
  skippedNoThumbnail: number;
  /** Bytes locked up in those un-thumbnailed rows (what opting into
   *  ATTACHMENT_RETENTION_REAP_UNTHUMBED would additionally free). */
  skippedNoThumbnailBytes: number;
}

/**
 * Media-retention sweep: age out the FULL-SIZE bytes of old message
 * attachments — NOT the attachments, and NOT the messages.
 *
 * ~96% of stored bytes on this instance are full-size images from native
 * clients; message text is a rounding error. So the lever is the original
 * object. For each expired attachment the sweep deletes the stored file, keeps
 * the row (filename/size/dimensions/thumbnail all still render), keeps the
 * thumbnail, keeps the message, and stamps `blob_expired_at` so clients can
 * show "original expired — thumbnail kept" instead of a broken image.
 *
 * DISABLED unless ATTACHMENT_RETENTION_DAYS > 0, and defaults to a dry run
 * (reports what it WOULD reclaim, touches nothing) until explicitly turned
 * live — see the index.ts scheduler.
 *
 * Eligibility (all required):
 *   - message older than the cutoff, NOT soft-deleted, NOT pinned
 *   - the row is not itself a thumbnail (`is_thumbnail = false`) — thumbnail
 *     rows ARE the copy being preserved forever
 *   - not already expired (`blob_expired_at IS NULL`), so a huge backlog
 *     drains over successive runs instead of re-walking finished rows
 *   - the row has a thumbnail that PROVABLY still exists (`thumbnail_url`
 *     resolves to an attachment row that is itself not blob-expired). Without
 *     one the original is the only copy, so removing it destroys the image
 *     outright rather than downgrading it to a preview. Those rows are skipped
 *     and counted separately unless the operator explicitly opts in via
 *     `reapUnthumbed` (ATTACHMENT_RETENTION_REAP_UNTHUMBED, default off).
 *
 * E2EE channels are INCLUDED (they are the point). An encrypted thumbnail is
 * its own `.zke` object with its own IV inside its own bytes, decrypted with
 * the channel key — nothing about it is derived from the original, so it keeps
 * decrypting and rendering after the original is gone.
 *
 * Identity assets (avatars/icons/emoji/stickers) live in URL columns, not the
 * attachments table, so they are never selected here.
 *
 * NOTE (deliberate, do not "restore"): there is no empty-message tombstone
 * pass any more. It existed because deleting an attachment row could leave a
 * media-only message with nothing to render. Nothing is deleted now — a
 * media-only message keeps its attachment row AND a renderable thumbnail — so
 * the pass could only ever destroy messages that still have content.
 */
export async function runAttachmentRetentionSweep(opts: {
  days: number;
  dryRun: boolean;
  limit?: number;
  /** Opt-in (default false): also expire originals that have NO thumbnail.
   *  Destroys those images outright — see S1 above. */
  reapUnthumbed?: boolean;
}): Promise<AttachmentRetentionResult> {
  const empty: AttachmentRetentionResult = {
    candidates: 0,
    expired: 0,
    bytes: 0,
    skippedNoThumbnail: 0,
    skippedNoThumbnailBytes: 0,
  };
  if (opts.days <= 0) return empty;
  const { db, schema } = await import('../db');
  const { and, eq, lt, isNull, inArray } = await import('drizzle-orm');
  const cutoff = new Date(Date.now() - opts.days * 24 * 60 * 60 * 1000);

  const rows = await db
    .select({
      id: schema.attachments.id,
      size: schema.attachments.size,
      thumbnailUrl: schema.attachments.thumbnailUrl,
    })
    .from(schema.attachments)
    .innerJoin(schema.messages, eq(schema.messages.id, schema.attachments.messageId))
    .where(
      and(
        lt(schema.messages.createdAt, cutoff),
        isNull(schema.messages.deletedAt),
        eq(schema.messages.pinned, false),
        // Never reap a thumbnail row — that IS the preserved copy.
        eq(schema.attachments.isThumbnail, false),
        // Already aged out on an earlier run.
        isNull(schema.attachments.blobExpiredAt),
      ),
    )
    .limit(opts.limit ?? 2000);

  // Split by the one rule that decides whether expiring is a downgrade or a
  // destruction: does a thumbnail survive this row?
  //
  // `thumbnail_url` being set is not by itself proof — the row it points at
  // could have been removed out from under it (admin storage delete, an
  // interrupted upload). So resolve the url back to its attachment id and
  // confirm that row still exists AND still has its own bytes. Anything we
  // can't prove has a live thumbnail is treated as un-thumbnailed, i.e. left
  // alone. Failing toward "skip" is the whole point of the rule.
  const thumbIdByRow = new Map<string, bigint>();
  for (const r of rows) {
    const t = parseCdnAttachmentId(r.thumbnailUrl);
    if (t !== null) thumbIdByRow.set(r.id.toString(), t);
  }
  const liveThumbIds = new Set<string>();
  if (thumbIdByRow.size > 0) {
    const wanted = [...new Set([...thumbIdByRow.values()].map((v) => v.toString()))].map((v) =>
      BigInt(v),
    );
    const found = await db
      .select({ id: schema.attachments.id })
      .from(schema.attachments)
      .where(
        and(
          inArray(schema.attachments.id, wanted),
          // A thumbnail that was itself aged out is no fallback at all. (The
          // sweep never reaps thumbnail rows, so this is belt-and-braces.)
          isNull(schema.attachments.blobExpiredAt),
        ),
      );
    for (const f of found) liveThumbIds.add(f.id.toString());
  }
  const hasLiveThumbnail = (id: bigint): boolean => {
    const t = thumbIdByRow.get(id.toString());
    return t !== undefined && liveThumbIds.has(t.toString());
  };

  const reapable = rows.filter((r) => hasLiveThumbnail(r.id) || opts.reapUnthumbed === true);
  const skipped = rows.filter((r) => !hasLiveThumbnail(r.id) && opts.reapUnthumbed !== true);
  const sumBytes = (rs: typeof rows) => rs.reduce((n, r) => n + (r.size ?? 0), 0);
  const result: AttachmentRetentionResult = {
    candidates: rows.length,
    expired: 0,
    bytes: 0,
    skippedNoThumbnail: skipped.length,
    skippedNoThumbnailBytes: sumBytes(skipped),
  };

  if (opts.dryRun || reapable.length === 0) {
    // Dry run reports what WOULD be reclaimed; nothing is touched.
    if (opts.dryRun) result.bytes = sumBytes(reapable);
    return result;
  }

  // Bytes first, mark second. The reverse order would leave a row marked
  // "expired" with its file still on disk after a crash — and because the row
  // still references the id, the GC would never reclaim it either. This order
  // is self-healing: an interrupted run just re-selects the row next time,
  // finds the directory already gone, and marks it (reclaiming 0 extra bytes).
  const pendingMark: bigint[] = [];
  // Marks in chunks so an interrupted long run keeps most of its progress.
  // `expired` counts rows that are actually stamped, never rows we only
  // attempted, so the report can't overstate what happened.
  const flushMarks = async () => {
    if (pendingMark.length === 0) return;
    const ids = pendingMark.splice(0, pendingMark.length);
    try {
      await db
        .update(schema.attachments)
        .set({ blobExpiredAt: new Date() })
        .where(inArray(schema.attachments.id, ids));
      result.expired += ids.length;
    } catch (err) {
      console.warn('attachment retention: failed to stamp blob_expired_at', err);
    }
  };

  for (const r of reapable) {
    try {
      const removed = await deleteStorageItem(r.id); // the bytes, not the row
      if (removed) result.bytes += r.size ?? 0;
      pendingMark.push(r.id);
    } catch (err) {
      console.warn(`attachment retention: failed to expire blob ${r.id}`, err);
      continue;
    }
    if (pendingMark.length >= 100) await flushMarks();
  }
  await flushMarks();

  if (result.expired > 0) invalidateStorageScan();
  return result;
}
