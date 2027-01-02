/**
 * Family / parental-controls routes (Phase 1)
 * -------------------------------------------
 * Linking lifecycle + the supervision summary the client reads to know
 * whether it (or a peer) is supervised — which drives the supervision
 * banner and the E2EE policy on the child's client.
 *
 *   POST   /family/links                 parent → request supervision (by username)
 *   POST   /family/links/:parentId/accept  child → accept a pending request
 *   DELETE /family/links/:otherId        either party → end the link
 *   GET    /family/me                    current user's supervision summary
 *
 * A child that has a guardian gets another one only if that one says yes too:
 *   POST, DELETE /family/children/:childId/guardians/:userId (POST: …/accept)
 *
 * Monitoring (parent viewing child messages/contacts), watch-word
 * flagging, and restriction enforcement build on these in later phases.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { inArray } from 'drizzle-orm';
import { db, schema } from '../db';
import { bodyOrNone, validate } from '../lib/validate';
import { RateLimiter } from '../lib/rateLimit';
import { requireAuth, requireHumanSession, requireUserId } from '../auth/middleware';
import { codedError } from '../lib/clientCodes';
import { newEmailSchema, snowflakeSchema } from '../lib/validation';
import { errors } from '../errors';
import { looksOffline, toAttachment } from '../lib/dto';
import * as supervision from '../services/supervision';
import * as dms from '../services/dms';
import * as relationships from '../services/relationships';
import * as guildsSvc from '../services/guilds';
import { findInvite } from '../services/invites';

export const familyRouter = new Hono();
// A bot has no family. Any child can make one, and as its guardian it would lift
// every limit.
familyRouter.use('/family/*', requireAuth, requireHumanSession);

// Linking is a privileged action; keep it well under abuse thresholds.
const linkRl = new RateLimiter(20, 60_000, 'family-link');

// What a child has its guardians asked for. Friends and servers stay in their
// list until one of them answers, for up to 30 days, and are then kept for good.
// They hear also of every yes to another guardian.
const requestRl = new RateLimiter(30, 10 * 60_000, 'family-request');

familyRouter.post(
  '/family/links',
  validate('json', z.object({ username: z.string().min(1).max(64) })),
  async (c) => {
    const userId = requireUserId(c);
    const rl = await linkRl.consume(userId.toString());
    if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    const { username } = c.req.valid('json');
    const child = await supervision.requestLink(userId, username);
    return c.json({ child: { ...child, id: String(child.id) } }, 201);
  },
);

familyRouter.post(
  '/family/links/:parentId/accept',
  validate('param', z.object({ parentId: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const rl = await requestRl.consume(userId.toString());
    if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    const { parentId } = c.req.valid('param');
    return c.json(accepted(await supervision.acceptLink(userId, BigInt(parentId))));
  },
);

/** The child has a guardian, who has to say yes too. */
const accepted = (waits: boolean) => ({ ok: true, ...(waits ? { waitsForGuardian: true } : {}) });

const otherGuardian = validate('param', z.object({ childId: snowflakeSchema, userId: snowflakeSchema }));

familyRouter.post('/family/children/:childId/guardians/:userId/accept', otherGuardian, async (c) => {
  const { childId, userId } = c.req.valid('param');
  await supervision.acceptOtherGuardian(requireUserId(c), BigInt(childId), BigInt(userId));
  return c.json({ ok: true });
});

/** Only one who waits: a guardian can't take another one out. */
familyRouter.delete('/family/children/:childId/guardians/:userId', otherGuardian, async (c) => {
  const { childId, userId } = c.req.valid('param');
  await supervision.refuseOtherGuardian(requireUserId(c), BigInt(childId), BigInt(userId));
  return c.json({ ok: true });
});

// :otherId is the other account's id, or for a child's own guardian invite the
// handle /family/me shows in its place.
familyRouter.delete(
  '/family/links/:otherId',
  validate('param', z.object({ otherId: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const { otherId } = c.req.valid('param');
    await supervision.removeLinkBetween(userId, BigInt(otherId));
    return c.json({ ok: true });
  },
);

// Child invites a parent to supervise them, BY EMAIL. If an account has
// proven that address (users.email_proven_at), a pending child-initiated link
// is created for the parent to accept; otherwise we email the address, asking
// its owner to confirm it (or to sign up with it) and have the invite sent
// again.
// Only an unlinked minor may ask, the answer is the same either way, and the
// service caps it per child and per address (requestParentByEmail).
familyRouter.post(
  '/family/request-parent',
  // newEmailSchema: an invite to a reserved domain could never be delivered.
  validate('json', z.object({ email: newEmailSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const rl = await linkRl.consume(userId.toString());
    if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    const { email } = c.req.valid('json');
    const result = await supervision.requestParentByEmail(userId, email);
    return c.json(result, 201);
  },
);

// Parent accepts a child-initiated supervision request. Only with a confirmed
// address: before that the answer is 403 EMAIL_NOT_VERIFIED, on which the
// apps offer POST /auth/resend-verification.
familyRouter.post(
  '/family/child-requests/:childId/accept',
  validate('param', z.object({ childId: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const { childId } = c.req.valid('param');
    try {
      return c.json(accepted(await supervision.acceptChildInitiatedLink(userId, BigInt(childId))));
    } catch (err) {
      if (err instanceof supervision.EmailNotVerifiedError) {
        return codedError(c, 403, 'EMAIL_NOT_VERIFIED', err.message);
      }
      throw err;
    }
  },
);

familyRouter.get('/family/me', async (c) => {
  const userId = requireUserId(c);
  return c.json(await supervision.supervisionSummary(userId));
});

// ── Parent read view (Phase 2) ───────────────────────────────────────────
// All gated by assertParentOf: the caller must actively supervise the
// child. The child's supervision banner already tells them their parent
// can see this, so it isn't covert.

const childParam = z.object({ childId: snowflakeSchema });

/** The child's friends + pending requests. */
familyRouter.get(
  '/family/children/:childId/friends',
  validate('param', childParam),
  async (c) => {
    const userId = requireUserId(c);
    const childId = BigInt(c.req.valid('param').childId);
    await supervision.assertParentOf(userId, childId);
    const rows = await relationships.listRelationships(childId);
    return c.json({
      relationships: rows.map((row) => ({
        type: row.type,
        createdAt: row.createdAt,
        // Explicit field pick, NOT a spread. `listRelationships` selects the
        // whole joined users row, so `{...row.target}` silently republishes
        // every column added to that select — which is how `lastSeenAt` and a
        // raw `invisible` status reached this endpoint the moment last-seen
        // shipped. These are third parties to the PARENT: the child's pending
        // requests and blocked users have no presence relationship with them.
        // Deliberately no `lastSeenAt` here at all — a parent supervising a
        // child does not thereby get the last-online time of everyone the
        // child has ever messaged.
        user: {
          id: row.target.id.toString(),
          username: row.target.username,
          displayName: row.target.displayName,
          avatarUrl: row.target.avatarUrl,
          status: looksOffline(row.target.status) ? 'offline' : row.target.status,
          customStatus: looksOffline(row.target.status) ? null : row.target.customStatus,
        },
      })),
    });
  },
);

/** The child's DM conversations (1:1), with the other participant. */
familyRouter.get(
  '/family/children/:childId/channels',
  validate('param', childParam),
  async (c) => {
    const userId = requireUserId(c);
    const childId = BigInt(c.req.valid('param').childId);
    await supervision.assertParentOf(userId, childId);
    const list = await dms.listMyDMs(childId);
    const recipientsByChannel = await dms.loadRecipientsForChannels(
      list.map((ch) => ch.id),
      childId,
    );
    return c.json({
      channels: list
        .filter((ch) => ch.type === 'dm')
        .map((ch) => {
          const peer = (recipientsByChannel.get(ch.id.toString()) ?? [])[0] ?? null;
          return {
            id: ch.id.toString(),
            lastMessageId: ch.lastMessageId ? ch.lastMessageId.toString() : null,
            recipient: peer
              ? {
                  id: peer.id.toString(),
                  username: peer.username,
                  displayName: peer.displayName,
                  avatarUrl: peer.avatarUrl,
                }
              : null,
          };
        }),
    });
  },
);

const childMessagesQuery = z.object({
  before: snowflakeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/**
 * Read a child's DM conversation. Authorized only when the child is a
 * participant of the channel — the parent can read the CHILD's
 * conversations, not arbitrary channels. Slim DTO mirroring admin peek.
 */
familyRouter.get(
  '/family/children/:childId/channels/:channelId/messages',
  validate('param', z.object({ childId: snowflakeSchema, channelId: snowflakeSchema })),
  validate('query', childMessagesQuery),
  async (c) => {
    const userId = requireUserId(c);
    const { childId, channelId } = c.req.valid('param');
    const cId = BigInt(childId);
    const chId = BigInt(channelId);
    await supervision.assertParentOf(userId, cId);
    // The child must be a participant — scopes the parent to the
    // child's own conversations.
    await dms.ensureRecipient(chId, cId);

    const q = c.req.valid('query');
    const { listMessages, loadAttachments } = await import('../services/messages');
    const rows = await listMessages(chId, {
      before: q.before ? BigInt(q.before) : undefined,
      limit: q.limit ?? 50,
      // Supervision sees deleted content — a child can delete a message
      // from the conversation, but it stays visible (and labelled) here.
      includeDeleted: true,
    });
    if (rows.length === 0) return c.json({ messages: [] });

    const authorIds = Array.from(
      new Set(rows.map((m) => m.authorId).filter((x): x is bigint => x !== null)),
    );
    const [authors, attachmentMap] = await Promise.all([
      authorIds.length === 0
        ? Promise.resolve(
            [] as Array<{
              id: bigint;
              username: string;
              displayName: string | null;
              avatarUrl: string | null;
            }>,
          )
        : db
            .select({
              id: schema.users.id,
              username: schema.users.username,
              displayName: schema.users.displayName,
              avatarUrl: schema.users.avatarUrl,
            })
            .from(schema.users)
            .where(inArray(schema.users.id, authorIds)),
      loadAttachments(rows.map((m) => m.id)),
    ]);
    const authorMap = new Map(authors.map((u) => [u.id, u]));

    return c.json({
      messages: rows.map((m) => {
        const a = m.authorId ? authorMap.get(m.authorId) ?? null : null;
        const atts = attachmentMap.get(m.id) ?? [];
        return {
          id: m.id.toString(),
          channelId: m.channelId.toString(),
          authorId: m.authorId?.toString() ?? null,
          authorUsername: a?.username ?? null,
          authorDisplayName: a?.displayName ?? null,
          authorAvatarUrl: a?.avatarUrl ?? null,
          content: m.content,
          createdAt: m.createdAt.toISOString(),
          editedAt: m.editedAt?.toISOString() ?? null,
          deleted: m.deletedAt !== null,
          // Full AttachmentDTO — the same shape every other message
          // surface emits. Hand-rolling a subset here is how this
          // surface lost `thumbnailUrl` (preview-sized bytes instead of
          // the full original) and `blobExpiredAt` (the signal that the
          // original was aged out by media retention, so `url` no longer
          // resolves). A parent reviewing old conversations is exactly
          // the reader most likely to hit expired media.
          attachments: atts.map(toAttachment),
        };
      }),
    });
  },
);

// ── Restrictions (parent) ────────────────────────────────────────────────

familyRouter.get(
  '/family/children/:childId/restrictions',
  validate('param', childParam),
  async (c) => {
    const userId = requireUserId(c);
    const childId = BigInt(c.req.valid('param').childId);
    await supervision.assertParentOf(userId, childId);
    return c.json({
      restrictions: await supervision.getRestrictions(childId),
      blockedGuildIds: await supervision.listBlockedGuildIds(childId),
    });
  },
);

/** The child's servers, each flagged with whether it's currently blocked, and
 *  then the blocked ones that it isn't in, so that a guardian can lift those. */
familyRouter.get(
  '/family/children/:childId/guilds',
  validate('param', childParam),
  async (c) => {
    const userId = requireUserId(c);
    const childId = BigInt(c.req.valid('param').childId);
    await supervision.assertParentOf(userId, childId);
    const [guilds, blocked] = await Promise.all([
      guildsSvc.listGuildsForUser(childId),
      supervision.listBlockedGuilds(childId),
    ]);
    const has = (list: Array<{ id: bigint }>, id: bigint) => list.some((g) => g.id === id);
    return c.json({
      guilds: [...guilds, ...blocked.filter((g) => !has(guilds, g.id))].map((g) => ({
        id: g.id.toString(),
        name: g.name,
        iconUrl: g.iconUrl ?? null,
        blocked: has(blocked, g.id),
      })),
    });
  },
);

// Every column of child_restrictions must be representable here, or the
// validator silently strips it before setRestrictions sees it. allowCreateGuild
// was missing — the column existed, was enforced on guild creation, defaulted,
// and surfaced by getRestrictions (and both the web + native family UIs already
// send it), but a parent had no way to actually set it because this schema
// dropped the field. Exported so the regression test can assert it parses.
export const restrictionsPatch = z.object({
  canAddFriends: z.boolean().optional(),
  canRemoveFriends: z.boolean().optional(),
  allowVoice: z.boolean().optional(),
  allowVideo: z.boolean().optional(),
  allowStream: z.boolean().optional(),
  allowCreateGuild: z.boolean().optional(),
  allowJoinGuilds: z.boolean().optional(),
  allowMessaging: z.boolean().optional(),
  dmPolicy: z.enum(['none', 'friends', 'all']).optional(),
  filterProfanity: z.boolean().optional(),
});

familyRouter.patch(
  '/family/children/:childId/restrictions',
  validate('param', childParam),
  validate('json', restrictionsPatch),
  async (c) => {
    const userId = requireUserId(c);
    const childId = BigInt(c.req.valid('param').childId);
    const patch = c.req.valid('json');
    const restrictions = await supervision.setRestrictions(userId, childId, patch);
    return c.json({ restrictions });
  },
);

/** Keeps the child out of a server, and takes it out if it is in. */
familyRouter.post(
  '/family/children/:childId/blocked-guilds',
  validate('param', childParam),
  validate('json', z.object({ guildId: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const childId = BigInt(c.req.valid('param').childId);
    const { guildId } = c.req.valid('json');
    await supervision.setGuildBlocked(userId, childId, BigInt(guildId), true);
    return c.json({ ok: true });
  },
);

familyRouter.delete(
  '/family/children/:childId/blocked-guilds/:guildId',
  validate('param', z.object({ childId: snowflakeSchema, guildId: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const { childId, guildId } = c.req.valid('param');
    await supervision.setGuildBlocked(userId, BigInt(childId), BigInt(guildId), false);
    return c.json({ ok: true });
  },
);

// ── Blocked users (parent, on the child's behalf) ────────────────────────
//
// Mirrors the child doing it themselves via /users/@me/relationships/blocks:
// blocking severs any friendship and prevents DMs/calls both ways. Exposed
// to the supervising parent so they can act directly from the oversight
// panel (same trust model as blocked-guilds above).

familyRouter.post(
  '/family/children/:childId/blocked-users',
  validate('param', childParam),
  validate('json', z.object({ userId: snowflakeSchema })),
  async (c) => {
    const parentId = requireUserId(c);
    const childId = BigInt(c.req.valid('param').childId);
    await supervision.assertParentOf(parentId, childId);
    const { blockUser } = await import('../services/relationships');
    await blockUser(childId, BigInt(c.req.valid('json').userId));
    return c.json({ ok: true });
  },
);

familyRouter.delete(
  '/family/children/:childId/blocked-users/:userId',
  validate('param', z.object({ childId: snowflakeSchema, userId: snowflakeSchema })),
  async (c) => {
    const parentId = requireUserId(c);
    const { childId, userId } = c.req.valid('param');
    await supervision.assertParentOf(parentId, BigInt(childId));
    const { unblockUser } = await import('../services/relationships');
    await unblockUser(BigInt(childId), BigInt(userId));
    return c.json({ ok: true });
  },
);

// ── Approval requests ────────────────────────────────────────────────────

/** Parent: pending requests across all supervised children. */
familyRouter.get('/family/requests', async (c) => {
  const userId = requireUserId(c);
  return c.json({ requests: await supervision.listParentRequests(userId) });
});

/** A yes to something that is blocked for the child is refused with the reason
 *  `blocked`, unless it lifts the block. The apps before that send no body. */
familyRouter.post(
  '/family/requests/:id/approve',
  validate('param', z.object({ id: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    const { unblock } = await bodyOrNone(c, z.object({ unblock: z.boolean().optional() }));
    await supervision.approveRequest(userId, BigInt(c.req.valid('param').id), unblock);
    return c.json({ ok: true });
  },
);

familyRouter.post(
  '/family/requests/:id/deny',
  validate('param', z.object({ id: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    await supervision.denyRequest(userId, BigInt(c.req.valid('param').id));
    return c.json({ ok: true });
  },
);

/** Child: ask a parent to approve adding a friend. */
familyRouter.post(
  '/family/requests/friend',
  validate('json', z.object({ targetId: snowflakeSchema, note: z.string().max(280).optional() })),
  async (c) => {
    const userId = requireUserId(c);
    const rl = await requestRl.consume(userId.toString());
    if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    const { targetId, note } = c.req.valid('json');
    const id = await supervision.createFriendApproval(userId, BigInt(targetId), note);
    return c.json({ id }, 201);
  },
);

/** Child: ask a parent to approve joining a server (by invite code). */
familyRouter.post(
  '/family/requests/guild',
  validate('json', z.object({ inviteCode: z.string().min(1).max(64), note: z.string().max(280).optional() })),
  async (c) => {
    const userId = requireUserId(c);
    const rl = await requestRl.consume(userId.toString());
    if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    const { inviteCode, note } = c.req.valid('json');
    // The server a guardian is shown, and lets the child into even if the
    // invite is gone by then. Null if the invite is no good already.
    const found = await findInvite(inviteCode);
    const id = await supervision.createGuildApproval(userId, inviteCode, found?.guild.id ?? null, note);
    return c.json({ id }, 201);
  },
);

// ── Watch words + flags (parent) ─────────────────────────────────────────

familyRouter.get(
  '/family/children/:childId/watch-words',
  validate('param', childParam),
  async (c) => {
    const userId = requireUserId(c);
    const childId = BigInt(c.req.valid('param').childId);
    return c.json({ words: await supervision.listWatchWords(userId, childId) });
  },
);

familyRouter.post(
  '/family/children/:childId/watch-words',
  validate('param', childParam),
  validate('json', z.object({ word: z.string().min(1).max(512) })),
  async (c) => {
    const userId = requireUserId(c);
    const childId = BigInt(c.req.valid('param').childId);
    const words = await supervision.addWatchWord(userId, childId, c.req.valid('json').word);
    return c.json({ words });
  },
);

familyRouter.delete(
  '/family/children/:childId/watch-words',
  validate('param', childParam),
  validate('query', z.object({ word: z.string().min(1).max(64) })),
  async (c) => {
    const userId = requireUserId(c);
    const childId = BigInt(c.req.valid('param').childId);
    const words = await supervision.removeWatchWord(userId, childId, c.req.valid('query').word);
    return c.json({ words });
  },
);

familyRouter.get(
  '/family/children/:childId/flags',
  validate('param', childParam),
  async (c) => {
    const userId = requireUserId(c);
    const childId = BigInt(c.req.valid('param').childId);
    return c.json({ flags: await supervision.listFlags(userId, childId) });
  },
);

familyRouter.post(
  '/family/flags/:id/reviewed',
  validate('param', z.object({ id: snowflakeSchema })),
  async (c) => {
    const userId = requireUserId(c);
    await supervision.markFlagReviewed(userId, BigInt(c.req.valid('param').id));
    return c.json({ ok: true });
  },
);
