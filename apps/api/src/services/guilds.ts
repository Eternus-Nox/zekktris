/**
 * Guilds service
 * --------------
 * Operations on the `guilds` table plus the bootstrap rows that go with it.
 *
 * Creating a guild is a 5-step transaction:
 *   1. insert guilds row
 *   2. insert @everyone role (id === guild.id)
 *   3. insert guildMembers row for the owner
 *   4. insert a default category and a default text channel
 *   5. insert audit log entry
 *
 * If any step fails the whole thing rolls back — leaving an orphaned guild
 * with no @everyone role would be unrecoverable for the resolver.
 */

import { and, asc, eq, isNull } from 'drizzle-orm';
import { db, schema } from '../db';
import { nextSnowflake } from '../snowflake';
import { errors } from '../errors';
import { log } from '../log';
import { writeAudit } from './audit';
import { isCurrentlyBanned } from './instanceBans';
import { botsIn, endMembership, holdMembership } from './members';
import { mustStillBeThere } from './tombstones';
import { DEFAULT_EVERYONE_PERMISSIONS } from '@zekktris/shared/permissions';
import { EVERYONE_ROLE_NAME } from '@zekktris/shared/constants';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface CreateGuildInput {
  ownerId: bigint;
  name: string;
  description?: string | null;
  iconUrl?: string | null;
  /**
   * Federation: use a pre-assigned id instead of generating one. A guild node
   * passes the backbone-assigned id here so the node's copy and the backbone
   * directory entry share the same id. Omit on the backbone/standalone.
   */
  id?: bigint;
}

export interface CreateGuildResult {
  guildId: bigint;
  everyoneRoleId: bigint;
  defaultChannelId: bigint;
}

export async function createGuild(input: CreateGuildInput): Promise<CreateGuildResult> {
  const guildId = input.id ?? nextSnowflake();
  // @everyone role's id intentionally equals the guild id.
  const everyoneRoleId = guildId;
  const categoryId = nextSnowflake();
  const defaultChannelId = nextSnowflake();

  await db.transaction(async (tx) => {
    await tx.insert(schema.guilds).values({
      id: guildId,
      name: input.name,
      description: input.description ?? null,
      iconUrl: input.iconUrl ?? null,
      ownerId: input.ownerId,
      systemChannelId: defaultChannelId,
    });
    await mustStillBeThere(tx, input.ownerId);

    await tx.insert(schema.roles).values({
      id: everyoneRoleId,
      guildId,
      name: EVERYONE_ROLE_NAME,
      permissions: DEFAULT_EVERYONE_PERMISSIONS,
      position: 0,
      managed: true,
    });

    await tx.insert(schema.guildMembers).values({
      guildId,
      userId: input.ownerId,
    });

    await tx.insert(schema.channels).values([
      {
        id: categoryId,
        guildId,
        type: 'guild_category',
        name: 'general',
        position: 0,
      },
      {
        id: defaultChannelId,
        guildId,
        type: 'guild_text',
        name: 'general',
        parentId: categoryId,
        position: 0,
      },
    ]);

    await writeAudit({
      tx,
      guildId,
      actorId: input.ownerId,
      action: 'guild.create',
      targetType: 'guild',
      targetId: guildId,
    });
  });

  return { guildId, everyoneRoleId, defaultChannelId };
}

/** For whoever counts what a server has before adding to it: one after the
 *  other, until the end of the transaction. */
export async function holdGuild(tx: Tx, guildId: bigint): Promise<void> {
  const [guild] = await tx
    .select({ id: schema.guilds.id })
    .from(schema.guilds)
    .where(and(eq(schema.guilds.id, guildId), isNull(schema.guilds.deletedAt)))
    .for('no key update');
  if (!guild) throw errors.notFound('Guild');
}

export async function getGuild(guildId: bigint) {
  const rows = await db
    .select()
    .from(schema.guilds)
    .where(and(eq(schema.guilds.id, guildId), isNull(schema.guilds.deletedAt)))
    .limit(1);
  return rows[0] ?? null;
}

export async function listGuildsForUser(userId: bigint) {
  // INNER JOIN guilds <- guild_members on userId. Drizzle's relational query
  // builder works here too, but the explicit join makes the order-by clearer.
  const rows = await db
    .select({
      guild: schema.guilds,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(
      and(eq(schema.guildMembers.userId, userId), isNull(schema.guilds.deletedAt)),
    )
    .orderBy(asc(schema.guildMembers.joinedAt), asc(schema.guilds.id));

  return rows.map((r) => r.guild);
}

export interface UpdateGuildInput {
  name?: string;
  description?: string | null;
  iconUrl?: string | null;
  bannerUrl?: string | null;
  systemChannelId?: bigint | null;
  /** AFK voice channel id. The route layer validates that the id
      references a real, non-deleted voice channel in this guild
      before passing it through. Null clears the config. */
  afkChannelId?: bigint | null;
  /** Idle threshold in seconds before the (v1.x) auto-move sweep
      relocates a user to the AFK channel. Stored but not yet
      enforced. */
  afkTimeoutSeconds?: number;
  /** Welcome message config. welcomeChannelId/text/template are
      independent — each can be patched without touching the others. */
  welcomeChannelId?: bigint | null;
  welcomeMessageEnabled?: boolean;
  welcomeMessageTemplate?: string | null;
  /** Onboarding rules markdown. Empty/whitespace-only string clears
   *  (stored as NULL). Setting this stamps rulesUpdatedAt to now,
   *  which the future re-prompt feature can compare against each
   *  member's acknowledgment timestamp. */
  rulesContent?: string | null;
  /** Raid protection — see schema. The generic patch loop persists these
   *  directly (column names match); the route validates ranges. */
  minAccountAgeMinutes?: number;
  requireVerifiedEmail?: boolean;
  raidModeEnabled?: boolean;
  joinRateLimitCount?: number | null;
  joinRateLimitSeconds?: number | null;
}

export async function updateGuild(
  guildId: bigint,
  patch: UpdateGuildInput,
  actorId: bigint,
): Promise<typeof schema.guilds.$inferSelect> {
  const update: Record<string, unknown> = { updatedAt: new Date() };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) update[k] = v;
  }
  // Normalize rules: empty/whitespace stored as NULL (removes the
  // onboarding gate). Setting it also stamps rulesUpdatedAt.
  // Track whether this patch is CLEARING rules (transitioning from
  // a non-null value to null) — used below to auto-activate any
  // pending members in the same transaction.
  let clearingRules = false;
  if (patch.rulesContent !== undefined) {
    const trimmed = patch.rulesContent?.trim();
    const newValue = trimmed && trimmed.length > 0 ? patch.rulesContent : null;
    update.rulesContent = newValue;
    update.rulesUpdatedAt = new Date();
    clearingRules = newValue === null;
  }

  // Whether THIS patch touches the icon/banner columns — used to gate
  // the prior-URL capture so patches that only touch name/description
  // don't pay for an extra SELECT FOR UPDATE round.
  const touchingIcon = patch.iconUrl !== undefined;
  const touchingBanner = patch.bannerUrl !== undefined;

  // Capture the prior icon/banner inside a transaction so two concurrent
  // patches that both rotate the icon can't both miss the cleanup.
  // Mirrors the pattern in POST /:guildId/icon. The cleanup fires
  // AFTER commit, best-effort.
  const { deleteUnusedPictures } = await import('./uploads');
  const replaced: Array<string | null> = [];
  // Members auto-activated as a side effect of clearing rules.
  // Captured in the transaction so we can include the count in the
  // audit entry and surface it to the caller for a toast.
  let autoActivatedCount = 0;
  // User ids of the auto-activated members. Used to fan out
  // guildMemberUpdate broadcasts after the transaction commits so
  // their connected clients see the membership-state flip live
  // without needing to reconnect. Captured here (outer scope)
  // because the dispatch must happen post-commit; doing it inside
  // the tx would let observers see "active" state before the row
  // is durable, racing the broadcast against a rollback.
  let autoActivatedUserIds: bigint[] = [];

  const updated = await db.transaction(async (tx) => {
    if (touchingIcon || touchingBanner) {
      const [prior] = await tx
        .select({
          iconUrl: schema.guilds.iconUrl,
          bannerUrl: schema.guilds.bannerUrl,
        })
        .from(schema.guilds)
        .where(eq(schema.guilds.id, guildId))
        .for('update')
        .limit(1);
      if (!prior) throw errors.notFound('Guild');
      if (touchingIcon && prior.iconUrl !== patch.iconUrl) replaced.push(prior.iconUrl);
      if (touchingBanner && prior.bannerUrl !== patch.bannerUrl) replaced.push(prior.bannerUrl);
    }
    const [u] = await tx
      .update(schema.guilds)
      .set(update)
      .where(and(eq(schema.guilds.id, guildId), isNull(schema.guilds.deletedAt)))
      .returning();
    if (!u) throw errors.notFound('Guild');

    // Auto-activate pending members when rules are cleared. Without
    // this, members who joined while rules were configured stay
    // stuck in 'pending' forever — there's nothing for them to
    // acknowledge, and the onboarding modal won't render (the
    // render guard requires both pending state AND non-empty
    // rulesContent, so the user just can't participate at all).
    // Single bulk UPDATE rather than per-member work; uses the
    // partial pending-state index for the WHERE clause.
    if (clearingRules) {
      const flipped = await tx
        .update(schema.guildMembers)
        .set({ membershipState: 'active' })
        .where(
          and(
            eq(schema.guildMembers.guildId, guildId),
            eq(schema.guildMembers.membershipState, 'pending'),
          ),
        )
        .returning({ userId: schema.guildMembers.userId });
      autoActivatedCount = flipped.length;
      autoActivatedUserIds = flipped.map((r) => r.userId);
      // Broadcast dispatch is intentionally deferred to AFTER tx
      // commit (see autoActivatedUserIds declaration above).
    }
    return u;
  });

  await writeAudit({
    guildId,
    actorId,
    action: 'guild.update',
    targetType: 'guild',
    targetId: guildId,
    changes: patch as Record<string, unknown>,
  });

  // Separate audit entry for the bulk auto-activation when rules
  // were cleared. Single entry with count (rather than per-member
  // rows) keeps the log readable on guilds with many pending
  // members.
  if (autoActivatedCount > 0) {
    await writeAudit({
      guildId,
      actorId,
      action: 'guild.rules_cleared_auto_activated',
      targetType: 'guild',
      targetId: guildId,
      changes: { count: autoActivatedCount },
    });
  }

  void deleteUnusedPictures(replaced);

  // Post-commit broadcast fan-out for auto-activated members. Each
  // affected member's connected clients receive a guildMemberUpdate
  // with their new membership state — they see the OnboardingModal
  // disappear and the send-message gate lift in real time without
  // reconnecting.
  //
  // Per-user dispatch rather than bulk: the existing
  // GUILD_MEMBER_UPDATE event shape is per-member; introducing a
  // bulk variant just for this rare edge case would add protocol
  // surface for negligible payoff. The auto-activated set is
  // typically 0-2 members (folks who joined before rules were set).
  //
  // Errors per-user are logged but don't propagate — one bad row
  // shouldn't poison the others or block the request response.
  if (autoActivatedUserIds.length > 0) {
    void (async () => {
      const { getMemberDetailed } = await import('./members');
      const { toGuildMember } = await import('../lib/dto');
      const dispatch = await import('../gateway/dispatch');
      for (const userId of autoActivatedUserIds) {
        try {
          const m = await getMemberDetailed(guildId, userId);
          if (!m) continue; // member row vanished between tx + dispatch
          dispatch.guildMemberUpdate(
            toGuildMember(m.member, m.user, m.roleIds),
            guildId,
          );
        } catch (err) {
          // Best-effort. Members will pick up state on reconnect.
          console.warn(
            `auto-activate broadcast failed for user ${userId}`,
            err,
          );
        }
      }
    })();
  }

  return updated;
}

/**
 * Delete a server: it is gone for everyone at once, and everything that was in
 * it goes after that (services/purge.ts).
 *
 * The guild's OWN audit log dies with the guild (audit_log_entries.guild_id
 * cascades), so there is nothing to write there. The instance-level record
 * that survives is written by the CALLER, before this runs, so that the
 * server's name gets onto it.
 */
export async function deleteGuild(guildId: bigint): Promise<void> {
  const { closeGuild, emptySoon } = await import('./purge');
  const closed = await closeGuild(guildId);
  if (!closed?.wasOpen) throw errors.notFound('Guild');

  const dispatch = await import('../gateway/dispatch');
  try {
    // Only now: nobody can come in any more. Else people would keep talking in
    // rooms of a server that no longer exists; with the event each app closes
    // its call.
    const { evictAllVoiceInGuild } = await import('./voice');
    const { leftVoiceStateDTO } = await import('../lib/dto');
    for (const { userId, channelId } of await evictAllVoiceInGuild(guildId)) {
      dispatch.voiceStateUpdate({
        guildId,
        channelId,
        voiceState: leftVoiceStateDTO({ userId, guildId, channelId }),
      });
    }
  } catch (err) {
    log.error('ending the calls of a deleted server failed', { guildId: guildId.toString(), err });
  }
  dispatch.guildDeletedBroadcast({ guildId, memberIds: closed.memberIds });

  await emptySoon([{ guildId, pictures: closed.pictures }]);
}

/**
 * Transfer ownership to another existing member of the guild. The new owner
 * must already be a member; this prevents a typo from handing your guild to
 * a stranger. `gone`: who left with that, for `announceLeave`.
 */
export async function transferGuildOwnership(
  guildId: bigint,
  currentOwnerId: bigint,
  newOwnerId: bigint,
): Promise<{ wasTimedOut: boolean; gone: bigint[] }> {
  return db.transaction(async (tx) => {
    // They may have to go, see below.
    await holdMembership(tx, guildId, currentOwnerId);
    const guildRow = await tx
      .select({ ownerId: schema.guilds.ownerId })
      .from(schema.guilds)
      .where(and(eq(schema.guilds.id, guildId), isNull(schema.guilds.deletedAt)))
      .limit(1)
      .for('no key update');
    if (!guildRow[0]) throw errors.notFound('Guild');
    if (guildRow[0].ownerId !== currentOwnerId) {
      throw errors.forbidden('Only the current owner can transfer the guild');
    }
    if (currentOwnerId === newOwnerId) {
      throw errors.badRequest('You already own this guild');
    }

    const { guildMembers: m, users: u } = schema;
    const membership = and(eq(m.guildId, guildId), eq(m.userId, newOwnerId));
    const [newOwner] = await tx
      .select({ until: m.communicationDisabledUntil, isBot: u.isBot, bannedAt: u.bannedAt, bannedUntil: u.bannedUntil, deletedAt: u.deletedAt })
      .from(m)
      .innerJoin(u, eq(u.id, m.userId))
      .where(membership)
      .limit(1)
      // They can't leave, or be thrown out, until it is theirs; then
      // endMembership refuses it.
      .for('no key update', { of: m });
    if (!newOwner) {
      throw errors.badRequest('New owner must already be a member of the guild');
    }
    // Nobody could do anything in it, or hand it on.
    if (newOwner.isBot || newOwner.deletedAt !== null || isCurrentlyBanned(newOwner)) {
      throw errors.badRequest('This account can’t own a server');
    }

    await tx
      .update(schema.guilds)
      .set({ ownerId: newOwnerId, updatedAt: new Date() })
      .where(eq(schema.guilds.id, guildId));
    await mustStillBeThere(tx, newOwnerId);
    // Nobody but the owner could lift it, and nobody does it for themselves.
    if (newOwner.until) await tx.update(m).set({ communicationDisabledUntil: null }).where(membership);

    await writeAudit({
      tx,
      guildId,
      actorId: currentOwnerId,
      action: 'guild.transfer',
      targetType: 'member',
      targetId: newOwnerId,
    });
    // Only as its owner were they in a server that a guardian keeps them out of.
    const { isGuildBlockedForChild } = await import('./supervision');
    const isBlocked = await isGuildBlockedForChild(currentOwnerId, guildId, tx);
    const gone = isBlocked ? await leaveWithBots(tx, { id: guildId, ownerId: newOwnerId }, currentOwnerId) : [];
    return { wasTimedOut: newOwner.until !== null, gone };
  });
}

/** Remove yourself from a guild. Owners can't leave — they have to delete or transfer first. */
export async function leaveGuild(guildId: bigint, userId: bigint): Promise<void> {
  const guildRow = await db
    .select({ ownerId: schema.guilds.ownerId })
    .from(schema.guilds)
    .where(and(eq(schema.guilds.id, guildId), isNull(schema.guilds.deletedAt)))
    .limit(1);
  const guild = guildRow[0];
  if (!guild) throw errors.notFound('Guild');
  if (guild.ownerId === userId) {
    throw errors.badRequest('Owners cannot leave; transfer ownership or delete the guild first');
  }

  await db.transaction(async (tx) => {
    if (!(await leave(tx, guildId, userId))) throw errors.notFound('Membership');
  });
}

/** They go by themselves, or for everybody there it looks like that.
 *  `announceLeave` comes after it. `false`: they weren't in. */
export async function leave(tx: Tx, guildId: bigint, userId: bigint): Promise<boolean> {
  if (!(await endMembership(tx, guildId, userId))) return false;
  await writeAudit({
    tx,
    guildId,
    actorId: userId,
    action: 'member.leave',
    targetType: 'member',
    targetId: userId,
  });
  return true;
}

/**
 * Out of a server that a guardian keeps them out of, with their bots. Nobody
 * goes out of a server of their own, nor does a bot. Returns who went, for
 * `announceLeave`.
 */
export async function leaveWithBots(tx: Tx, guild: { id: bigint; ownerId: bigint }, userId: bigint): Promise<bigint[]> {
  if (guild.ownerId === userId) return [];
  // What they have asked for stays where they aren't in: whoever lifts the block
  // can still say yes to it.
  const isIn = (await tx.$count(schema.guildMembers, and(eq(schema.guildMembers.guildId, guild.id), eq(schema.guildMembers.userId, userId)))) > 0;
  const gone = isIn && (await leave(tx, guild.id, userId)) ? [userId] : [];
  for (const bot of await botsIn(tx, guild.id, userId)) {
    if (bot !== guild.ownerId && (await leave(tx, guild.id, bot))) gone.push(bot);
  }
  return gone;
}
