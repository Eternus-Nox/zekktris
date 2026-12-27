/**
 * Invites router
 * --------------
 * Mounted at /api/v1/invites. Preview is public; accept requires auth.
 * Per-guild listing and per-code deletion both require auth and the
 * MANAGE_INVITES permission.
 *
 * Per-channel invite *creation* lives in the channels router because the
 * channel context is what's authoritative.
 */

import { Hono } from 'hono';
import { z } from 'zod';
import { errors } from '../errors';
import { requireAuth, requireUserId, requireHumanSession } from '../auth/middleware';
import { validate } from '../lib/validate';
import { snowflakeSchema } from '../lib/validation';
import { toInvite, toInvitePreview } from '../lib/dto';
import * as invites from '../services/invites';
import { announceJoin, landingChannel, limitJoins } from '../services/joins';
import {
  Permissions,
  assertGuildPermission,
} from '../services/permissions';
import { db, schema } from '../db';
import { eq, sql } from 'drizzle-orm';

export const invitesRouter = new Hono();

const codeSchema = z.string().min(1).max(64);

// ── PUBLIC: preview ────────────────────────────────────────────────────────

invitesRouter.get(
  '/:code',
  validate('param', z.object({ code: codeSchema })),
  async (c) => {
    const { code } = c.req.valid('param');
    const result = await invites.previewInvite(code);
    // Cheap COUNT(*) — the invite landing page wants to show
    // "X members" so visitors get a sense of community size before
    // committing to join. For huge servers this could be cached or
    // denormalized; at v1 scale a count per preview-load is fine.
    const countRow = await db
      .select({ n: sql<number>`COUNT(*)::int` })
      .from(schema.guildMembers)
      .where(eq(schema.guildMembers.guildId, result.guild.id));
    const memberCount = countRow[0]?.n ?? 0;
    return c.json({ invite: toInvitePreview(result.invite, result.guild, memberCount) });
  },
);

// ── AUTH'D: accept ─────────────────────────────────────────────────────────

invitesRouter.post(
  '/:code',
  requireAuth,
  // Humans only: a bot joins a guild solely through addBotToGuild, which
  // requires MANAGE_GUILD from the person adding it. Letting a bot token
  // accept invites itself would bypass that rule.
  requireHumanSession,
  validate('param', z.object({ code: codeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const { code } = c.req.valid('param');
    await limitJoins(userId);
    const result = await invites.acceptInvite(code, userId);

    // Idempotent: whoever is in already isn't announced again.
    if (!result.alreadyMember) await announceJoin(result.guildId, userId);

    const landing = await landingChannel(result.guildId, userId, result.channelId);
    return c.json({
      guildId: result.guildId.toString(),
      channelId: landing?.toString() ?? null,
    });
  },
);

// ── AUTH'D: delete ─────────────────────────────────────────────────────────

invitesRouter.delete(
  '/:code',
  requireAuth,
  validate('param', z.object({ code: codeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const { code } = c.req.valid('param');

    // Resolve the guild id directly rather than via previewInvite() —
    // preview filters out expired and max-used codes (correctly, since
    // joining via them shouldn't work), but the owner should still be
    // able to clean those up from their server settings. A direct
    // select keeps the lookup permissive while still 404'ing on
    // genuinely non-existent codes.
    const row = await db
      .select({ guildId: schema.invites.guildId })
      .from(schema.invites)
      .where(eq(schema.invites.code, code))
      .limit(1);
    if (!row[0]) throw errors.notFound('Invite');
    await assertGuildPermission(row[0].guildId, userId, Permissions.MANAGE_INVITES);
    await invites.deleteInvite(code, userId);
    return c.json({ ok: true });
  },
);

// ── AUTH'D: list per guild ─────────────────────────────────────────────────
//
// Lives under /api/v1/guilds/:guildId/invites — exposed as its own router so
// server.ts can mount it within the guilds prefix.

export const guildInvitesRouter = new Hono();
guildInvitesRouter.use('*', requireAuth);

guildInvitesRouter.get(
  '/:guildId/invites',
  validate('param', z.object({ guildId: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const guildId = BigInt(c.req.valid('param').guildId);
    await assertGuildPermission(guildId, userId, Permissions.MANAGE_INVITES);

    const list = await invites.listGuildInvites(guildId);
    return c.json({ invites: list.map(toInvite) });
  },
);

// shim
void errors;
