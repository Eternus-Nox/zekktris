/**
 * Guild backup / restore
 * ----------------------
 * Export a guild's *configuration* — name, settings, roles, the channel
 * tree (categories + channels), role-level permission overrides — plus its
 * icon and banner images, as a single self-contained JSON document. Restore
 * rebuilds it as a BRAND-NEW guild owned by the importer (clone semantics),
 * so a restore can never mutate or corrupt a live server. It's the
 * "recover if something happens" path: keep the file, and you can stand the
 * server back up at any time.
 *
 * What's intentionally NOT in a backup:
 *   - messages, threads, and any message-derived channels (public_thread)
 *   - members, bans, invites, webhooks, automod rules, scheduled messages
 *   - member-targeted permission overrides (the members don't exist in the
 *     clone, so a per-member override has nothing to bind to)
 *
 * References between objects are expressed by a stable "key" (the source
 * snowflake as a string). On import every key is remapped to a freshly
 * minted snowflake; the @everyone role keeps the invariant everyoneId ===
 * guildId by mapping to the new guild id rather than a new role id.
 */

import type { Readable } from 'node:stream';
import { z } from 'zod';
import { db, schema } from '../db';
import { eq, and, isNull, inArray, ne } from 'drizzle-orm';
import { errors } from '../errors';
import { nextSnowflake } from '../snowflake';
import { writeAudit } from './audit';
import {
  CHANNEL_NAME_MAX_LENGTH,
  CHANNEL_TOPIC_MAX_LENGTH,
  EVERYONE_ROLE_NAME,
  GUILD_DESCRIPTION_MAX_LENGTH,
  ROLE_NAME_MAX_LENGTH,
  SLOWMODE_MAX_SECONDS,
} from '@zekktris/shared/constants';
import { isSnowflake } from '@zekktris/shared/snowflake';
import {
  saveUploadedFile,
  openAttachmentForRead,
  parseCdnAttachmentId,
} from './uploads';
import { readImageHeader } from '../lib/imageHeader';
import { colorSchema, guildNameSchema, int32, nameFromFile, textFromFile } from '../lib/validation';
import { givesPower } from './permissions';
import { mustStillBeThere } from './tombstones';

export const BACKUP_FORMAT = 'zekktris.guild-backup' as const;
export const BACKUP_VERSION = 1 as const;

/** Structural guild channel types that belong in a backup. Threads and DMs
 *  are excluded (see file header). */
const BACKUP_CHANNEL_TYPES = [
  'guild_text',
  'guild_category',
  'guild_voice',
  'guild_stage',
  'guild_forum',
  'guild_link',
] as const;
type BackupChannelType = (typeof BACKUP_CHANNEL_TYPES)[number];

export interface BackupImage {
  dataBase64: string;
  contentType: string;
  filename: string;
}

export interface GuildBackup {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  exportedAt: string;
  sourceGuildId: string;
  guild: {
    name: string;
    description: string | null;
    afkTimeoutSeconds: number;
    welcomeMessageEnabled: boolean;
    welcomeMessageTemplate: string | null;
    rulesContent: string | null;
    /** References into `channels[].key`, remapped on import. */
    systemChannelKey: string | null;
    afkChannelKey: string | null;
    welcomeChannelKey: string | null;
  };
  roles: Array<{
    key: string;
    isEveryone: boolean;
    name: string;
    color: number;
    position: number;
    /** bigint bitfield serialized as a decimal string. */
    permissions: string;
    hoist: boolean;
    mentionable: boolean;
    selfAssignable: boolean;
    description: string | null;
  }>;
  channels: Array<{
    key: string;
    type: BackupChannelType;
    name: string | null;
    topic: string | null;
    position: number;
    nsfw: boolean;
    rateLimitPerUser: number;
    linkUrl: string | null;
    parentKey: string | null;
  }>;
  /** Role-level overrides only. */
  overrides: Array<{
    channelKey: string;
    roleKey: string;
    allow: string;
    deny: string;
  }>;
  images: {
    icon: BackupImage | null;
    banner: BackupImage | null;
  };
}

const backupImageSchema = z.object({
  // ~20 MB decoded ceiling; icons/banners are far smaller in practice.
  dataBase64: z.string().max(28_000_000),
  contentType: z.string().max(100),
  filename: z.string().max(300),
});
const numericBigintString = z.string().refine(isSnowflake, 'expected a numeric string');
const keyString = z.string().min(1).max(40);

/** What a file has to look like before {@link importGuild} gets it, wherever it
 *  comes from. */
export const guildBackupSchema = z.object({
  format: z.literal('zekktris.guild-backup'),
  version: z.literal(1),
  exportedAt: z.string().max(64).optional(),
  sourceGuildId: keyString.optional(),
  guild: z.object({
    name: guildNameSchema,
    description: z.string().max(4000).nullable(),
    afkTimeoutSeconds: z.number().int().min(0).max(86_400),
    welcomeMessageEnabled: z.boolean(),
    welcomeMessageTemplate: z.string().max(4000).nullable(),
    rulesContent: z.string().max(20_000).nullable(),
    systemChannelKey: keyString.nullable(),
    afkChannelKey: keyString.nullable(),
    welcomeChannelKey: keyString.nullable(),
  }),
  roles: z
    .array(
      z.object({
        key: keyString,
        isEveryone: z.boolean(),
        name: z.string().min(1).max(100),
        color: colorSchema,
        position: int32(),
        permissions: numericBigintString,
        hoist: z.boolean(),
        mentionable: z.boolean(),
        selfAssignable: z.boolean(),
        description: z.string().max(4000).nullable(),
      }),
    )
    .max(1000),
  channels: z
    .array(
      z.object({
        key: keyString,
        type: z.enum([
          'guild_text',
          'guild_category',
          'guild_voice',
          'guild_stage',
          'guild_forum',
          'guild_link',
        ]),
        name: z.string().max(200).nullable(),
        topic: z.string().max(4000).nullable(),
        position: int32(),
        nsfw: z.boolean(),
        rateLimitPerUser: z.number().int().min(0).max(86_400),
        // Mirror the http(s)-scheme validation the normal channel
        // create/patch routes enforce (channels.ts) so an imported backup
        // can't persist an arbitrary-scheme linkUrl (e.g. javascript:/data:)
        // that later reaches the web client's window.open navigation sink.
        linkUrl: z
          .string()
          .trim()
          .max(2048)
          .url()
          .refine((u) => /^https?:\/\//i.test(u), {
            message: 'Link URL must use http or https',
          })
          .nullable(),
        parentKey: keyString.nullable(),
      }),
    )
    .max(2000),
  overrides: z
    .array(
      z.object({
        channelKey: keyString,
        roleKey: keyString,
        allow: numericBigintString,
        deny: numericBigintString,
      }),
    )
    .max(20_000),
  images: z.object({
    icon: backupImageSchema.nullable(),
    banner: backupImageSchema.nullable(),
  }),
});

// ───────────────────────────────────────────────────────────────────────────
// Export
// ───────────────────────────────────────────────────────────────────────────

function contentTypeFromName(filename: string): string {
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    default:
      return 'application/octet-stream';
  }
}

/** With two of that size there is room for all the rest: a file of more than
 *  8 MB can't be brought back (server.ts). */
const MAX_IMAGE_BYTES = 2.5 * 1024 * 1024;

const olderFirst = (a: { id: bigint }, b: { id: bigint }) => (a.id < b.id ? -1 : 1);

/** Read a `/cdn/<id>/<filename>` image off disk and base64-encode it.
 *  Returns null for missing/unreadable/non-cdn URLs — a backup with a
 *  dropped image is still a valid backup. */
async function readImage(url: string | null): Promise<BackupImage | null> {
  if (!url) return null;
  const id = parseCdnAttachmentId(url);
  if (id === null) return null;
  const m = url.match(/^\/cdn\/\d+\/(.+)$/);
  // A newer file's stored name is "<key>/<name>" (uploads.cdnUrlFor): opened
  // with its key, kept in the backup by its name alone.
  let stored = 'image';
  try {
    if (m?.[1]) stored = decodeURIComponent(m[1]);
  } catch {
    // Not an address that we gave out.
    return null;
  }
  const opened = await openAttachmentForRead(id, stored);
  if (!opened) return null;
  if (opened.size > MAX_IMAGE_BYTES) {
    (opened.stream as Readable).destroy();
    return null;
  }
  const filename = stored.slice(stored.lastIndexOf('/') + 1) || 'image';
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk as Buffer));
  } catch {
    // The disk won't give it.
    return null;
  }
  const buf = Buffer.concat(chunks);
  return {
    dataBase64: buf.toString('base64'),
    contentType: contentTypeFromName(filename),
    filename,
  };
}

/** Build a full backup document for a guild. Hidden channels are in it too, so
 *  the caller must have checked ADMINISTRATOR. Assumes the guild exists
 *  (throws notFound if not).
 *
 *  `includeImages` (default true) controls whether icon/banner bytes are
 *  embedded. Instance-level backups pass false for a lean config-only bundle
 *  (image bytes dominate size when bundling many guilds). */
export async function exportGuild(
  guildId: bigint,
  opts: { includeImages?: boolean } = {},
): Promise<GuildBackup> {
  const includeImages = opts.includeImages ?? true;
  const [guild] = await db
    .select()
    .from(schema.guilds)
    .where(and(eq(schema.guilds.id, guildId), isNull(schema.guilds.deletedAt)))
    .limit(1);
  if (!guild) throw errors.notFound('Guild');

  const roleRows = await db
    .select()
    .from(schema.roles)
    .where(eq(schema.roles.guildId, guildId));
  roleRows.sort((a, b) => a.position - b.position || olderFirst(a, b));

  const channelRows = (
    await db
      .select()
      .from(schema.channels)
      .where(
        and(eq(schema.channels.guildId, guildId), isNull(schema.channels.deletedAt)),
      )
  ).filter((c): c is typeof c & { type: BackupChannelType } =>
    (BACKUP_CHANNEL_TYPES as readonly string[]).includes(c.type),
  );
  channelRows.sort((a, b) => a.position - b.position || olderFirst(a, b));

  const channelIds = channelRows.map((c) => c.id);
  const roleIdSet = new Set(roleRows.map((r) => r.id.toString()));

  const overrideRows =
    channelIds.length > 0
      ? await db
          .select()
          .from(schema.permissionOverrides)
          .where(
            and(
              inArray(schema.permissionOverrides.channelId, channelIds),
              eq(schema.permissionOverrides.targetType, 'role'),
            ),
          )
          .orderBy(schema.permissionOverrides.channelId, schema.permissionOverrides.targetId)
      : [];

  const key = (id: bigint) => id.toString();

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    sourceGuildId: key(guildId),
    guild: {
      name: guild.name,
      description: guild.description,
      afkTimeoutSeconds: guild.afkTimeoutSeconds,
      welcomeMessageEnabled: guild.welcomeMessageEnabled,
      welcomeMessageTemplate: guild.welcomeMessageTemplate,
      rulesContent: guild.rulesContent,
      systemChannelKey: guild.systemChannelId ? key(guild.systemChannelId) : null,
      afkChannelKey: guild.afkChannelId ? key(guild.afkChannelId) : null,
      welcomeChannelKey: guild.welcomeChannelId ? key(guild.welcomeChannelId) : null,
    },
    roles: roleRows.map((r) => ({
      // @everyone's id equals the guild id — flag it so import can preserve
      // that invariant instead of minting a stray role id.
      key: key(r.id),
      isEveryone: r.id === guildId,
      name: r.name,
      color: r.color,
      position: r.position,
      permissions: r.permissions.toString(),
      hoist: r.hoist,
      mentionable: r.mentionable,
      selfAssignable: r.selfAssignable,
      description: r.description,
    })),
    channels: channelRows.map((c) => ({
      key: key(c.id),
      type: c.type,
      name: c.name,
      topic: c.topic,
      position: c.position,
      nsfw: c.nsfw,
      rateLimitPerUser: c.rateLimitPerUser,
      linkUrl: c.linkUrl,
      parentKey: c.parentId ? key(c.parentId) : null,
    })),
    overrides: overrideRows
      // Defensive: only keep overrides whose role is actually in this export.
      .filter((o) => roleIdSet.has(o.targetId.toString()))
      .map((o) => ({
        channelKey: key(o.channelId),
        roleKey: key(o.targetId),
        allow: o.allow.toString(),
        deny: o.deny.toString(),
      })),
    images: includeImages
      ? {
          icon: await readImage(guild.iconUrl),
          banner: await readImage(guild.bannerUrl),
        }
      : { icon: null, banner: null },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Import (clone)
// ───────────────────────────────────────────────────────────────────────────

/** Reconstruct a base64 backup image as a freshly-stored upload, returning
 *  its new /cdn/ url. Runs OUTSIDE the import transaction (slow IO); an
 *  orphaned file on a failed import is reclaimed by the attachment GC. */
async function restoreImage(img: BackupImage | null, by: bigint): Promise<string | null> {
  if (!img) return null;
  let buf: Buffer;
  try {
    buf = Buffer.from(img.dataBase64, 'base64');
  } catch {
    return null;
  }
  // Without a picture that nobody could see the file is still good.
  if (!readImageHeader(buf)) return null;
  const file = new File([new Uint8Array(buf)], img.filename || 'image', {
    type: img.contentType || 'application/octet-stream',
  });
  const saved = await saveUploadedFile(file, { isPicture: true, by });
  return saved.url;
}

/**
 * Create a new guild from a backup, owned by `userId`. Returns the new
 * guild id. The backup is assumed already shape-validated by
 * {@link guildBackupSchema}; this layer enforces the relational invariants
 * (key remapping, @everyone, channel-ref types).
 *
 * `nameOverride`, when provided (checked like any name), replaces the name
 * stored in the backup. The create-server flow uses this so the name the
 * user typed wins over whatever the template/backup file was called.
 */
export async function importGuild(
  userId: bigint,
  backup: GuildBackup,
  nameOverride?: string,
): Promise<{ guildId: bigint; defaultChannelId: bigint | null }> {
  if (backup.format !== BACKUP_FORMAT) {
    throw errors.badRequest('Unrecognized backup file');
  }
  if (backup.version !== BACKUP_VERSION) {
    throw errors.badRequest(
      `Unsupported backup version ${String(backup.version)} (expected ${BACKUP_VERSION})`,
    );
  }
  if (!backup.roles.some((r) => r.isEveryone)) {
    throw errors.badRequest('Backup is missing its base @everyone role');
  }
  const twice = (names: string[]) => new Set(names).size < names.length;
  if (
    backup.roles.filter((r) => r.isEveryone).length > 1 ||
    twice(backup.roles.map((r) => r.key)) ||
    twice(backup.channels.map((c) => c.key)) ||
    twice(backup.overrides.map((o) => JSON.stringify([o.channelKey, o.roleKey])))
  ) {
    throw errors.badRequest('Backup has the same thing in it twice');
  }

  // Pre-store images before opening the transaction.
  const iconUrl = await restoreImage(backup.images.icon, userId);
  const bannerUrl = await restoreImage(backup.images.banner, userId);

  const guildId = nextSnowflake();
  const everyoneRoleId = guildId; // invariant: @everyone id === guild id

  // key → new snowflake maps
  const roleIdByKey = new Map<string, bigint>();
  for (const r of backup.roles) {
    roleIdByKey.set(r.key, r.isEveryone ? everyoneRoleId : nextSnowflake());
  }
  const channelIdByKey = new Map<string, bigint>();
  for (const ch of backup.channels) {
    channelIdByKey.set(ch.key, nextSnowflake());
  }

  // Pick a sensible landing channel for post-restore navigation: the
  // lowest-position text channel (ties broken by key for determinism).
  const firstText = backup.channels
    .filter((c) => c.type === 'guild_text')
    .sort((a, b) => a.position - b.position || (a.key < b.key ? -1 : 1))[0];
  const defaultChannelId = firstText ? channelIdByKey.get(firstText.key) ?? null : null;

  // Resolve guild-level channel references, validating the afk target is
  // actually a voice channel (otherwise the resolver invariant breaks).
  const resolveChannel = (k: string | null): bigint | null =>
    k ? channelIdByKey.get(k) ?? null : null;
  const systemChannelId = resolveChannel(backup.guild.systemChannelKey);
  const welcomeChannelId = resolveChannel(backup.guild.welcomeChannelKey);
  let afkChannelId = resolveChannel(backup.guild.afkChannelKey);
  if (afkChannelId !== null) {
    const afkCh = backup.channels.find((c) => channelIdByKey.get(c.key) === afkChannelId);
    if (!afkCh || afkCh.type !== 'guild_voice') afkChannelId = null;
  }

  // Anybody could take such a role for themselves, whoever the file is from.
  const powerful = new Set(backup.overrides.filter((o) => givesPower(BigInt(o.allow))).map((o) => o.roleKey));

  // What the routes would refuse is put right: the file is good all the same.
  const rulesContent = textFromFile(backup.guild.rulesContent, 10_000);
  await db.transaction(async (tx) => {
    await tx.insert(schema.guilds).values({
      id: guildId,
      name: nameOverride ?? backup.guild.name,
      description: textFromFile(backup.guild.description, GUILD_DESCRIPTION_MAX_LENGTH),
      iconUrl,
      bannerUrl,
      ownerId: userId,
      afkTimeoutSeconds: Math.min(Math.max(backup.guild.afkTimeoutSeconds, 60), 3600),
      welcomeMessageEnabled: backup.guild.welcomeMessageEnabled,
      welcomeMessageTemplate: textFromFile(backup.guild.welcomeMessageTemplate, 1000),
      rulesContent,
      rulesUpdatedAt: rulesContent ? new Date() : null,
      updatedAt: new Date(),
    });
    await mustStillBeThere(tx, userId);

    for (const r of backup.roles) {
      const id = roleIdByKey.get(r.key);
      if (id === undefined) continue;
      await tx.insert(schema.roles).values({
        id,
        guildId,
        name: r.isEveryone ? EVERYONE_ROLE_NAME : nameFromFile(r.name, ROLE_NAME_MAX_LENGTH, 'Role'),
        color: r.color,
        position: r.position,
        permissions: BigInt(r.permissions),
        hoist: r.hoist,
        mentionable: r.mentionable,
        selfAssignable: r.selfAssignable && !r.isEveryone && !givesPower(BigInt(r.permissions)) && !powerful.has(r.key),
        // Only @everyone is managed; cloned custom roles are normal roles.
        managed: r.isEveryone,
        description: textFromFile(r.description, 200),
      });
    }

    await tx.insert(schema.guildMembers).values({ guildId, userId });

    // Only a category holds channels, and never another category.
    const categories = new Set(backup.channels.filter((c) => c.type === 'guild_category').map((c) => c.key));
    // Insert categories first so child channels' parentId FK resolves.
    const ordered = [
      ...backup.channels.filter((c) => c.type === 'guild_category'),
      ...backup.channels.filter((c) => c.type !== 'guild_category'),
    ];
    for (const ch of ordered) {
      const id = channelIdByKey.get(ch.key);
      if (id === undefined) continue;
      await tx.insert(schema.channels).values({
        id,
        guildId,
        type: ch.type,
        name: nameFromFile(ch.name, CHANNEL_NAME_MAX_LENGTH, 'channel'),
        topic: textFromFile(ch.topic, CHANNEL_TOPIC_MAX_LENGTH),
        position: ch.position,
        nsfw: ch.nsfw,
        rateLimitPerUser: Math.min(ch.rateLimitPerUser, SLOWMODE_MAX_SECONDS),
        linkUrl: ch.linkUrl,
        parentId: ch.parentKey && categories.has(ch.parentKey) && ch.type !== 'guild_category' ? channelIdByKey.get(ch.parentKey) : null,
      });
    }

    for (const o of backup.overrides) {
      const channelId = channelIdByKey.get(o.channelKey);
      const targetId = roleIdByKey.get(o.roleKey);
      if (channelId === undefined || targetId === undefined) continue;
      await tx.insert(schema.permissionOverrides).values({
        channelId,
        targetType: 'role',
        targetId,
        allow: BigInt(o.allow),
        deny: BigInt(o.deny),
      });
    }

    if (systemChannelId !== null || welcomeChannelId !== null || afkChannelId !== null) {
      await tx
        .update(schema.guilds)
        .set({ systemChannelId, welcomeChannelId, afkChannelId, updatedAt: new Date() })
        .where(eq(schema.guilds.id, guildId));
    }

    await writeAudit({
      tx,
      guildId,
      actorId: userId,
      action: 'guild.create',
      targetType: 'guild',
      targetId: guildId,
      changes: { restoredFrom: backup.sourceGuildId },
    });
  });

  return { guildId, defaultChannelId };
}

