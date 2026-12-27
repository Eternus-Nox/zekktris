/**
 * Channels router
 * ---------------
 * Mounted at /api/v1/channels. Channel-scoped operations live here:
 * read/update/delete a channel, manage its permission overrides, and
 * create invites that point at it.
 *
 * Channel *creation* is at /api/v1/guilds/:guildId/channels (since you
 * can't have a guild channel without first naming the guild). It's
 * registered separately at the bottom and re-exported.
 */

import { Hono } from 'hono';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { ALL_PERMISSIONS } from '@zekktris/shared/permissions';
import { db, schema } from '../db';
import { errors } from '../errors';
import { requireAuth, requireUserId } from '../auth/middleware';
import { validate } from '../lib/validate';
import { RateLimiter } from '../lib/rateLimit';
import {
  snowflakeSchema,
  channelNameSchema,
  channelTopicSchema,
  slowmodeSchema,
  permissionsSchema,
  inviteTtlSchema,
  INVITE_DEFAULT_TTL,
} from '../lib/validation';
import { toChannel, toPermissionOverride, toInvite, leftVoiceStateDTO } from '../lib/dto';
import * as channels from '../services/channels';
import * as invites from '../services/invites';
import * as dms from '../services/dms';
import * as voice from '../services/voice';
import { getMember } from '../services/members';
import { getRole } from '../services/roles';
import { assertNotInstanceMuted } from '../services/instanceMutes';
import { enforceGuildParticipationGates } from '../services/messageGates';
import * as dispatch from '../gateway/dispatch';
import {
  Permissions,
  ensureMember,
  assertGuildPermission,
  assertChannelPermission,
  assertCanManageRole,
  assertCanManageMember,
  limitPermissionChanges,
  computeMemberChannelPermissions,
  computeMemberGuildChannelAccess,
  hasPermission,
  type GuildChannelAccess,
} from '../services/permissions';

export const channelsRouter = new Hono();
channelsRouter.use('*', requireAuth);

// ═══════════════════════════════════════════════════════════════════════════
// GET /:channelId  — single channel
// ═══════════════════════════════════════════════════════════════════════════

channelsRouter.get(
  '/:channelId',
  validate('param', z.object({ channelId: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const channelId = BigInt(c.req.valid('param').channelId);
    const channel = await channels.getChannel(channelId);
    if (!channel) throw errors.notFound('Channel');

    if (channel.guildId) {
      await assertChannelPermission(channelId, userId, [Permissions.VIEW_CHANNEL], channel);
    } else {
      // DM channel — handled in stage 5; for now fall through to permission denial.
      throw errors.notFound('Channel');
    }

    return c.json({ channel: toChannel(channel) });
  },
);

/** The apps say it every three or four seconds at most. */
const typingRl = new RateLimiter(10, 10_000, 'typing');

channelsRouter.post(
  '/:channelId/typing',
  validate('param', z.object({ channelId: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    await assertNotInstanceMuted(userId);
    const channelId = BigInt(c.req.valid('param').channelId);
    // The invisible-status lookup depends only on userId, so start it in
    // parallel with the channel fetch instead of paying a fourth serial
    // round-trip after the permission gate. Harmless if getChannel is null or
    // the permission check throws — the throw still fires first and we simply
    // discard the extra PK read.
    const [channel, meRows] = await Promise.all([
      channels.getChannel(channelId),
      db
        .select({ status: schema.users.status })
        .from(schema.users)
        .where(eq(schema.users.id, userId))
        .limit(1),
    ]);
    if (!channel) throw errors.notFound('Channel');

    // Permission gate: must be allowed to actually post here. Otherwise
    // someone could spam typing events into channels they can't see.
    if (channel.guildId) {
      await assertChannelPermission(channelId, userId, [Permissions.SEND_MESSAGES], channel);
      await enforceGuildParticipationGates(channel.guildId, userId);
    } else if (channel.type === 'dm' || channel.type === 'group_dm') {
      await dms.ensureRecipient(channelId, userId);
      // A blocked user must not leak "is typing" to someone who blocked them
      // (the send path already returns notFound across a block; mirror it here).
      if (channel.type === 'dm') {
        const other = await dms.getOtherRecipient(channelId, userId);
        if (other !== null) {
          const { isBlockedEitherWay } = await import('../services/relationships');
          if (await isBlockedEitherWay(userId, other)) return c.json({ ok: true });
        }
      }
    } else {
      throw errors.notFound('Channel');
    }

    // Suppress for invisible users. Setting status='invisible' masks
    // presence broadcasts ("appears offline" to others), but without
    // also masking typing the user's activity still leaks — other
    // members see "User X is typing" which clearly signals "X is
    // online right now," contradicting the presence broadcast. Only
    // suppresses the outbound dispatch; the user keeps typing normally.
    // Matches Discord's semantic.
    const me = meRows[0];
    if (me?.status === 'invisible') {
      return c.json({ ok: true });
    }

    const rl = await typingRl.consume(`${userId}:${channelId}`);
    if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    dispatch.typingStart({
      channelId,
      guildId: channel.guildId,
      userId,
    });
    return c.json({ ok: true });
  },
);

// ═══════════════════════════════════════════════════════════════════════════
// PATCH /:channelId
// ═══════════════════════════════════════════════════════════════════════════

const patchChannelSchema = z
  .object({
    name: channelNameSchema.optional(),
    topic: channelTopicSchema.optional(),
    position: z.number().int().min(0).max(10_000).optional(),
    parentId: snowflakeSchema.nullable().optional(),
    nsfw: z.boolean().optional(),
    rateLimitPerUser: slowmodeSchema.optional(),
    /** Voice-channel only: disable voice in the channel (no one can talk).
        The route rejects this on non-voice channels. */
    voiceDisabled: z.boolean().optional(),
    /** Link-channel URL update. Same validation as create —
        http(s), ≤2048 chars, parseable. The route below rejects
        attempts to set this on non-link channels and attempts to
        clear it on link channels (would leave a click-target with
        no destination). */
    linkUrl: z
      .string()
      .trim()
      .max(2048)
      .url()
      .refine((u) => /^https?:\/\//i.test(u), {
        message: 'Link URL must use http or https',
      })
      .optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });

channelsRouter.patch(
  '/:channelId',
  validate('param', z.object({ channelId: snowflakeSchema })),
  validate('json', patchChannelSchema),
  async (c) => {
    const userId = requireUserId(c);
    await limitPermissionChanges(userId);
    const channelId = BigInt(c.req.valid('param').channelId);
    const existing = await channels.getChannel(channelId);
    if (!existing || !existing.guildId) throw errors.notFound('Channel');
    await assertChannelPermission(channelId, userId, [Permissions.MANAGE_CHANNELS], existing);

    const body = c.req.valid('json');
    // Type-specific validation. linkUrl only valid on guild_link
    // channels; rejecting it on others both keeps the row clean and
    // avoids users accidentally setting a URL on a regular text
    // channel and being confused when nothing renders it.
    if (body.linkUrl !== undefined && existing.type !== 'guild_link') {
      throw errors.badRequest('linkUrl is only valid for link channels');
    }
    // voiceDisabled only applies to voice channels.
    if (body.voiceDisabled !== undefined && existing.type !== 'guild_voice') {
      throw errors.badRequest('voiceDisabled is only valid for voice channels');
    }

    const parentId =
      body.parentId === undefined ? undefined : body.parentId === null ? null : BigInt(body.parentId);
    // The mobile edit screens send the current parent with every save, so
    // only an actual move is a re-parent. Nothing else writes the parent: a
    // save that merely names it would undo a move made since it was loaded.
    const moves = parentId !== undefined && parentId !== existing.parentId;
    if (moves) {
      const { guildId } = existing;
      const access = await computeMemberGuildChannelAccess(guildId, userId);
      await assertCanReparent(access, existing, parentId, () =>
        channels.canEditEveryoneOverride(guildId, userId),
      );
    }

    const updated = await channels.updateChannel({
      channelId,
      actorId: userId,
      name: body.name,
      topic: body.topic,
      position: body.position,
      ...(moves ? { parentId, fromParentId: existing.parentId } : {}),
      nsfw: body.nsfw,
      rateLimitPerUser: body.rateLimitPerUser,
      voiceDisabled: body.voiceDisabled,
      linkUrl: body.linkUrl,
    });
    const channelDTO = toChannel(updated);
    // Reparenting changes which category's overrides cascade onto this
    // channel, which can flip VIEW_CHANNEL for members — refresh the
    // gateway viewable-channel caches or events keep flowing to (or stay
    // hidden from) the wrong connections until they reconnect. Before the
    // update, whose name and topic are only for those who can still see it.
    if (body.parentId !== undefined) {
      await dispatch.applyGuildPermissionChange({ guildId: existing.guildId });
    } else if (body.voiceDisabled !== undefined) {
      voice.speakByRights(existing.guildId);
    }
    dispatch.channelUpdate({ channelDTO, channelId, guildId: existing.guildId });
    return c.json({ channel: channelDTO });
  },
);

// ═══════════════════════════════════════════════════════════════════════════
// DELETE /:channelId
// ═══════════════════════════════════════════════════════════════════════════

channelsRouter.delete(
  '/:channelId',
  validate('param', z.object({ channelId: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const channelId = BigInt(c.req.valid('param').channelId);
    const existing = await channels.getChannel(channelId);
    if (!existing || !existing.guildId) throw errors.notFound('Channel');
    // Channel-level MANAGE_CHANNELS. Without this, a moderator
    // denied VIEW_CHANNEL on a hidden channel can DELETE it —
    // catastrophic data loss on a channel they can't see. Same
    // family as #104. (The resolver gives a member who can't view a
    // channel no permissions in it, so this covers VIEW too.)
    await assertChannelPermission(channelId, userId, [Permissions.MANAGE_CHANNELS], existing);
    // Deleting a category deletes the channels in it as well, so it needs
    // the same right over each of them: otherwise managing the category
    // alone would let a moderator wipe out a private channel inside it
    // that they can't see.
    if (existing.type === 'guild_category') {
      const access = await computeMemberGuildChannelAccess(existing.guildId, userId);
      for (const childId of await channels.listChildChannelIds(channelId)) {
        if (!accessAllows(access, childId, Permissions.VIEW_CHANNEL | Permissions.MANAGE_CHANNELS)) {
          throw errors.forbidden('This category has channels in it that you cannot manage');
        }
      }
    }
    const { cascaded } = await channels.deleteChannel(channelId, userId);

    // Voice / stage eviction. Without this, anyone currently in the
    // channel's LiveKit session continues to publish + subscribe in a
    // channel that's been soft-deleted out of every client's sidebar. Symmetric
    // with #112 (permission-change eviction) but triggered by the
    // delete path, and it covers the channels that went with a
    // category. Cheap when no one is in the channel — the
    // voice_states delete matches zero rows.
    const evictedVoice = await voice.evictAllVoiceInChannels([channelId, ...cascaded.map((ch) => ch.id)]);

    // Snapshot the existing row for the dispatch payload — by the time the
    // event fires the row is soft-deleted, so we use the pre-delete state.
    dispatch.channelDelete({
      channelDTO: toChannel(existing),
      channelId,
      guildId: existing.guildId,
    });

    // Cascade CHANNEL_DELETE for each thread or channel soft-deleted by
    // the service's cascade. Without this, clients keep them
    // in their local channel list until the next permission refresh —
    // ghost rows under a now-empty parent. The clients find what to drop
    // by these three; we don't re-fetch the rest of each one.
    for (const child of cascaded) {
      dispatch.channelDelete({
        channelDTO: { id: child.id.toString(), guildId: existing.guildId.toString(), type: child.type },
        channelId: child.id,
        guildId: existing.guildId,
      });
    }

    // Broadcast the voice disconnects so remaining guild members'
    // UIs update (member sidebar's "in voice" badge, channel
    // sidebar's participant list). One event per evicted user;
    // each shows them as no longer in voice.
    for (const row of evictedVoice) {
      dispatch.voiceStateUpdate({
        guildId: existing.guildId,
        channelId: row.channelId,
        voiceState: leftVoiceStateDTO({
          userId: row.userId,
          guildId: existing.guildId,
          channelId: row.channelId,
        }),
      });
    }

    return c.json({ ok: true });
  },
);

// ═══════════════════════════════════════════════════════════════════════════
// Permission overrides
// ═══════════════════════════════════════════════════════════════════════════

channelsRouter.get(
  '/:channelId/permissions',
  validate('param', z.object({ channelId: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const channelId = BigInt(c.req.valid('param').channelId);
    const channel = await channels.getChannel(channelId);
    if (!channel || !channel.guildId) throw errors.notFound('Channel');
    // Channel-level (not guild-level) MANAGE_ROLES. The override
    // routes ALL use the same gate to prevent a moderator who is
    // denied VIEW_CHANNEL on a hidden channel from listing its
    // overrides — which would leak the channel's existence and
    // ACL structure even when they can't see the channel itself.
    // See PUT/DELETE below for the deeper bypass these guards
    // close (deleting the @everyone-deny that hid the channel).
    // This rests on the resolver's implicit deny: a member who can't
    // view the channel holds no permissions in it, MANAGE_ROLES included.
    await assertChannelPermission(channelId, userId, [Permissions.MANAGE_ROLES], channel);

    const list = await channels.listOverrides(channelId);
    return c.json({ overrides: list.map(toPermissionOverride) });
  },
);

const overrideSchema = z.object({
  type: z.enum(['role', 'member']),
  allow: permissionsSchema.optional(),
  deny: permissionsSchema.optional(),
});

channelsRouter.put(
  '/:channelId/permissions/:targetId',
  validate(
    'param',
    z.object({ channelId: snowflakeSchema, targetId: snowflakeSchema }),
  ),
  validate('json', overrideSchema),
  async (c) => {
    const userId = requireUserId(c);
    await limitPermissionChanges(userId);
    const { channelId: cid, targetId: tid } = c.req.valid('param');
    const channelId = BigInt(cid);
    const channel = await channels.getChannel(channelId);
    if (!channel || !channel.guildId) throw errors.notFound('Channel');
    // Channel-level MANAGE_ROLES (not guild-level). Without this,
    // a moderator with guild-wide MANAGE_ROLES who is denied
    // VIEW_CHANNEL on a hidden channel could still manipulate
    // its overrides — including granting themselves a member
    // override allowing VIEW_CHANNEL. The resolver gives a member
    // who can't view the channel no permissions in it, so they fail
    // here; the grant check below is the second line.
    await assertChannelPermission(channelId, userId, [Permissions.MANAGE_ROLES], channel);

    const body = c.req.valid('json');
    const targetId = BigInt(tid);

    // Three additional authz checks beyond the MANAGE_ROLES gate
    // above. Without these, MANAGE_ROLES is a backdoor to:
    //
    //   1. Hiding channels from higher-ranked roles. A role-type
    //      override targeting a role HIGHER than the actor's top
    //      role with deny:VIEW_CHANNEL would suppress that role
    //      from this channel. Admins (who hold the higher role)
    //      can't see the channel anymore.
    //   2. Self-grant escalation. A member-type override on the
    //      actor themselves granting SEND_MESSAGES (or any other
    //      channel-scoped permission they normally wouldn't have)
    //      bypasses the guild-level role-based access control.
    //   3. Grant-what-you-don't-have. The role-edit path at
    //      routes/guilds.ts checks "you cannot grant permissions
    //      you do not have yourself" but the channel-override path
    //      didn't; an actor with MANAGE_ROLES but not MENTION_EVERYONE
    //      could allow MENTION_EVERYONE in a channel by overriding it.
    //
    // The hierarchy / member-management checks match the patterns
    // used elsewhere (role-edit, direct member-role assignment).
    // The grant-what-you-don't-have check only applies to ALLOW
    // bits — DENY bits are monotonic-downward (taking away a
    // permission can't escalate the target), so unrestricted.
    if (body.type === 'role') {
      await assertCanManageRole(channel.guildId, userId, targetId);
    } else {
      await assertCanManageMember(channel.guildId, userId, targetId);
    }
    // Checked against what the caller holds IN THIS CHANNEL, not guild-wide:
    // a deny here on a role they hold but can't manage (their top role, or
    // one above it) must stop them handing that bit out, to themselves
    // above all. The @everyone overrides' denies are left out for a caller
    // who could edit the @everyone override themselves
    // (computeOverrideGrantPermissions says why): letting one role post in
    // a channel that is read-only for everyone is what channel overrides
    // are for. They still bind a caller whose MANAGE_ROLES comes only from
    // an override on this channel or its category, who can't lift them. And
    // a bit the caller has only through a role or member override here isn't
    // theirs to give at all: they need it across the server, or for
    // @everyone here.
    // Only the bits this request adds count: every client resends the
    // override's whole allow set on each save, and keeping a bit that is
    // already there grants nothing new.
    if (body.allow !== undefined && body.allow !== 0n) {
      const current = (await channels.listOverrides(channelId)).find(
        (o) => o.targetType === body.type && o.targetId === targetId,
      );
      const added = body.allow & ~(current?.allow ?? 0n);
      if (
        added !== 0n &&
        !hasPermission(await channels.computeOverrideGrantPermissions(channel, userId), added)
      ) {
        throw errors.forbidden('You cannot grant permissions you do not have yourself');
      }
    }

    const result = await channels.upsertOverride({
      channelId,
      actorId: userId,
      targetType: body.type,
      targetId,
      allow: body.allow ?? 0n,
      deny: body.deny ?? 0n,
    });
    // The override change can flip VIEW_CHANNEL on this channel for any
    // connected member of the guild — refresh their caches and dispatch
    // the appropriate CHANNEL_CREATE/CHANNEL_DELETE transitions. We
    // refresh on BOTH the upsert and the delete branches; the helper is
    // a no-op when nothing actually changed visibility for a given user.
    await dispatch.applyGuildPermissionChange({ guildId: channel.guildId });
    if (!result) return c.json({ ok: true, deleted: true });
    return c.json({
      override: toPermissionOverride({
        channelId,
        targetType: result.targetType,
        targetId: result.targetId,
        allow: result.allow,
        deny: result.deny,
      }),
    });
  },
);

channelsRouter.delete(
  '/:channelId/permissions/:targetId',
  validate(
    'param',
    z.object({ channelId: snowflakeSchema, targetId: snowflakeSchema }),
  ),
  validate('query', z.object({ type: z.enum(['role', 'member']) })),
  async (c) => {
    const userId = requireUserId(c);
    await limitPermissionChanges(userId);
    const { channelId: cid, targetId: tid } = c.req.valid('param');
    const { type } = c.req.valid('query');
    const channelId = BigInt(cid);
    const channel = await channels.getChannel(channelId);
    if (!channel || !channel.guildId) throw errors.notFound('Channel');
    // Channel-level MANAGE_ROLES — see GET/PUT for the rationale.
    // Without this, a moderator denied VIEW_CHANNEL could delete
    // the @everyone-deny override that's the only thing hiding
    // the channel, unhiding it for themselves AND everyone else
    // simultaneously. (The resolver's implicit deny is what makes a
    // VIEW-denied moderator fail this gate.)
    await assertChannelPermission(channelId, userId, [Permissions.MANAGE_ROLES], channel);

    const targetId = BigInt(tid);
    await assertCanRemoveOverride(channel.guildId, userId, type, targetId);

    await channels.deleteOverride({
      channelId,
      actorId: userId,
      targetType: type,
      targetId,
    });
    await dispatch.applyGuildPermissionChange({ guildId: channel.guildId });
    return c.json({ ok: true });
  },
);

// DELETE /:channelId/permissions — every override on the channel at once
// (web's "Sync to category"). Removing them one request at a time could cut
// the caller off halfway: once their role's VIEW allow is gone while the
// @everyone VIEW deny is still there, they can't see the channel, hold no
// permissions in it, and the rest of the run fails, leaving the channel
// hidden from them and from that role until an admin repairs it. Here every
// check runs on the channel as it is before anything is removed, and either
// every override goes or none does.
channelsRouter.delete(
  '/:channelId/permissions',
  validate('param', z.object({ channelId: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    await limitPermissionChanges(userId);
    const channelId = BigInt(c.req.valid('param').channelId);
    const channel = await channels.getChannel(channelId);
    if (!channel || !channel.guildId) throw errors.notFound('Channel');
    // The single DELETE's gates, for each override: MANAGE_ROLES in the
    // channel, then the hierarchy check on the override's target. The
    // first one that fails refuses the request with that DELETE's error.
    await assertChannelPermission(channelId, userId, [Permissions.MANAGE_ROLES], channel);
    const existing = await channels.listOverrides(channelId);
    for (const ov of existing) {
      await assertCanRemoveOverride(channel.guildId, userId, ov.targetType, ov.targetId);
    }

    const removed = await channels.deleteOverrides({
      channelId,
      guildId: channel.guildId,
      actorId: userId,
      targets: existing,
    });
    if (removed > 0) await dispatch.applyGuildPermissionChange({ guildId: channel.guildId });
    return c.json({ ok: true, removed });
  },
);

/**
 * The hierarchy guard on removing an override, shared by both DELETE routes
 * (PUT makes the same check). Removing an override for a role at or above
 * the actor's highest would change what that role can do here, possibly
 * opening the channel to it; removing a member override on someone who
 * outranks the actor is out of their lane in the same way.
 */
async function assertCanRemoveOverride(
  guildId: bigint,
  userId: bigint,
  targetType: 'role' | 'member',
  targetId: bigint,
): Promise<void> {
  // An override left behind by someone no longer in the server (account
  // purge, the inactivity sweep and bot deletion end the membership but
  // keep its overrides), or by a role that is gone, applies to nobody, and
  // the hierarchy check has nothing to compare: anyone who may edit this
  // channel's overrides may clear it. Without this only the owner could, and
  // Sync to category, which removes all or nothing, would refuse the whole
  // channel.
  if (targetType === 'role') {
    if (!(await getRole(guildId, targetId))) return;
    await assertCanManageRole(guildId, userId, targetId);
  } else {
    if (targetId !== userId && !(await getMember(guildId, targetId))) return;
    await assertCanManageMember(guildId, userId, targetId);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Per-channel invite creation
// ═══════════════════════════════════════════════════════════════════════════

const createInviteSchema = z.object({
  maxUses: z.number().int().min(1).max(1_000_000).nullable().optional(),
  ttlSeconds: inviteTtlSchema.nullable().optional(),
});

// Per-creator limit on invite minting. Without it a member with CREATE_INVITE
// could script thousands of invite codes (each a DB row + a live join vector),
// flooding storage and defeating any per-code max-uses/TTL controls. Keyed by
// user so it bounds a single actor across every channel they can invite to.
// Same shape/rationale as reportRl in routes/guilds.ts.
const inviteCreateRl = new RateLimiter(30, 10 * 60_000, 'invite-create');

channelsRouter.post(
  '/:channelId/invites',
  validate('param', z.object({ channelId: snowflakeSchema })),
  validate('json', createInviteSchema.optional()),
  async (c) => {
    const userId = requireUserId(c);
    const channelId = BigInt(c.req.valid('param').channelId);
    const channel = await channels.getChannel(channelId);
    if (!channel || !channel.guildId) throw errors.notFound('Channel');
    await assertChannelPermission(channelId, userId, [Permissions.CREATE_INVITE], channel);

    const rl = await inviteCreateRl.consume(userId.toString());
    if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));

    const body =
      (c.req.valid('json') as { maxUses?: number | null; ttlSeconds?: number | null } | undefined) ?? {};
    const ttl = body.ttlSeconds === undefined ? INVITE_DEFAULT_TTL : body.ttlSeconds;
    const invite = await invites.createInvite({
      guildId: channel.guildId,
      channelId,
      inviterId: userId,
      maxUses: body.maxUses ?? null,
      ttlSeconds: ttl,
    });
    return c.json({ invite: toInvite(invite) }, 201);
  },
);

// ═══════════════════════════════════════════════════════════════════════════
// Channel CREATION lives under /api/v1/guilds/:guildId/channels
// — exported as its own mini-router so server.ts can mount it inside the
// guildsRouter prefix without re-declaring the parent path here.
// ═══════════════════════════════════════════════════════════════════════════

export const guildChannelsRouter = new Hono();
guildChannelsRouter.use('*', requireAuth);

const createChannelSchema = z.object({
  type: z.enum(['guild_text', 'guild_category', 'guild_voice', 'guild_stage', 'guild_forum', 'guild_link']),
  name: channelNameSchema,
  topic: channelTopicSchema.optional(),
  parentId: snowflakeSchema.nullable().optional(),
  nsfw: z.boolean().optional(),
  rateLimitPerUser: slowmodeSchema.optional(),
  /** Required when type='guild_link'. http(s) URL, ≤2048 chars to
      match common URL-length norms. The service layer rejects URL
      values on non-link types. */
  linkUrl: z
    .string()
    .trim()
    .max(2048)
    .url()
    .refine((u) => /^https?:\/\//i.test(u), {
      message: 'Link URL must use http or https',
    })
    .optional(),
});

guildChannelsRouter.post(
  '/:guildId/channels',
  validate('param', z.object({ guildId: snowflakeSchema })),
  validate('json', createChannelSchema),
  async (c) => {
    const userId = requireUserId(c);
    await limitPermissionChanges(userId);
    const guildId = BigInt(c.req.valid('param').guildId);
    await assertGuildPermission(guildId, userId, Permissions.MANAGE_CHANNELS);

    const body = c.req.valid('json');
    const parentId = body.parentId == null ? null : BigInt(body.parentId);
    // As for moving one there. Or it could end up where its maker can't even see it.
    if (parentId !== null) assertManagesCategory(await computeMemberGuildChannelAccess(guildId, userId), parentId);
    const channel = await channels.createChannel({
      guildId,
      actorId: userId,
      type: body.type,
      name: body.name,
      topic: body.topic ?? null,
      parentId,
      nsfw: body.nsfw,
      rateLimitPerUser: body.rateLimitPerUser,
      linkUrl: body.linkUrl ?? null,
    });
    const channelDTO = toChannel(channel);
    // Channel-create no longer broadcasts CHANNEL_CREATE to the whole guild
    // audience. Instead, applyGuildPermissionChange diffs each connected
    // member's viewable-channel cache and dispatches a per-user CHANNEL_CREATE
    // (with full DTO) only to those who actually gained visibility. That
    // path is more correct (it respects per-channel overrides at create
    // time, when those become a feature) and avoids the duplicate frame
    // every member previously received. Awaited so the response only
    // returns once the gateway is in a coherent state.
    await dispatch.applyGuildPermissionChange({ guildId });
    return c.json({ channel: channelDTO }, 201);
  },
);

guildChannelsRouter.get(
  '/:guildId/channels',
  validate('param', z.object({ guildId: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const guildId = BigInt(c.req.valid('param').guildId);
    await ensureMember(guildId, userId);
    const all = await channels.listGuildChannels(guildId);

    // Filter to channels the caller can actually view. Previously this
    // route returned every channel in the guild regardless of the
    // user's permissions — a data leak: clients received (and would
    // render) channels the user lacks VIEW_CHANNEL on. Now we run
    // the same resolver the gateway uses for READY, which also
    // handles empty-category prune and orphan-child rescue via the
    // shared reconcileCategoryVisibility post-processor. Admins
    // (owner / ADMINISTRATOR) still see everything via the
    // resolver's short-circuit branch.
    //
    // It also says what the caller may do, in the server and in each
    // channel, so that an app offers nothing that would be refused.
    const access = await computeMemberGuildChannelAccess(guildId, userId);
    const list = all.filter((ch) => access.listed.has(ch.id));

    // Look up which channels in the viewable set have any permission
    // overrides — used purely as a UI hint so the client can render
    // a lock glyph next to restricted channels. We grab the distinct
    // channel ids from permission_overrides and join in memory; this
    // saves a per-channel query at the cost of one extra round-trip.
    //
    // A child channel is also considered restricted when its PARENT
    // category has overrides — the parent's permissions cascade to
    // children, so the lock icon should bubble down accordingly.
    // Categories are themselves channels (type 'guild_category') so
    // they're already in channelIds; the same selectDistinct catches
    // both channel-level and category-level overrides, and we just
    // need to look up each child's parentId in the resulting set.
    const { db, schema } = await import('../db');
    const { sql, inArray } = await import('drizzle-orm');
    const channelIds = list.map((ch) => ch.id);
    const restrictedSet = new Set<string>();
    if (channelIds.length > 0) {
      const rows = await db
        .selectDistinct({ channelId: schema.permissionOverrides.channelId })
        .from(schema.permissionOverrides)
        .where(inArray(schema.permissionOverrides.channelId, channelIds));
      for (const r of rows) restrictedSet.add(r.channelId.toString());
    }
    void sql; // silence unused if drizzle reshapes the helper api
    return c.json({
      permissions: access.server.toString(),
      channels: list.map((ch) => {
        const dto = toChannel(ch);
        const may = access.perms.get(ch.id) ?? 0n;
        // An administrator in this channel alone may do all in it: every right
        // by name, for an app that looks at them one by one.
        dto.permissions = (hasPermission(may, Permissions.ADMINISTRATOR) ? ALL_PERMISSIONS : may).toString();
        // Self-overrides → restricted
        if (restrictedSet.has(ch.id.toString())) {
          dto.restricted = true;
        } else if (ch.parentId !== null && restrictedSet.has(ch.parentId.toString())) {
          // Parent category has overrides → child inherits the lock
          dto.restricted = true;
        }
        return dto;
      }),
    });
  },
);

// ═══════════════════════════════════════════════════════════════════════════
// PATCH /:guildId/channels/positions — bulk reorder
// ═══════════════════════════════════════════════════════════════════════════
//
// Drag-and-drop reordering sends the entire desired order as a single
// payload. The server overwrites positions atomically, dispatches
// CHANNEL_UPDATE for each row whose position or parent actually
// changed, and returns the updated list.
//
// Why bulk: doing one PATCH per channel would require N round trips
// AND would leave the client showing intermediate inconsistent states
// during the drag (e.g., two channels at position 3 simultaneously
// after the first response but before the second). Atomic bulk fixes
// both — the wire stays consistent and the UI just sends the final
// state once.

const reorderSchema = z.object({
  channels: z
    .array(
      z.object({
        id: snowflakeSchema,
        position: z.number().int().min(0).max(10_000),
        // null = root (no parent). Undefined = "leave parent alone".
        // Sending null explicitly is how you drag a channel OUT of a
        // category back to the top level.
        parentId: snowflakeSchema.nullable().optional(),
      }),
    )
    .min(1)
    .max(500),
});

guildChannelsRouter.patch(
  '/:guildId/channels/positions',
  validate('param', z.object({ guildId: snowflakeSchema })),
  validate('json', reorderSchema),
  async (c) => {
    const userId = requireUserId(c);
    await limitPermissionChanges(userId);
    const guildId = BigInt(c.req.valid('param').guildId);
    await assertGuildPermission(guildId, userId, Permissions.MANAGE_CHANNELS);

    const body = c.req.valid('json');
    const updates = body.channels.map((row) => ({
      channelId: BigInt(row.id),
      position: row.position,
      parentId:
        row.parentId === undefined ? undefined : row.parentId === null ? null : BigInt(row.parentId),
    }));

    // The guild-level bit above is not enough on its own: an override can
    // take MANAGE_CHANNELS away in one channel, and a channel the caller
    // can't see must stay out of reach (moving it out of its category drops
    // that category's overrides, which can open a private channel to the
    // whole server). Checked per row by authorizeReorder.
    const access = await computeMemberGuildChannelAccess(guildId, userId);
    const changed = await channels.reorderChannels({
      guildId,
      actorId: userId,
      updates,
      authorize: (rows) =>
        authorizeReorder(
          access,
          rows,
          once(() => channels.canEditEveryoneOverride(guildId, userId)),
        ),
    });

    // Moving a channel into (or out of) a category changes its
    // effective permissions because the category's overrides apply
    // first in the resolver. If any reorder row changed `parentId`,
    // a connected member's viewable-channel cache could go stale,
    // so refresh per-user caches and dispatch CHANNEL_CREATE/DELETE
    // for any visibility transitions that result. We only fire this
    // when a parent actually changed — pure position swaps within
    // the same parent don't affect permissions and the bulk-refresh
    // helper is non-trivial (one query plus a per-connected-user
    // diff), so skipping it on the common drag-within-category case
    // matters.
    const anyReparented = changed.some((ch) => {
      const original = body.channels.find((u) => BigInt(u.id) === ch.id);
      return original?.parentId !== undefined;
    });
    if (anyReparented) {
      await dispatch.applyGuildPermissionChange({ guildId });
    }

    // Dispatch a CHANNEL_UPDATE for each row that actually changed —
    // skip no-ops to avoid spurious wire chatter on a drag that ended
    // where it started. To those who can see the channel where it is now.
    for (const ch of changed) {
      dispatch.channelUpdate({
        channelDTO: toChannel(ch),
        channelId: ch.id,
        guildId,
      });
    }

    // Only channels the caller can still see: a move out of a category can
    // take away the view that category was giving them. Positions alone
    // change no permissions, so the pre-move resolve still holds then.
    const after = anyReparented ? await computeMemberGuildChannelAccess(guildId, userId) : access;
    return c.json({
      channels: changed
        .filter((ch) => accessAllows(after, ch.id, Permissions.VIEW_CHANNEL))
        .map((ch) => toChannel(ch)),
    });
  },
);

/** True when `access` holds every bit of `bits` in the channel. */
function accessAllows(access: GuildChannelAccess, channelId: bigint, bits: bigint): boolean {
  return hasPermission(access.perms.get(channelId) ?? 0n, bits);
}

/** What it takes to put a channel into a category, or to take one out. */
function assertManagesCategory(access: GuildChannelAccess, categoryId: bigint): void {
  // One missing from the caller's channel list answers like one that doesn't exist.
  if (!access.listed.has(categoryId)) throw errors.notFound('Parent channel');
  if (!accessAllows(access, categoryId, Permissions.VIEW_CHANNEL | Permissions.MANAGE_CHANNELS)) {
    throw errors.missingPermissions(['MANAGE_CHANNELS']);
  }
}

/**
 * Moving a channel to another category swaps which category's overrides
 * apply to it. It needs VIEW_CHANNEL + MANAGE_CHANNELS on the category it
 * leaves and on the one it joins; otherwise a moderator could pull a channel
 * out of a private category (opening it to the whole server) or drop it into
 * a category whose overrides they can't see.
 *
 * Between categories that have no overrides it changes nobody's permissions,
 * and that is all it needs. With overrides on either side it is a permission
 * change as much as a layout one, so on top of that:
 *  - MANAGE_ROLES on the channel, and what editing an @everyone override needs
 *    (services/channels canEditEveryoneOverride). The category's @everyone
 *    override goes with the move, so a member whose MANAGE_ROLES comes only
 *    from a channel or category override, who can't lift that deny where it
 *    is, can't lift it by moving the channel either.
 *  - Its role and member overrides go too, so the move may not hand the mover
 *    a permission in the channel that an override denies them now (a category
 *    read-only for moderators, say), nor one with power over others that they
 *    don't have there: the joined category may allow their role, or one below
 *    it that they could give themselves, MANAGE_MESSAGES or @everyone mentions.
 *    Plain participation (PARTICIPATION_PERMISSIONS) may differ from one
 *    category to the next, as it does in servers where each category lets its
 *    own roles in. See GuildChannelAccess.moveGains.
 */
async function assertCanReparent(
  access: GuildChannelAccess,
  channel: ReparentedChannel,
  to: bigint | null,
  canEditEveryone: () => Promise<boolean>,
): Promise<void> {
  // A thread has its channel's permissions. Under a category or at the top
  // level it would resolve by itself, without that channel's denies.
  if (channel.type === 'public_thread') throw errors.badRequest('A thread stays in its channel');
  const sides: bigint[] = [];
  for (const parentId of [channel.parentId, to]) {
    if (parentId === null) continue;
    sides.push(parentId);
    // The category it leaves was deleted while the channel was on its way in:
    // whoever manages the channel may take it out again. (`listed` still names
    // it, as the parent of a channel they see; `perms` has live ones only.)
    if (
      parentId === channel.parentId &&
      !access.perms.has(parentId) &&
      !(await channels.getChannel(parentId))
    ) {
      continue;
    }
    assertManagesCategory(access, parentId);
  }
  if (!sides.some((id) => access.overridden.has(id))) return;

  if (
    !accessAllows(access, channel.id, Permissions.MANAGE_ROLES) ||
    !(await canEditEveryone())
  ) {
    throw errors.missingPermissions(['MANAGE_ROLES']);
  }
  if (access.moveGains(channel.id, channel.parentId, to) !== 0n) {
    throw errors.forbidden(
      'Moving this channel there would give you permissions in it that you do not have',
    );
  }
}

/** Ask at most once per request, and only when something needs the answer. */
function once<T>(ask: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => (answer ??= ask());
}

type ReparentedChannel = {
  id: bigint;
  guildId: bigint | null;
  type: string;
  parentId: bigint | null;
};

/**
 * Per-row gates for the bulk reorder; returns the ids of rows to leave out.
 *
 * The mobile apps send their whole channel list, unchanged rows included, so
 * a row only has to name a channel the caller's list shows (any other answers
 * like a missing channel). A move to another category needs VIEW_CHANNEL +
 * MANAGE_CHANNELS on the channel, as PATCH /channels/:id does, and goes
 * through assertCanReparent; failing either refuses the whole batch.
 *
 * A position change on a channel the caller can't manage is left out
 * instead, and the channel keeps its stored position. The phones renumber
 * every group 0..n-1 on each drag, while stored positions keep gaps and
 * share one sequence between categories and top-level channels, so they
 * send a new position for rows nobody touched: a category heading shown
 * only because a channel in it is visible (the caller holds nothing in the
 * heading itself) would otherwise refuse every reorder in that server.
 * Leaving the row out still keeps the caller from moving that channel, which
 * is what the check is for.
 */
async function authorizeReorder(
  access: GuildChannelAccess,
  rows: readonly channels.ReorderRow[],
  canEditEveryone: () => Promise<boolean>,
): Promise<Set<bigint>> {
  const leaveAsIs = new Set<bigint>();
  for (const row of rows) {
    if (!access.listed.has(row.channel.id)) throw errors.notFound('Channel');
    if (!row.moves) continue;
    const canManage = accessAllows(
      access,
      row.channel.id,
      Permissions.VIEW_CHANNEL | Permissions.MANAGE_CHANNELS,
    );
    if (row.reparents) {
      if (!canManage) throw errors.missingPermissions(['MANAGE_CHANNELS']);
      await assertCanReparent(access, row.channel, row.parentId, canEditEveryone);
    } else if (!canManage) {
      leaveAsIs.add(row.channel.id);
    }
  }
  return leaveAsIs;
}

// ───────────────────────────────────────────────────────────────────────────
// Thread archive / unarchive
// ───────────────────────────────────────────────────────────────────────────
//
// POST /channels/:id/archive   → archive a thread (mark archived_at = now)
// POST /channels/:id/unarchive → clear archived_at + refresh activity stamp
//
// Authorization:
//   - MANAGE_THREADS in the thread's channel (parent overrides apply) lets
//     you archive/unarchive any thread; a caller who can't view it gets 404
//   - Without MANAGE_THREADS, the post creator can still archive their
//     own post (tidy-up affordance). Creator = author of the anchor
//     message for message-rooted threads, OR author of the first
//     message in the thread for forum posts.
//
// 404 for non-threads — the endpoint only exists for type='public_thread'
// channels. Guild-text/voice/category/forum get a not-found rather than
// a 400 so the surface doesn't leak structural info to non-members.

async function resolveThreadCreator(thread: typeof schema.channels.$inferSelect): Promise<bigint | null> {
  // Anchor-rooted thread: creator = author of the anchor message.
  if (thread.parentMessageId !== null) {
    const [m] = await db
      .select({ authorId: schema.messages.authorId })
      .from(schema.messages)
      .where(eq(schema.messages.id, thread.parentMessageId))
      .limit(1);
    return m?.authorId ?? null;
  }
  // Forum post (no anchor): creator = author of the first message in
  // the thread. ORDER BY id ASC because snowflake ids are
  // monotonically time-ordered, so the smallest id wins.
  const [first] = await db
    .select({ authorId: schema.messages.authorId })
    .from(schema.messages)
    .where(eq(schema.messages.channelId, thread.id))
    .orderBy(schema.messages.id)
    .limit(1);
  return first?.authorId ?? null;
}

/**
 * Authorization for the archive / resolve lifecycle, run BEFORE anything
 * about the thread is returned (including the idempotent no-op response).
 * A caller who can't VIEW the thread (its parent's permissions, overrides
 * included) gets the same 404 as for a missing channel. Then MANAGE_THREADS
 * in that channel, or being the thread's creator, is required.
 */
async function assertCanToggleThreadState(
  thread: typeof schema.channels.$inferSelect,
  userId: bigint,
): Promise<void> {
  const perms = await computeMemberChannelPermissions(thread.id, userId, thread);
  if (!hasPermission(perms, Permissions.VIEW_CHANNEL)) {
    throw errors.notFound('Channel');
  }
  if (!hasPermission(perms, Permissions.MANAGE_THREADS)) {
    const creatorId = await resolveThreadCreator(thread);
    if (creatorId !== userId) {
      throw errors.missingPermissions(['MANAGE_THREADS']);
    }
  }
}

// Everyone who sees the thread is told of each change.
const threadStateRl = new RateLimiter(60, 60_000, 'thread-state');
async function limitThreadChanges(userId: bigint): Promise<void> {
  const r = await threadStateRl.consume(userId.toString());
  if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));
}

async function handleArchiveTransition(
  c: import('hono').Context,
  archived: boolean,
) {
  const userId = requireUserId(c);
  const threadId = BigInt(c.req.param('channelId')!);

  const [thread] = await db
    .select()
    .from(schema.channels)
    .where(eq(schema.channels.id, threadId))
    .limit(1);
  if (!thread || thread.deletedAt) throw errors.notFound('Channel');
  if (thread.type !== 'public_thread') {
    // Archive lifecycle only applies to threads. Other channel types
    // get a 404 to avoid leaking structural info.
    throw errors.notFound('Channel');
  }
  if (!thread.guildId) {
    throw errors.forbidden('Threads only exist in guild channels');
  }

  // Authorization: MANAGE_THREADS in the thread's channel lets you
  // archive any thread. Without it, only the post creator can archive
  // their own.
  await assertCanToggleThreadState(thread, userId);

  // Idempotent: if state already matches request, return success
  // without writing. Avoids spamming broadcasts on rage-clicked
  // archive buttons.
  const isAlreadyArchived = thread.threadArchivedAt !== null;
  if (isAlreadyArchived === archived) {
    return c.json({ channel: toChannel(thread) });
  }
  await limitThreadChanges(userId);

  const updated = await import('../services/threads').then((m) =>
    m.archiveThread(threadId, archived),
  );
  if (!updated) throw errors.notFound('Channel');

  // Broadcast the state change. CHANNEL_UPDATE carries the full
  // refreshed DTO; client reducers patch the channel row in place.
  dispatch.channelUpdate({
    channelDTO: toChannel(updated),
    channelId: updated.id,
    guildId: thread.guildId,
  });

  return c.json({ channel: toChannel(updated) });
}

channelsRouter.post(
  '/:channelId/archive',
  validate('param', z.object({ channelId: snowflakeSchema })),
  (c) => handleArchiveTransition(c, true),
);

channelsRouter.post(
  '/:channelId/unarchive',
  validate('param', z.object({ channelId: snowflakeSchema })),
  (c) => handleArchiveTransition(c, false),
);

// ── Thread resolved-state ──────────────────────────────────────────────
//
// POST /channels/:id/resolve   → mark thread resolved (sets thread_resolved_at = now)
// POST /channels/:id/unresolve → clear resolved state
//
// Authorization mirrors archive (assertCanToggleThreadState):
//   - MANAGE_THREADS in the thread's channel (parent overrides apply)
//     lets you toggle any thread's resolved state
//   - Without MANAGE_THREADS, the thread creator can toggle their own
// Idempotent: posting the same state twice is a no-op success.

async function handleResolveTransition(
  c: import('hono').Context,
  resolved: boolean,
) {
  const userId = requireUserId(c);
  const threadId = BigInt(c.req.param('channelId')!);

  const [thread] = await db
    .select()
    .from(schema.channels)
    .where(eq(schema.channels.id, threadId))
    .limit(1);
  if (!thread || thread.deletedAt) throw errors.notFound('Channel');
  if (thread.type !== 'public_thread') {
    throw errors.notFound('Channel');
  }
  if (!thread.guildId) {
    throw errors.forbidden('Threads only exist in guild channels');
  }

  await assertCanToggleThreadState(thread, userId);

  // Idempotent.
  const isAlreadyResolved = thread.threadResolvedAt !== null;
  if (isAlreadyResolved === resolved) {
    return c.json({ channel: toChannel(thread) });
  }
  await limitThreadChanges(userId);

  const updated = await import('../services/threads').then((m) =>
    m.setThreadResolved(threadId, resolved),
  );
  if (!updated) throw errors.notFound('Channel');

  dispatch.channelUpdate({
    channelDTO: toChannel(updated),
    channelId: updated.id,
    guildId: thread.guildId,
  });

  return c.json({ channel: toChannel(updated) });
}

channelsRouter.post(
  '/:channelId/resolve',
  validate('param', z.object({ channelId: snowflakeSchema })),
  (c) => handleResolveTransition(c, true),
);

channelsRouter.post(
  '/:channelId/unresolve',
  validate('param', z.object({ channelId: snowflakeSchema })),
  (c) => handleResolveTransition(c, false),
);
