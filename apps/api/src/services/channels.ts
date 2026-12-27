/**
 * Channels service
 * ----------------
 * CRUD for `channels` rows plus the per-channel permission overrides that
 * live alongside them.
 *
 * Channel types:
 *   guild_text       a regular text channel inside a guild
 *   guild_category   a "folder" that other channels can have as parent
 *   guild_voice      reserved for v1.1, accepted by the schema; v1 routes
 *                    refuse to create these
 *   dm / group_dm    private message channels (handled by services/dm.ts
 *                    in stage 5; not created here)
 *
 * Categories cannot have a parent. Non-categories can either have a
 * category as parent or be top-level.
 */

import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { computeChannelPermissions, type ResolvableOverride } from '@zekktris/shared/permissions';
import { db, schema } from '../db';
import { AppError, errors } from '../errors';
import { nextSnowflake } from '../snowflake';
import { writeAudit } from './audit';
import { assertCanManageRole, computeMemberGuildPermissions, givesPower, PARTICIPATION_PERMISSIONS, rankOf } from './permissions';
import { holdRole, roleIsUsed } from './roles';

type Channel = typeof schema.channels.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const olderFirst = (a: { id: bigint }, b: { id: bigint }) => (a.id < b.id ? -1 : 1);

export type GuildChannelType =
  | 'guild_text'
  | 'guild_category'
  | 'guild_voice'
  | 'guild_stage'
  | 'guild_forum'
  | 'guild_link';

export interface CreateChannelInput {
  guildId: bigint;
  actorId: bigint;
  type: GuildChannelType;
  name: string;
  topic?: string | null;
  parentId?: bigint | null;
  nsfw?: boolean;
  rateLimitPerUser?: number;
  /** Required when type='guild_link'; rejected for any other type.
      Server validates the URL parses + uses http(s) scheme. */
  linkUrl?: string | null;
}

export async function createChannel(input: CreateChannelInput) {
  if (input.type === 'guild_category' && input.parentId != null) {
    throw errors.badRequest('Categories cannot have a parent');
  }
  // Link channels need a URL; non-link channels must not carry one
  // (silently dropping would be a footgun).
  if (input.type === 'guild_link') {
    if (!input.linkUrl) {
      throw errors.badRequest('Link channels require a URL');
    }
  } else if (input.linkUrl != null) {
    throw errors.badRequest('linkUrl is only valid for link channels');
  }

  // Place new channels at the end. Position is per-guild but the sort key
  // really used by the client is (parentId, position) — so "end" means
  // largest among siblings with the same parent, a scalar subquery inside the
  // insert.
  const parentCond =
    input.parentId === null || input.parentId === undefined
      ? sql`${schema.channels.parentId} IS NULL`
      : sql`${schema.channels.parentId} = ${input.parentId}`;

  const id = nextSnowflake();
  const [channel] = await db.transaction(async (tx) => {
    // The check and the insert together, one layout change per server at a
    // time (as a move): otherwise the category could be deleted in between,
    // leaving the new channel live under it.
    await holdLayout(tx, input.guildId);
    if (input.parentId != null) {
      const parent = await tx
        .select({ id: schema.channels.id, type: schema.channels.type, guildId: schema.channels.guildId })
        .from(schema.channels)
        .where(and(
          eq(schema.channels.id, input.parentId),
          // Reject soft-deleted parents. Without this filter, a
          // moderator with MANAGE_CHANNELS can attach a new
          // channel to a category that was previously deleted —
          // and that category's permission overrides still flow
          // through the resolver (parent overrides are pulled by
          // parentId regardless of the parent's deletedAt). If
          // the deleted category had broad allows (a legitimate
          // grant from before its deletion), the new channel
          // inherits them, side-channeling elevated permissions.
          isNull(schema.channels.deletedAt),
        ))
        .limit(1);
      if (!parent[0]) throw errors.notFound('Parent channel');
      if (parent[0].guildId !== input.guildId) {
        throw errors.badRequest('Parent channel does not belong to this guild');
      }
      if (parent[0].type !== 'guild_category') {
        throw errors.badRequest('Parent must be a category');
      }
    }
    return tx
      .insert(schema.channels)
      .values({
        id,
        guildId: input.guildId,
        type: input.type,
        name: input.name,
        topic: input.topic ?? null,
        parentId: input.parentId ?? null,
        nsfw: input.nsfw ?? false,
        rateLimitPerUser: input.rateLimitPerUser ?? 0,
        linkUrl: input.linkUrl ?? null,
        // An imported server may have one at the very end of the numbers.
        position: sql`(SELECT LEAST(COALESCE(MAX(${schema.channels.position}), -1), 2147483646) + 1 FROM ${schema.channels} WHERE ${schema.channels.guildId} = ${input.guildId} AND ${parentCond})`,
      })
      .returning();
  });
  if (!channel) throw errors.internal('Channel insert returned no row');

  await writeAudit({
    guildId: input.guildId,
    actorId: input.actorId,
    action: 'channel.create',
    targetType: 'channel',
    targetId: id,
    changes: { name: input.name, type: input.type, parentId: input.parentId?.toString() ?? null },
  });

  return channel;
}

export async function listGuildChannels(guildId: bigint) {
  return db
    .select()
    .from(schema.channels)
    .where(
      and(
        eq(schema.channels.guildId, guildId),
        isNull(schema.channels.deletedAt),
      ),
    )
    .orderBy(asc(schema.channels.position), asc(schema.channels.id));
}

export async function getChannel(channelId: bigint) {
  const r = await db
    .select()
    .from(schema.channels)
    .where(and(eq(schema.channels.id, channelId), isNull(schema.channels.deletedAt)))
    .limit(1);
  return r[0] ?? null;
}

/** Ids of the live channels directly under `parentId` (a category's
    channels, or a channel's threads). */
export async function listChildChannelIds(parentId: bigint): Promise<bigint[]> {
  const rows = await db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(and(eq(schema.channels.parentId, parentId), isNull(schema.channels.deletedAt)));
  return rows.map((r) => r.id);
}

export interface UpdateChannelInput {
  channelId: bigint;
  actorId: bigint;
  name?: string;
  topic?: string | null;
  position?: number;
  parentId?: bigint | null;
  nsfw?: boolean;
  rateLimitPerUser?: number;
  /** Voice-channel only: disable voice in the channel. Route enforces type. */
  voiceDisabled?: boolean;
  /** Link-channel URL update. Only valid on guild_link channels;
      the route layer enforces that. */
  linkUrl?: string;
  /** With parentId: the parent the channel had when the move was authorized.
      One that has changed since makes the move a 409, as who may move a
      channel depends on the category it leaves. */
  fromParentId?: bigint | null;
}

/** Hold the category a channel is moving into against a delete until the move
    commits (deleteChannel removes a category's channels with it, and would
    miss one still on its way in, leaving it live under a deleted category).
    Throws when it is already gone. */
async function holdCategory(tx: Tx, categoryId: bigint): Promise<void> {
  const [held] = await tx
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(and(eq(schema.channels.id, categoryId), isNull(schema.channels.deletedAt)))
    .for('share');
  if (!held) throw errors.notFound('Parent channel');
}

/** What a move answers when the channel is no longer where it was moved from. */
const MOVED_MEANWHILE = 'This channel was just moved. Check where it is and try again.';

/**
 * One layout change per server at a time (a create, a move, a reorder, a
 * delete). They touch the same rows in different orders (the phones renumber
 * the category headings with every drag), so two at once locked each other
 * out and one failed with a 500 a second later.
 */
async function holdLayout(tx: Tx, guildId: bigint | null): Promise<void> {
  if (guildId === null) return;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${'channel-layout:' + guildId.toString()}, 0))`,
  );
}

/** The channel is (still) under `parentId`. */
const underParent = (parentId: bigint | null) =>
  parentId === null ? isNull(schema.channels.parentId) : eq(schema.channels.parentId, parentId);

export async function updateChannel(input: UpdateChannelInput) {
  const existing = await getChannel(input.channelId);
  if (!existing) throw errors.notFound('Channel');

  if (existing.type === 'guild_category' && input.parentId) {
    throw errors.badRequest('Categories cannot have a parent');
  }

  // If parentId is being changed (and isn't null), validate the new parent.
  if (input.parentId) {
    const parent = await db
      .select({ id: schema.channels.id, type: schema.channels.type, guildId: schema.channels.guildId })
      .from(schema.channels)
      .where(and(
        eq(schema.channels.id, input.parentId),
        // See createChannel's parent-validation block for the
        // rationale — soft-deleted categories still have their
        // overrides applied during permission resolution, so
        // reparenting under one would inherit potentially broad
        // grants that the deleted category was holding.
        isNull(schema.channels.deletedAt),
      ))
      .limit(1);
    if (!parent[0]) throw errors.notFound('Parent channel');
    if (parent[0].guildId !== existing.guildId) {
      throw errors.badRequest('Parent channel does not belong to this guild');
    }
    if (parent[0].type !== 'guild_category') {
      throw errors.badRequest('Parent must be a category');
    }
  }

  const update: Record<string, unknown> = { updatedAt: new Date() };
  if (input.name !== undefined) update.name = input.name;
  if (input.topic !== undefined) update.topic = input.topic;
  if (input.position !== undefined) update.position = input.position;
  if (input.parentId !== undefined) update.parentId = input.parentId;
  if (input.nsfw !== undefined) update.nsfw = input.nsfw;
  if (input.rateLimitPerUser !== undefined) update.rateLimitPerUser = input.rateLimitPerUser;
  if (input.voiceDisabled !== undefined) update.voiceDisabled = input.voiceDisabled;
  if (input.linkUrl !== undefined) update.linkUrl = input.linkUrl;

  const [updated] = await db.transaction(async (tx) => {
    if (input.parentId !== undefined) await holdLayout(tx, existing.guildId);
    if (input.parentId) await holdCategory(tx, input.parentId);
    return tx
      .update(schema.channels)
      .set(update)
      .where(
        and(
          eq(schema.channels.id, input.channelId),
          isNull(schema.channels.deletedAt),
          input.fromParentId === undefined ? undefined : underParent(input.fromParentId),
        ),
      )
      .returning();
  });
  if (!updated) {
    if (input.fromParentId !== undefined && (await getChannel(input.channelId))) {
      throw errors.conflict(MOVED_MEANWHILE);
    }
    throw errors.notFound('Channel');
  }

  if (existing.guildId) {
    await writeAudit({
      guildId: existing.guildId,
      actorId: input.actorId,
      action: 'channel.update',
      targetType: 'channel',
      targetId: input.channelId,
      changes: Object.fromEntries(
        Object.entries(update).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]),
      ),
    });
  }

  return updated;
}

/** One row of a bulk reorder, as reorderChannels' `authorize` hook sees it. */
export interface ReorderRow {
  /** The channel as it is now, before the reorder. */
  channel: Channel;
  position: number;
  /** The parent the channel ends up with (its current one when the row
      leaves parentId out). */
  parentId: bigint | null;
  /** The row changes the channel's position or parent. */
  moves: boolean;
  /** The row changes the channel's parent. */
  reparents: boolean;
}

/**
 * Atomic bulk reorder. Takes a list of `{channelId, position, parentId?}`
 * updates, applies them in a single transaction, and returns the
 * post-update rows for everything that actually changed (so the caller
 * can dispatch CHANNEL_UPDATE only for those).
 *
 * Validation:
 *   - Every channel must belong to the given guild (cross-guild moves
 *     are not supported)
 *   - parentId, when not null, must reference an existing category in
 *     the SAME guild
 *   - Categories themselves cannot be assigned a parent (no nesting)
 *
 * On any validation failure the transaction rolls back — no partial
 * reorder ever lands in the DB.
 */
export async function reorderChannels(input: {
  guildId: bigint;
  actorId: bigint;
  updates: ReadonlyArray<{
    channelId: bigint;
    position: number;
    parentId?: bigint | null;
  }>;
  /**
   * The caller's per-channel authorization. Runs once every row is known to
   * name a live channel of this guild, before the remaining validation and
   * any write, so a refused request learns nothing more about the channels
   * it named. Throw to refuse the whole batch. Return the ids of channels
   * whose rows should be left out instead: those keep their position.
   */
  authorize?: (
    rows: readonly ReorderRow[],
  ) => ReadonlySet<bigint> | void | Promise<ReadonlySet<bigint> | void>;
}): Promise<Channel[]> {
  if (input.updates.length === 0) return [];

  // Pre-fetch the current rows for all the channels referenced. Using a
  // single query keeps validation cheap and lets us diff for the
  // "actually changed" return value. Soft-deleted channels are
  // excluded — operating on them would silently churn state on
  // rows the user can't see.
  const ids = input.updates.map((u) => u.channelId);
  const before = await db
    .select()
    .from(schema.channels)
    .where(
      and(
        inArray(schema.channels.id, ids),
        isNull(schema.channels.deletedAt),
      ),
    );

  const byId = new Map(before.map((ch) => [ch.id, ch]));
  for (const u of input.updates) {
    const ch = byId.get(u.channelId);
    if (!ch) throw errors.notFound('Channel');
    if (ch.guildId !== input.guildId) {
      throw errors.badRequest('Channel does not belong to this guild');
    }
  }

  const rows: ReorderRow[] = input.updates.map((u) => {
    const ch = byId.get(u.channelId)!;
    const parentId = u.parentId === undefined ? ch.parentId : u.parentId;
    const reparents = parentId !== ch.parentId;
    return {
      channel: ch,
      position: u.position,
      parentId,
      moves: reparents || ch.position !== u.position,
      reparents,
    };
  });
  const leftAsIs = (input.authorize ? await input.authorize(rows) : undefined) ?? new Set<bigint>();

  for (const u of input.updates) {
    if (byId.get(u.channelId)!.type === 'guild_category' && u.parentId) {
      throw errors.badRequest('Categories cannot have a parent');
    }
  }

  // Validate any new parents in a single query. Soft-deleted parents
  // are excluded — re-parenting under a gone category leaves
  // dangling references that break the channel-list rendering.
  const newParentIds = Array.from(
    new Set(
      input.updates
        .map((u) => u.parentId)
        .filter((p): p is bigint => typeof p === 'bigint'),
    ),
  );
  if (newParentIds.length > 0) {
    const parents = await db
      .select({
        id: schema.channels.id,
        type: schema.channels.type,
        guildId: schema.channels.guildId,
      })
      .from(schema.channels)
      .where(
        and(
          inArray(schema.channels.id, newParentIds),
          isNull(schema.channels.deletedAt),
        ),
      );
    for (const p of parents) {
      if (p.guildId !== input.guildId) {
        throw errors.badRequest('Parent channel does not belong to this guild');
      }
      if (p.type !== 'guild_category') {
        throw errors.badRequest('Parent must be a category');
      }
    }
    if (parents.length !== newParentIds.length) {
      throw errors.notFound('Parent channel');
    }
  }

  // Only rows that actually change go into the UPDATE. Skipping no-op
  // rows keeps the CASE expression below tight, and skipping the whole
  // UPDATE when nothing changed (drag ended in the same spot) saves
  // an entire round-trip.
  const willChange = input.updates.filter((u, i) => rows[i]!.moves && !leftAsIs.has(u.channelId));
  if (willChange.length === 0) return [];

  // Apply all updates inside one transaction. We use a single UPDATE
  // with CASE expressions over `position` and (when applicable)
  // `parent_id`. The previous implementation issued one UPDATE per
  // moved row inside the same transaction — which on a single
  // Drizzle/postgres-js transaction connection serializes regardless
  // of any Promise.all wrapping, so a 500-channel reorder paid 500
  // sequential round-trips. With CASE we collapse that to one.
  const now = new Date();
  const updateIds = willChange.map((u) => u.channelId);

  // Position CASE — always populated because every willChange row
  // either changes position or has its parent_id changed (in which
  // case keeping its position via WHEN id=X THEN current_position is
  // still cheaper than re-computing client-side).
  const positionCases = willChange
    .map((u) => sql`WHEN ${schema.channels.id} = ${u.channelId} THEN ${u.position}`)
    .reduce(
      (acc, cur, i) => (i === 0 ? cur : sql`${acc} ${cur}`),
      sql.empty(),
    );

  // parent_id CASE — only for the rows that move to another parent.
  // The phones name every channel's parent on every drag, and one
  // that names the current parent wasn't authorized as a move: written
  // back, it would undo a move someone else made in the meantime. For
  // the same reason a move applies only while the channel is still
  // where it was authorized to leave. The ELSE branch keeps the
  // parent for everything else, and when no row reparents we omit the
  // parent_id column from the SET clause entirely.
  const reparented = rows.filter((r) => r.reparents && !leftAsIs.has(r.channel.id));
  const parentCases = reparented.length
    ? reparented
        .map(
          (r) =>
            sql`WHEN ${schema.channels.id} = ${r.channel.id} AND ${underParent(r.channel.parentId)} THEN ${r.parentId}`,
        )
        .reduce(
          (acc, cur, i) => (i === 0 ? cur : sql`${acc} ${cur}`),
          sql.empty(),
        )
    : null;

  const updatedRows = await db.transaction(async (tx) => {
    await holdLayout(tx, input.guildId);
    const joined = [...new Set(reparented.map((r) => r.parentId).filter((p) => p !== null))];
    for (const id of joined.sort((a, b) => (a < b ? -1 : 1))) await holdCategory(tx, id);
    const setPatch: Record<string, unknown> = {
      position: sql`CASE ${positionCases} ELSE ${schema.channels.position} END`,
      updatedAt: now,
    };
    if (parentCases) {
      setPatch.parentId = sql`CASE ${parentCases} ELSE ${schema.channels.parentId} END`;
    }
    const updated = await tx
      .update(schema.channels)
      .set(setPatch)
      .where(inArray(schema.channels.id, updateIds))
      .returning();
    // Someone else moved it since: nothing is saved, and the caller says so
    // (the same answer updateChannel gives), rather than a 200 that shows the
    // channel where it isn't.
    const parentNow = new Map(updated.map((u) => [u.id, u.parentId]));
    if (reparented.some((r) => parentNow.has(r.channel.id) && parentNow.get(r.channel.id) !== r.parentId)) {
      throw errors.conflict(MOVED_MEANWHILE);
    }
    // As they stand in the list.
    return updated.sort((a, b) => a.position - b.position || olderFirst(a, b));
  });

  if (updatedRows.length > 0) {
    await writeAudit({
      guildId: input.guildId,
      actorId: input.actorId,
      action: 'channel.reorder',
      targetType: 'guild',
      targetId: input.guildId,
      // Name the channels, not just how many: a move into or out of a
      // category changes who can see the channel, and a bare count could
      // never show which one was moved, or where from.
      changes: {
        changed: updatedRows.length,
        channelIds: updatedRows.map((r) => r.id.toString()),
        reparented: reparented
          .filter((r) => updatedRows.some((u) => u.id === r.channel.id && u.parentId === r.parentId))
          .map((r) => ({
            id: r.channel.id.toString(),
            from: r.channel.parentId?.toString() ?? null,
            to: r.parentId?.toString() ?? null,
          })),
      },
    });
  }

  return updatedRows;
}

/**
 * Hard-delete a channel row outright. Bypasses the soft-delete +
 * audit-log path that deleteChannel uses. Reserved for cleanup paths
 * that need to remove a channel that was created as part of a
 * compound op that failed partway through (e.g. forum-post creation
 * where the first-message insert errored after the thread row
 * landed). Cascade FKs handle any child rows that may have been
 * inserted in the meantime.
 *
 * Don't use for user-facing deletes — those need the audit trail and
 * the soft-delete semantic so reply chains and forwards remain
 * navigable.
 */
export async function hardDeleteChannel(channelId: bigint): Promise<void> {
  await db.delete(schema.channels).where(eq(schema.channels.id, channelId));
}

export async function deleteChannel(channelId: bigint, actorId: bigint): Promise<{
  /** Cascade-deleted child threads / channels. The route uses
      these to fan CHANNEL_DELETE for each so the gateway clients
      drop them from their local state alongside the parent. */
  cascaded: { id: bigint; type: schema.Channel['type'] }[];
}> {
  const existing = await getChannel(channelId);
  if (!existing) throw errors.notFound('Channel');

  return db.transaction(async (tx) => {
    const now = new Date();
    await holdLayout(tx, existing.guildId);
    // Soft-delete the channel row first.
    await tx
      .update(schema.channels)
      .set({ deletedAt: now })
      .where(eq(schema.channels.id, channelId));

    // Cascade soft-delete to direct children. For text channels and
    // forums, children are public_thread rows (replies and forum
    // posts respectively). Without this cascade, threads / posts
    // would survive their parent's deletion as orphans: parentId
    // pointing at a deleted channel, no UI bucket to render in,
    // but still appearing in listViewableGuildChannelIds and
    // contributing to permission-refresh diffs.
    const cascaded = (await tx
      .update(schema.channels)
      .set({ deletedAt: now })
      .where(
        and(
          eq(schema.channels.parentId, channelId),
          isNull(schema.channels.deletedAt),
        ),
      )
      .returning({ id: schema.channels.id, type: schema.channels.type })).sort(olderFirst);

    // Second level: when the deleted channel is a CATEGORY, its direct
    // children are text/voice/forum channels which THEMSELVES parent threads
    // (grandchildren of the category). A single-level cascade misses those,
    // orphaning threads whose parentId points at a now-deleted text channel.
    // Soft-delete any live channels parented by the just-cascaded set and add
    // them to the returned id list so the client drops them too. Only
    // categories reach a third level, so one extra pass suffices.
    if (cascaded.length > 0) {
      const grandchildren = await tx
        .update(schema.channels)
        .set({ deletedAt: now })
        .where(
          and(
            inArray(schema.channels.parentId, cascaded.map((r) => r.id)),
            isNull(schema.channels.deletedAt),
          ),
        )
        .returning({ id: schema.channels.id, type: schema.channels.type });
      cascaded.push(...grandchildren.sort(olderFirst));
    }

    // Delete invites pointing at the deleted channel (and any cascaded
    // descendants). invites.channelId has no FK, so a soft-deleted channel
    // would otherwise leave live invites that acceptInvite echoes back as a
    // dead channel id. Deleting them makes those invites 404 cleanly.
    await tx
      .delete(schema.invites)
      .where(inArray(schema.invites.channelId, [channelId, ...cascaded.map((r) => r.id)]));

    if (existing.guildId) {
      await writeAudit({
        tx,
        guildId: existing.guildId,
        actorId,
        action: 'channel.delete',
        targetType: 'channel',
        targetId: channelId,
      });
    }

    return { cascaded };
  });
}

// ── Permission overrides ───────────────────────────────────────────────────

export interface UpsertOverrideInput {
  channelId: bigint;
  actorId: bigint;
  /** Either a role override or a member override. */
  targetType: 'role' | 'member';
  targetId: bigint;
  allow: bigint;
  deny: bigint;
}

/**
 * Set or replace an override for a (channel, target) pair. allow/deny are
 * absolute (not delta-encoded).
 *
 * Setting both allow=0 and deny=0 deletes the row, since "no effect" is the
 * same as no row at all and keeps the table tidy.
 */
export async function upsertOverride(input: UpsertOverrideInput) {
  const channel = await getChannel(input.channelId);
  if (!channel) throw errors.notFound('Channel');
  if (!channel.guildId) {
    throw errors.badRequest('DM channels do not have permission overrides');
  }

  if (input.allow === 0n && input.deny === 0n) {
    await deleteOverride({
      channelId: input.channelId,
      targetType: input.targetType,
      targetId: input.targetId,
      actorId: input.actorId,
      _channelGuildId: channel.guildId,
    });
    return null;
  }

  const { guildId } = channel;
  await db.transaction(async (tx) => {
    // Held to the end: the role is deleted, and the member goes, before or
    // after this, and takes the override along then.
    if (input.targetType === 'role') {
      const role = await holdRole(tx, guildId, input.targetId);
      if (givesPower(input.allow)) {
        const [now] = await tx
          .select({ allow: schema.permissionOverrides.allow })
          .from(schema.permissionOverrides)
          .where(
            and(
              eq(schema.permissionOverrides.channelId, input.channelId),
              eq(schema.permissionOverrides.targetType, 'role'),
              eq(schema.permissionOverrides.targetId, input.targetId),
            ),
          );
        const used = await roleIsUsed(tx, role.id);
        const forTheAsking =
          role.selfAssignable ||
          (used.tiedToAReaction && !givesPower(role.permissions) && !used.powerInAChannel);
        // Clients send the whole set with each change: what is there may stay.
        if (forTheAsking && givesPower(input.allow & ~(now?.allow ?? 0n))) {
          throw errors.badRequest(
            'Every member can take this role, so it may only carry participation permissions (no management or moderation powers)',
          );
        }
      }
    } else {
      const m = await tx
        .select({ userId: schema.guildMembers.userId })
        .from(schema.guildMembers)
        .where(
          and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, input.targetId)),
        )
        .for('key share');
      if (!m[0]) throw errors.notFound('Member');
    }

    await tx
      .insert(schema.permissionOverrides)
      .values({
        channelId: input.channelId,
        targetType: input.targetType,
        targetId: input.targetId,
        allow: input.allow,
        deny: input.deny,
      })
      .onConflictDoUpdate({
        target: [
          schema.permissionOverrides.channelId,
          schema.permissionOverrides.targetType,
          schema.permissionOverrides.targetId,
        ],
        set: { allow: input.allow, deny: input.deny },
      });

    await writeAudit({
      tx,
      guildId,
      actorId: input.actorId,
      action: 'channel.override_upsert',
      targetType: 'channel',
      targetId: input.channelId,
      changes: {
        target: { type: input.targetType, id: input.targetId.toString() },
        allow: input.allow.toString(),
        deny: input.deny.toString(),
      },
    });
  });

  return { ...input };
}

interface DeleteOverrideInput {
  channelId: bigint;
  targetType: 'role' | 'member';
  targetId: bigint;
  actorId: bigint;
  /** Cached to avoid an extra channel fetch when called from upsertOverride. */
  _channelGuildId?: bigint;
}

export async function deleteOverride(input: DeleteOverrideInput): Promise<void> {
  let guildId = input._channelGuildId;
  if (!guildId) {
    const channel = await getChannel(input.channelId);
    if (!channel?.guildId) throw errors.notFound('Channel');
    guildId = channel.guildId;
  }

  const result = await db
    .delete(schema.permissionOverrides)
    .where(
      and(
        eq(schema.permissionOverrides.channelId, input.channelId),
        eq(schema.permissionOverrides.targetType, input.targetType),
        eq(schema.permissionOverrides.targetId, input.targetId),
      ),
    )
    .returning({ targetId: schema.permissionOverrides.targetId });

  if (result.length > 0) {
    await writeAudit({
      guildId,
      actorId: input.actorId,
      action: 'channel.override_delete',
      targetType: 'channel',
      targetId: input.channelId,
      changes: { target: { type: input.targetType, id: input.targetId.toString() } },
    });
  }
}

/**
 * Remove the named overrides from a channel in one transaction, writing the
 * same audit entry per override that deleteOverride does. Only the named
 * rows go, so an override added after the caller's checks ran stays.
 * Returns how many were removed.
 */
export async function deleteOverrides(input: {
  channelId: bigint;
  guildId: bigint;
  actorId: bigint;
  targets: ReadonlyArray<{ targetType: 'role' | 'member'; targetId: bigint }>;
}): Promise<number> {
  const idsOf = (type: 'role' | 'member') =>
    input.targets.filter((t) => t.targetType === type).map((t) => t.targetId);
  const roleIds = idsOf('role');
  const memberIds = idsOf('member');
  if (roleIds.length === 0 && memberIds.length === 0) return 0;

  return db.transaction(async (tx) => {
    const removed = await tx
      .delete(schema.permissionOverrides)
      .where(
        and(
          eq(schema.permissionOverrides.channelId, input.channelId),
          or(
            roleIds.length > 0
              ? and(
                  eq(schema.permissionOverrides.targetType, 'role'),
                  inArray(schema.permissionOverrides.targetId, roleIds),
                )
              : undefined,
            memberIds.length > 0
              ? and(
                  eq(schema.permissionOverrides.targetType, 'member'),
                  inArray(schema.permissionOverrides.targetId, memberIds),
                )
              : undefined,
          ),
        ),
      )
      .returning({
        targetType: schema.permissionOverrides.targetType,
        targetId: schema.permissionOverrides.targetId,
      });
    // Same order as listOverrides, so the audit log reads predictably.
    removed.sort((a, b) => {
      if (a.targetType !== b.targetType) return a.targetType === 'role' ? -1 : 1;
      return a.targetId < b.targetId ? -1 : a.targetId > b.targetId ? 1 : 0;
    });
    for (const r of removed) {
      await writeAudit({
        tx,
        guildId: input.guildId,
        actorId: input.actorId,
        action: 'channel.override_delete',
        targetType: 'channel',
        targetId: input.channelId,
        changes: { target: { type: r.targetType, id: r.targetId.toString() } },
      });
    }
    return removed.length;
  });
}

/** A channel's overrides, roles first (the @everyone override leads them,
    its id being the guild's), then members, each by id. A fixed order keeps
    every client's list, and anything that walks it, the same on each load. */
export async function listOverrides(channelId: bigint) {
  return db
    .select()
    .from(schema.permissionOverrides)
    .where(eq(schema.permissionOverrides.channelId, channelId))
    .orderBy(asc(schema.permissionOverrides.targetType), asc(schema.permissionOverrides.targetId));
}

/**
 * Whether the member passes the check the override routes make, after their
 * MANAGE_ROLES gate, before anyone rewrites or removes a channel's @everyone
 * override: assertCanManageRole on the @everyone role, whose id is the
 * guild's. Only its refusals count as a no; any other error (the
 * database's, say) still throws. Moving a channel between categories with
 * overrides (routes/channels.ts assertCanReparent) needs it too: that swaps
 * which category's @everyone override applies.
 */
export async function canEditEveryoneOverride(guildId: bigint, userId: bigint): Promise<boolean> {
  try {
    await assertCanManageRole(guildId, userId, guildId);
    return true;
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    return false;
  }
}

/**
 * What a member may hand out through a channel's overrides: from their
 * permissions in the channel, except that a member who could edit this
 * channel's @everyone override themselves isn't held to the deny half of the
 * @everyone overrides (the channel's own and its category's).
 *
 * Those denies are how a channel is made read-only, media-free or
 * speaker-only for everyone, and letting one role back in is what a channel
 * override is for. Checked against the full channel permissions, a
 * moderator who made #announcements read-only could no longer let the
 * Announcers role post. "Could edit" is the override routes' own test for
 * the @everyone override: MANAGE_ROLES in the channel, which the PUT route
 * checks before calling this, and canEditEveryoneOverride, which only the
 * owner, or a member with MANAGE_ROLES across the server and a role above
 * @everyone, passes. Leaving the denies out gives that member no reach they
 * lack: they can lift the channel's own @everyone deny outright, and
 * overrule the category's for this channel with an @everyone allow here,
 * since a channel's own overrides apply after its category's.
 *
 * Anyone else is held to those denies. A member whose MANAGE_ROLES comes
 * only from an override on this channel or its category may edit the member
 * overrides here (their own, and those of members ranked below them) but not
 * the @everyone one. Without the denies they could hand themselves, or those
 * members, what this channel denies everyone, past a deny they could never
 * lift.
 *
 * The @everyone allows always count: where @everyone sees a channel only
 * through one, dropping it would leave the member with nothing to grant at
 * all. Role and member overrides apply as usual, so a deny on a role the
 * member can't manage (their own top role, say) still stops them granting
 * that bit to anyone, themselves included. A deny on a role they hold but
 * outrank is set aside like @everyone's, for the same reason and for the same
 * people: servers that let everyone in with a Member role make a channel
 * read-only by denying that role, and its moderators hold it too.
 *
 * Of all that, they may hand on only what they have across the server, or
 * plain participation that @everyone is allowed here. A bit that comes from a
 * role or member override in this channel is theirs to use, not to give:
 * whoever set it gave it to that role. Handed on, it would reach everyone (a
 * moderator allowed @everyone mentions in #announcements could allow them for
 * all of @everyone), or outlive the override it came from, as an override on
 * the member themselves. A power given to @everyone for an evening is the
 * same: whoever hands it on would keep it once it is taken back.
 */
export async function computeOverrideGrantPermissions(
  channel: { id: bigint; guildId: bigint | null; type: string; parentId: bigint | null },
  userId: bigint,
): Promise<bigint> {
  if (channel.guildId === null) return 0n;
  // A thread resolves as its parent channel (the resolver never reads a
  // thread's own overrides), so it grants what the parent does.
  if (channel.type === 'public_thread' && channel.parentId !== null) {
    const [parent] = await db
      .select({
        id: schema.channels.id,
        guildId: schema.channels.guildId,
        type: schema.channels.type,
        parentId: schema.channels.parentId,
      })
      .from(schema.channels)
      .where(eq(schema.channels.id, channel.parentId))
      .limit(1);
    return parent ? computeOverrideGrantPermissions(parent, userId) : 0n;
  }

  const guildId = channel.guildId;
  const [base, rank, roleRows, overrideRows, canEditEveryone] = await Promise.all([
    computeMemberGuildPermissions(guildId, userId),
    rankOf(guildId, userId),
    db
      .select({ roleId: schema.memberRoles.roleId, position: schema.roles.position })
      .from(schema.memberRoles)
      .innerJoin(schema.roles, eq(schema.roles.id, schema.memberRoles.roleId))
      .where(and(eq(schema.memberRoles.guildId, guildId), eq(schema.memberRoles.userId, userId))),
    db
      .select()
      .from(schema.permissionOverrides)
      .where(
        inArray(
          schema.permissionOverrides.channelId,
          channel.parentId === null ? [channel.id] : [channel.id, channel.parentId],
        ),
      ),
    // Once per call, and after the thread hop, so a thread asks only in
    // its parent's call.
    canEditEveryoneOverride(guildId, userId),
  ]);
  const positions = new Map(roleRows.map((r) => [r.roleId, r.position]));

  type Tier = {
    everyone: ResolvableOverride | null;
    roles: ResolvableOverride[];
    member: ResolvableOverride | null;
  };
  const own: Tier = { everyone: null, roles: [], member: null };
  const category: Tier = { everyone: null, roles: [], member: null };
  for (const ov of overrideRows) {
    const tier = ov.channelId === channel.id ? own : category;
    if (ov.targetType === 'role') {
      if (ov.targetId === guildId) {
        tier.everyone = { allow: ov.allow, deny: canEditEveryone ? 0n : ov.deny };
      } else if (positions.has(ov.targetId)) {
        const liftable = canEditEveryone && positions.get(ov.targetId)! < (rank ?? 0);
        tier.roles.push({ allow: ov.allow, deny: liftable ? 0n : ov.deny });
      }
    } else if (ov.targetId === userId) {
      tier.member = { allow: ov.allow, deny: ov.deny };
    }
  }

  const held = computeChannelPermissions({
    // The guild-level permissions stand in for the member's roles: the
    // resolver only ORs those together, and an owner or ADMINISTRATOR comes
    // out of that as every bit, which it short-circuits on.
    isOwner: false,
    everyoneRole: { position: 0, permissions: base },
    memberRoles: [],
    everyoneOverride: own.everyone,
    roleOverrides: own.roles,
    memberOverride: own.member,
    categoryEveryoneOverride: category.everyone,
    categoryRoleOverrides: category.roles,
    categoryMemberOverride: category.member,
  });
  const everyoneHas =
    (own.everyone?.allow ?? 0n) | ((category.everyone?.allow ?? 0n) & ~(own.everyone?.deny ?? 0n));
  return held & (base | (everyoneHas & PARTICIPATION_PERMISSIONS));
}
