/*
 * Reaction-roles service.
 *
 * The gateway's reaction-add / reaction-remove handlers call into
 * here on every reaction event. We do a single PK-indexed lookup
 * to check whether the (message, emoji) combo is mapped to a role
 * and, if so, grant/revoke that role for the reacting member.
 *
 * Failure mode: if the role assignment fails (role deleted between
 * the lookup and the assign, member already has the role, etc.) we
 * swallow the error rather than failing the reaction event. The
 * reaction itself succeeds; only the role-assignment side effect
 * doesn't take. This keeps the reaction-add UX consistent — users
 * shouldn't see "reaction failed" toasts for what's really a
 * server-config issue.
 */

import { and, asc, eq, not } from 'drizzle-orm';
import { db, schema } from '../db';
import { errors } from '../errors';
import { writeAudit } from './audit';
import { addMemberRole, removeMemberRole } from './members';
import { givesPower, roleHasPower } from './permissions';
import { holdRole, roleIsUsed } from './roles';

export interface ReactionRoleListItem {
  messageId: string;
  emoji: string;
  channelId: string;
  roleId: string;
}

/**
 * The role that anyone who reacts to the message with this emoji gets, and
 * loses with the reaction. None, if the role has power over others: whoever
 * can see the message could take it. createMapping refuses such a role, but
 * there are mappings from before it did.
 */
export async function lookupReactionRole(
  messageId: bigint,
  emoji: string,
  exec: Pick<typeof db, 'select'> = db,
): Promise<bigint | null> {
  const rows = await exec
    .select({ roleId: schema.reactionRoles.roleId })
    .from(schema.reactionRoles)
    .innerJoin(schema.roles, eq(schema.roles.id, schema.reactionRoles.roleId))
    .where(
      and(
        eq(schema.reactionRoles.messageId, messageId),
        eq(schema.reactionRoles.emoji, emoji),
        not(roleHasPower),
      ),
    )
    .limit(1);
  return rows[0]?.roleId ?? null;
}

/** Someone reacted, or took a reaction back: whether that changed their roles. */
export async function reactionChanged(input: {
  guildId: bigint;
  messageId: bigint;
  emoji: string;
  userId: bigint;
  added: boolean;
}): Promise<boolean> {
  const { guildId, messageId, emoji, userId } = input;
  const roleId = await lookupReactionRole(messageId, emoji);
  if (roleId === null) return false;
  const change = { guildId, userId, roleId, actorId: userId };
  if (!input.added) return removeMemberRole(change);
  return addMemberRole({
    ...change,
    mayHave: async (tx, role) => {
      if ((await lookupReactionRole(messageId, emoji, tx)) !== role.id) throw errors.notFound('Role');
    },
  });
}

/** List all reaction-role mappings in a guild for the management UI. */
export async function listForGuild(guildId: bigint): Promise<ReactionRoleListItem[]> {
  const rows = await db
    .select()
    .from(schema.reactionRoles)
    .where(eq(schema.reactionRoles.guildId, guildId))
    .orderBy(asc(schema.reactionRoles.createdAt), asc(schema.reactionRoles.messageId), asc(schema.reactionRoles.emoji));
  return rows.map((r) => ({
    messageId: r.messageId.toString(),
    emoji: r.emoji,
    channelId: r.channelId.toString(),
    roleId: r.roleId.toString(),
  }));
}

export async function createMapping(input: {
  messageId: bigint;
  emoji: string;
  guildId: bigint;
  channelId: bigint;
  roleId: bigint;
  createdBy: bigint;
}) {
  await db.transaction(async (tx) => {
    const role = await holdRole(tx, input.guildId, input.roleId);
    if (givesPower(role.permissions) || (await roleIsUsed(tx, role.id)).powerInAChannel) {
      throw errors.badRequest(
        'Roles given for a reaction may only carry participation permissions (no management or moderation powers)',
      );
    }
    // INSERT ... ON CONFLICT DO UPDATE — letting an admin "redirect"
    // an existing emoji on the same message to a different role
    // without having to delete first.
    await tx
      .insert(schema.reactionRoles)
      .values({
        messageId: input.messageId,
        emoji: input.emoji,
        guildId: input.guildId,
        channelId: input.channelId,
        roleId: input.roleId,
        createdBy: input.createdBy,
      })
      .onConflictDoUpdate({
        target: [schema.reactionRoles.messageId, schema.reactionRoles.emoji],
        set: { roleId: input.roleId, createdBy: input.createdBy },
      });
    await auditMapping(tx, 'role.reaction_add', input.createdBy, input);
  });
}

/** Only in this guild: whoever may do that here may not do it elsewhere. */
export async function deleteMapping({ guildId, messageId, emoji, actorId }: { guildId: bigint; messageId: bigint; emoji: string; actorId: bigint }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [gone] = await tx
      .delete(schema.reactionRoles)
      .where(
        and(
          eq(schema.reactionRoles.guildId, guildId),
          eq(schema.reactionRoles.messageId, messageId),
          eq(schema.reactionRoles.emoji, emoji),
        ),
      )
      .returning();
    if (gone) await auditMapping(tx, 'role.reaction_remove', actorId, gone);
    return gone !== undefined;
  });
}

type Mapping = Pick<schema.ReactionRole, 'guildId' | 'channelId' | 'messageId' | 'emoji' | 'roleId'>;

function auditMapping(tx: Parameters<typeof holdRole>[0], action: string, actorId: bigint, m: Mapping): Promise<void> {
  const { guildId, channelId, messageId, emoji, roleId } = m;
  return writeAudit({ tx, guildId, actorId, action, targetType: 'role', targetId: roleId, changes: { channelId, messageId, emoji } });
}
