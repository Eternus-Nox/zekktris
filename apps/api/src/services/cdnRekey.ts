/**
 * One-time re-key of older message attachments
 * --------------------------------------------
 * Every upload now lives at UPLOAD_DIR/<id>/<key>/<name> and is served only
 * as /cdn/<id>/<key>/<name>, where <key> is 128 random bits (uploads.ts).
 * Attachments saved before that sit at UPLOAD_DIR/<id>/<name>, and their URL
 * /cdn/<id>/<name> can be guessed: the id is an upload timestamp plus small
 * counters, and many names are fixed (our "thumb.webp", the iOS app's
 * "photo.webp", "pasted.webp", "image.webp"). Caddy serves any file under the
 * upload folder straight off disk with no database check, so those private
 * images stayed fetchable by anyone patient enough to try timestamps.
 *
 * This moves each of them under a fresh key and rewrites the stored URL and
 * its private copies, once, in the background after boot:
 *
 *   - Scope: attachments rows (message and DM attachments, their thumbnail
 *     rows, E2EE .zke ciphertext) whose url is still /cdn/<id>/<name>. Every
 *     attachments row belongs to a message (message_id is NOT NULL and
 *     cascades), and that is how routes/cdn.ts tells a private file from a
 *     public one. Avatars, banners, emoji, stickers, server and event images
 *     live in URL columns, not in this table, and stay where they are.
 *   - Per row, holding the file's lock (uploads.withStoredFileLock) and the
 *     row's: move every file in UPLOAD_DIR/<id>/ into UPLOAD_DIR/<id>/<key>/,
 *     then in the same transaction set the row's url (compare-and-swap on the
 *     old value), the thumbnail_url of the row it is the thumbnail of, and the
 *     url inside every forward's snapshot of it (forwarded_attachments).
 *     Scheduled messages carry no attachments, and saved messages, pins and
 *     reports keep no copy of an attachment url, so nothing else stores one.
 *     Left alone on purpose: public URL columns (anyone can point their own
 *     avatar at any /cdn/ path, so writing the new URL there would publish
 *     the key to whoever guessed the old one), and old URLs people pasted
 *     into message text or link previews, which stop working.
 *   - Crash-safe: a rename is atomic and the files move before the url
 *     changes, so a crash leaves the old layout, or the files under a key with
 *     the row still keyless. The next run finds that key and reuses it. A
 *     database error inside the transaction moves the files back first.
 *   - A row whose file is gone still gets a keyed url, so no row is left at a
 *     guessable URL and the job has nothing to come back for. Unless not one
 *     of the files is there: then the upload folder isn't yet, or is another
 *     one, and nothing would find them again at their new addresses.
 *   - One runner across replicas (a Postgres advisory lock, see runCdnRekey),
 *     batches by id, progress logged as counts only, stops between rows on
 *     shutdown and resumes on the next start. Each pass records how far it got
 *     (instance_settings), so the pass on every later start only looks at
 *     rows added since: a short index range, and quiet when there is nothing
 *     to do. A pass that found older attachments is followed by one more an
 *     hour later, for rows that a replica still running the previous version
 *     wrote meanwhile during an upgrade.
 *
 * Afterwards the old path no longer exists on disk, so Caddy passes the
 * request to the API, which answers a keyless URL for a keyed row with 404
 * (routes/cdn.ts compares the request's key with the row's). Behind Cloudflare
 * the old addresses can go on answering from its cache, where they were kept
 * for a year: purge it once this has finished (docs/SELF-HOSTING.md, section 6).
 */

import { promises as fs, type Dirent } from 'node:fs';
import path from 'node:path';
import { and, asc, eq, gt, gte, sql } from 'drizzle-orm';
import { client, db, schema } from '../db';
import { env } from '../env';
import { log } from '../log';
import { minSnowflakeForDate } from '../snowflake';
import { getSetting } from './instanceSettings';
import { storedFileChanged } from './storageWeights';
import { isStorageKey, newStorageKey, withStoredFileLock, type StoredFileTx } from './uploads';

/** instance_settings key: an attachment id (decimal) such that every row
 *  below it has been through a pass. Absent until the first pass ends. */
export const CDN_REKEY_COVERED_SETTING = 'cdn.attachment_rekey_v1.covered_below';

/** How far below a pass's start the mark it leaves is put. A row is inserted
 *  a moment after its id is minted (saveUploadedFile mints it, the message
 *  insert follows) and replicas' clocks differ a little, so a row this pass
 *  could not see yet can still carry an id slightly older than the pass. The
 *  next pass looks at this margin again: a short index range. */
const COVER_MARGIN_MS = 30 * 60_000;

/** The advisory lock a replica holds while it works through a batch
 *  (hashed with hashtextextended(name, 0)). */
export const CDN_REKEY_LOCK = 'zekktris:cdn-attachment-rekey';

/** An older, keyless attachment URL: /cdn/<id>/<name>. The SQL and JS forms
 *  must agree; a keyed URL (/cdn/<id>/<key>/<name>) matches neither. */
const KEYLESS_URL_SQL = '^/cdn/[0-9]+/[^/]+$';
const KEYLESS_URL_RE = /^\/cdn\/(\d+)\/([^/]+)$/;

/** Rows per batch: small enough that one batch is a few seconds of work. */
const DEFAULT_BATCH = 300;

/** At most one progress line this often, so a large backlog logs a few
 *  dozen lines rather than one per batch. */
const PROGRESS_EVERY_MS = 15_000;

/**
 * The keyed form of an older attachment URL. The key goes in front of the
 * name segment, which is kept byte for byte rather than re-encoded from the
 * row's filename, so the new URL names exactly the file the old one did.
 * Null when `url` is not the keyless URL of attachment `id`.
 */
export function keyedAttachmentUrl(url: string, id: bigint, key: string): string | null {
  const m = KEYLESS_URL_RE.exec(url);
  if (!m || m[1] !== id.toString() || !isStorageKey(key)) return null;
  return `/cdn/${m[1]}/${key}/${m[2]}`;
}

export interface CdnRekeyResult {
  /**
   * done: every keyless row the pass looked at has a key now.
   * busy: another replica is running it.
   * stopped: shutdown interrupted it; the next start resumes.
   * incomplete: some rows failed and stay as they were; the next run retries.
   */
  status: 'done' | 'busy' | 'stopped' | 'incomplete';
  /** Keyless attachment rows (since the last pass's mark) when it started. */
  pending: number;
  /** Rows whose files were moved under a new key. */
  moved: number;
  /** Rows whose folder already had a key (an interrupted earlier pass): that
   *  key was reused. */
  resumed: number;
  /** Rows with no file left on disk: given a keyed url all the same. */
  missing: number;
  /** Rows whose url points into another attachment's folder: left alone. */
  skipped: number;
  /** Rows that hit an error and were left exactly as they were. */
  failed: number;
}

type RowOutcome = 'moved' | 'resumed' | 'missing' | 'skipped' | 'gone';

/** errno / SQLSTATE of an error, the only part of it that is logged: fs and
 *  database messages carry paths, file names and values. */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'error';
}

/** Non-directory entries of an attachment folder (the files to move) and its
 *  storage-key subfolders, sorted so a reused key is picked deterministically. */
async function readFolder(idDir: string): Promise<{ files: string[]; keyDirs: string[] }> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(idDir, { withFileTypes: true });
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { files: [], keyDirs: [] };
    throw err;
  }
  return {
    // Everything that isn't a folder belongs to the row and moves with it:
    // the file itself, a pre-compression original or a ".compress.tmp"
    // a crash left behind. A dotfile at a guessable path is served by Caddy
    // as readily as the file.
    files: entries.filter((e) => !e.isDirectory()).map((e) => e.name),
    keyDirs: entries
      .filter((e) => e.isDirectory() && isStorageKey(e.name))
      .map((e) => e.name)
      .sort(),
  };
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

/** Undo a partial move: each file back where it was, and the key folder
 *  removed if this attempt made it (rmdir only removes it while empty). */
async function putBack(moved: Array<[from: string, to: string]>, madeDir: string | null): Promise<void> {
  for (const [from, to] of [...moved].reverse()) {
    await fs.rename(to, from).catch(() => undefined);
  }
  if (madeDir) await fs.rmdir(madeDir).catch(() => undefined);
}

/**
 * Point every forward's snapshot of attachment `oldUrl` at `newUrl`. A
 * snapshot is a copy of its source message's attachments, so the forwards
 * that can hold it are the ones whose forwarded_from_message_id is that
 * message (indexed). Elements are matched on their url (and thumbnailUrl,
 * should a snapshot ever carry one); everything else is kept as it was.
 */
async function rewriteForwardSnapshots(
  tx: StoredFileTx,
  messageId: bigint,
  oldUrl: string,
  newUrl: string,
): Promise<void> {
  // The snapshot's elements, or none for a NULL or non-array value, so
  // jsonb_array_elements never sees anything it would reject.
  const elements = sql`jsonb_array_elements(CASE WHEN jsonb_typeof(m.forwarded_attachments) = 'array' THEN m.forwarded_attachments ELSE '[]'::jsonb END)`;
  await tx.execute(sql`
    UPDATE messages AS m
       SET forwarded_attachments = (
             SELECT jsonb_agg(
                      CASE WHEN jsonb_typeof(e.v) = 'object' THEN
                        e.v
                        || CASE WHEN e.v->>'url' = ${oldUrl}
                                THEN jsonb_build_object('url', ${newUrl}::text)
                                ELSE '{}'::jsonb END
                        || CASE WHEN e.v->>'thumbnailUrl' = ${oldUrl}
                                THEN jsonb_build_object('thumbnailUrl', ${newUrl}::text)
                                ELSE '{}'::jsonb END
                      ELSE e.v END
                      ORDER BY e.i)
               FROM ${elements} WITH ORDINALITY AS e(v, i))
     WHERE m.forwarded_from_message_id = ${messageId}
       AND EXISTS (
             SELECT 1 FROM ${elements} AS x(v)
              WHERE x.v->>'url' = ${oldUrl} OR x.v->>'thumbnailUrl' = ${oldUrl})
  `);
}

/** Re-key one attachment row. Throws on any error, having changed nothing. */
async function rekeyRow(id: bigint): Promise<RowOutcome> {
  return withStoredFileLock(id, async (tx) => {
    // Read under both locks: what the batch saw may be stale.
    const [row] = await tx
      .select({
        messageId: schema.attachments.messageId,
        url: schema.attachments.url,
        filename: schema.attachments.filename,
      })
      .from(schema.attachments)
      .where(eq(schema.attachments.id, id))
      .limit(1)
      .for('update');
    const m = row ? KEYLESS_URL_RE.exec(row.url) : null;
    if (!row || !m) return 'gone'; // deleted, or already keyed
    // A url into some other attachment's folder: moving that folder would
    // break whatever owns it (a public avatar, say). Never written by this
    // codebase; left alone and counted.
    if (m[1] !== id.toString()) return 'skipped';

    const idDir = path.join(env.UPLOAD_DIR, id.toString());
    const folder = await readFolder(idDir);

    // A key folder already here was made by an earlier pass that stopped
    // before its url write: reuse it, preferring the one holding the file.
    let key: string | null = null;
    for (const k of folder.keyDirs) {
      if (await isFile(path.join(idDir, k, row.filename))) {
        key = k;
        break;
      }
    }
    if (key === null && folder.keyDirs.length > 0) key = folder.keyDirs[0]!;
    const reused = key !== null;
    if (key === null) key = newStorageKey();
    const keyDir = path.join(idDir, key);

    const moved: Array<[from: string, to: string]> = [];
    let madeDir: string | null = null;
    try {
      let files = folder.files;
      if (files.length > 0 && !reused) {
        try {
          // Not recursive: if the folder was deleted a moment ago (message
          // purge, retention) it must not be brought back.
          await fs.mkdir(keyDir);
          madeDir = keyDir;
        } catch (err) {
          if (errorCode(err) !== 'ENOENT') throw err;
          files = [];
        }
      }
      for (const name of files) {
        const from = path.join(idDir, name);
        const to = path.join(keyDir, name);
        try {
          // Replaces a same-named file a stopped pass left under the key:
          // with the row still keyless, the copy at the old path is the one
          // that has been served and compressed since.
          await fs.rename(from, to);
          moved.push([from, to]);
        } catch (err) {
          if (errorCode(err) !== 'ENOENT') throw err; // ENOENT: deleted meanwhile
        }
      }

      const newUrl = keyedAttachmentUrl(row.url, id, key)!;
      const updated = await tx
        .update(schema.attachments)
        .set({ url: newUrl })
        .where(and(eq(schema.attachments.id, id), eq(schema.attachments.url, row.url)))
        .returning({ id: schema.attachments.id });
      if (updated.length !== 1) throw Object.assign(new Error('row changed'), { code: 'CHANGED' });
      // The main row this is the thumbnail of. Both rows are written with the
      // same message (routes/messages.ts), which keeps this an index lookup.
      await tx
        .update(schema.attachments)
        .set({ thumbnailUrl: newUrl })
        .where(
          and(
            eq(schema.attachments.messageId, row.messageId),
            eq(schema.attachments.thumbnailUrl, row.url),
          ),
        );
      await rewriteForwardSnapshots(tx, row.messageId, row.url, newUrl);
    } catch (err) {
      // Nothing is committed yet, and the file lock is still held.
      await putBack(moved, madeDir);
      throw err;
    }
    if (reused) return 'resumed';
    return moved.length > 0 ? 'moved' : 'missing';
  });
}

/** Whether one of those rows has its folder in the upload folder. */
async function isOneThere(rows: Array<{ id: bigint }>): Promise<boolean> {
  try {
    const names = new Set(await fs.readdir(env.UPLOAD_DIR));
    return rows.some(({ id }) => names.has(id.toString()));
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false;
    throw err;
  }
}

/** The mark the last pass left (CDN_REKEY_COVERED_SETTING), 0 if none. */
async function coveredBelow(): Promise<bigint> {
  const v = await getSetting(CDN_REKEY_COVERED_SETTING);
  return v && /^\d{1,20}$/.test(v) ? BigInt(v) : 0n;
}

/**
 * Run the re-key until every older attachment has a key, `signal` aborts, or
 * another replica turns out to be running it. Safe to call again at any
 * point: it only ever looks at rows that are still keyless.
 */
export async function runCdnRekey(
  opts: { batchSize?: number; signal?: AbortSignal } = {},
): Promise<CdnRekeyResult> {
  const result: CdnRekeyResult = {
    status: 'done',
    pending: 0,
    moved: 0,
    resumed: 0,
    missing: 0,
    skipped: 0,
    failed: 0,
  };
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH);
  const startedAt = Date.now();
  const from = await coveredBelow();
  // The mark this pass leaves if it gets through: see COVER_MARGIN_MS.
  const mark = minSnowflakeForDate(new Date(startedAt - COVER_MARGIN_MS));
  const keyless = and(
    gte(schema.attachments.id, from),
    sql`${schema.attachments.url} ~ ${KEYLESS_URL_SQL}`,
  );
  const old = await db.select({ id: schema.attachments.id }).from(schema.attachments).where(keyless);
  if (old.length > 0 && !(await isOneThere(old))) return result;

  const errorCodes: Record<string, number> = {};
  let started = false;
  let lastProgress = startedAt;
  // Walk by id so a row that fails is passed over (retried on the next run)
  // rather than picked up again by every batch.
  let cursor = from - 1n;
  let firstFailed: bigint | null = null;
  let stoppedAt: bigint | null = null;

  // One batch: the rows after `cursor`, each re-keyed under its own lock.
  const runBatch = async (): Promise<'more' | 'end' | 'stopped'> => {
    if (!started) {
      started = true;
      const [count] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.attachments)
        .where(keyless);
      result.pending = count?.n ?? 0;
      if (result.pending > 0) {
        log.info('cdn re-key: moving older message attachments under random keys', {
          pending: result.pending,
        });
      }
    }
    const batch = await db
      .select({ id: schema.attachments.id })
      .from(schema.attachments)
      .where(and(gt(schema.attachments.id, cursor), keyless))
      .orderBy(asc(schema.attachments.id))
      .limit(batchSize);
    if (batch.length === 0) return 'end';
    for (const { id } of batch) {
      if (opts.signal?.aborted) {
        stoppedAt = id;
        return 'stopped';
      }
      cursor = id;
      try {
        const outcome = await rekeyRow(id);
        if (outcome !== 'gone') result[outcome] += 1;
        if (outcome === 'moved' || outcome === 'resumed') await storedFileChanged(id);
      } catch (err) {
        result.failed += 1;
        firstFailed ??= id;
        const code = errorCode(err);
        errorCodes[code] = (errorCodes[code] ?? 0) + 1;
      }
    }
    return 'more';
  };

  for (;;) {
    // Each batch runs holding the job's lock, so one replica works at a time.
    // It is a transaction-level lock, taken again for every batch: that is the
    // kind a connection pooler (pgBouncer in transaction mode) keeps on one
    // connection, a crash releases it, and no transaction stays open for the
    // whole pass. Each row has its own lock as well (rekeyRow), so a second
    // runner slipping in between two batches only repeats a little reading.
    // The lock's transaction holds a connection while the rows use others, so
    // with a pool of one it would wait on itself: there the job goes without
    // it, and the rows' own locks still keep it correct.
    const step =
      env.DB_POOL_MAX < 2
        ? await runBatch()
        : await client.begin(async (lockTx) => {
            const [got] = await lockTx<Array<{ locked: boolean }>>`
              SELECT pg_try_advisory_xact_lock(hashtextextended(${CDN_REKEY_LOCK}, 0)) AS locked`;
            return got?.locked ? runBatch() : ('busy' as const);
          });
    if (step === 'busy') {
      // Another replica holds the job; from the start, nothing was done here.
      if (!started) return { ...result, status: 'busy' };
      result.status = 'busy';
      stoppedAt = cursor + 1n;
      break;
    }
    if (step === 'stopped') {
      result.status = 'stopped';
      break;
    }
    if (step === 'end') break;
    if (Date.now() - lastProgress >= PROGRESS_EVERY_MS) {
      lastProgress = Date.now();
      log.info('cdn re-key progress', {
        done: result.moved + result.resumed + result.missing + result.skipped + result.failed,
        pending: result.pending,
        failed: result.failed,
      });
    }
  }

  // Every row below the first one this pass did not finish has been through
  // it, so the next pass starts there. Best effort: without it the next pass
  // only looks at more rows than it needs to.
  let next = mark;
  if (firstFailed !== null && firstFailed < next) next = firstFailed;
  if (stoppedAt !== null && stoppedAt < next) next = stoppedAt;
  if (next > from) await saveCovered(next).catch(() => undefined);

  const summary = {
    moved: result.moved,
    resumed: result.resumed,
    missing: result.missing,
    skipped: result.skipped,
    failed: result.failed,
    seconds: Math.round((Date.now() - startedAt) / 1000),
  };
  if (result.status === 'stopped') {
    log.info('cdn re-key paused for shutdown; it resumes on the next start', summary);
  } else if (result.status === 'busy') {
    log.info('cdn re-key: another replica carries on with it', summary);
  } else if (result.failed > 0) {
    result.status = 'incomplete';
    log.warn('cdn re-key finished with failures; those attachments keep their old URLs until a retry', {
      ...summary,
      errors: errorCodes,
    });
  } else if (result.pending > 0) {
    log.info('cdn re-key finished', summary);
  }
  return result;
}

/**
 * Record the mark, never lowering it: two replicas can each finish a pass
 * (one taking over between batches), and either one's mark is true on its own.
 */
async function saveCovered(next: bigint): Promise<void> {
  await db.execute(sql`
    INSERT INTO instance_settings (key, value, updated_at)
    VALUES (${CDN_REKEY_COVERED_SETTING}, ${next.toString()}, now())
    ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
     WHERE CASE WHEN instance_settings.value ~ '^[0-9]{1,20}$'
                THEN instance_settings.value::numeric < EXCLUDED.value::numeric
                ELSE true END`);
}

export interface CdnRekeyHandle {
  /** Cancel a pending start, stop a running pass between two rows, and wait
   *  (briefly) for the row in hand to finish. */
  stop(): Promise<void>;
}

/**
 * Start the re-key in the background, `delayMs` after boot, so it never holds
 * up startup or health checks. Another pass follows `retryMs` later when this
 * one was cut short (another replica holds the job, some rows failed, the run
 * threw) or re-keyed something (a replica still on the previous version may
 * have written more meanwhile), until a pass finds nothing to do or after
 * `maxAttempts` passes in this process; a restart picks it up again.
 */
export function startCdnRekey(
  opts: { delayMs?: number; retryMs?: number; maxAttempts?: number } = {},
): CdnRekeyHandle {
  const delayMs = opts.delayMs ?? 30_000;
  const retryMs = opts.retryMs ?? 60 * 60_000;
  const maxAttempts = opts.maxAttempts ?? 12;
  let attempts = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let controller: AbortController | null = null;
  let running: Promise<void> | null = null;

  const attempt = async (): Promise<void> => {
    attempts += 1;
    controller = new AbortController();
    let again = false;
    try {
      const r = await runCdnRekey({ signal: controller.signal });
      if (r.status === 'busy') log.debug('cdn re-key: another replica is running it');
      const worked = r.moved + r.resumed + r.missing > 0;
      again = r.status === 'busy' || r.status === 'incomplete' || (r.status === 'done' && worked);
    } catch (err) {
      // Shutting down closes the database under a running pass; that is not
      // worth an error line.
      if (!stopped) log.error('cdn re-key failed', { code: errorCode(err) });
      again = true;
    } finally {
      controller = null;
    }
    if (!again || stopped) return;
    if (attempts < maxAttempts) schedule(retryMs);
    else log.warn('cdn re-key: no more passes until the next start', { attempts });
  };

  function schedule(ms: number): void {
    timer = setTimeout(() => {
      timer = null;
      running = attempt().finally(() => {
        running = null;
      });
    }, ms);
    timer.unref?.();
  }

  schedule(delayMs);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      controller?.abort();
      if (running) {
        // The row in hand takes milliseconds; the bound only matters if the
        // disk hangs, and shutdown must not wait on that.
        let wait: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          running.catch(() => undefined),
          new Promise<void>((resolve) => {
            wait = setTimeout(resolve, 3_000);
          }),
        ]);
        clearTimeout(wait);
      }
    },
  };
}
