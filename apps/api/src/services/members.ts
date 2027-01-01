/**
 * Members service
 * ---------------
 * Operations on guild membership rows. Role hierarchy and permission
 * checks live in services/permissions.ts; this file is purely DB ops.
 *
 * Listing pagination uses an `after` cursor on userId (snowflake monotonic
 * by creation time, but we order by joinedAt; ties broken by userId).
 */

import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { db, schema } from '../db';
import { errors } from '../errors';
import { nextSnowflake } from '../snowflake';
import { writeAudit } from './audit';
import { mustStillBeThere } from './tombstones';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Takes someone's membership away, with what came with it: their roles, and
 * what was set for them alone on channels. Neither hangs on the membership in
 * the database, and left behind both would be theirs again when they come back.
 * What was denied to them is kept, like a time-out that is still running:
 * otherwise going out and in again would lift it. And a guardian's yes to what
 * they asked before would let them in again without any invite. `false`: they
 * weren't in.
 */
export async function endMembership(tx: Tx, guildId: bigint, userId: bigint): Promise<boolean> {
  const [member] = await tx
    .delete(schema.guildMembers)
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
    .returning({ timedOutUntil: schema.guildMembers.communicationDisabledUntil });
  // It may have been handed to them a moment ago, and a server has its owner
  // in it.
  const [guild] = await tx
    .select({ ownerId: schema.guilds.ownerId })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId));
  if (guild?.ownerId === userId) throw errors.forbidden('Cannot act on the guild owner');
  await tx
    .delete(schema.memberRoles)
    .where(
      and(eq(schema.memberRoles.guildId, guildId), eq(schema.memberRoles.userId, userId)),
    );
  // permission_overrides has no guild_id column and no FK to guild_members;
  // scope the member-target deletes to this guild's channels via a subquery.
  const forThemAlone = await tx
    .delete(schema.permissionOverrides)
    .where(
      and(
        eq(schema.permissionOverrides.targetType, 'member'),
        eq(schema.permissionOverrides.targetId, userId),
        inArray(
          schema.permissionOverrides.channelId,
          tx
            .select({ id: schema.channels.id })
            .from(schema.channels)
            .where(eq(schema.channels.guildId, guildId)),
        ),
      ),
    )
    .returning({ channelId: schema.permissionOverrides.channelId, deny: schema.permissionOverrides.deny });

  const denied = Object.fromEntries(
    forThemAlone.filter((o) => o.deny !== 0n).map((o) => [o.channelId.toString(), o.deny.toString()]),
  );
  const timedOutUntil = stillRunning(member?.timedOutUntil);
  if (timedOutUntil || Object.keys(denied).length > 0) {
    await tx
      .insert(schema.keptRestrictions)
      .values({ guildId, userId, timedOutUntil, denied })
      .onConflictDoUpdate({
        target: [schema.keptRestrictions.guildId, schema.keptRestrictions.userId],
        set: { timedOutUntil, denied },
      });
  }
  const asked = and(
    eq(schema.childRequests.childId, userId),
    eq(schema.childRequests.guildId, guildId),
    eq(schema.childRequests.status, 'pending'),
  );
  // The account before what it has asked for, in the order of its deletion.
  // And only then: a bot's row goes before its memberships.
  const [asks] = await tx
    .select({ id: schema.users.id })
    .from(schema.users)
    .innerJoin(schema.childRequests, eq(schema.childRequests.childId, schema.users.id))
    .where(asked)
    .limit(1)
    .for('key share', { of: schema.users });
  if (asks) await tx.delete(schema.childRequests).where(asked);
  return member !== undefined;
}

const stillRunning = (until: Date | null | undefined): Date | null =>
  until && until.getTime() > Date.now() ? until : null;

/**
 * For everyone who comes in, right after they did. Nobody stays in a server that
 * is deleted at the same moment, nor if their account is, and what
 * `endMembership` kept of them is theirs again.
 */
export async function settleIn(tx: Tx, guildId: bigint, userId: bigint): Promise<void> {
  const [guild] = await tx
    .select({ id: schema.guilds.id })
    .from(schema.guilds)
    .where(and(eq(schema.guilds.id, guildId), isNull(schema.guilds.deletedAt)))
    .for('share');
  if (!guild) throw errors.notFound('Guild');
  await mustStillBeThere(tx, userId);

  const [kept] = await tx
    .delete(schema.keptRestrictions)
    .where(and(eq(schema.keptRestrictions.guildId, guildId), eq(schema.keptRestrictions.userId, userId)))
    .returning();
  if (!kept) return;
  const until = stillRunning(kept.timedOutUntil);
  if (until) {
    await tx
      .update(schema.guildMembers)
      .set({ communicationDisabledUntil: until })
      .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)));
  }
  const denied = Object.entries(kept.denied);
  if (denied.length === 0) return;
  const still = await tx
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(and(eq(schema.channels.guildId, guildId), inArray(schema.channels.id, denied.map(([id]) => BigInt(id)))))
    .for('key share');
  const there = new Set(still.map((c) => c.id.toString()));
  const overrides = denied
    .filter(([id]) => there.has(id))
    .map(([id, deny]) => ({ channelId: BigInt(id), targetType: 'member' as const, targetId: userId, deny: BigInt(deny) }));
  if (overrides.length > 0) await tx.insert(schema.permissionOverrides).values(overrides).onConflictDoNothing();
}

/**
 * For whoever lets this person into the server or bans them from it: one
 * after the other, until the end of the transaction. At the same moment each
 * would miss what the other does, and someone banned would be a member.
 */
export async function holdMembership(tx: Tx, guildId: bigint, userId: bigint): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`member:${guildId}:${userId}`}, 0))`,
  );
}

/** The bots of theirs that are in a server: what those hear in it goes to them.
 *  Each account before its membership, as when a bot is deleted. */
export async function botsIn(tx: Tx, guildId: bigint, ownerId: bigint): Promise<bigint[]> {
  const bots = await tx
    .select({ id: schema.users.id })
    .from(schema.guildMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.guildMembers.userId))
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.users.botOwnerId, ownerId)))
    .orderBy(asc(schema.users.id))
    .for('key share', { of: schema.users });
  return bots.map((bot) => bot.id);
}

export async function getMember(guildId: bigint, userId: bigint) {
  const row = await db
    .select()
    .from(schema.guildMembers)
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
    .limit(1);
  return row[0] ?? null;
}

/**
 * Page through members of a guild. Returns the member, the user (joined),
 * and the role IDs each one has.
 */
export async function listMembers(
  guildId: bigint,
  opts: { limit?: number; after?: bigint } = {},
) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 1000);

  const baseWhere = opts.after
    ? and(
        eq(schema.guildMembers.guildId, guildId),
        gt(schema.guildMembers.userId, opts.after),
        // Hide instance-banned users from the visible roster. The
        // admin ban path leaves guild_members rows in place (for
        // audit retention) but the banned user shouldn't appear in
        // every guild's sidebar with their pre-ban state. Same
        // rationale as the discovery member-count filter — match
        // those semantics here.
        isNull(schema.users.bannedAt),
        isNull(schema.users.deletedAt),
      )
    : and(
        eq(schema.guildMembers.guildId, guildId),
        isNull(schema.users.bannedAt),
        isNull(schema.users.deletedAt),
      );

  const rows = await db
    .select({
      member: schema.guildMembers,
      // Project only the columns toPublicUser reads — the full users row carries
      // ~20 unused wide/jsonb/secret columns (voicePrefs, guildFolders,
      // guildOrder, passwordHash, totpSecret, email, ...) fetched and discarded
      // ×up-to-1000 members per page.
      user: {
        id: schema.users.id,
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatarUrl: schema.users.avatarUrl,
        bannerUrl: schema.users.bannerUrl,
        bio: schema.users.bio,
        avatarDecoration: schema.users.avatarDecoration,
        status: schema.users.status,
        customStatus: schema.users.customStatus,
        customStatusEmoji: schema.users.customStatusEmoji,
        customStatusExpiresAt: schema.users.customStatusExpiresAt,
        publicKey: schema.users.publicKey,
        createdAt: schema.users.createdAt,
        isBot: schema.users.isBot,
        tagLabel: schema.users.tagLabel,
        tagColor: schema.users.tagColor,
        isAdmin: schema.users.isAdmin,
        isModerator: schema.users.isModerator,
        staffColor: schema.users.staffColor,
        staffGlow: schema.users.staffGlow,
      },
    })
    .from(schema.guildMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.guildMembers.userId))
    .where(baseWhere)
    .orderBy(asc(schema.guildMembers.userId))
    .limit(limit);

  if (rows.length === 0) return [];

  // Bulk-load role assignments for all returned members in one query, then
  // group in JS. inArray() handles bigint arrays correctly; raw sql template
  // ANY(...) doesn't auto-cast JS arrays to Postgres arrays.
  const userIds = rows.map((r) => r.member.userId);
  const memberRoleRows = await db
    .select()
    .from(schema.memberRoles)
    .where(
      and(
        eq(schema.memberRoles.guildId, guildId),
        inArray(schema.memberRoles.userId, userIds),
      ),
    )
    .orderBy(asc(schema.memberRoles.roleId));

  const rolesByUser = new Map<bigint, bigint[]>();
  for (const mr of memberRoleRows) {
    const list = rolesByUser.get(mr.userId);
    if (list) list.push(mr.roleId);
    else rolesByUser.set(mr.userId, [mr.roleId]);
  }

  return rows.map((r) => ({
    member: r.member,
    // The narrowed projection carries exactly the columns toGuildMember →
    // toPublicUser reads; cast back to the full row type the DTO mapper expects.
    user: r.user as typeof schema.users.$inferSelect,
    roleIds: rolesByUser.get(r.member.userId) ?? [],
  }));
}

/** Get one member with their full user row and role IDs. */
export async function getMemberDetailed(guildId: bigint, userId: bigint) {
  const row = await db
    .select({
      member: schema.guildMembers,
      user: schema.users,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.guildMembers.userId))
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
    .limit(1);
  if (!row[0]) return null;

  const roleRows = await db
    .select({ roleId: schema.memberRoles.roleId })
    .from(schema.memberRoles)
    .where(and(eq(schema.memberRoles.guildId, guildId), eq(schema.memberRoles.userId, userId)))
    .orderBy(asc(schema.memberRoles.roleId));

  return {
    member: row[0].member,
    user: row[0].user,
    roleIds: roleRows.map((r) => r.roleId),
  };
}

/**
 * Just the role IDs for a member — cheaper than getMemberDetailed
 * when the caller only needs the role list (e.g. automod's
 * exempt-role check). One indexed query on (guildId, userId).
 */
export async function getMemberRoleIds(guildId: bigint, userId: bigint): Promise<bigint[]> {
  const rows = await db
    .select({ roleId: schema.memberRoles.roleId })
    .from(schema.memberRoles)
    .where(and(eq(schema.memberRoles.guildId, guildId), eq(schema.memberRoles.userId, userId)))
    .orderBy(asc(schema.memberRoles.roleId));
  return rows.map((r) => r.roleId);
}

/**
 * Set or clear a member's timeout. While `communicationDisabledUntil`
 * is set to a future timestamp, the message-send + reaction + voice-
 * connect routes reject the user with a TIMED_OUT error and tell the
 * client when they'll be free again — Discord's "timeout" semantics.
 *
 * `until: null` clears the timeout immediately. A past timestamp is
 * accepted (it ends up cleared by the enforcement comparison) but the
 * route layer normalizes to null for clarity in the audit log.
 *
 * Permission + hierarchy checks live in the route layer (caller needs
 * MODERATE_MEMBERS, and must outrank the target). This service trusts
 * those have already passed and just performs the write.
 */
export interface SetMemberTimeoutInput {
  guildId: bigint;
  userId: bigint;
  actorId: bigint;
  until: Date | null;
}

export async function setMemberTimeout(input: SetMemberTimeoutInput) {
  // Capture prior so the audit entry can show the actual delta — useful
  // when an admin shortens / extends an existing timeout vs sets one
  // from scratch.
  const [prior] = await db
    .select({ communicationDisabledUntil: schema.guildMembers.communicationDisabledUntil })
    .from(schema.guildMembers)
    .where(
      and(
        eq(schema.guildMembers.guildId, input.guildId),
        eq(schema.guildMembers.userId, input.userId),
      ),
    )
    .limit(1);
  if (!prior) throw errors.notFound('Member');

  const [updated] = await db
    .update(schema.guildMembers)
    .set({ communicationDisabledUntil: input.until })
    .where(
      and(
        eq(schema.guildMembers.guildId, input.guildId),
        eq(schema.guildMembers.userId, input.userId),
      ),
    )
    .returning();
  if (!updated) throw errors.notFound('Member');

  await writeAudit({
    guildId: input.guildId,
    actorId: input.actorId,
    action: input.until === null ? 'member.timeout_clear' : 'member.timeout_set',
    targetType: 'member',
    targetId: input.userId,
    changes: {
      from: prior.communicationDisabledUntil
        ? prior.communicationDisabledUntil.toISOString()
        : null,
      to: input.until ? input.until.toISOString() : null,
    },
  });

  return updated;
}

/**
 * Returns the active timeout end-timestamp for a member, or null if
 * they're not currently timed out (column null, or set to a past
 * date). Centralizes the "is the timeout still active right now"
 * comparison so the message-send / reaction / voice-join enforcement
 * sites don't each implement the same check.
 *
 * Cheap PK lookup — guild_members has a composite PK on (guildId,
 * userId) so this is a single index probe.
 */
export async function getActiveTimeout(
  guildId: bigint,
  userId: bigint,
): Promise<Date | null> {
  const [row] = await db
    .select({ communicationDisabledUntil: schema.guildMembers.communicationDisabledUntil })
    .from(schema.guildMembers)
    .where(
      and(
        eq(schema.guildMembers.guildId, guildId),
        eq(schema.guildMembers.userId, userId),
      ),
    )
    .limit(1);
  if (!row?.communicationDisabledUntil) return null;
  return row.communicationDisabledUntil.getTime() > Date.now()
    ? row.communicationDisabledUntil
    : null;
}

/**
 * Add a role to a member. Idempotent: granting an already-granted role is a
 * no-op (the row is just left alone). The role-hierarchy guard runs in the
 * route layer before this is called. `false`: nothing changed.
 */
export async function addMemberRole(input: {
  guildId: bigint;
  userId: bigint;
  roleId: bigint;
  actorId: bigint;
  /** When true, the audit action is recorded as `member.role_add_self`
   *  so log reviewers can distinguish self-grants from moderator
   *  grants without inferring it from actor==target. */
  selfAssign?: boolean;
  /** For those who ask for it themselves: throws if nobody may. The role can't
   *  change until they have it. */
  mayHave?: (tx: Tx, role: schema.Role) => Promise<void>;
}): Promise<boolean> {
  if (input.roleId === input.guildId) {
    // @everyone is implicit. Pretend success rather than 400, since clients
    // that always include all role IDs in a "set" call shouldn't break here.
    return false;
  }

  return db.transaction(async (tx) => {
    // Validate target role belongs to this guild.
    const [role] = await tx
      .select()
      .from(schema.roles)
      .where(and(eq(schema.roles.id, input.roleId), eq(schema.roles.guildId, input.guildId)))
      .for('share');
    if (!role) throw errors.notFound('Role');
    await input.mayHave?.(tx, role);

    // Validate member exists — with a ROW LOCK so this serializes against a
    // concurrent kick/leave/ban DELETE on the same guild_members row. Without
    // FOR UPDATE, a kick committing between this check and the insert leaves an
    // orphaned member_roles row that silently restores the role on rejoin. With
    // it: if the kick commits first, this locked read returns no row → notFound
    // (no orphan); if we lock first, the kick's DELETE waits, then its
    // member_roles cleanup removes the row we just inserted.
    const m = await tx
      .select({ userId: schema.guildMembers.userId })
      .from(schema.guildMembers)
      .where(
        and(
          eq(schema.guildMembers.guildId, input.guildId),
          eq(schema.guildMembers.userId, input.userId),
        ),
      )
      .limit(1)
      .for('update');
    if (!m[0]) throw errors.notFound('Member');

    // Insert with ON CONFLICT DO NOTHING so re-grants are no-ops.
    const added = await tx
      .insert(schema.memberRoles)
      .values({ guildId: input.guildId, userId: input.userId, roleId: input.roleId })
      .onConflictDoNothing()
      .returning({ roleId: schema.memberRoles.roleId });
    if (added.length === 0) return false;

    await writeAudit({
      tx,
      guildId: input.guildId,
      actorId: input.actorId,
      action: input.selfAssign ? 'member.role_add_self' : 'member.role_add',
      targetType: 'member',
      targetId: input.userId,
      changes: { roleId: input.roleId.toString() },
    });
    return true;
  });
}

export async function removeMemberRole(input: {
  guildId: bigint;
  userId: bigint;
  roleId: bigint;
  actorId: bigint;
  /** Mirror of addMemberRole. Records `member.role_remove_self`. */
  selfAssign?: boolean;
}): Promise<boolean> {
  if (input.roleId === input.guildId) {
    // Can't remove @everyone — every member implicitly has it.
    throw errors.badRequest('Cannot remove the @everyone role');
  }

  const result = await db
    .delete(schema.memberRoles)
    .where(
      and(
        eq(schema.memberRoles.guildId, input.guildId),
        eq(schema.memberRoles.userId, input.userId),
        eq(schema.memberRoles.roleId, input.roleId),
      ),
    )
    .returning({ roleId: schema.memberRoles.roleId });

  // Idempotent: removing a role they don't have is fine, but only emit an
  // audit entry if we actually removed something.
  if (result.length > 0) {
    await writeAudit({
      guildId: input.guildId,
      actorId: input.actorId,
      action: input.selfAssign ? 'member.role_remove_self' : 'member.role_remove',
      targetType: 'member',
      targetId: input.userId,
      changes: { roleId: input.roleId.toString() },
    });
  }
  return result.length > 0;
}

const byId = (a: bigint, b: bigint) => (a < b ? -1 : 1);

/**
 * Apply a member's role diff in one transaction: one insert for the roles
 * added, one delete for the roles removed, and one audit row per role that
 * actually changed, as addMemberRole / removeMemberRole write them. The
 * member-roles PATCH sends a client-sized list; a transaction and an audit
 * write per role let one request queue thousands of queries. @everyone is
 * implicit and skipped either way. Permission and hierarchy checks are the
 * caller's.
 */
export async function setMemberRoles(input: {
  guildId: bigint;
  userId: bigint;
  actorId: bigint;
  add: bigint[];
  remove: bigint[];
}): Promise<{ added: bigint[]; removed: bigint[] }> {
  const add = [...new Set(input.add)].filter((id) => id !== input.guildId);
  const remove = [...new Set(input.remove)].filter((id) => id !== input.guildId);
  if (add.length === 0 && remove.length === 0) return { added: [], removed: [] };

  return db.transaction(async (tx) => {
    // Row lock on the membership, as in addMemberRole: a kick/leave/ban
    // committing meanwhile can't leave orphaned member_roles rows behind.
    const m = await tx
      .select({ userId: schema.guildMembers.userId })
      .from(schema.guildMembers)
      .where(
        and(
          eq(schema.guildMembers.guildId, input.guildId),
          eq(schema.guildMembers.userId, input.userId),
        ),
      )
      .limit(1)
      .for('update');
    if (!m[0]) throw errors.notFound('Member');

    let added: bigint[] = [];
    if (add.length > 0) {
      // Every added role must be one of this guild's. KEY SHARE holds off a
      // concurrent delete of one of them until this commits.
      const found = await tx
        .select({ id: schema.roles.id })
        .from(schema.roles)
        .where(and(eq(schema.roles.guildId, input.guildId), inArray(schema.roles.id, add)))
        .for('key share');
      if (found.length !== add.length) throw errors.notFound('Role');
      const rows = await tx
        .insert(schema.memberRoles)
        .values(add.map((roleId) => ({ guildId: input.guildId, userId: input.userId, roleId })))
        .onConflictDoNothing()
        .returning({ roleId: schema.memberRoles.roleId });
      added = rows.map((r) => r.roleId).sort(byId);
    }

    let removed: bigint[] = [];
    if (remove.length > 0) {
      const rows = await tx
        .delete(schema.memberRoles)
        .where(
          and(
            eq(schema.memberRoles.guildId, input.guildId),
            eq(schema.memberRoles.userId, input.userId),
            inArray(schema.memberRoles.roleId, remove),
          ),
        )
        .returning({ roleId: schema.memberRoles.roleId });
      removed = rows.map((r) => r.roleId).sort(byId);
    }

    const changes = [
      ...added.map((roleId) => ({ action: 'member.role_add', roleId })),
      ...removed.map((roleId) => ({ action: 'member.role_remove', roleId })),
    ];
    if (changes.length > 0) {
      // One insert for all of them; same rows writeAudit would write.
      await tx.insert(schema.auditLogEntries).values(
        changes.map((c) => ({
          id: nextSnowflake(),
          guildId: input.guildId,
          actorId: input.actorId,
          action: c.action,
          targetType: 'member' as const,
          targetId: input.userId,
          changes: { roleId: c.roleId.toString() },
          reason: null,
        })),
      );
    }
    return { added, removed };
  });
}

/** Remove a member from the guild, clearing their role assignments. */
export async function kickMember(input: {
  guildId: bigint;
  userId: bigint;
  actorId: bigint;
  reason?: string | null;
}): Promise<void> {
  await db.transaction(async (tx) => {
    if (!(await endMembership(tx, input.guildId, input.userId))) throw errors.notFound('Member');

    await writeAudit({
      tx,
      guildId: input.guildId,
      actorId: input.actorId,
      action: 'member.kick',
      targetType: 'member',
      targetId: input.userId,
      reason: input.reason ?? null,
    });
  });
}

// ── Onboarding ──────────────────────────────────────────────────────────────

/**
 * Mark a member as having acknowledged the guild's rules, flipping
 * them from 'pending' to 'active'. Idempotent: already-active members
 * are a no-op (returns false). Only the 'pending' → 'active'
 * transition writes an audit entry; re-acks don't spam the log.
 *
 * Two paths:
 *   1. First-time ack: member is 'pending', flip to 'active', stamp
 *      rules_acknowledged_at, write audit.
 *   2. Re-ack (admin updated rules): member is already 'active' but
 *      their previous ack went stale (or there never was one). Just stamp
 *      the new timestamp; no audit (re-acks aren't moderation-relevant).
 *
 * Returns true if we changed any state; false if there was nothing
 * to ack (e.g. member already current, or member not in the guild).
 */
export async function acknowledgeRules(
  guildId: bigint,
  userId: bigint,
): Promise<boolean> {
  const now = new Date();
  // Path 1: pending → active + stamp. Conditional on the literal
  // pending state so we only fire the audit + state transition for
  // first-time acks.
  const flippedToActive = await db
    .update(schema.guildMembers)
    .set({ membershipState: 'active', rulesAcknowledgedAt: now })
    .where(
      and(
        eq(schema.guildMembers.guildId, guildId),
        eq(schema.guildMembers.userId, userId),
        eq(schema.guildMembers.membershipState, 'pending'),
      ),
    )
    .returning({ userId: schema.guildMembers.userId });
  if (flippedToActive.length > 0) {
    await writeAudit({
      guildId,
      actorId: userId,
      action: 'member.onboarding_acknowledged',
      targetType: 'member',
      targetId: userId,
    });
    return true;
  }
  // Path 2: already active, but possibly stale: that clears the re-prompt.
  // If they weren't stale nothing changes, and the caller tells nobody: each
  // agreement goes out to the whole server. We don't audit re-acks; the audit
  // log shouldn't be noisy with self-acknowledgments.
  const restamp = await db
    .update(schema.guildMembers)
    .set({ rulesAcknowledgedAt: now })
    .where(
      and(
        eq(schema.guildMembers.guildId, guildId),
        eq(schema.guildMembers.userId, userId),
        eq(schema.guildMembers.membershipState, 'active'),
        sql`(${schema.guildMembers.rulesAcknowledgedAt} IS NULL OR ${schema.guildMembers.rulesAcknowledgedAt} <=
          (SELECT rules_updated_at FROM guilds WHERE id = ${guildId}))`,
      ),
    )
    .returning({ userId: schema.guildMembers.userId });
  return restamp.length > 0;
}

/**
 * Effective onboarding state for the gate checks. Returns the literal
 * state UNLESS the member's previous acknowledgment is stale relative
 * to the guild's current rulesUpdatedAt — in which case 'pending' is
 * returned even though the column says 'active'.
 *
 * Staleness logic:
 *   - If guild has no rules configured (rules_content is NULL or ''),
 *     never stale.
 *   - If member's rules_acknowledged_at IS NULL or
 *     < guild.rules_updated_at, stale → 'pending'.
 *   - Otherwise 'active'.
 *
 * Single JOIN keeps the lookup cheap — both rows are on indexed PKs.
 */
export async function getMemberState(
  guildId: bigint,
  userId: bigint,
): Promise<'pending' | 'active' | null> {
  const [row] = await db
    .select({
      membershipState: schema.guildMembers.membershipState,
      rulesAcknowledgedAt: schema.guildMembers.rulesAcknowledgedAt,
      rulesContent: schema.guilds.rulesContent,
      rulesUpdatedAt: schema.guilds.rulesUpdatedAt,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(
      and(
        eq(schema.guildMembers.guildId, guildId),
        eq(schema.guildMembers.userId, userId),
      ),
    )
    .limit(1);
  if (!row) return null;
  if (row.membershipState === 'pending') return 'pending';
  // Derived stale-ack check: only applies when the guild actually has
  // rules. Without rules, "stale ack" is meaningless.
  const hasRules = row.rulesContent && row.rulesContent.trim().length > 0;
  if (!hasRules) return 'active';
  // The guild always has a rulesUpdatedAt when rulesContent is set
  // (updateGuild stamps both together), but be defensive.
  if (!row.rulesUpdatedAt) return 'active';
  const ack = row.rulesAcknowledgedAt;
  if (!ack || ack.getTime() < row.rulesUpdatedAt.getTime()) return 'pending';
  return 'active';
}

/**
 * One guild_members row read (+ guilds join) that resolves BOTH the
 * onboarding/pending gate AND the active-timeout gate — so the hot message-send
 * path pays a single round-trip instead of two point reads of the same row
 * (getMemberState + getActiveTimeout). Logic mirrors both exactly.
 */
export async function getParticipationRow(
  guildId: bigint,
  userId: bigint,
): Promise<{ state: 'pending' | 'active' | null; timeoutUntil: Date | null }> {
  const [row] = await db
    .select({
      membershipState: schema.guildMembers.membershipState,
      rulesAcknowledgedAt: schema.guildMembers.rulesAcknowledgedAt,
      communicationDisabledUntil: schema.guildMembers.communicationDisabledUntil,
      rulesContent: schema.guilds.rulesContent,
      rulesUpdatedAt: schema.guilds.rulesUpdatedAt,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(
      and(
        eq(schema.guildMembers.guildId, guildId),
        eq(schema.guildMembers.userId, userId),
      ),
    )
    .limit(1);
  if (!row) return { state: null, timeoutUntil: null };
  // state — identical derivation to getMemberState.
  let state: 'pending' | 'active' = 'active';
  if (row.membershipState === 'pending') {
    state = 'pending';
  } else {
    const hasRules = row.rulesContent && row.rulesContent.trim().length > 0;
    if (hasRules && row.rulesUpdatedAt) {
      const ack = row.rulesAcknowledgedAt;
      if (!ack || ack.getTime() < row.rulesUpdatedAt.getTime()) state = 'pending';
    }
  }
  // timeout — identical derivation to getActiveTimeout.
  const until = row.communicationDisabledUntil;
  const timeoutUntil = until && until.getTime() > Date.now() ? until : null;
  return { state, timeoutUntil };
}
