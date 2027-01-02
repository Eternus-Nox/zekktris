/**
 * Attachment compression sweep
 * ----------------------------
 * Reduces on-disk footprint of older image uploads by re-encoding
 * them at lower quality (or with better compression for lossless
 * formats). Runs as a periodic background job from index.ts.
 *
 * Design constraints:
 *   - Idempotent: rows track compressed_at; the sweep skips processed
 *     rows. A row that's been compressed once is never re-compressed
 *     by the same sweep.
 *   - Honest about size: the post-compression size is written back to
 *     attachments.size so clients see the real number. If the re-encode
 *     somehow PRODUCED a larger file (rare but possible at extreme
 *     quality presets), we keep the original and just stamp
 *     compressed_at without changing size/content.
 *   - Atomic per file: we write to a sibling tmp file in the same
 *     directory and rename(2) over the original. On the same volume
 *     that's an atomic swap — a concurrent reader either sees the
 *     old file or the new one, never a half-written mess.
 *   - zk-media is optional (lib/media.ts): without it the API runs with
 *     compression disabled.
 *   - Bounded work per tick: process up to BATCH_LIMIT rows per call.
 *     A backlog of thousands of old files won't block the event loop
 *     for minutes — it'll just drain across many ticks.
 *   - One writer per file: each row is handled under its file's lock
 *     (uploads.withStoredFileLock), the one the re-key of older
 *     attachments (cdnRekey.ts) moves files under. The row is read again
 *     under that lock, so its url says where the file is, and a re-encode
 *     can't land at a path the file has just been moved away from.
 *
 * Trigger from index.ts on the operator's preferred cadence (daily
 * is fine — older files don't get older that fast).
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { lt, isNull, and, eq } from 'drizzle-orm';
import { db, schema } from '../db';
import { env } from '../env';
import { canShrinkPictures, sameAgain } from '../lib/media';
import { storedFileChanged } from './storageWeights';
import { findStoredFileDir, storedFileDir, withStoredFileLock } from './uploads';

/**
 * Files younger than this are not compression candidates. Recent
 * attachments are still in the "active reference" window — they may
 * be linked from messages that are still in the user's scrollback,
 * which means the cost of any quality dip is more noticeable. Older
 * files are usually deep in scrollback or in archived DMs where the
 * tradeoff favors disk savings.
 */
const COMPRESS_AFTER_DAYS = 7;

/**
 * Files smaller than this aren't worth compressing — re-encoding
 * incurs a fixed CPU cost and the savings on a 30KB icon would be
 * single-digit kilobytes. Files this small also tend to be avatars
 * and emojis where any quality loss is more visible at small sizes.
 */
const COMPRESS_MIN_BYTES = 64 * 1024; // 64 KB

/**
 * How many rows the sweep evaluates per invocation. Caps the
 * worst-case event-loop occupancy when a backlog has accumulated
 * (e.g. operator turning compression on for the first time on an
 * existing instance with many old files). The sweep is idempotent,
 * so the next tick picks up where this one left off.
 */
const BATCH_LIMIT = 50;

/**
 * Quality target for lossy re-encodes (JPEG, WebP). The default for
 * most camera/phone exports is 90+; 75 saves ~30-50% without
 * perceptible loss for the 95th percentile viewer. The operator can
 * tune via env if their content skews differently (e.g. a community
 * focused on photography might prefer 85).
 */
const LOSSY_QUALITY = Number(env.IMAGE_COMPRESS_QUALITY ?? 75);

/**
 * Run one batch of the compression sweep. Returns the number of rows
 * processed (whether or not they actually shrunk).
 *
 * Safe to call from any context — caught error paths catch all failure
 * modes (zk-media missing, file missing, fs errors, db errors) so the
 * periodic timer in index.ts never sees an unhandled rejection.
 */
export async function runCompressionSweep(): Promise<{
  processed: number;
  compressed: number;
  bytesSaved: number;
}> {
  // When zk-media isn't there we don't even fetch candidates — there's
  // nothing useful we'd do with them and we don't want to hammer the
  // db every sweep for no reason.
  if (!canShrinkPictures()) {
    return { processed: 0, compressed: 0, bytesSaved: 0 };
  }

  const cutoff = new Date(Date.now() - COMPRESS_AFTER_DAYS * 24 * 60 * 60 * 1000);

  // Pull the candidate batch. The partial index on (created_at) WHERE
  // compressed_at IS NULL keeps this fast even when the compressed
  // pile is huge — we never scan rows we've already processed.
  const rows = await db
    .select({
      id: schema.attachments.id,
      filename: schema.attachments.filename,
      // The file's folder: newer uploads sit under a random key
      // (UPLOAD_DIR/<id>/<key>/<name>, see uploads.storedFileDir).
      url: schema.attachments.url,
      contentType: schema.attachments.contentType,
      size: schema.attachments.size,
    })
    .from(schema.attachments)
    .where(
      and(
        isNull(schema.attachments.compressedAt),
        lt(schema.attachments.createdAt, cutoff),
        // Media retention already reclaimed this original's bytes — there is
        // no file left to re-encode, so don't spend batch budget stat-ing it.
        isNull(schema.attachments.blobExpiredAt),
      ),
    )
    .orderBy(schema.attachments.createdAt, schema.attachments.id)
    .limit(BATCH_LIMIT);

  let compressed = 0;
  let bytesSaved = 0;
  const now = new Date();

  for (const row of rows) {
    let result: ProcessResult;
    try {
      result = await withStoredFileLock(row.id, async (tx) => {
        // Read the row again under the file's lock: the batch above may be
        // stale, and the url is what says which folder the file is in.
        const [cur] = await tx
          .select({
            id: schema.attachments.id,
            filename: schema.attachments.filename,
            url: schema.attachments.url,
            contentType: schema.attachments.contentType,
            size: schema.attachments.size,
            compressedAt: schema.attachments.compressedAt,
            blobExpiredAt: schema.attachments.blobExpiredAt,
          })
          .from(schema.attachments)
          .where(eq(schema.attachments.id, row.id))
          .limit(1);
        // Gone, or finished by someone else meanwhile: nothing to do.
        if (!cur || cur.compressedAt !== null || cur.blobExpiredAt !== null) {
          return { compressed: false, newSize: row.size, bytesSaved: 0, stamp: false };
        }
        const r = await processOne(cur);
        // Mark the row processed regardless of outcome. A row we
        // intentionally skipped (non-image, too small, animated GIF)
        // doesn't need to be re-evaluated tomorrow — its size won't change
        // just because another day passed. The one exception is a file
        // found under a different folder than its row names (see
        // processOne): it is evaluated once the row catches up.
        if (r.stamp) {
          await tx
            .update(schema.attachments)
            .set({
              compressedAt: now,
              // Only update size when we actually wrote a smaller file.
              // Otherwise leave the row alone (the size column still
              // matches the on-disk file).
              ...(r.compressed ? { size: r.newSize } : {}),
            })
            .where(eq(schema.attachments.id, row.id));
        }
        return r;
      });
    } catch {
      // DB hiccup — leave the row's compressed_at null; next tick
      // re-tries from the same place. The file is fine either way
      // (we wrote it atomically), so worst case we re-compress
      // tomorrow which is idempotent.
      continue;
    }
    if (result.compressed) {
      compressed += 1;
      bytesSaved += result.bytesSaved;
      await storedFileChanged(row.id);
    }
  }

  return {
    processed: rows.length,
    compressed,
    bytesSaved,
  };
}

interface ProcessResult {
  compressed: boolean;
  newSize: number;
  bytesSaved: number;
  /** Stamp compressed_at. False only when the file is not where its row
   *  says but is still in its folder: then nothing was evaluated yet. */
  stamp: boolean;
}

async function processOne(row: {
  id: bigint;
  filename: string;
  url: string;
  contentType: string;
  size: number;
}): Promise<ProcessResult> {
  const noop: ProcessResult = { compressed: false, newSize: row.size, bytesSaved: 0, stamp: true };

  // What zk-media writes again: JPEG and WebP at our quality, PNG without loss
  // and with a list of its colours where that is smaller. Not GIF (may be
  // animated) or AVIF (little to gain), and not videos or audio.
  if (!['image/jpeg', 'image/webp', 'image/png'].includes(row.contentType)) return noop;

  // Too small to be worth touching.
  if (row.size < COMPRESS_MIN_BYTES) return noop;

  const dir = storedFileDir(row.id, row.url);
  const diskPath = path.join(dir, row.filename);
  // Not with the name in it: that can be as long as one may be.
  const tmpPath = path.join(dir, '.compress.tmp');

  try {
    // Verify file exists. If the row points at a missing file the
    // sweep shouldn't crash; just mark it processed (the file was
    // already gone, presumably from an earlier admin operation).
    // Unless the file is still in its folder, only under another key than
    // the row names: a re-key that moved it was interrupted before it
    // rewrote the url (cdnRekey.ts finishes it on its next run). Stamping
    // then would mark a file compressed that was never looked at.
    let stat;
    try {
      stat = await fs.stat(diskPath);
    } catch {
      const elsewhere = await findStoredFileDir(row.id, row.filename);
      return elsewhere !== null && elsewhere !== dir ? { ...noop, stamp: false } : noop;
    }
    if (!stat.isFile()) return noop;

    // Null: animated, corrupted, an unsupported variant. Leave it.
    const again = await sameAgain(await fs.readFile(diskPath), LOSSY_QUALITY);
    if (!again) return noop;

    // Only swap if we actually saved bytes. A re-encode at our quality
    // target could legitimately produce a larger file (e.g. an already-
    // highly-compressed PNG re-encoded with a palette that doesn't
    // fit). Keep the original in that case.
    if (again.data.length >= row.size) {
      return noop;
    }

    // Atomic swap: write the new bytes to a sibling tmp file, then
    // rename(2) over the original. Same-volume rename is atomic on
    // POSIX; readers either see the old file or the new one.
    // On the disk before it takes the place of the only copy: or a power cut leaves an empty file there.
    await fs.writeFile(tmpPath, again.data, { flush: true });
    await fs.rename(tmpPath, diskPath);

    return {
      compressed: true,
      newSize: again.data.length,
      bytesSaved: row.size - again.data.length,
      stamp: true,
    };
  } catch {
    // Last-line catch — file system errors, permission issues, etc.
    // Best-effort cleanup of any orphaned tmp file.
    try {
      await fs.unlink(tmpPath);
    } catch {
      // ignore
    }
    return noop;
  }
}

