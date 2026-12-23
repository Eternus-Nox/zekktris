/**
 * CDN router
 * ----------
 * Streams stored files from disk. Mounted at /cdn.
 *
 * In production Caddy serves /cdn/* straight off the upload volume
 * (ops/Caddyfile) and only a file that isn't on disk reaches this handler;
 * in dev it serves everything.
 *
 * Access model: public-read by URL, like Discord's CDN. Browsers can't attach
 * a Bearer token to <img>/<audio>, so there is no per-channel check here.
 * What keeps a private file private is that its URL can't be guessed: every
 * file saved now lives at /cdn/<id>/<key>/<name>, where <key> is 128 random
 * bits (services/uploads.ts). Public files saved before keys (avatars, emoji,
 * server images...) keep their older /cdn/<id>/<name> URLs; message
 * attachments saved then are moved under a key once, after boot
 * (services/cdnRekey.ts), and their old URL stops working. A file is only
 * served at the exact URL stored for it (attachment row, avatar, emoji,
 * sticker, guild image).
 *
 * Caching is `private`: browsers keep their copy for a year, shared caches
 * such as Cloudflare keep none, so a deleted or moderated file stops being
 * served once it is gone from disk instead of living on at the edge.
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { stream } from 'hono/streaming';
import { eq, or } from 'drizzle-orm';
import { validate } from '../lib/validate';
import { snowflakeSchema } from '../lib/validation';
import { db, schema } from '../db';
import { errors } from '../errors';
import * as uploads from '../services/uploads';

export const cdnRouter = new Hono();

/** Browsers may keep a file for a year (its URL never changes content);
 *  shared caches may not keep it at all. See the header comment. */
export const CDN_CACHE_CONTROL = 'private, max-age=31536000, immutable';

/**
 * Map an avatar filename's extension to a content type. We accept
 * exactly the formats the avatar upload route does (PNG, JPEG, GIF,
 * WebP). Anything else returns octet-stream — but the upload route
 * gates this list so we'd never see something off-list unless the
 * filesystem was tampered with.
 */
function avatarContentTypeFromName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'application/octet-stream';
}

/**
 * Inline-safe MIME types: rendering these in the browser at our
 * origin can't execute attacker-controlled script. Everything else
 * gets served with Content-Disposition: attachment so the browser
 * downloads it instead of executing it.
 *
 * Notable exclusions:
 *  - text/html, application/xhtml+xml — obvious script execution
 *  - application/javascript, text/javascript — obvious
 *  - image/svg+xml — SVG can contain <script>; inline rendering at
 *    our origin would execute it. Forced to attachment.
 *  - application/xml, text/xml — can carry XSLT with script
 *
 * Without this allow-list the CDN was an XSS vector: a user uploads
 * an HTML file with Content-Type: text/html (the upload route stores
 * `file.type` verbatim), receives a /cdn/<id>/<name>.html URL on the
 * same origin as the app, and any browser that loads the URL runs
 * the attacker's HTML/JS with access to the user's auth cookies and
 * localStorage. Sharing this URL was effectively a stored-XSS
 * payload distribution channel.
 */
const INLINE_SAFE_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/avif',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/ogg',
  'audio/webm',
  'audio/wav',
  'audio/x-wav',
  'audio/aac',
  'audio/flac',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'application/pdf',
  'text/plain',
]);

/**
 * Apply the CDN response headers in a consistent way across all
 * storage classes (attachments, avatars, emoji, stickers, guild
 * images). Returns the safe content-type the response will actually
 * use, the disposition (inline vs. attachment), and writes the
 * headers onto the Hono context.
 *
 * The disposition decision: if the requested content-type is in the
 * INLINE_SAFE_MIME allow-list, serve inline so <img>/<audio>/<video>
 * embedding works. Otherwise force download — the user can still
 * obtain the file, but the browser won't run it as a script in our
 * origin.
 */
function applyCdnHeaders(
  c: Context,
  args: {
    contentType: string;
    size: number;
    filename: string;
    cacheControl: string;
  },
): void {
  const lower = args.contentType.toLowerCase().split(';')[0]?.trim() ?? '';
  const safeInline = INLINE_SAFE_MIME.has(lower);
  // A header holds ASCII only. The real name goes after it as RFC 6266 has it;
  // what would end the quotes or the line goes out of both.
  // eslint-disable-next-line no-control-regex
  const name = args.filename.replace(/[\x00-\x1f"\\]/g, '_');
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  const names = `filename="${ascii}"` + (ascii === name ? '' : `; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`);
  const disposition = safeInline ? 'inline' : 'attachment';
  c.header('Content-Type', safeInline ? args.contentType : 'application/octet-stream');
  c.header('Content-Length', String(args.size));
  c.header('Content-Disposition', `${disposition}; ${names}`);
  c.header('Cache-Control', args.cacheControl);
  // Prevent browsers from MIME-sniffing the body and overriding our
  // Content-Type — without nosniff a body that LOOKS like HTML can
  // be rendered as HTML even when we say application/octet-stream.
  c.header('X-Content-Type-Options', 'nosniff');
}

/** Stream one stored file with the CDN headers, or 404 if it's not on disk. */
async function sendStoredFile(
  c: Context,
  attachmentId: bigint,
  key: string | null,
  name: string,
  contentType: string,
): Promise<Response> {
  const opened = await uploads.openAttachmentForRead(attachmentId, name, key);
  // Row exists but file is gone — honest 404 rather than a hang.
  if (!opened) throw errors.notFound('Attachment file');
  applyCdnHeaders(c, {
    contentType,
    size: opened.size,
    filename: name,
    cacheControl: CDN_CACHE_CONTROL,
  });
  return stream(c, async (s) => {
    // Node's fs.createReadStream is async-iterable.
    for await (const chunk of opened.stream as AsyncIterable<Buffer>) {
      await s.write(chunk);
    }
  });
}

/**
 * Serve /cdn/<id>[/<key>]/<name>, but only when that exact URL is one the
 * upload flow stored. `key` is null for an older keyless URL. `name` is the
 * decoded filename (Hono decodes path params once; don't decode it again).
 */
async function serveCdnFile(
  c: Context,
  attachmentId: bigint,
  key: string | null,
  name: string,
): Promise<Response> {
  // Look up attachment + parent message + channel.
  const rows = await db
    .select({
      attachment: schema.attachments,
      message: schema.messages,
      channel: schema.channels,
    })
    .from(schema.attachments)
    .innerJoin(schema.messages, eq(schema.messages.id, schema.attachments.messageId))
    .innerJoin(schema.channels, eq(schema.channels.id, schema.messages.channelId))
    .where(eq(schema.attachments.id, attachmentId))
    .limit(1);
  const r = rows[0];

  if (!r) {
    // Avatars, banners, emoji, stickers and guild images share the
    // /cdn/<id>/... URL space (and ${UPLOAD_DIR}/<id>/ on disk) but have no
    // attachment row. They are found by their stored URL. Rebuilding it from
    // the decoded name with encodeURIComponent gives the exact form the
    // upload flow stored, so a name with spaces, `&` or `+` still matches.
    const requestedUrl = uploads.cdnUrlFor(attachmentId, key, name);

    // ── User avatar / banner ────────────────────────────────────────────
    // Public: any client showing a profile needs the image, and `<img>`
    // requests can't carry auth. Matching bannerUrl too is what makes
    // `<img src={user.bannerUrl}>` return a body.
    const userRows = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(
        or(eq(schema.users.avatarUrl, requestedUrl), eq(schema.users.bannerUrl, requestedUrl)),
      )
      .limit(1);
    if (userRows[0]) {
      // Avatar/banner content type isn't stored anywhere — the upload
      // routes restrict to png/jpg/gif/webp, so the extension is reliable.
      return sendStoredFile(c, attachmentId, key, name, avatarContentTypeFromName(name));
    }

    // ── Emoji ───────────────────────────────────────────────────────────
    // Public CDN — no membership check (browsers can't auth img tags).
    const { getGuildEmojiByUrl } = await import('../services/emojis');
    if (await getGuildEmojiByUrl(requestedUrl)) {
      return sendStoredFile(c, attachmentId, key, name, avatarContentTypeFromName(name));
    }

    // ── Sticker ─────────────────────────────────────────────────────────
    // Same shape as emoji. A future "replace image" feature must allocate a
    // new URL to stay cache-coherent.
    const { getStickerByUrl } = await import('../services/stickers');
    if (await getStickerByUrl(requestedUrl)) {
      return sendStoredFile(c, attachmentId, key, name, avatarContentTypeFromName(name));
    }

    // ── Guild icon / banner ─────────────────────────────────────────────
    // Uploaded via POST /guilds/:id/icon and /banner. Public-read like
    // avatars: any client showing a server tile needs the image.
    const guildImageRows = await db
      .select({ id: schema.guilds.id })
      .from(schema.guilds)
      .where(or(eq(schema.guilds.iconUrl, requestedUrl), eq(schema.guilds.bannerUrl, requestedUrl)))
      .limit(1);
    if (guildImageRows[0]) {
      return sendStoredFile(c, attachmentId, key, name, avatarContentTypeFromName(name));
    }

    throw errors.notFound('Attachment');
  }

  // ── Message attachment ──────────────────────────────────────────────
  // Both the filename and the key must be the stored ones. The key check is
  // what keeps a keyed file from being fetched at the guessable keyless URL
  // /cdn/<id>/<name> (or with some other key), including an older attachment
  // the re-key has moved since: its row has a key now, so its old URL is a
  // 404 here, and in production Caddy finds no file there any more and asks
  // this handler. One the re-key hasn't reached yet is served where it is.
  //
  // Permission gate intentionally OMITTED: see the header comment. Channel
  // gating would need Bearer auth on every <img>/<audio>, which browsers
  // don't attach.
  if (name !== r.attachment.filename || uploads.storageKeyOfCdnUrl(r.attachment.url) !== key) {
    throw errors.notFound('Attachment');
  }
  return sendStoredFile(c, attachmentId, key, r.attachment.filename, r.attachment.contentType);
}

// filename can have a wide range of characters; we don't validate strictly
// here since the stored URL is the authority.
const filenameParam = z.string().min(1).max(512);

// Older keyless URLs: /cdn/<id>/<name>.
cdnRouter.get(
  '/:attachmentId/:filename',
  validate('param', z.object({ attachmentId: snowflakeSchema, filename: filenameParam })),
  async (c) => {
    const { attachmentId, filename } = c.req.valid('param');
    const id = BigInt(attachmentId);
    // A stored name never contains "/", so one here is a keyed path whose
    // slash was sent as %2F (the web admin storage preview encodes the whole
    // "<key>/<name>"). Caddy serves that form too; treat it the same.
    const slash = filename.indexOf('/');
    if (slash !== -1) {
      const key = filename.slice(0, slash);
      const name = filename.slice(slash + 1);
      if (!uploads.isStorageKey(key) || !name || name.includes('/')) {
        throw errors.notFound('Attachment');
      }
      return serveCdnFile(c, id, key, name);
    }
    return serveCdnFile(c, id, null, filename);
  },
);

// Current URLs: /cdn/<id>/<key>/<name>.
cdnRouter.get(
  '/:attachmentId/:key/:filename',
  validate(
    'param',
    z.object({
      attachmentId: snowflakeSchema,
      key: z.string().regex(uploads.STORAGE_KEY_PATTERN),
      filename: filenameParam,
    }),
  ),
  async (c) => {
    const { attachmentId, key, filename } = c.req.valid('param');
    return serveCdnFile(c, BigInt(attachmentId), key, filename);
  },
);
