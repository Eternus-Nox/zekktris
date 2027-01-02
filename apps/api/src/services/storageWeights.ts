/**
 * What the stored files weigh, and whose they are
 * -----------------------------------------------
 * Behind Admin > Storage. To look at every upload folder takes long, so nobody
 * waits for it: the last finished measurement stays in memory, and a new one
 * runs in the background when that is older than 15 minutes. What is deleted or
 * made smaller in between is changed in it at once.
 *
 * Each process has its own measurement. A file that another one deletes is in
 * it until the next.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { and, asc, count, eq, gt, gte, ilike, inArray, isNotNull, lt, max, or, sql, type SQL } from 'drizzle-orm';
import { SNOWFLAKE_EPOCH_MS, TIMESTAMP_SHIFT } from '@zekktris/shared/snowflake';
import { env } from '../env';
import { likeLiteral } from '../lib/text';
import { log } from '../log';
import { minSnowflakeForDate } from '../snowflake';
import { isStorageKey, parseCdnAttachmentId, picturePlaces, type PicturePlace, type Reader, type StorageCategory } from './uploads';

const FRESH_MS = 15 * 60_000;
/** After one that failed, so that a page that keeps asking doesn't start one each time. */
const AFTER_FAILURE_MS = 60_000;
const FOLDERS_AT_ONCE = 24;
const ROWS_AT_ONCE = 5_000;
const PAGE_SIZE = 50;
const DAY_MS = 24 * 60 * 60_000;
const ACTIVE_DAYS = 30;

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

type OwnedItem = StorageItem & {
  /** Whose file it is: who sent it, whose picture it is, who added the emoji. */
  userId: string | null;
  /** Sent in a direct chat. */
  isDirect: boolean;
};
const NOBODYS = { category: 'unused', referenced: false, guildId: null, userId: null, isDirect: false } as const;

export interface StorageListing {
  items: StorageItem[];
  page: number;
  pageSize: number;
  /** Count of items matching the current filters. */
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
  measuredAt: string | null;
  measuring: boolean;
}

interface Weight {
  bytes: number;
  files: number;
}

interface Sums {
  totalBytes: number;
  totalCount: number;
  unusedBytes: number;
  unusedCount: number;
  categoryCounts: Record<StorageCategory, number>;
  kinds: Record<StorageCategory, Weight>;
  servers: Map<string, Weight>;
  users: Map<string, Weight>;
}

interface Activity {
  /** Everyone's newest message, in ms. */
  newest: Map<string, number>;
  /** Messages of the last 30 days. */
  servers: Map<string, number>;
  users: Map<string, number>;
}

interface Measurement {
  at: Date;
  items: Map<string, OwnedItem>;
  activity: Activity;
  /** Added up from `items` when someone asks; null once one of them changed. */
  sums: Sums | null;
}

let last: Measurement | null = null;
let running: Promise<Measurement> | null = null;
let failedAt = 0;
/** Folders that changed while a measurement runs: it may have read them before. */
const touched = new Set<string>();

/** Measures now, or gives the measurement that already runs. */
export function measureStorage(): Promise<Measurement> {
  if (!running) {
    touched.clear();
    running = measure()
      .catch((err: unknown) => {
        failedAt = Date.now();
        // Only the code: the message has the names of files in it.
        const { code, cause, name } = err as { code?: string; cause?: { code?: string }; name?: string };
        log.warn('measuring the storage failed', { why: code ?? cause?.code ?? name });
        throw err;
      })
      .finally(() => (running = null));
  }
  return running;
}

/** For those who don't wait for it. */
export function startMeasuring(): void {
  measureStorage().catch(() => undefined); // it is in the log
}

function measureIfOld(): void {
  const isOld = !last || Date.now() - last.at.getTime() > FRESH_MS;
  if (isOld && Date.now() - failedAt > AFTER_FAILURE_MS) startMeasuring();
}

const stateNow = () => ({ measuredAt: last?.at.toISOString() ?? null, measuring: running !== null });

/** The last measurement. Waits only if there has never been one. */
async function measurement(): Promise<Measurement> {
  if (!last) return measureStorage();
  measureIfOld();
  return last;
}

/** For tests: as after a start. */
export async function forgetMeasurement(): Promise<void> {
  await running?.catch(() => undefined);
  last = null;
  failedAt = 0;
}

/**
 * Something in a file's folder was deleted or written again. Looks at that one
 * folder; everything else that was measured stays.
 */
export async function storedFileChanged(attachmentId: bigint): Promise<void> {
  const id = attachmentId.toString();
  if (running) touched.add(id);
  if (last?.items.has(id)) await readAgain(last, id);
}

/**
 * Whether a file is in use, although the admin's page said it isn't. The page
 * and the measurement can be some time old, and a photo may have been sent
 * since. The measurement knows it from then on.
 */
export async function isUsedAfterAll(db: Reader, attachmentId: bigint, wasShownUnused: boolean): Promise<boolean> {
  const id = attachmentId.toString();
  const measured = last;
  const item = measured?.items.get(id);
  if (item?.referenced) return wasShownUnused;
  if (!item && !wasShownUnused) return false;

  const file = await readFolder(id);
  if (!file) return false;
  const found: OwnedItem = { id, ...file, ...NOBODYS };
  await findOwners(db, new Map([[id, found]]), attachmentId);
  if (found.referenced && item) {
    Object.assign(item, found);
    measured!.sums = null;
  }
  return found.referenced;
}

async function readAgain(into: Measurement, id: string): Promise<void> {
  const file = await readFolder(id);
  // Asked for after the reading: it may have been deleted meanwhile.
  const item = into.items.get(id);
  if (!item) return;
  if (file) Object.assign(item, file);
  else into.items.delete(id);
  into.sums = null;
}

// ── Measuring ──────────────────────────────────────────────────────────────

async function measure(): Promise<Measurement> {
  const at = new Date();
  const items = new Map<string, OwnedItem>();
  const ids = (await storedIds()).values();
  const readSome = async () => {
    for (const id of ids) {
      const file = await readFolder(id);
      if (file) items.set(id, { id, ...file, ...NOBODYS });
    }
  };
  await Promise.all(Array.from({ length: FOLDERS_AT_ONCE }, readSome));
  // The disk first: a file is there before its row is.
  const { db } = await import('../db');
  await findOwners(db, items);
  const done: Measurement = { at, items, activity: await findActivity(at), sums: null };
  while (touched.size > 0) {
    const [id] = touched;
    touched.delete(id!);
    await readAgain(done, id!);
  }
  failedAt = 0;
  return (last = done);
}

async function storedIds(): Promise<string[]> {
  try {
    return (await fs.readdir(env.UPLOAD_DIR)).filter((name) => /^\d+$/.test(name));
  } catch (err) {
    // Nobody has uploaded anything yet.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

type StoredFile = Pick<StorageItem, 'filename' | 'format' | 'compressed' | 'sizeBytes' | 'mtimeMs'>;

/** Everything about one upload folder in one go; null if there is none. Files
 *  lie in it under a key, those from before the keys directly. */
async function readFolder(id: string): Promise<StoredFile | null> {
  const folder = path.join(env.UPLOAD_DIR, id);
  const about = await fs.stat(folder).catch(() => null);
  if (!about?.isDirectory()) return null;

  let sizeBytes = 0;
  let filename: string | null = null;
  let keyed: string | null = null;
  const weigh = async (file: string) => {
    sizeBytes += await fs.stat(file).then((s) => s.size, () => 0);
  };
  const list = (dir: string) => fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of await list(folder)) {
    if (entry.isFile()) {
      await weigh(path.join(folder, entry.name));
      // A dot: half written. Saved names never start with one.
      if (!entry.name.startsWith('.')) filename ??= entry.name;
    } else if (entry.isDirectory()) {
      for (const inner of await list(path.join(folder, entry.name))) {
        if (!inner.isFile()) continue;
        await weigh(path.join(folder, entry.name, inner.name));
        if (isStorageKey(entry.name) && !inner.name.startsWith('.')) keyed ??= `${entry.name}/${inner.name}`;
      }
    }
  }
  filename ??= keyed;
  const dot = filename?.lastIndexOf('.') ?? -1;
  const format = dot > -1 ? filename!.slice(dot + 1).toLowerCase() : null;
  return { filename, format, compressed: compressionState(format), sizeBytes, mtimeMs: about.mtime.getTime() };
}

/**
 * Heuristic: is this file already in a space-efficient (lossy-
 * compressed) image format? true = jpg/webp/avif, false = png/gif/bmp/
 * tiff (lossless or uncompressed — candidates for compression), null =
 * not an image we reason about.
 */
function compressionState(format: string | null): boolean | null {
  if (!format) return null;
  if (['jpg', 'jpeg', 'webp', 'avif'].includes(format)) return true;
  if (['png', 'gif', 'bmp', 'tiff', 'tif'].includes(format)) return false;
  return null;
}

/**
 * Writes on every file what it is used for and whose it is. The first place
 * that shows it decides, messages before pictures: anyone may take the address
 * of a photo in someone's message as their own picture. `only` looks for that
 * one file.
 */
async function findOwners(db: Reader, items: Map<string, OwnedItem>, only?: bigint): Promise<void> {
  const { schema: s } = await import('../db');
  const own = (item: OwnedItem, guildId: bigint | null, userId: bigint | null) => {
    item.guildId ??= guildId?.toString() ?? null;
    item.userId ??= userId?.toString() ?? null;
  };
  const use = (item: OwnedItem, is: StorageCategory) => {
    if (item.referenced) return;
    item.referenced = true;
    item.category = is;
  };

  // Of deleted messages: nothing shows them any more, but it is known whose they were.
  const left: Array<[OwnedItem, bigint | null, bigint | null]> = [];
  for (let after = -1n; ; ) {
    const rows = await db
      .select({
        id: s.attachments.id,
        guildId: s.channels.guildId,
        userId: s.messages.authorId,
        isShown: sql<boolean>`${s.messages.deletedAt} IS NULL AND ${s.channels.deletedAt} IS NULL`,
      })
      .from(s.attachments)
      .innerJoin(s.messages, eq(s.messages.id, s.attachments.messageId))
      .innerJoin(s.channels, eq(s.channels.id, s.messages.channelId))
      .where(only === undefined ? gt(s.attachments.id, after) : eq(s.attachments.id, only))
      .orderBy(asc(s.attachments.id))
      .limit(ROWS_AT_ONCE);
    for (const row of rows) {
      const item = items.get(row.id.toString());
      if (!item) continue;
      item.isDirect = row.guildId === null;
      if (!row.isShown) {
        left.push([item, row.guildId, row.userId]);
        continue;
      }
      use(item, 'attachment');
      own(item, row.guildId, row.userId);
    }
    if (rows.length < ROWS_AT_ONCE) break;
    after = rows.at(-1)!.id;
  }

  for (const place of await picturePlaces()) {
    for await (const { url, guildId, userId } of picturesOf(db, place, only)) {
      const item = items.get(parseCdnAttachmentId(url)?.toString() ?? '');
      if (!item) continue;
      use(item, place.is);
      own(item, guildId, userId);
    }
  }
  for (const [item, guildId, userId] of left) own(item, guildId, userId);
}

interface Picture {
  url: string;
  guildId: bigint | null;
  userId: bigint | null;
}

/** A place's pictures, some thousands at a time. */
async function* picturesOf(db: Reader, { column, shows, guild, user, by }: PicturePlace, only?: bigint): AsyncGenerator<Picture> {
  if (!by) {
    const rows = await db.selectDistinct({ url: sql<string>`${column}` }).from(column.table).where(shows(only));
    for (const { url } of rows) yield { url, guildId: null, userId: null };
    return;
  }
  const [first, second] = by;
  for (let after: SQL | undefined; ; ) {
    const rows = await db
      .select({
        url: sql<string>`${column}`,
        guildId: guild ? sql<string | null>`${guild}` : sql<null>`NULL`,
        userId: user ? sql<string | null>`${user}` : sql<null>`NULL`,
        first: sql<string>`${first}`,
        second: second ? sql<string>`${second}` : sql<null>`NULL`,
      })
      .from(column.table)
      .where(and(shows(only), after))
      .orderBy(asc(first), ...(second ? [asc(second)] : []))
      .limit(ROWS_AT_ONCE);
    for (const { url, guildId, userId } of rows) {
      yield { url, guildId: guildId === null ? null : BigInt(guildId), userId: userId === null ? null : BigInt(userId) };
    }
    const end = rows.at(-1);
    if (!end || rows.length < ROWS_AT_ONCE) return;
    const next = BigInt(end.first);
    after = second ? or(gt(first, next), and(eq(first, next), gt(second, BigInt(end.second!)))) : gt(first, next);
  }
}

async function findActivity(now: Date): Promise<Activity> {
  const { db, schema: s } = await import('../db');
  const found: Activity = { newest: new Map(), servers: new Map(), users: new Map() };

  for (let after = -1n; ; ) {
    // One look into the index per person, instead of all messages.
    const rows = (await db.execute(sql`
      SELECT u.id::text AS id, (
        SELECT extract(epoch FROM m.created_at)::float8 * 1000 FROM messages m
        WHERE m.author_id = u.id AND m.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT 1
      ) AS newest
      FROM users u WHERE u.id > ${after.toString()}::bigint ORDER BY u.id LIMIT ${ROWS_AT_ONCE}`)) as unknown as Array<{
      id: string;
      newest: number | null;
    }>;
    for (const { id, newest } of rows) if (newest !== null) found.newest.set(id, Number(newest));
    if (rows.length < ROWS_AT_ONCE) break;
    after = BigInt(rows.at(-1)!.id);
  }

  // A day at a time, by the time that is in the number of each message.
  const day = (n: number) => minSnowflakeForDate(new Date(now.getTime() - n * DAY_MS));
  const more = (to: Map<string, number>, id: bigint | null, n: number) => {
    if (id !== null) to.set(id.toString(), (to.get(id.toString()) ?? 0) + n);
  };
  for (let n = ACTIVE_DAYS; n > 0; n--) {
    const rows = await db
      .select({ guildId: s.channels.guildId, userId: s.messages.authorId, n: count() })
      .from(s.messages)
      .innerJoin(s.channels, eq(s.channels.id, s.messages.channelId))
      .where(
        and(
          gte(s.messages.id, day(n)),
          n > 1 ? lt(s.messages.id, day(n - 1)) : undefined,
          sql`${s.messages.deletedAt} IS NULL`,
        ),
      )
      .groupBy(s.channels.guildId, s.messages.authorId);
    for (const row of rows) {
      more(found.servers, row.guildId, row.n);
      more(found.users, row.userId, row.n);
    }
  }
  return found;
}

function sumsOf(m: Measurement): Sums {
  if (m.sums) return m.sums;
  const sums: Sums = {
    totalBytes: 0,
    totalCount: m.items.size,
    unusedBytes: 0,
    unusedCount: 0,
    categoryCounts: { attachment: 0, avatar: 0, banner: 0, emoji: 0, sticker: 0, other: 0, unused: 0 },
    kinds: {
      attachment: { bytes: 0, files: 0 },
      avatar: { bytes: 0, files: 0 },
      banner: { bytes: 0, files: 0 },
      emoji: { bytes: 0, files: 0 },
      sticker: { bytes: 0, files: 0 },
      other: { bytes: 0, files: 0 },
      unused: { bytes: 0, files: 0 },
    },
    servers: new Map(),
    users: new Map(),
  };
  const add = (to: Map<string, Weight>, id: string | null, bytes: number) => {
    if (id === null) return;
    const weight = to.get(id) ?? { bytes: 0, files: 0 };
    weight.bytes += bytes;
    weight.files++;
    to.set(id, weight);
  };
  for (const { category, referenced, sizeBytes, guildId, userId } of m.items.values()) {
    sums.totalBytes += sizeBytes;
    sums.categoryCounts[category]++;
    sums.kinds[category].bytes += sizeBytes;
    sums.kinds[category].files++;
    if (referenced) {
      // One sent in a server counts for both.
      add(sums.servers, guildId, sizeBytes);
      add(sums.users, userId, sizeBytes);
    } else {
      sums.unusedBytes += sizeBytes;
      sums.unusedCount++;
    }
  }
  return (m.sums = sums);
}

// ── Asking ─────────────────────────────────────────────────────────────────

/** Numbers as texts, the lower first. */
const byId = (a: { id: string }, b: { id: string }) => a.id.length - b.id.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** All that lies on the disk, in numbers. */
export async function storageTotals() {
  const { totalBytes, totalCount, unusedBytes, unusedCount, kinds } = sumsOf(await measurement());
  return { onDisk: { totalBytes, totalCount, unusedBytes, unusedCount, kinds }, ...stateNow() };
}

/** The stored files one by one, 50 to a page. */
export async function listStorageItems(opts?: {
  page?: number;
  category?: StorageCategory | 'all';
  sort?: 'size' | 'smallest' | 'recent';
  q?: string;
  /** Restrict to files belonging to one guild (server). */
  guildId?: string;
  /** Restrict to one person's files. */
  userId?: string;
}): Promise<StorageListing> {
  const page = Math.max(1, Math.floor(opts?.page ?? 1));
  const category = opts?.category ?? 'all';
  const query = (opts?.q ?? '').trim().toLowerCase();
  const guildId = opts?.guildId?.trim() || undefined;
  const userId = opts?.userId?.trim() || undefined;

  const measured = await measurement();
  const { servers: _servers, users: _users, kinds: _kinds, ...totals } = sumsOf(measured);

  // Of a person's direct chats only how much they sent there, not what: a list
  // of someone's private photos is nothing to manage a disk with.
  const nameOf = (i: OwnedItem) => (userId && i.isDirect ? null : i.filename);
  const chosen = [...measured.items.values()].filter(
    (i) => (!guildId || i.guildId === guildId) && (!userId || i.userId === userId),
  );
  // The numbers on the kinds are those of whoever is chosen. What is searched for
  // doesn't change them, and the other totals stay those of the whole disk.
  if (guildId || userId) {
    totals.categoryCounts = { attachment: 0, avatar: 0, banner: 0, emoji: 0, sticker: 0, other: 0, unused: 0 };
    for (const i of chosen) totals.categoryCounts[i.category]++;
  }
  const filtered = chosen.filter(
    (i) =>
      (category === 'all' || i.category === category) &&
      (!query || (nameOf(i) ?? i.id).toLowerCase().includes(query)),
  );
  const order = {
    size: (a: StorageItem, b: StorageItem) => b.sizeBytes - a.sizeBytes,
    smallest: (a: StorageItem, b: StorageItem) => a.sizeBytes - b.sizeBytes,
    recent: (a: StorageItem, b: StorageItem) => b.mtimeMs - a.mtimeMs,
  }[opts?.sort ?? 'size'];
  filtered.sort((a, b) => order(a, b) || byId(a, b));

  const start = (page - 1) * PAGE_SIZE;
  return {
    items: filtered.slice(start, start + PAGE_SIZE).map((i) => {
      const { userId: _userId, isDirect: _isDirect, ...item } = i;
      return { ...item, filename: nameOf(i) };
    }),
    page,
    pageSize: PAGE_SIZE,
    total: filtered.length,
    filteredBytes: filtered.reduce((n, i) => n + i.sizeBytes, 0),
    ...totals,
    ...stateNow(),
  };
}

export type WeightsOf = 'servers' | 'users';
export type WeightsSort = 'largest' | 'smallest' | 'active' | 'quiet';

export interface StorageWeight {
  id: string;
  name: string;
  /** A person's username. */
  handle: string | null;
  imageUrl: string | null;
  /** How many are in a server. */
  members: number | null;
  /** Of people only. */
  isBot?: boolean;
  bytes: number;
  files: number;
  lastActiveAt: string | null;
  messages30d: number;
  /** Deleted, but files of theirs still lie on the disk. */
  gone: boolean;
}

/** Someone in the list, before it is known what they are called. */
interface Entry extends Weight {
  id: string;
  gone: boolean;
  /** In ms. */
  active: number | null;
}

const ORDERS: Record<WeightsSort, (a: Entry, b: Entry) => number> = {
  largest: (a, b) => b.bytes - a.bytes,
  smallest: (a, b) => a.bytes - b.bytes,
  active: (a, b) => (b.active ?? 0) - (a.active ?? 0),
  // Who was never there has been quiet the longest.
  quiet: (a, b) => (a.active ?? 0) - (b.active ?? 0),
};

const GONE: Record<WeightsOf, string> = { servers: 'Deleted server', users: 'Deleted account' };

/**
 * All servers or all people with what their files weigh. Never waits for the
 * disk: before the first measurement everyone is there with 0.
 */
export async function storageWeights(opts: { of: WeightsOf; sort: WeightsSort; q?: string; page: number }) {
  const { of, sort, page } = opts;
  const q = opts.q?.trim() ?? '';
  measureIfOld();
  const { everyone, describe } = of === 'servers' ? await servers(q) : await people(q);
  // Only now, and all at once: a measurement may have ended while the database answered.
  const state = stateNow();
  const weights = last ? sumsOf(last)[of] : new Map<string, Weight>();
  const newest = of === 'users' ? last?.activity.newest : undefined;
  const month = last?.activity[of];

  // Whoever weighs something but isn't in the database at all any more.
  const known = new Set(everyone.map((e) => e.id));
  for (const id of weights.keys()) if (!known.has(id)) everyone.push({ id, gone: true, fits: false, active: null });

  const goneFit = GONE[of].toLowerCase().includes(q.toLowerCase());
  const sum: Weight = { bytes: 0, files: 0 };
  const entries: Entry[] = [];
  for (const { id, gone, fits, active } of everyone) {
    const { bytes, files } = weights.get(id) ?? { bytes: 0, files: 0 };
    if (gone ? !goneFit || files === 0 : !fits) continue;
    sum.bytes += bytes;
    sum.files += files;
    entries.push({ id, gone, bytes, files, active: Math.max(active ?? 0, newest?.get(id) ?? 0) || null });
  }
  entries.sort((a, b) => ORDERS[sort](a, b) || byId(a, b));

  const shown = entries.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const details = await describe(shown.filter((e) => !e.gone).map((e) => BigInt(e.id)));
  const rows = shown.map(({ id, gone, bytes, files, active }): StorageWeight => {
    const about = details.get(id);
    return {
      id,
      name: about?.name ?? GONE[of],
      handle: about?.handle ?? null,
      imageUrl: about?.imageUrl ?? null,
      members: about?.members ?? null,
      ...(of === 'users' ? { isBot: about?.isBot ?? false } : {}),
      bytes,
      files,
      lastActiveAt: active === null ? null : new Date(active).toISOString(),
      messages30d: month?.get(id) ?? 0,
      // Or deleted since the list was made.
      gone: gone || !about,
    };
  });
  let largestBytes = 0;
  for (const { bytes } of weights.values()) largestBytes = Math.max(largestBytes, bytes);
  return { of, sort, page, pageSize: PAGE_SIZE, total: entries.length, ...sum, largestBytes, ...state, rows };
}

interface Everyone {
  everyone: Array<{ id: string; gone: boolean; fits: boolean; active: number | null }>;
  describe: (ids: bigint[]) => Promise<Map<string, Partial<StorageWeight> & { name: string }>>;
}

async function servers(q: string): Promise<Everyone> {
  const { db, schema: s } = await import('../db');
  const [rows, newest] = await Promise.all([
    db
      .select({
        id: s.guilds.id,
        gone: sql<boolean>`${s.guilds.deletedAt} IS NOT NULL`,
        fits: sql<boolean>`${ilike(s.guilds.name, `%${likeLiteral(q)}%`)}`,
      })
      .from(s.guilds),
    db
      .select({ id: s.channels.guildId, message: max(s.channels.lastMessageId) })
      .from(s.channels)
      .where(isNotNull(s.channels.guildId))
      .groupBy(s.channels.guildId),
  ]);
  const active = new Map<string, number>();
  for (const { id, message } of newest) {
    if (message) active.set(id!.toString(), Number(BigInt(message) >> TIMESTAMP_SHIFT) + SNOWFLAKE_EPOCH_MS);
  }
  return {
    everyone: rows.map(({ id, gone, fits }) => ({ id: id.toString(), gone, fits, active: active.get(id.toString()) ?? null })),
    describe: async (ids) => {
      if (ids.length === 0) return new Map();
      const [about, members] = await Promise.all([
        db
          .select({ id: s.guilds.id, name: s.guilds.name, imageUrl: s.guilds.iconUrl })
          .from(s.guilds)
          .where(inArray(s.guilds.id, ids)),
        db
          .select({ id: s.guildMembers.guildId, n: count() })
          .from(s.guildMembers)
          .where(inArray(s.guildMembers.guildId, ids))
          .groupBy(s.guildMembers.guildId),
      ]);
      const inside = new Map(members.map((m) => [m.id, m.n]));
      return new Map(
        about.map(({ id, name, imageUrl }) => [id.toString(), { name, imageUrl, members: inside.get(id) ?? 0 }]),
      );
    },
  };
}

async function people(q: string): Promise<Everyone> {
  const { db, schema: s } = await import('../db');
  const pattern = `%${likeLiteral(q)}%`;
  const rows = await db
    .select({
      id: s.users.id,
      gone: sql<boolean>`${s.users.deletedAt} IS NOT NULL`,
      fits: sql<boolean>`${or(ilike(s.users.username, pattern), ilike(s.users.displayName, pattern))}`,
      seen: s.users.lastSeenAt,
    })
    .from(s.users);
  return {
    everyone: rows.map(({ id, gone, fits, seen }) => ({ id: id.toString(), gone, fits, active: seen?.getTime() ?? null })),
    describe: async (ids) => {
      if (ids.length === 0) return new Map();
      const about = await db
        .select({
          id: s.users.id,
          name: s.users.displayName,
          handle: s.users.username,
          imageUrl: s.users.avatarUrl,
          isBot: s.users.isBot,
        })
        .from(s.users)
        .where(inArray(s.users.id, ids));
      return new Map(about.map(({ id, ...rest }) => [id.toString(), rest]));
    },
  };
}
