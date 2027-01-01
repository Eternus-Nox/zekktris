/**
 * Pictures from before they were fitted
 * -------------------------------------
 * Profile pictures, server pictures and banners used to be stored in whatever
 * shape and size they came, and a GIF as it was: megabytes that everyone
 * loads. This fits each of them to its spot (spotPictures.ts), once, in the
 * background, so that nobody has to upload theirs again. It looks the same: the
 * apps always showed the middle.
 *
 * Ids grow with time, so a lower one than at the first start of a version that
 * fits pictures means: hasn't been through. A new one gets a new id. The old
 * file stays for a month: a database from before, like the backup that an
 * update makes, still names it.
 *
 * Webhooks keep theirs: each of their messages holds the address it was posted
 * with, and would lose the picture.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { and, eq, like } from 'drizzle-orm';
import { db, schema } from '../db';
import { env } from '../env';
import * as dispatch from '../gateway/dispatch';
import { toGuild } from '../lib/dto';
import { canShrinkPictures } from '../lib/media';
import { log } from '../log';
import { nextSnowflake } from '../snowflake';
import { getSetting, setSetting } from './instanceSettings';
import { announceProfile } from './profileUpdates';
import { saveSpotPicture, type SpotName } from './spotPictures';
import { deleteAttachmentFile, openAttachmentForRead, parseCdnAttachmentId } from './uploads';

const FITTED_SINCE = 'pictures.fitted_since';
/** Between two pictures. One that moves keeps a core busy for seconds. */
const PAUSE_MS = 250;
const OLD_FILE_STAYS_MS = 30 * 24 * 3600_000;

interface Place {
  spot: SpotName;
  all: () => Promise<Array<{ id: bigint; url: string | null }>>;
  /** Only if `from` is still what is there. */
  swap: (id: bigint, from: string, to: string) => Promise<boolean>;
}

const ofUsers = (column: 'avatarUrl' | 'bannerUrl', spot: SpotName): Place => ({
  spot,
  all: () =>
    db
      .select({ id: schema.users.id, url: schema.users[column] })
      .from(schema.users)
      .where(like(schema.users[column], '/cdn/%'))
      .orderBy(schema.users.id),
  swap: async (id, from, to) => {
    const [user] = await db
      .update(schema.users)
      .set({ [column]: to })
      .where(and(eq(schema.users.id, id), eq(schema.users[column], from)))
      .returning();
    if (user) await announceProfile(user);
    return user !== undefined;
  },
});

const ofGuilds = (column: 'iconUrl' | 'bannerUrl', spot: SpotName): Place => ({
  spot,
  all: () =>
    db
      .select({ id: schema.guilds.id, url: schema.guilds[column] })
      .from(schema.guilds)
      .where(like(schema.guilds[column], '/cdn/%'))
      .orderBy(schema.guilds.id),
  swap: async (id, from, to) => {
    const [guild] = await db
      .update(schema.guilds)
      .set({ [column]: to })
      .where(and(eq(schema.guilds.id, id), eq(schema.guilds[column], from)))
      .returning();
    if (guild && !guild.deletedAt) dispatch.guildUpdate(toGuild(guild), id);
    return guild !== undefined;
  },
});

const PLACES = [
  ofUsers('avatarUrl', 'avatar'),
  ofUsers('bannerUrl', 'banner'),
  ofGuilds('iconUrl', 'avatar'),
  ofGuilds('bannerUrl', 'banner'),
];

async function read(url: string, before: bigint): Promise<File | null> {
  const [, digits, key, inAddress] = /^\/cdn\/(\d+)\/(?:([\w-]{22})\/)?([^/]+)$/.exec(url) ?? [];
  if (!digits || !inAddress || BigInt(digits) >= before) return null;
  const name = decodeURIComponent(inAddress);
  if (name.includes('/')) return null; // not from us: it leads elsewhere
  const id = BigInt(digits);
  // Anyone may name any address as their picture. What is in a message stays
  // there.
  const inMessage = await db
    .select({ id: schema.attachments.id })
    .from(schema.attachments)
    .where(eq(schema.attachments.id, id))
    .limit(1);
  if (inMessage.length > 0) return null;
  const file = await openAttachmentForRead(id, name, key ?? null);
  if (!file) return null;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for await (const part of file.stream) parts.push(new Uint8Array(part as unknown as Buffer));
  return new File(parts, name);
}

/** Runs on one server at a time, at its start (index.ts). */
export async function fitOldPictures(opts: { stopping?: () => boolean; pauseMs?: number } = {}): Promise<number> {
  if (!canShrinkPictures()) return 0;
  let since = await getSetting(FITTED_SINCE);
  if (since === null) {
    since = nextSnowflake().toString();
    await setSetting(FITTED_SINCE, since);
  }
  const sum = { pictures: 0, bytesBefore: 0, bytesAfter: 0 };
  for (const { spot, all, swap } of PLACES) {
    for (const { id, url } of await all()) {
      if (opts.stopping?.()) return sum.pictures;
      try {
        const file = url && (await read(url, BigInt(since)));
        if (!file) continue;
        // The sweep of unused files goes by the date of the folder.
        const folder = path.join(env.UPLOAD_DIR, String(parseCdnAttachmentId(url)));
        await fs.utimes(folder, new Date(), new Date(Date.now() + OLD_FILE_STAYS_MS));
        const saved = await saveSpotPicture(file, { spot, what: 'The picture' });
        if (await swap(id, url, saved.url)) {
          sum.pictures++;
          sum.bytesBefore += file.size;
          sum.bytesAfter += saved.size;
        } else {
          await deleteAttachmentFile(saved.attachmentId);
        }
      } catch (err) {
        // Damaged, or too large to be shown as it is: it stays.
        log.info('an old picture was left as it is', { of: id.toString(), spot, why: (err as Error).message });
      }
      await new Promise((go) => setTimeout(go, opts.pauseMs ?? PAUSE_MS));
    }
  }
  if (sum.pictures > 0) log.info('old pictures were fitted to their spots', sum);
  return sum.pictures;
}
