/**
 * Permissions service
 * -------------------
 * Source of truth for "can this member do X in this guild / channel?"
 *
 * The pure algorithm lives in @zekktris/shared/permissions so the web client
 * can mirror it for UI gating. This file is the *server* side: it fetches
 * the relevant rows (member, member's roles, @everyone role, channel
 * overrides) and feeds them into the algorithm.
 *
 * Convention: the @everyone role has id === guildId. Same trick Discord
 * uses — it gives O(1) lookup and avoids a separate flag.
 *
 * Two entry points exist for almost every action:
 *   - guild-scoped:   "does this member have MANAGE_GUILD?"
 *   - channel-scoped: "does this member have SEND_MESSAGES in #general?"
 *                     (folds in @everyone, role, and member overrides)
 *
 * Each has an `assert*` variant that throws MISSING_PERMISSIONS instead of
 * returning a bool.
 *
 * Role-hierarchy guards are separate (`assertCanManageRole`,
 * `assertCanManageMember`): MANAGE_ROLES and MANAGE_NICKNAMES alone aren't
 * enough — you also have to be *above* the target in the role hierarchy.
 */

import { and, eq, inArray, gte, isNull, ne, not, sql } from 'drizzle-orm';
import { db, schema } from '../db';
import { errors } from '../errors';
import { RateLimiter } from '../lib/rateLimit';
import {
  ALL_PERMISSIONS,
  Permissions,
  computeBasePermissions,
  computeChannelPermissions,
  hasPermission,
  permissionNames,
  type ResolvableOverride,
  type ResolvableRole,
} from '@zekktris/shared/permissions';

/**
 * The permissions that only let a member take part: see channels, message,
 * join voice. An ALLOWLIST of harmless bits rather than a denylist of
 * known-dangerous ones — a denylist silently opens a hole every time a new
 * permission bit is added to the enum (which is exactly how MANAGE_THREADS,
 * MOVE_MEMBERS, MENTION_EVERYONE, VIEW_AUDIT_LOG et al. became
 * self-grantable). Anything not listed here — every MANAGE_*, kick/ban/
 * timeout, mute/deafen/move, audit-log access, @everyone mentions, priority
 * speaker — counts as power over others. What a role may carry that anyone can
 * have for the asking (services/roles.ts), and what moving a channel may add to
 * the mover's own permissions in it (routes/channels.ts assertCanReparent).
 */
export const PARTICIPATION_PERMISSIONS =
  Permissions.VIEW_CHANNEL |
  Permissions.READ_MESSAGE_HISTORY |
  Permissions.SEND_MESSAGES |
  Permissions.ATTACH_FILES |
  Permissions.EMBED_LINKS |
  Permissions.ADD_REACTIONS |
  Permissions.USE_EXTERNAL_EMOJIS |
  Permissions.CREATE_INVITE |
  Permissions.CHANGE_NICKNAME |
  Permissions.CONNECT |
  Permissions.SPEAK |
  Permissions.USE_VAD |
  Permissions.STREAM |
  Permissions.USE_EMBEDDED_ACTIVITIES;

const POWER = ~PARTICIPATION_PERMISSIONS;
export const givesPower = (permissions: bigint): boolean => (permissions & POWER) !== 0n;

// For queries on `roles`.
export const powerInAChannel = sql<boolean>`EXISTS (
  SELECT 1 FROM permission_overrides o WHERE o.target_id = roles.id AND o.target_type = 'role' AND (o.allow & ${POWER}) <> 0)`;
export const tiedToAReaction = sql<boolean>`EXISTS (SELECT 1 FROM reaction_roles r WHERE r.role_id = roles.id)`;
export const roleHasPower = sql<boolean>`((roles.permissions & ${POWER}) <> 0 OR ${powerInAChannel})`;
/** Every member can have the role, from the list of such roles or by reacting to
 *  a message. A reaction doesn't give one that has power
 *  (services/reactionRoles.ts). */
export const forTheAsking = sql<boolean>`(roles.self_assignable OR (NOT ${roleHasPower} AND ${tiedToAReaction}))`;

/**
 * Where a member stands in the server: the position of their highest role, 0
 * without one, null if they aren't in it. Roles for the asking don't count, or
 * taking one that stands high would put a member above the moderators.
 */
export async function rankOf(guildId: bigint, userId: bigint): Promise<number | null> {
  const { guildMembers, memberRoles, roles } = schema;
  const [row] = await db
    .select({ top: sql<number>`coalesce(max(${roles.position}), 0)` })
    .from(guildMembers)
    .leftJoin(memberRoles, and(eq(memberRoles.guildId, guildId), eq(memberRoles.userId, userId)))
    .leftJoin(
      roles,
      and(eq(roles.id, memberRoles.roleId), eq(roles.guildId, guildId), ne(roles.id, guildId), not(forTheAsking)),
    )
    .where(and(eq(guildMembers.guildId, guildId), eq(guildMembers.userId, userId)))
    .groupBy(guildMembers.userId);
  return row ? Number(row.top) : null;
}

// ── Membership & role lookup ───────────────────────────────────────────────

interface ResolvedMember {
  guildId: bigint;
  userId: bigint;
  isOwner: boolean;
  /** Snowflake ids of the roles the member currently has (excluding @everyone). */
  roleIds: bigint[];
  everyoneRole: ResolvableRole;
  memberRoles: ResolvableRole[];
}

/**
 * Load the data needed for permission resolution. Returns null if the user
 * is not a member of the guild. The @everyone role lookup is a bigint
 * comparison against the guild id, which is cheap and unique per guild.
 */
async function loadMember(guildId: bigint, userId: bigint): Promise<ResolvedMember | null> {
  // The first three queries are mutually independent — guild row,
  // membership row, and the list of role-ids the member has are all
  // keyed on (guildId, userId) without needing each other. Previously
  // they ran sequentially, paying 3 round-trips on what fires on
  // every permission check, which fires on every message-route call.
  // Parallelize.
  const [guildRow, memberRow, memberRoleIds] = await Promise.all([
    db
      .select({ id: schema.guilds.id, ownerId: schema.guilds.ownerId })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1),
    db
      .select({ userId: schema.guildMembers.userId })
      .from(schema.guildMembers)
      .where(
        and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)),
      )
      .limit(1),
    db
      .select({ roleId: schema.memberRoles.roleId })
      .from(schema.memberRoles)
      .where(
        and(eq(schema.memberRoles.guildId, guildId), eq(schema.memberRoles.userId, userId)),
      ),
  ]);
  const guild = guildRow[0];
  if (!guild) return null;
  if (!memberRow[0]) return null;

  // Roles depend on memberRoleIds, so this stays sequential. Loads
  // member-assigned roles *and* the @everyone role in one query.
  const ids = [guildId, ...memberRoleIds.map((r) => r.roleId)];
  const roleRows = await db
    .select({
      id: schema.roles.id,
      position: schema.roles.position,
      permissions: schema.roles.permissions,
    })
    .from(schema.roles)
    .where(and(eq(schema.roles.guildId, guildId), inArray(schema.roles.id, ids)));

  // @everyone is the role with id === guildId. If somehow missing (corrupt
  // data — shouldn't happen, the create-guild transaction always inserts it)
  // fall back to a zero-permission stub so the request fails closed.
  const everyone = roleRows.find((r) => r.id === guildId) ?? { id: guildId, position: 0, permissions: 0n };
  const memberRoles = roleRows.filter((r) => r.id !== guildId);

  return {
    guildId,
    userId,
    isOwner: guild.ownerId === userId,
    roleIds: memberRoles.map((r) => r.id),
    everyoneRole: { position: everyone.position, permissions: everyone.permissions },
    memberRoles: memberRoles.map((r) => ({ position: r.position, permissions: r.permissions })),
  };
}

// ── Computation entry points ───────────────────────────────────────────────

/**
 * Compute the guild-wide permission bitfield for a member. Returns 0 if the
 * user isn't a member of the guild — callers should typically pair this with
 * `ensureMember` to distinguish "not a member" from "has no perms".
 */
export async function computeMemberGuildPermissions(
  guildId: bigint,
  userId: bigint,
): Promise<bigint> {
  const m = await loadMember(guildId, userId);
  if (!m) return 0n;
  return computeBasePermissions({
    isOwner: m.isOwner,
    everyoneRole: m.everyoneRole,
    memberRoles: m.memberRoles,
  });
}

/**
 * Compute the effective permissions a member has in a specific channel.
 * Folds in the channel's @everyone, role, and member overrides per the
 * Discord algorithm.
 *
 * For DM/group-DM channels (no guildId), every recipient implicitly has full
 * permissions to participate. We still gate via dmRecipients membership in
 * the route layer.
 */
export async function computeMemberChannelPermissions(
  channelId: bigint,
  userId: bigint,
  // Optional pre-loaded channel row: lets a caller that already fetched the
  // channel (e.g. loadChannelContext) skip a redundant SELECT on the hot
  // guild-message path. Must carry exactly the fields this resolver reads.
  preloaded?: { id: bigint; guildId: bigint | null; type: string; parentId: bigint | null },
): Promise<bigint> {
  const channel =
    preloaded ??
    (
      await db
        .select({
          id: schema.channels.id,
          guildId: schema.channels.guildId,
          type: schema.channels.type,
          parentId: schema.channels.parentId,
        })
        .from(schema.channels)
        .where(eq(schema.channels.id, channelId))
        .limit(1)
    )[0];
  if (!channel) return 0n;

  // Threads / forum posts (type='public_thread') are channels whose parentId
  // points at their parent TEXT/FORUM channel, not the category — so the chain
  // is thread → parentChannel → category and this resolver's one-level parent
  // walk would never reach the grandparent category. A thread copies no
  // overrides at creation and thread-specific overrides aren't a feature, so a
  // thread's effective permissions ARE its parent channel's (whose own resolve
  // already folds in the grandparent category). Delegate to the parent — this
  // closes the category-cascade IDOR at the single REST chokepoint.
  if (channel.type === 'public_thread' && channel.parentId) {
    return computeMemberChannelPermissions(channel.parentId, userId);
  }

  // DMs: not part of the guild permission model. The caller must be a
  // recipient of the DM (membership recorded in dm_recipients).
  // Non-recipients get zero permissions — same fail-closed semantic
  // as guild non-members.
  //
  // We do the recipient check INSIDE this function (rather than
  // requiring every caller to gate ahead of us) because forgetting
  // the check is the kind of "permission resolver returns truthy
  // for users who shouldn't see the channel" bug that bypasses
  // every permission check downstream. Fail-closed at the source.
  if (!channel.guildId) {
    const isRecipient = await db
      .select({ userId: schema.dmRecipients.userId })
      .from(schema.dmRecipients)
      .where(
        and(
          eq(schema.dmRecipients.channelId, channelId),
          eq(schema.dmRecipients.userId, userId),
        ),
      )
      .limit(1);
    if (!isRecipient[0]) return 0n;
    return (
      Permissions.VIEW_CHANNEL |
      Permissions.READ_MESSAGE_HISTORY |
      Permissions.SEND_MESSAGES |
      Permissions.ATTACH_FILES |
      Permissions.EMBED_LINKS |
      Permissions.ADD_REACTIONS |
      Permissions.USE_EXTERNAL_EMOJIS |
      Permissions.MENTION_EVERYONE
    );
  }

  // Pull all overrides for this channel AND its parent category (if any)
  // in one query, then partition by source + target. The parent's
  // overrides apply first; the channel's own overrides win where they
  // overlap. This matches Discord's category-permission semantics.
  //
  // Parallel with the loadMember call below. They're mutually
  // independent — both only need the channel row's id/parentId which
  // is already in hand from the SELECT above. The previous sequential
  // implementation paid two round-trips on the hot path of every
  // permission check; the wasted-query cost when loadMember returns
  // null (user isn't a member) is negligible because the overrides
  // query is a small inArray on at most 2 channel ids.
  const channelIdsToQuery = channel.parentId
    ? [channelId, channel.parentId]
    : [channelId];
  const [m, overrideRows] = await Promise.all([
    loadMember(channel.guildId, userId),
    db
      .select()
      .from(schema.permissionOverrides)
      .where(inArray(schema.permissionOverrides.channelId, channelIdsToQuery)),
  ]);
  if (!m) return 0n;

  let everyoneOverride: ResolvableOverride | null = null;
  let memberOverride: ResolvableOverride | null = null;
  const roleOverrides: ResolvableOverride[] = [];
  let categoryEveryoneOverride: ResolvableOverride | null = null;
  let categoryMemberOverride: ResolvableOverride | null = null;
  const categoryRoleOverrides: ResolvableOverride[] = [];

  for (const ov of overrideRows) {
    const isCategory = channel.parentId !== null && ov.channelId === channel.parentId;
    if (ov.targetType === 'role') {
      // @everyone override has targetId === guildId (matches the role).
      if (ov.targetId === channel.guildId) {
        if (isCategory) categoryEveryoneOverride = { allow: ov.allow, deny: ov.deny };
        else everyoneOverride = { allow: ov.allow, deny: ov.deny };
      } else if (m.roleIds.includes(ov.targetId)) {
        if (isCategory) categoryRoleOverrides.push({ allow: ov.allow, deny: ov.deny });
        else roleOverrides.push({ allow: ov.allow, deny: ov.deny });
      }
    } else if (ov.targetType === 'member' && ov.targetId === userId) {
      if (isCategory) categoryMemberOverride = { allow: ov.allow, deny: ov.deny };
      else memberOverride = { allow: ov.allow, deny: ov.deny };
    }
  }

  return computeChannelPermissions({
    isOwner: m.isOwner,
    everyoneRole: m.everyoneRole,
    memberRoles: m.memberRoles,
    everyoneOverride,
    roleOverrides,
    memberOverride,
    categoryEveryoneOverride,
    categoryRoleOverrides,
    categoryMemberOverride,
  });
}

// ── Bulk channel-permission helpers ───────────────────────────────────────

/**
 * Return the channel IDs in `guildId` where `userId` has VIEW_CHANNEL set
 * after applying base + per-channel overrides. Used by the gateway at
 * IDENTIFY time to seed each connection's viewable-channel set, so per-
 * channel events can be filtered without a DB query at fanout.
 *
 * Cost: 2 queries (channels + overrides) per guild. Loaded once at IDENTIFY
 * and refreshed by the maintenance hooks below — never on the hot dispatch
 * path.
 *
 * `alsoRequire` narrows the set to channels where the member ALSO holds
 * those bits (e.g. READ_MESSAGE_HISTORY for guild-wide search, matching the
 * per-channel history gate). Threads follow their parent either way.
 */
export async function listViewableGuildChannelIds(
  guildId: bigint,
  userId: bigint,
  opts?: { alsoRequire?: bigint },
): Promise<bigint[]> {
  const m = await loadMember(guildId, userId);
  if (!m) return [];

  // Owners and ADMINISTRATOR-bit holders see every channel by definition;
  // skip the override math entirely.
  const guildPerms = computeBasePermissions({
    isOwner: m.isOwner,
    everyoneRole: m.everyoneRole,
    memberRoles: m.memberRoles,
  });
  if (m.isOwner || hasPermission(guildPerms, Permissions.ADMINISTRATOR)) {
    const allChannels = await db
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(
        and(
          eq(schema.channels.guildId, guildId),
          // Soft-deleted channels are gone from the user's POV; including
          // them here would re-surface them in CHANNEL_CREATE diffs during
          // permission refresh and leak their existence in the visible
          // set the gateway broadcasts.
          isNull(schema.channels.deletedAt),
        ),
      );
    return allChannels.map((r) => r.id);
  }

  // Pull all channels in the guild, then all overrides for those channels
  // in one query each. We then partition overrides per-channel in memory
  // and run the existing computeChannelPermissions for each, keeping only
  // those where VIEW_CHANNEL ends up set.
  const channels = await db
    .select({
      id: schema.channels.id,
      parentId: schema.channels.parentId,
      type: schema.channels.type,
    })
    .from(schema.channels)
    .where(
      and(
        eq(schema.channels.guildId, guildId),
        // Same filter as above — keep deleted channels out of the
        // viewable computation entirely.
        isNull(schema.channels.deletedAt),
      ),
    );
  if (channels.length === 0) return [];

  const overrides = await db
    .select()
    .from(schema.permissionOverrides)
    .where(inArray(schema.permissionOverrides.channelId, withParents(channels)));

  // Group overrides by channelId so we can compute each channel's perms
  // independently. Keep the per-target separation the resolver expects.
  // Each bucket holds BOTH the channel's own overrides AND, when the
  // channel has a parentId, the parent category's overrides — so the
  // resolver can apply them in Discord's category-then-channel order.
  const byChannel = new Map<
    bigint,
    {
      everyoneOverride: ResolvableOverride | null;
      memberOverride: ResolvableOverride | null;
      roleOverrides: ResolvableOverride[];
    }
  >();
  for (const id of withParents(channels)) {
    byChannel.set(id, { everyoneOverride: null, memberOverride: null, roleOverrides: [] });
  }
  for (const ov of overrides) {
    const bucket = byChannel.get(ov.channelId);
    if (!bucket) continue;
    if (ov.targetType === 'role') {
      if (ov.targetId === guildId) {
        bucket.everyoneOverride = { allow: ov.allow, deny: ov.deny };
      } else if (m.roleIds.includes(ov.targetId)) {
        bucket.roleOverrides.push({ allow: ov.allow, deny: ov.deny });
      }
    } else if (ov.targetType === 'member' && ov.targetId === userId) {
      bucket.memberOverride = { allow: ov.allow, deny: ov.deny };
    }
  }

  const out: bigint[] = [];
  for (const c of channels) {
    // Threads copy no overrides; their visibility follows the parent
    // channel's (a thread's parentId points at its parent text/forum
    // channel, not the category, so evaluating it directly would miss the
    // grandparent category cascade and leak the thread into the gateway's
    // seeded viewable set). Handled in the second pass below.
    if (c.type === 'public_thread' && c.parentId) continue;
    const own = byChannel.get(c.id)!;
    // If this channel has a parent category, look up the parent's
    // overrides bucket and pass them as the category-tier inputs.
    // Categories themselves have parentId = null and so contribute
    // no parent overrides on this pass.
    const parent = c.parentId ? byChannel.get(c.parentId) : undefined;
    const perms = computeChannelPermissions({
      isOwner: m.isOwner,
      everyoneRole: m.everyoneRole,
      memberRoles: m.memberRoles,
      everyoneOverride: own.everyoneOverride,
      roleOverrides: own.roleOverrides,
      memberOverride: own.memberOverride,
      categoryEveryoneOverride: parent?.everyoneOverride ?? null,
      categoryRoleOverrides: parent?.roleOverrides ?? [],
      categoryMemberOverride: parent?.memberOverride ?? null,
    });
    if (
      hasPermission(perms, Permissions.VIEW_CHANNEL) &&
      (opts?.alsoRequire === undefined || hasPermission(perms, opts.alsoRequire))
    ) {
      out.push(c.id);
    }
  }
  // Second pass: a thread is viewable iff its parent channel is viewable.
  const outSet = new Set(out);
  for (const c of channels) {
    if (c.type === 'public_thread' && c.parentId && outSet.has(c.parentId)) {
      out.push(c.id);
    }
  }
  return reconcileCategoryVisibility(out, channels, {
    preserveEmptyCategories: hasPermission(guildPerms, Permissions.MANAGE_CHANNELS),
  });
}

/**
 * Post-process a viewable channel set so categories and their children
 * stay aligned with the user's actual access.
 *
 * Two cleanups:
 *
 *   1. **Orphan-child rescue**: if a non-category channel is viewable
 *      but its parent category is NOT, add the category back. This
 *      happens when an admin grants explicit allow on a child but the
 *      user lacks VIEW_CHANNEL on the parent. Without this, the
 *      sidebar would render the child under no category header,
 *      which looks broken.
 *
 *   2. **Empty-category prune**: if a category IS viewable but has zero
 *      viewable non-category children, remove the category. This is
 *      the "you can see the door but nothing's behind it" case — the
 *      user has VIEW_CHANNEL on the category (so the resolver said
 *      yes) but every child is denied, leaving an empty header in
 *      the sidebar. Pruning gives a cleaner channel list and matches
 *      what users expect: if permissions hide everything inside a
 *      category, the category vanishes too.
 *
 * The owner / ADMINISTRATOR short-circuit branches return ALL channels
 * including categories before this function is called, so admins
 * still see empty categories in their sidebar (useful for newly-created
 * categories awaiting content, or for managing layout).
 */
function reconcileCategoryVisibility(
  viewableIds: bigint[],
  channels: Array<{ id: bigint; parentId: bigint | null; type: string }>,
  opts: { preserveEmptyCategories?: boolean } = {},
): bigint[] {
  const viewable = new Set(viewableIds);
  // Index categories so we can quickly check "is this id a category?".
  const categoryIds = new Set<bigint>();
  // Track which categories have at least one visible non-category child.
  const categoriesWithVisibleChild = new Set<bigint>();
  for (const c of channels) {
    if (c.type === 'guild_category') {
      categoryIds.add(c.id);
    } else if (c.parentId && viewable.has(c.id)) {
      categoriesWithVisibleChild.add(c.parentId);
    }
  }

  // (1) Orphan-child rescue: always applies. A child without its
  // header would just look broken regardless of admin status. Not for a
  // category, or a thread's channel, that was deleted: nobody sees those.
  for (const parentId of categoriesWithVisibleChild) {
    if (categoryIds.has(parentId)) viewable.add(parentId);
  }

  // (2) Empty-category prune: skipped for MANAGE_CHANNELS holders so
  // admins keep the "add a channel here" UX on empty categories.
  if (!opts.preserveEmptyCategories) {
    for (const cid of viewableIds) {
      if (categoryIds.has(cid) && !categoriesWithVisibleChild.has(cid)) {
        viewable.delete(cid);
      }
    }
  }

  return Array.from(viewable);
}

/**
 * Short-TTL cache for `listChannelViewerIds`. The ONLY caller is the notification
 * push fan-out (one per guild message), which uses it purely to pick the push
 * AUDIENCE — never for access control. So bounded staleness is safe: a member
 * who just joined/gained-view misses pushes for at most TTL, and one who just
 * left/lost-view may get them for at most TTL. A TTL (vs. event-based
 * invalidation) sidesteps any missed-invalidation correctness bug — there are
 * many ways the viewer set changes (role grant/revoke, override edit, member
 * join/leave/kick/ban, channel create/delete) and a TTL covers them all.
 */
const VIEWER_CACHE_TTL_MS = 30_000;
const channelViewerCache = new Map<string, { ids: bigint[]; expiresAt: number }>();

/**
 * The channels whose overrides decide who sees `channels`: themselves, and the
 * categories they are in, deleted ones too. A channel left behind under a
 * deleted category (a move racing the delete could do that) is still held to
 * what the category denies by the per-channel resolver; without its overrides
 * here, everyone was sent the channel's name and its live messages.
 */
function withParents(channels: Array<{ id: bigint; parentId: bigint | null }>): bigint[] {
  return [...new Set(channels.flatMap((c) => (c.parentId === null ? [c.id] : [c.id, c.parentId])))];
}

/**
 * Snowflake ids of guild members who can VIEW a channel — the audience for a
 * guild-message push. Loads the guild's member ids then filters by the batched
 * viewability resolver, so members who can't see the channel (private/mod
 * channels) are never notified. Cached for {@link VIEWER_CACHE_TTL_MS} since
 * this now runs on every guild message (see the cache note above).
 */
export async function listChannelViewerIds(
  guildId: bigint,
  channelId: bigint,
): Promise<bigint[]> {
  const key = `${guildId}:${channelId}`;
  const now = Date.now();
  const cached = channelViewerCache.get(key);
  if (cached && cached.expiresAt > now) return cached.ids;

  const members = await db
    .select({ id: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.guildId, guildId));
  const ids = members.map((m) => m.id);
  if (ids.length === 0) return [];
  const viewable = await listViewableGuildChannelIdsForUsers(guildId, ids);
  const viewers = ids.filter((id) => viewable.get(id)?.has(channelId));

  channelViewerCache.set(key, { ids: viewers, expiresAt: now + VIEWER_CACHE_TTL_MS });
  // Bound memory: sweep expired entries when the map grows large.
  if (channelViewerCache.size > 5000) {
    for (const [k, v] of channelViewerCache) if (v.expiresAt <= now) channelViewerCache.delete(k);
  }
  return viewers;
}

interface MembersRights {
  userId: bigint;
  /** In the server as a whole. */
  server: bigint;
  /** In each of its channels. */
  perms: Map<bigint, bigint>;
  channels: Array<{ id: bigint; parentId: bigint | null; type: string }>;
}

/**
 * What each of these members may do, one after the other: for a large server
 * all of it at once is a lot. As many queries for a thousand of them as for
 * one: a change of a role asks for everyone who is connected.
 */
async function withRightsOf(
  guildId: bigint,
  userIds: bigint[],
  use: (member: MembersRights) => void,
  /** Only in these channels. Not for threads: they go by the channel they
   *  belong to. */
  channelIds?: bigint[],
): Promise<void> {
  if (userIds.length === 0) return;

  // Phase 1: load everything that doesn't depend on the channels list.
  // We need the channel ids before we can scope the overrides query,
  // so overrides is fetched in phase 2.
  const [guildRow, channels, allRoles, memberRolesRows, memberRows] =
    await Promise.all([
      db
        .select({ ownerId: schema.guilds.ownerId })
        .from(schema.guilds)
        .where(eq(schema.guilds.id, guildId))
        .limit(1),
      db
        .select({
          id: schema.channels.id,
          parentId: schema.channels.parentId,
          type: schema.channels.type,
        })
        .from(schema.channels)
        .where(
          and(
            eq(schema.channels.guildId, guildId),
            isNull(schema.channels.deletedAt),
            channelIds && inArray(schema.channels.id, channelIds),
          ),
        ),
      db
        .select({
          id: schema.roles.id,
          position: schema.roles.position,
          permissions: schema.roles.permissions,
        })
        .from(schema.roles)
        .where(eq(schema.roles.guildId, guildId)),
      db
        .select({
          userId: schema.memberRoles.userId,
          roleId: schema.memberRoles.roleId,
        })
        .from(schema.memberRoles)
        .where(
          and(
            eq(schema.memberRoles.guildId, guildId),
            inArray(schema.memberRoles.userId, userIds),
          ),
        ),
      db
        .select({ userId: schema.guildMembers.userId })
        .from(schema.guildMembers)
        .where(
          and(
            eq(schema.guildMembers.guildId, guildId),
            inArray(schema.guildMembers.userId, userIds),
          ),
        ),
    ]);

  // Phase 2: overrides scoped to the actual channel ids we just loaded.
  const overrideChannelIds = withParents(channels);
  const realOverrides =
    overrideChannelIds.length === 0
      ? []
      : await db
          .select()
          .from(schema.permissionOverrides)
          .where(inArray(schema.permissionOverrides.channelId, overrideChannelIds));

  const guild = guildRow[0];
  if (!guild) return; // No guild → no one sees anything.

  const everyoneRoleRow = allRoles.find((r) => r.id === guildId) ?? {
    id: guildId,
    position: 0,
    permissions: 0n,
  };
  const everyoneRole = {
    position: everyoneRoleRow.position,
    permissions: everyoneRoleRow.permissions,
  };
  const rolesById = new Map(allRoles.map((r) => [r.id, r]));
  const validMembers = new Set(memberRows.map((m) => m.userId));

  // Pre-group member-roles by userId so the inner loop doesn't filter.
  const rolesByUser = new Map<bigint, bigint[]>();
  for (const mr of memberRolesRows) {
    const list = rolesByUser.get(mr.userId);
    if (list) list.push(mr.roleId);
    else rolesByUser.set(mr.userId, [mr.roleId]);
  }

  // Pre-group overrides by channelId so we don't re-scan the override
  // array for each (user, channel) pair. Each bucket holds the @everyone
  // row (target_id === guildId), all role rows, and all member rows;
  // the per-user loop picks the rows whose targetId matches a role the
  // user has or the user themself.
  type OverrideRow = (typeof realOverrides)[number];
  const ovByChannel = new Map<bigint, OverrideRow[]>();
  for (const ov of realOverrides) {
    const list = ovByChannel.get(ov.channelId);
    if (list) list.push(ov);
    else ovByChannel.set(ov.channelId, [ov]);
  }

  // Compute per user.
  for (const userId of userIds) {
    if (!validMembers.has(userId)) continue;
    const memberRoleIds = rolesByUser.get(userId) ?? [];
    const memberRoles = memberRoleIds
      .map((rid) => rolesById.get(rid))
      .filter((r): r is NonNullable<typeof r> => Boolean(r))
      .map((r) => ({ position: r.position, permissions: r.permissions }));

    // Owner / administrator short-circuit — sees everything in the guild.
    const guildPerms = computeBasePermissions({
      isOwner: guild.ownerId === userId,
      everyoneRole,
      memberRoles,
    });
    const perms = new Map<bigint, bigint>();
    if (guild.ownerId === userId || hasPermission(guildPerms, Permissions.ADMINISTRATOR)) {
      for (const c of channels) perms.set(c.id, ALL_PERMISSIONS);
      use({ userId, server: guildPerms, perms, channels });
      continue;
    }

    // Channel-by-channel evaluation. Same algorithm as the single-user
    // listViewableGuildChannelIds, just driven from the in-memory
    // overrides table.
    const memberRoleIdSet = new Set(memberRoleIds);

    // Per-channel: partition overrides into the resolver's buckets.
    // For category cascade, look up the parent's bucket too.
    function buildBuckets(channelId: bigint) {
      let everyoneOverride: ResolvableOverride | null = null;
      let memberOverride: ResolvableOverride | null = null;
      const roleOverrides: ResolvableOverride[] = [];
      const ovs = ovByChannel.get(channelId);
      if (ovs) {
        for (const ov of ovs) {
          if (ov.targetType === 'role') {
            if (ov.targetId === guildId) {
              everyoneOverride = { allow: ov.allow, deny: ov.deny };
            } else if (memberRoleIdSet.has(ov.targetId)) {
              roleOverrides.push({ allow: ov.allow, deny: ov.deny });
            }
          } else if (ov.targetType === 'member' && ov.targetId === userId) {
            memberOverride = { allow: ov.allow, deny: ov.deny };
          }
        }
      }
      return { everyoneOverride, memberOverride, roleOverrides };
    }

    for (const c of channels) {
      // Threads copy no overrides; their visibility follows the parent
      // channel's (computed in this same pass), NOT their own buckets — a
      // thread's parentId points at its parent text/forum channel, not the
      // category, so evaluating it directly would miss the grandparent
      // category cascade and leak the thread. Handled in the second pass.
      if (c.type === 'public_thread' && c.parentId) continue;
      const own = buildBuckets(c.id);
      const parent = c.parentId ? buildBuckets(c.parentId) : null;
      const inChannel = computeChannelPermissions({
        isOwner: false,
        everyoneRole,
        memberRoles,
        everyoneOverride: own.everyoneOverride,
        roleOverrides: own.roleOverrides,
        memberOverride: own.memberOverride,
        categoryEveryoneOverride: parent?.everyoneOverride ?? null,
        categoryRoleOverrides: parent?.roleOverrides ?? [],
        categoryMemberOverride: parent?.memberOverride ?? null,
      });
      perms.set(c.id, inChannel);
    }
    // Second pass: in a thread it is as in the channel it belongs to.
    // (All looked up before any is set: a thread is no parent.)
    const threads = channels.flatMap((c) => (c.type === 'public_thread' && c.parentId ? [[c.id, perms.get(c.parentId) ?? 0n] as const] : []));
    for (const [id, may] of threads) perms.set(id, may);
    use({ userId, server: guildPerms, perms, channels });
  }
}

/** What each of these may do in the voice channel or stage they are in. 0 for
 *  whoever isn't a member, and in a channel that isn't there. */
export async function rightsWhereTheyAre<T extends { userId: bigint; channelId: bigint }>(
  guildId: bigint,
  seats: T[],
): Promise<Array<T & { perms: bigint }>> {
  const of = new Map<bigint, Map<bigint, bigint>>();
  await withRightsOf(
    guildId,
    [...new Set(seats.map((seat) => seat.userId))],
    ({ userId, perms }) => void of.set(userId, perms),
    [...new Set(seats.map((seat) => seat.channelId))],
  );
  return seats.map((seat) => ({ ...seat, perms: of.get(seat.userId)?.get(seat.channelId) ?? 0n }));
}

/** What each of these sees, as listViewableGuildChannelIds says for one of
 *  them. An empty set for whoever isn't a member. */
export async function listViewableGuildChannelIdsForUsers(
  guildId: bigint,
  userIds: bigint[],
): Promise<Map<bigint, Set<bigint>>> {
  const result = new Map<bigint, Set<bigint>>(userIds.map((userId) => [userId, new Set()]));
  await withRightsOf(guildId, userIds, ({ userId, server, perms, channels }) => {
    const viewable: bigint[] = [];
    for (const [id, inChannel] of perms) if (hasPermission(inChannel, Permissions.VIEW_CHANNEL)) viewable.push(id);
    // MANAGE_CHANNELS holders keep empty categories visible so they
    // can place new channels into them from the sidebar; everyone
    // else gets the prune (an empty category looks broken otherwise).
    const reconciled = reconcileCategoryVisibility(viewable, channels, {
      preserveEmptyCategories: hasPermission(server, Permissions.MANAGE_CHANNELS),
    });
    result.set(userId, new Set(reconciled));
  });
  return result;
}

/**
 * BATCHED across GUILDS for ONE user — the reconnect twin of
 * listViewableGuildChannelIdsForUsers (which batches across users for one
 * guild). Computes the viewable-channel set for every guild the user
 * belongs to in a CONSTANT number of queries, regardless of guild count.
 *
 * Why this exists: gateway IDENTIFY/READY previously ran
 * listViewableGuildChannelIds once per guild (Promise.all). Each call is
 * ~3 queries (loadMember's guild+member+roles, channels, overrides), so a
 * user in 50 guilds paid ~150 DB round-trips on every reconnect — and iOS
 * reconnects often (WS suspension on backgrounding). This restructures the
 * load into six set-based queries shared across all the user's guilds, then
 * runs the identical per-guild permission math in memory.
 *
 * Returns a Map keyed by guildId → ordered viewable channel ids. Guilds the
 * user isn't actually a member of are omitted (mirrors the per-guild helper
 * returning [] for a non-member). The result is byte-for-byte equal to
 * calling listViewableGuildChannelIds per guild — same algorithm, same
 * category reconciliation — only the query shape differs.
 */
export async function listViewableGuildChannelIdsByGuild(
  guildIds: bigint[],
  userId: bigint,
): Promise<Map<bigint, bigint[]>> {
  const out = new Map<bigint, bigint[]>();
  if (guildIds.length === 0) return out;

  // Six set-based queries, shared across every guild. The first five are
  // mutually independent; overrides (phase 2) needs the channel ids first.
  const [guildRows, channelRows, roleRows, memberRows, memberRoleRows] =
    await Promise.all([
      db
        .select({ id: schema.guilds.id, ownerId: schema.guilds.ownerId })
        .from(schema.guilds)
        .where(inArray(schema.guilds.id, guildIds)),
      db
        .select({
          id: schema.channels.id,
          guildId: schema.channels.guildId,
          parentId: schema.channels.parentId,
          type: schema.channels.type,
        })
        .from(schema.channels)
        .where(
          and(inArray(schema.channels.guildId, guildIds), isNull(schema.channels.deletedAt)),
        ),
      db
        .select({
          id: schema.roles.id,
          guildId: schema.roles.guildId,
          position: schema.roles.position,
          permissions: schema.roles.permissions,
        })
        .from(schema.roles)
        .where(inArray(schema.roles.guildId, guildIds)),
      db
        .select({ guildId: schema.guildMembers.guildId })
        .from(schema.guildMembers)
        .where(
          and(
            eq(schema.guildMembers.userId, userId),
            inArray(schema.guildMembers.guildId, guildIds),
          ),
        ),
      db
        .select({ guildId: schema.memberRoles.guildId, roleId: schema.memberRoles.roleId })
        .from(schema.memberRoles)
        .where(
          and(
            eq(schema.memberRoles.userId, userId),
            inArray(schema.memberRoles.guildId, guildIds),
          ),
        ),
    ]);

  const overrideChannelIds = withParents(channelRows);
  const overrides =
    overrideChannelIds.length === 0
      ? []
      : await db
          .select()
          .from(schema.permissionOverrides)
          .where(inArray(schema.permissionOverrides.channelId, overrideChannelIds));

  // Pivot the shared result sets into per-guild buckets.
  const guildOwner = new Map<bigint, bigint>();
  for (const g of guildRows) guildOwner.set(g.id, g.ownerId);

  const channelsByGuild = new Map<bigint, typeof channelRows>();
  for (const c of channelRows) {
    // guildId is non-null here (the query filters `guildId IN (...)`), but the
    // column type is nullable (DM channels) — narrow for the map key.
    if (c.guildId === null) continue;
    const list = channelsByGuild.get(c.guildId);
    if (list) list.push(c);
    else channelsByGuild.set(c.guildId, [c]);
  }

  // Roles split into the @everyone row (id === guildId) and the rest, keyed
  // by guild so the per-guild loop can look them up by role id.
  const rolesByGuild = new Map<bigint, Map<bigint, (typeof roleRows)[number]>>();
  for (const r of roleRows) {
    let m = rolesByGuild.get(r.guildId);
    if (!m) {
      m = new Map();
      rolesByGuild.set(r.guildId, m);
    }
    m.set(r.id, r);
  }

  const memberGuilds = new Set(memberRows.map((m) => m.guildId));

  const memberRolesByGuild = new Map<bigint, bigint[]>();
  for (const mr of memberRoleRows) {
    const list = memberRolesByGuild.get(mr.guildId);
    if (list) list.push(mr.roleId);
    else memberRolesByGuild.set(mr.guildId, [mr.roleId]);
  }

  const ovByChannel = new Map<bigint, (typeof overrides)[number][]>();
  for (const ov of overrides) {
    const list = ovByChannel.get(ov.channelId);
    if (list) list.push(ov);
    else ovByChannel.set(ov.channelId, [ov]);
  }

  for (const guildId of guildIds) {
    if (!memberGuilds.has(guildId)) continue; // not a member → omit (== [])
    const channels = channelsByGuild.get(guildId) ?? [];
    if (channels.length === 0) {
      out.set(guildId, []);
      continue;
    }
    const roleMap = rolesByGuild.get(guildId) ?? new Map();
    const everyoneRow = roleMap.get(guildId) ?? { position: 0, permissions: 0n };
    const everyoneRole = { position: everyoneRow.position, permissions: everyoneRow.permissions };
    const memberRoleIds = memberRolesByGuild.get(guildId) ?? [];
    const memberRoleIdSet = new Set(memberRoleIds);
    const memberRoles = memberRoleIds
      .map((rid) => roleMap.get(rid))
      .filter((r): r is NonNullable<typeof r> => Boolean(r))
      .map((r) => ({ position: r.position, permissions: r.permissions }));

    const isOwner = guildOwner.get(guildId) === userId;
    const guildPerms = computeBasePermissions({ isOwner, everyoneRole, memberRoles });

    // Owner / ADMINISTRATOR see every channel — skip the override math.
    if (isOwner || hasPermission(guildPerms, Permissions.ADMINISTRATOR)) {
      out.set(guildId, channels.map((c) => c.id));
      continue;
    }

    // Partition a channel's overrides into the resolver's buckets, picking
    // only rows that apply to this user (the @everyone row, roles the user
    // holds, or a member row targeting the user).
    const buildBuckets = (channelId: bigint) => {
      let everyoneOverride: ResolvableOverride | null = null;
      let memberOverride: ResolvableOverride | null = null;
      const roleOverrides: ResolvableOverride[] = [];
      const ovs = ovByChannel.get(channelId);
      if (ovs) {
        for (const ov of ovs) {
          if (ov.targetType === 'role') {
            if (ov.targetId === guildId) everyoneOverride = { allow: ov.allow, deny: ov.deny };
            else if (memberRoleIdSet.has(ov.targetId))
              roleOverrides.push({ allow: ov.allow, deny: ov.deny });
          } else if (ov.targetType === 'member' && ov.targetId === userId) {
            memberOverride = { allow: ov.allow, deny: ov.deny };
          }
        }
      }
      return { everyoneOverride, memberOverride, roleOverrides };
    };

    const viewable: bigint[] = [];
    for (const c of channels) {
      // Threads copy no overrides; their visibility follows the parent
      // channel's (a thread's parentId points at its parent text/forum
      // channel, not the category, so evaluating it directly would miss the
      // grandparent category cascade and leak the thread). Handled below.
      if (c.type === 'public_thread' && c.parentId) continue;
      const own = buildBuckets(c.id);
      const parent = c.parentId ? buildBuckets(c.parentId) : null;
      const perms = computeChannelPermissions({
        isOwner: false,
        everyoneRole,
        memberRoles,
        everyoneOverride: own.everyoneOverride,
        roleOverrides: own.roleOverrides,
        memberOverride: own.memberOverride,
        categoryEveryoneOverride: parent?.everyoneOverride ?? null,
        categoryRoleOverrides: parent?.roleOverrides ?? [],
        categoryMemberOverride: parent?.memberOverride ?? null,
      });
      if (hasPermission(perms, Permissions.VIEW_CHANNEL)) viewable.push(c.id);
    }
    // Second pass: a thread is viewable iff its parent channel is viewable.
    const viewableSet = new Set(viewable);
    for (const c of channels) {
      if (c.type === 'public_thread' && c.parentId && viewableSet.has(c.parentId)) {
        viewable.push(c.id);
      }
    }
    out.set(
      guildId,
      reconcileCategoryVisibility(viewable, channels, {
        preserveEmptyCategories: hasPermission(guildPerms, Permissions.MANAGE_CHANNELS),
      }),
    );
  }

  return out;
}

/** What computeMemberGuildChannelAccess returns. */
export interface GuildChannelAccess {
  /** Their permissions in the guild as a whole, before any override. */
  server: bigint;
  /** Effective permissions in each live channel of the guild. */
  perms: Map<bigint, bigint>;
  /** The channels the member's channel list shows — the same set
      listViewableGuildChannelIds returns: what they can view, plus the
      category heading over any child they can view. */
  listed: Set<bigint>;
  /** Channels and categories with an override on them. Empty for the owner
      and for ADMINISTRATOR, whom no override binds. */
  overridden: Set<bigint>;
  /**
   * What moving a channel under `to` would put within their reach in it that
   * is out of it now: a bit an override denies them (their own top role, say),
   * or one with power over others (not PARTICIPATION_PERMISSIONS). Reach is
   * the most they could have there without anyone else's help, on both sides
   * of the move: denies on @everyone, on themselves and on roles ranked below
   * them are theirs to lift, and those roles theirs to take. Comparing what
   * they have at the moment instead let them hide a gain behind a deny of
   * their own, move the channel, and lift the deny.
   */
  moveGains(channelId: bigint, from: bigint | null, to: bigint | null): bigint;
}

const NOTHING_GAINED = { overridden: new Set<bigint>(), moveGains: () => 0n };

/**
 * One member's effective permissions in every live channel of a guild, in a
 * fixed number of queries. For routes that check several channels at once
 * (the bulk reorder, a re-parent, deleting a category with its channels),
 * where computeMemberChannelPermissions per channel would cost a few queries
 * each. Same resolver, same rule for threads (a thread has its parent
 * channel's permissions).
 */
export async function computeMemberGuildChannelAccess(
  guildId: bigint,
  userId: bigint,
): Promise<GuildChannelAccess> {
  const perms = new Map<bigint, bigint>();
  const m = await loadMember(guildId, userId);
  if (!m) return { server: 0n, perms, listed: new Set(), ...NOTHING_GAINED };

  const channels = await db
    .select({
      id: schema.channels.id,
      parentId: schema.channels.parentId,
      type: schema.channels.type,
    })
    .from(schema.channels)
    .where(and(eq(schema.channels.guildId, guildId), isNull(schema.channels.deletedAt)));

  const guildPerms = computeBasePermissions({
    isOwner: m.isOwner,
    everyoneRole: m.everyoneRole,
    memberRoles: m.memberRoles,
  });
  if (m.isOwner || hasPermission(guildPerms, Permissions.ADMINISTRATOR)) {
    for (const c of channels) perms.set(c.id, ALL_PERMISSIONS);
    return { server: ALL_PERMISSIONS, perms, listed: new Set(perms.keys()), ...NOTHING_GAINED };
  }
  if (channels.length === 0) return { server: guildPerms, perms, listed: new Set(), ...NOTHING_GAINED };

  // Overrides of every channel and of its parent. A parent that is no longer
  // live still counts, as it does in computeMemberChannelPermissions.
  const overrideChannelIds = new Set<bigint>();
  for (const c of channels) {
    overrideChannelIds.add(c.id);
    if (c.parentId !== null) overrideChannelIds.add(c.parentId);
  }
  const [rank, overrides, roleRanks] = await Promise.all([
    rankOf(guildId, userId),
    db
      .select()
      .from(schema.permissionOverrides)
      .where(inArray(schema.permissionOverrides.channelId, [...overrideChannelIds])),
    db
      .select({ id: schema.roles.id, position: schema.roles.position, permissions: schema.roles.permissions })
      .from(schema.roles)
      .where(eq(schema.roles.guildId, guildId)),
  ]);
  const positions = new Map(roleRanks.map((r) => [r.id, r.position]));
  const top = rank ?? 0;
  // What the roles ranked below them carry server-wide.
  const lowerBase = roleRanks
    .filter((r) => r.id !== guildId && r.position < top)
    .reduce((bits, r) => bits | r.permissions, 0n);

  // Keep only the rows that apply to this member, bucketed per channel.
  type Buckets = {
    everyone: ResolvableOverride | null;
    roles: ResolvableOverride[];
    member: ResolvableOverride | null;
    /** What it allows roles ranked below the member. */
    lower: bigint;
    /** The overrides on roles the member holds and can't manage. */
    bound: ResolvableOverride[];
  };
  const byChannel = new Map<bigint, Buckets>();
  for (const ov of overrides) {
    let b = byChannel.get(ov.channelId);
    if (!b) {
      b = { everyone: null, roles: [], member: null, lower: 0n, bound: [] };
      byChannel.set(ov.channelId, b);
    }
    if (ov.targetType === 'role') {
      if (ov.targetId === guildId) b.everyone = { allow: ov.allow, deny: ov.deny };
      else {
        const held = m.roleIds.includes(ov.targetId);
        if (held) b.roles.push({ allow: ov.allow, deny: ov.deny });
        if ((positions.get(ov.targetId) ?? Infinity) < top) b.lower |= ov.allow;
        else if (held) b.bound.push({ allow: ov.allow, deny: ov.deny });
      }
    } else if (ov.targetType === 'member' && ov.targetId === userId) {
      b.member = { allow: ov.allow, deny: ov.deny };
    }
  }
  const resolve = (own: Buckets | undefined, parent: Buckets | undefined): bigint =>
    computeChannelPermissions({
      isOwner: false,
      everyoneRole: m.everyoneRole,
      memberRoles: m.memberRoles,
      everyoneOverride: own?.everyone ?? null,
      roleOverrides: own?.roles ?? [],
      memberOverride: own?.member ?? null,
      categoryEveryoneOverride: parent?.everyone ?? null,
      categoryRoleOverrides: parent?.roles ?? [],
      categoryMemberOverride: parent?.member ?? null,
    });
  // The most they could have in the channel under that parent without anyone
  // else's help: a deny on @everyone, on themselves or on a role below them is
  // theirs to lift, and a role below them theirs to take.
  const reach = (own: Buckets | undefined, parent: Buckets | undefined): bigint => {
    const allowOnly = (ov: ResolvableOverride | null | undefined) => (ov ? { allow: ov.allow, deny: 0n } : null);
    const rolesOf = (b: Buckets | undefined) => (b ? [...b.bound, { allow: b.lower, deny: 0n }] : []);
    return computeChannelPermissions({
      isOwner: false,
      everyoneRole: { ...m.everyoneRole, permissions: m.everyoneRole.permissions | lowerBase },
      memberRoles: m.memberRoles,
      everyoneOverride: allowOnly(own?.everyone),
      roleOverrides: rolesOf(own),
      memberOverride: allowOnly(own?.member),
      categoryEveryoneOverride: allowOnly(parent?.everyone),
      categoryRoleOverrides: rolesOf(parent),
      categoryMemberOverride: allowOnly(parent?.member),
    });
  };
  const bucketsOf = (id: bigint | null) => (id === null ? undefined : byChannel.get(id));
  const moveGains = (channelId: bigint, from: bigint | null, to: bigint | null): bigint => {
    const own = bucketsOf(channelId);
    const left = bucketsOf(from);
    const denied = [own, left].reduce(
      (bits, b) => (b ? [...b.roles, ...(b.member ? [b.member] : [])].reduce((x, ov) => x | ov.deny, bits) : bits),
      0n,
    );
    const gained = reach(own, bucketsOf(to)) & ~reach(own, left);
    return gained & (denied | ~PARTICIPATION_PERMISSIONS);
  };

  for (const c of channels) {
    if (c.type === 'public_thread' && c.parentId) continue; // second pass
    perms.set(c.id, resolve(bucketsOf(c.id), bucketsOf(c.parentId)));
  }
  // All looked up before any is set: a thread is no parent.
  const threads = channels.flatMap((c) => (c.type === 'public_thread' && c.parentId ? [[c.id, perms.get(c.parentId) ?? 0n] as const] : []));
  for (const [id, may] of threads) perms.set(id, may);

  const viewable = channels
    .filter((c) => hasPermission(perms.get(c.id) ?? 0n, Permissions.VIEW_CHANNEL))
    .map((c) => c.id);
  const listed = new Set(
    reconcileCategoryVisibility(viewable, channels, {
      preserveEmptyCategories: hasPermission(guildPerms, Permissions.MANAGE_CHANNELS),
    }),
  );
  return { server: guildPerms, perms, listed, overridden: new Set(overrides.map((ov) => ov.channelId)), moveGains };
}

// ── Assertion helpers (throw on failure) ───────────────────────────────────

/** Throw NOT_FOUND if not a member of the guild. Returns the member-load on success. */
export async function ensureMember(guildId: bigint, userId: bigint): Promise<void> {
  const r = await db
    .select({ userId: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(
      and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)),
    )
    .limit(1);
  if (!r[0]) throw errors.notFound('Guild');
}

export async function assertGuildPermission(
  guildId: bigint,
  userId: bigint,
  ...required: bigint[]
): Promise<void> {
  const perms = await computeMemberGuildPermissions(guildId, userId);
  for (const p of required) {
    if (!hasPermission(perms, p)) {
      throw errors.missingPermissions(permissionNames(required.reduce((a, b) => a | b, 0n)));
    }
  }
}

/** Pass if the member has ANY of the listed guild permissions (vs.
 *  assertGuildPermission which requires ALL). Used for "is a moderator"
 *  gates where several permissions each qualify. */
export async function assertAnyGuildPermission(
  guildId: bigint,
  userId: bigint,
  ...anyOf: bigint[]
): Promise<void> {
  const perms = await computeMemberGuildPermissions(guildId, userId);
  if (anyOf.some((p) => hasPermission(perms, p))) return;
  throw errors.missingPermissions(permissionNames(anyOf.reduce((a, b) => a | b, 0n)));
}

export async function assertChannelPermission(
  channelId: bigint,
  userId: bigint,
  required: bigint[],
  // Optional pre-fetched channel row (id/guildId/type/parentId) forwarded to
  // computeMemberChannelPermissions so a caller that already loaded the channel
  // (e.g. via getChannel) skips a redundant SELECT of the same row.
  preloaded?: { id: bigint; guildId: bigint | null; type: string; parentId: bigint | null },
): Promise<void> {
  const perms = await computeMemberChannelPermissions(channelId, userId, preloaded);
  for (const p of required) {
    if (!hasPermission(perms, p)) {
      throw errors.missingPermissions(permissionNames(required.reduce((a, b) => a | b, 0n)));
    }
  }
}

// Each makes the gateways work out again what everyone in the server sees.
const changesByUser = new RateLimiter(60, 10_000, 'permission-change');

/** Before someone changes what a role or a member may do. */
export async function limitPermissionChanges(userId: bigint): Promise<void> {
  const r = await changesByUser.consume(userId.toString());
  if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));
}

// ── Hierarchy guards ───────────────────────────────────────────────────────

/**
 * Assert the actor can manage a role: they need MANAGE_ROLES *and* a role
 * positioned strictly above the target. Owners bypass.
 *
 * The "manage" verb covers: edit the target role, delete it, or move it.
 */
export async function assertCanManageRole(
  guildId: bigint,
  actorId: bigint,
  targetRoleId: bigint,
): Promise<void> {
  const m = await loadMember(guildId, actorId);
  if (!m) throw errors.notFound('Guild');
  if (m.isOwner) return;

  const perms = computeBasePermissions({
    isOwner: m.isOwner,
    everyoneRole: m.everyoneRole,
    memberRoles: m.memberRoles,
  });
  // NOTE: ADMINISTRATOR does NOT bypass role hierarchy — only the owner does
  // (checked above). The previous `if (perms === ALL_PERMISSIONS) return;`
  // here let any non-owner admin edit/delete/reorder roles ABOVE their own
  // and self-assign a higher role (the member-roles PATCH gates each added
  // role on this function), escalating above peer admins. Admins still pass
  // the MANAGE_ROLES check below (ADMINISTRATOR implies it) but remain
  // bound by the position ceiling — matching assertCanManageMember.
  if (!hasPermission(perms, Permissions.MANAGE_ROLES)) {
    throw errors.missingPermissions(['MANAGE_ROLES']);
  }

  const [rank, [target]] = await Promise.all([
    rankOf(guildId, actorId),
    db
      .select({ position: schema.roles.position, guildId: schema.roles.guildId })
      .from(schema.roles)
      .where(eq(schema.roles.id, targetRoleId))
      .limit(1),
  ]);
  if (!target || target.guildId !== guildId) throw errors.notFound('Role');
  if (target.position >= (rank ?? 0)) {
    throw errors.forbidden('You cannot manage a role at or above your highest role');
  }
}

/**
 * Assert the actor can act on another member (kick/ban/role-assign):
 * needs the relevant permission AND a higher-positioned highest-role than
 * the target. Owner bypasses; cannot act on owner.
 */
export async function assertCanManageMember(
  guildId: bigint,
  actorId: bigint,
  targetId: bigint,
  /** For a ban: whoever isn't in the server is kept out of it, too. They rank
   *  as someone without roles. */
  orWhoeverIsGone = false,
): Promise<void> {
  if (actorId === targetId) return; // self-actions are allowed (e.g. leave)

  const guildRow = await db
    .select({ ownerId: schema.guilds.ownerId })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  const guild = guildRow[0];
  if (!guild) throw errors.notFound('Guild');
  if (guild.ownerId === targetId) {
    throw errors.forbidden('Cannot act on the guild owner');
  }
  if (guild.ownerId === actorId) return; // owner can do anything below

  const [actor, target] = await Promise.all([rankOf(guildId, actorId), rankOf(guildId, targetId)]);
  if (actor === null) throw errors.notFound('Guild');
  if (target === null && !orWhoeverIsGone) throw errors.notFound('Member');
  if ((target ?? 0) >= actor) throw errors.forbidden('Target has an equal or higher role than you');
}

// ── Re-exports for convenience ─────────────────────────────────────────────

export {
  Permissions,
  hasPermission,
  permissionNames,
  ALL_PERMISSIONS,
} from '@zekktris/shared/permissions';

// Silence unused-import warning when consumers only use re-exports above.
void gte;
