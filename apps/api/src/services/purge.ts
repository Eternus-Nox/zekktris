/**
 * Purge — what "delete" actually means for a server or an account.
 * ----------------------------------------------------------------
 * Both deletions used to leave the content behind:
 *
 *   - `deleteGuild` only set `deleted_at` on the guild and its channels. Every
 *     message, member, role and attachment row stayed in the database forever;
 *     only the files were eventually reclaimed by the attachment GC.
 *   - Account deletion hard-deleted the user row, but `messages.author_id` is
 *     ON DELETE SET NULL, so everything the person ever wrote stayed in place
 *     with a blank author.
 *
 * What a purge does now, and the three rules that shape it:
 *
 *   1. A deleted server is GONE: at once for everyone, and then its content in
 *      small steps, because a big one takes minutes. At the end the guild row
 *      is hard-deleted, and the FK cascade takes what is left with it (roles,
 *      invites, emojis, stickers, the audit log). The files come off disk here
 *      rather than waiting for the GC sweep.
 *
 *   2. A deleted account keeps its DM conversations, under the old username.
 *      That is a deliberate product decision: a one-to-one conversation is
 *      also the OTHER person's history, and blanking half of it destroys
 *      something that isn't solely the leaver's. So the user row survives as a
 *      TOMBSTONE — id, username and display name, nothing else — and every
 *      other trace goes. Server messages, files, reactions and votes are
 *      deleted outright.
 *
 *   3. Moderation records survive both. Deleting a server (or an account) is
 *      otherwise the cheapest way to erase the evidence that it was reported.
 *      `reports` and `security_events` keep their rows; their `guild_id` is
 *      nulled by the FK and the server's name is snapshotted first so staff can
 *      still read what happened (migration 0124).
 *
 * The tombstone is why `users.deleted_at` exists but was never written by
 * anything until now: every read path already filters on it, so a tombstoned
 * account is automatically absent from logins, the gateway, user search,
 * member lists and admin counts — while message and DM-recipient joins, which
 * do NOT filter it, still resolve the old name.
 */

import { randomBytes } from 'node:crypto';
import { and, desc, eq, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { blacklistSession } from '../auth/session-blacklist';
import { db, despiteDeadlocks, schema } from '../db';
import { errors } from '../errors';
import { log } from '../log';
import { rollbackChannelWatermarks } from './messages';
import { dropPetsForUser } from './pets';
import { deleteAttachmentFile, deleteUnusedPictures } from './uploads';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Messages are deleted in batches so one huge account or server can't hold a
 *  single statement (and its locks) open for minutes. */
const BATCH = 500;

export interface PurgeResult {
  /** Message rows removed. */
  messages: number;
  /** Upload directories removed from disk. */
  files: number;
}

/** Best-effort disk cleanup. A file that survives is picked up by the
 *  attachment GC later; a throw here must never fail the purge. */
async function removeFiles(ids: Iterable<bigint>): Promise<number> {
  let n = 0;
  for (const id of ids) {
    try {
      await deleteAttachmentFile(id);
      n++;
    } catch (err) {
      log.warn('purge: file delete failed', { attachmentId: id.toString(), err });
    }
  }
  return n;
}

/**
 * The address a deleted account's row is left holding. The random part is
 * what matters: users.email is unique, and a plain `deleted-<id>@deleted.invalid`
 * could be registered ahead of time by anyone who knows the id (it's in every
 * user object), which made the tombstone UPDATE fail and left the deletion
 * half done, for good.
 */
function tombstoneEmail(userId: bigint): string {
  return `deleted-${userId}-${randomBytes(12).toString('hex')}@deleted.invalid`;
}

/**
 * A server is gone for everyone, in one short step: every right in it comes
 * from being a member. What is in it stays until `emptyGuild` has taken it out.
 */
export async function closeGuild(
  guildId: bigint,
): Promise<{ wasOpen: boolean; memberIds: bigint[]; pictures: Set<string | null> } | null> {
  return despiteDeadlocks(() =>
    db.transaction(async (tx) => {
      // Before the members: whoever comes in at this moment looks at this row
      // at the end (services/members.ts settleIn), and one waits for the other.
      const [guild] = await tx
        .select({ name: schema.guilds.name, deletedAt: schema.guilds.deletedAt })
        .from(schema.guilds)
        .where(eq(schema.guilds.id, guildId))
        .for('no key update');
      if (!guild) return null;
      const now = new Date();
      await tx
        .update(schema.guilds)
        .set({ deletedAt: guild.deletedAt ?? now })
        .where(eq(schema.guilds.id, guildId));
      await tx.insert(schema.guildRemovals).values({ guildId }).onConflictDoNothing();
      // A webhook posts without being a member.
      await tx
        .update(schema.channels)
        .set({ deletedAt: now })
        .where(and(eq(schema.channels.guildId, guildId), isNull(schema.channels.deletedAt)));
      // Keep the moderation trail readable after the server is gone.
      await tx
        .update(schema.reports)
        .set({ guildName: guild.name })
        .where(eq(schema.reports.guildId, guildId));
      await tx
        .update(schema.securityEvents)
        .set({ guildName: guild.name })
        .where(eq(schema.securityEvents.guildId, guildId));

      const members = await tx
        .delete(schema.guildMembers)
        .where(eq(schema.guildMembers.guildId, guildId))
        .returning({ userId: schema.guildMembers.userId, avatarUrl: schema.guildMembers.avatarUrl });
      const pictures = new Set(members.map((m) => m.avatarUrl));
      return { wasOpen: guild.deletedAt === null, memberIds: members.map((m) => m.userId), pictures };
    }),
  );
}

/** One server at a time: a big one keeps a connection busy for minutes. */
let lastInLine: Promise<unknown> = Promise.resolve();
const beingEmptied = new Map<bigint, Promise<PurgeResult>>();

/**
 * Everything that is left of a closed server. In small steps, so that nobody
 * else waits for a big one. `pictures` go too, unless something else shows them.
 */
export function emptyGuild(guildId: bigint, pictures: Set<string | null> = new Set()): Promise<PurgeResult> {
  let emptied = beingEmptied.get(guildId);
  if (!emptied) {
    emptied = lastInLine
      .then(() => takeOut(guildId, pictures))
      .finally(() => beingEmptied.delete(guildId));
    beingEmptied.set(guildId, emptied);
    lastInLine = emptied.catch(() => undefined);
  }
  return emptied;
}

async function takeOut(guildId: bigint, pictures: Set<string | null>): Promise<PurgeResult> {
  const result: PurgeResult = { messages: 0, files: 0 };

  // Before the channels: a webhook goes with its own.
  const { guilds, guildEmojis, stickers, webhooks } = schema;
  const urls = await Promise.all([
    db.select({ url: guilds.iconUrl }).from(guilds).where(eq(guilds.id, guildId)),
    db.select({ url: guilds.bannerUrl }).from(guilds).where(eq(guilds.id, guildId)),
    db.select({ url: guildEmojis.url }).from(guildEmojis).where(eq(guildEmojis.guildId, guildId)),
    db.select({ url: stickers.url }).from(stickers).where(eq(stickers.guildId, guildId)),
    db.select({ url: webhooks.avatarUrl }).from(webhooks).where(eq(webhooks.guildId, guildId)),
  ]);
  for (const { url } of urls.flat()) pictures.add(url);

  // The newest first: a thread goes before its channel, and a reply before what
  // it answers. The other way round each would first be made to point nowhere.
  const channels = await db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(eq(schema.channels.guildId, guildId))
    .orderBy(desc(schema.channels.id));
  for (const channel of channels) {
    for (let before: bigint | undefined; ; ) {
      const ids = (
        await db
          .select({ id: schema.messages.id })
          .from(schema.messages)
          .where(
            and(
              eq(schema.messages.channelId, channel.id),
              // Else each step would first go past all that is deleted already.
              before === undefined ? undefined : lt(schema.messages.id, before),
            ),
          )
          .orderBy(desc(schema.messages.id))
          .limit(BATCH)
      ).map((m) => m.id);
      if (ids.length === 0) break;
      const files = await db
        .select({ id: schema.attachments.id })
        .from(schema.attachments)
        .where(inArray(schema.attachments.messageId, ids));
      await despiteDeadlocks(() => db.delete(schema.messages).where(inArray(schema.messages.id, ids)));
      result.messages += ids.length;
      result.files += await removeFiles(files.map((f) => f.id));
      before = ids.at(-1);
    }
    await despiteDeadlocks(() => db.delete(schema.channels).where(eq(schema.channels.id, channel.id)));
  }

  await despiteDeadlocks(() => db.delete(guilds).where(eq(guilds.id, guildId)));
  result.files += await deleteUnusedPictures(pictures);
  log.info('guild purged', { guildId: guildId.toString(), ...result });
  return result;
}

/** So long someone waits for closed servers to be empty. A big one goes on by
 *  itself. */
const EMPTY_WITHIN_MS = 5_000;

export async function emptySoon(closed: Array<{ guildId: bigint; pictures: Set<string | null> }>): Promise<void> {
  const emptied = closed.map(({ guildId, pictures }) =>
    emptyGuild(guildId, pictures).catch((err: unknown) => {
      // finishRemovals takes it up again.
      log.warn('a deleted server is not empty yet', { guildId: guildId.toString(), err });
    }),
  );
  await Promise.race([
    Promise.all(emptied),
    new Promise<void>((resolve) => void setTimeout(resolve, EMPTY_WITHIN_MS).unref()),
  ]);
}

/** Deletes a server with everything in it, to the end. */
export async function purgeGuild(guildId: bigint): Promise<PurgeResult> {
  const closed = await closeGuild(guildId);
  return closed ? emptyGuild(guildId, closed.pictures) : { messages: 0, files: 0 };
}

/** Deleted servers that were still being emptied when that process ended. */
export async function finishRemovals(): Promise<void> {
  const left = await db
    .select({ guildId: schema.guildRemovals.guildId })
    .from(schema.guildRemovals)
    .where(lt(schema.guildRemovals.begunAt, new Date(Date.now() - 60 * 60 * 1000)))
    .orderBy(schema.guildRemovals.begunAt, schema.guildRemovals.guildId);
  for (const { guildId } of left) {
    // None is in the way of the others.
    await emptyGuild(guildId).catch((err: unknown) => log.warn('a deleted server is still not empty', { guildId: guildId.toString(), err }));
  }
}

/** Servers this person deleted back when deletion was only a flag: all that was
 *  in them is still there. Those that are being emptied now go by themselves. */
export async function purgeFlaggedGuilds(ownerId: bigint): Promise<void> {
  const { guilds, guildRemovals } = schema;
  const flagged = await db
    .select({ id: guilds.id })
    .from(guilds)
    .leftJoin(guildRemovals, eq(guildRemovals.guildId, guilds.id))
    .where(and(eq(guilds.ownerId, ownerId), isNotNull(guilds.deletedAt), isNull(guildRemovals.guildId)));
  const closed: Array<{ guildId: bigint; pictures: Set<string | null> }> = [];
  for (const { id: guildId } of flagged) {
    const guild = await closeGuild(guildId);
    if (guild) closed.push({ guildId, pictures: guild.pictures });
  }
  await emptySoon(closed);
}

/**
 * Delete every message this user wrote OUTSIDE a DM, with its attachments.
 * DM channels have `guild_id IS NULL`, which is exactly the line between "their
 * content in someone else's conversation" and "their content in a shared one".
 */
async function purgeServerMessages(userId: bigint): Promise<PurgeResult> {
  let messages = 0;
  const files = new Set<bigint>();

  for (;;) {
    const rows = await db
      .select({ id: schema.messages.id, channelId: schema.messages.channelId })
      .from(schema.messages)
      .innerJoin(schema.channels, eq(schema.channels.id, schema.messages.channelId))
      .where(and(eq(schema.messages.authorId, userId), isNotNull(schema.channels.guildId)))
      .limit(BATCH);
    if (rows.length === 0) break;

    const ids = rows.map((r) => r.id);
    const attachmentRows = await db
      .select({ id: schema.attachments.id })
      .from(schema.attachments)
      .where(inArray(schema.attachments.messageId, ids));
    for (const row of attachmentRows) files.add(row.id);

    // One of these servers may be going away at this moment.
    await despiteDeadlocks(() => db.delete(schema.messages).where(inArray(schema.messages.id, ids)));
    messages += ids.length;
    // A channel whose newest message was theirs keeps a watermark naming a
    // row that is gone: unread forever, and an ack of it 404s. Move it back
    // to what is left, as a delete does. Best-effort: never fail the purge.
    try {
      await rollbackChannelWatermarks([...new Set(rows.map((r) => r.channelId))], ids);
    } catch (err) {
      log.warn('purge: channel watermark rollback failed', { err });
    }
    if (rows.length < BATCH) break;
  }

  const removed = await removeFiles(files);
  return { messages, files: removed };
}

/** Their reactions and votes in servers go with their messages there. The DM
 *  ones stay, for the same reason the DM messages do. */
async function purgeServerActivity(userId: bigint): Promise<PurgeResult> {
  const result = await purgeServerMessages(userId);

  const serverMessageIds = db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .innerJoin(schema.channels, eq(schema.channels.id, schema.messages.channelId))
    .where(isNotNull(schema.channels.guildId));
  await db
    .delete(schema.reactions)
    .where(
      and(
        eq(schema.reactions.userId, userId),
        inArray(schema.reactions.messageId, serverMessageIds),
      ),
    );
  await db.delete(schema.pollVotes).where(eq(schema.pollVotes.userId, userId));
  return result;
}

/**
 * Delete the account: scrub the row to a tombstone, drop every piece of
 * personal data, and purge their server content. DM history stays.
 *
 * The caller is responsible for the things that belong to the request rather
 * than the data: re-auth, closing the user's sockets, revoking sessions and
 * writing the audit entry.
 */
export async function purgeAccount(userId: bigint): Promise<PurgeResult> {
  const [user] = await db
    .select({
      username: schema.users.username,
      avatarUrl: schema.users.avatarUrl,
      bannerUrl: schema.users.bannerUrl,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  if (!user) throw errors.notFound('User');

  const result = await purgeServerActivity(userId);

  const erase = async (tx: Tx) => {
    // ── What others change about the person ──────────────────────────────
    // Before the account row is locked: a block, a ban and a role change take
    // the row they find here first and then insert one that names the
    // account, which waits for that lock. The other way round, each deadlocked
    // with the deletion, and one of the two failed.
    // Of a friendship the other person's row goes first: someone who blocks,
    // accepts or unfriends the account takes their own before this one's.
    const dropTies = async () => {
      await tx.delete(schema.relationships).where(eq(schema.relationships.targetId, userId));
      await tx.delete(schema.relationships).where(eq(schema.relationships.userId, userId));
      await tx.delete(schema.guildMembers).where(eq(schema.guildMembers.userId, userId));
      await tx.delete(schema.memberRoles).where(eq(schema.memberRoles.userId, userId));
    };
    await dropTies();

    // Then the account row before everything of the account's own: the order
    // that takes the two in everywhere else. Taken last, a link opened or a
    // password changed at the same moment deadlocked with the deletion, and a
    // change of address could be stored for an account about to be a
    // tombstone.
    await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for('update');
    // What was added in between. Whatever comes after this waits for the
    // account row and would then stay (tombstones.ts).
    await dropTies();
    // The caller has asked before. Nobody could look after a server that they
    // have got since.
    const [owned] = await tx
      .select({ id: schema.guilds.id })
      .from(schema.guilds)
      .where(and(eq(schema.guilds.ownerId, userId), isNull(schema.guilds.deletedAt)))
      .limit(1);
    if (owned) throw errors.badRequest('This account owns a server by now. Transfer or delete it first.');

    // ── Credentials and devices ──────────────────────────────────────────
    const sessions = await tx
      .delete(schema.sessions)
      .where(eq(schema.sessions.userId, userId))
      .returning({ id: schema.sessions.id, revokedAt: schema.sessions.revokedAt });
    await tx.delete(schema.apnsDeviceTokens).where(eq(schema.apnsDeviceTokens.userId, userId));
    await tx.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, userId));
    // What the caller's revokeAllUserSessions just recorded as dropped (the
    // tombstone row stays, so the foreign key's cascade never runs).
    await tx
      .delete(schema.droppedPushEndpoints)
      .where(eq(schema.droppedPushEndpoints.userId, userId));
    await tx
      .delete(schema.webauthnCredentials)
      .where(eq(schema.webauthnCredentials.userId, userId));
    await tx.delete(schema.userRecoveryCodes).where(eq(schema.userRecoveryCodes.userId, userId));
    await tx.delete(schema.emailVerifications).where(eq(schema.emailVerifications.userId, userId));
    await tx
      .delete(schema.emailChangeRequests)
      .where(eq(schema.emailChangeRequests.userId, userId));
    await tx.delete(schema.passwordResets).where(eq(schema.passwordResets.userId, userId));

    // ── Preferences, activity ────────────────────────────────────────────
    await tx.delete(schema.readStates).where(eq(schema.readStates.userId, userId));
    await tx.delete(schema.savedMessages).where(eq(schema.savedMessages.userId, userId));
    await tx
      .delete(schema.notificationOverrides)
      .where(eq(schema.notificationOverrides.userId, userId));
    await tx
      .delete(schema.dmNotificationPrefs)
      .where(eq(schema.dmNotificationPrefs.userId, userId));
    await tx.delete(schema.dmNicknames).where(eq(schema.dmNicknames.ownerId, userId));
    await tx.delete(schema.userAchievements).where(eq(schema.userAchievements.userId, userId));
    await tx.delete(schema.userVoiceStats).where(eq(schema.userVoiceStats.userId, userId));
    await tx
      .delete(schema.pokes)
      .where(or(eq(schema.pokes.initiatorId, userId), eq(schema.pokes.recipientId, userId)));
    await tx
      .delete(schema.pokeTallies)
      .where(
        or(eq(schema.pokeTallies.initiatorId, userId), eq(schema.pokeTallies.recipientId, userId)),
      );
    await tx
      .delete(schema.messageUserMentions)
      .where(eq(schema.messageUserMentions.userId, userId));
    await tx.delete(schema.subscriptions).where(eq(schema.subscriptions.userId, userId));
    await tx.delete(schema.eventRsvps).where(eq(schema.eventRsvps.userId, userId));
    // Queued sends would otherwise sit in the table (their text is theirs) and
    // be retried against a deleted author until they fail out.
    await tx
      .delete(schema.scheduledMessages)
      .where(eq(schema.scheduledMessages.authorId, userId));

    // ── Live state ───────────────────────────────────────────────────────
    await tx.delete(schema.voiceStates).where(eq(schema.voiceStates.userId, userId));
    await tx.delete(schema.stageParticipants).where(eq(schema.stageParticipants.userId, userId));

    // ── Supervision links (both directions) ──────────────────────────────
    await tx
      .delete(schema.parentChildLinks)
      .where(
        or(
          eq(schema.parentChildLinks.childId, userId),
          eq(schema.parentChildLinks.parentId, userId),
        ),
      );
    await tx.delete(schema.childRestrictions).where(eq(schema.childRestrictions.childId, userId));
    await tx.delete(schema.childWatchWords).where(eq(schema.childWatchWords.childId, userId));
    await tx.delete(schema.childBlockedGuilds).where(eq(schema.childBlockedGuilds.childId, userId));
    // What it asked its guardian for, with the notes, and who asked theirs to
    // be its friend.
    await tx
      .delete(schema.childRequests)
      .where(or(eq(schema.childRequests.childId, userId), eq(schema.childRequests.targetUserId, userId)));
    await tx.delete(schema.flaggedMessages).where(eq(schema.flaggedMessages.childId, userId));

    // ── What servers would have asked of them again ──────────────────────
    await tx.delete(schema.keptRestrictions).where(eq(schema.keptRestrictions.userId, userId));

    // ── The tombstone ────────────────────────────────────────────────────
    // Everything that identifies the person goes; the name stays so their side
    // of a DM still reads as a conversation with someone rather than a blank.
    // The email is rewritten rather than nulled (NOT NULL, and unique) so the
    // address is free for a new signup; tombstoneEmail says why it's random.
    await tx
      .update(schema.users)
      .set({
        deletedAt: new Date(),
        email: tombstoneEmail(userId),
        emailVerified: false,
        emailProvenAt: null,
        passwordHash: '',
        dateOfBirth: null,
        avatarUrl: null,
        bannerUrl: null,
        bio: null,
        avatarDecoration: null,
        customStatus: null,
        customStatusEmoji: null,
        customStatusExpiresAt: null,
        lastSeenAt: null,
        locale: 'en-US',
        isAdmin: false,
        isModerator: false,
        staffColor: null,
        staffGlow: false,
        tagLabel: null,
        tagColor: null,
        totpSecret: null,
        totpEnabled: false,
        totpVerifiedAt: null,
        totpLastStep: null,
        botTokenHash: null,
        botEventUrl: null,
        botEventSecret: null,
        guildOrder: null,
        guildFolders: [],
        voicePrefs: {},
        mentionsClearedMessageId: null,
        publicKey: null,
        bannedAt: null,
        bannedUntil: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.users.id, userId));
    return sessions.filter((session) => session.revokedAt === null);
  };
  // A friend may go at the same moment: then each has a row that the other one
  // waits for.
  const since = await despiteDeadlocks(() => db.transaction(erase));
  // Sessions from after the caller had ended them all.
  if (since.length > 0) {
    await Promise.all(since.map((session) => blacklistSession(session.id)));
    const { forceDisconnectUser } = await import('../gateway/dispatch');
    forceDisconnectUser(userId);
  }

  // Their Zekk Pets. The tombstone keeps the users row, so dm_pets' FK
  // cascade never fires: without this the pet would keep falling asleep and
  // running away in the other person's DM (notices authored by the deleted
  // account), and its name would stay. After the tombstone commit, so an
  // invite racing the purge is either removed here or refused (invitePet
  // reads both users rows FOR SHARE under the pet lock: the tombstone either
  // shows there or waits for the invite's commit, and this read then finds
  // it). Best-effort, like the file cleanup.
  try {
    await dropPetsForUser(userId);
  } catch (err) {
    log.warn('pet cleanup on account deletion failed', {
      userId: userId.toString(),
      err: err instanceof Error ? err.message : String(err),
    });
  }

  result.files += await deleteUnusedPictures([user.avatarUrl, user.bannerUrl]);
  // What was on its way when it began has come in behind us.
  try {
    const late = await purgeServerActivity(userId);
    result.messages += late.messages;
    result.files += late.files;
  } catch (err) {
    log.warn('purge: the last messages of an account were not looked for', { userId: userId.toString(), err });
  }
  return result;
}
