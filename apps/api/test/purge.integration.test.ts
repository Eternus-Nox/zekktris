/**
 * Deleting a server or an account removes the content.
 *
 * Both used to leave it behind: `deleteGuild` only set `deleted_at`, and
 * account deletion kept every message the person wrote (author_id is ON DELETE
 * SET NULL). These tests pin the three rules the purge is built on — servers go
 * completely, DM history survives an account deletion under the old username,
 * and moderation records outlive both.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import {
  createUser,
  createGuild,
  createChannel,
  createMessage,
  createDmChannel,
  createRole,
  addMember,
  cleanupAll,
} from './seed';
import { probeDb, closeDb } from './db-available';
import { purgeAccount, purgeGuild } from '../src/services/purge';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping purge tests — no database reachable');
}

async function guildExists(id: bigint): Promise<boolean> {
  const rows = await db
    .select({ id: schema.guilds.id })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, id));
  return rows.length > 0;
}
async function channelExists(id: bigint): Promise<boolean> {
  const rows = await db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(eq(schema.channels.id, id));
  return rows.length > 0;
}
async function messageExists(id: bigint): Promise<boolean> {
  const rows = await db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(eq(schema.messages.id, id));
  return rows.length > 0;
}

describe.runIf(dbReady)('purge', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  // A ban, a role change and a block each take a row of the person's first and
  // then add one that names the account. The deletion took the account first
  // and then waited for that row: a deadlock, and one of the two failed.
  it('an account can be deleted while someone else bans it, gives it a role or blocks it', async () => {
    const other = await createUser();
    const guildId = await createGuild(other);
    const roleId = await createRole(guildId, 0n);
    type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
    const { bans, guildMembers, memberRoles, relationships } = schema;
    const actions: Record<string, [(tx: Tx, u: bigint) => Promise<unknown>, (tx: Tx, u: bigint) => Promise<unknown>]> = {
      'services/bans.ts banMember': [
        (tx, u) => tx.delete(guildMembers).where(eq(guildMembers.userId, u)),
        (tx, u) => tx.insert(bans).values({ guildId, userId: u, moderatorId: other }),
      ],
      'services/members.ts setMemberRoles': [
        (tx, u) => tx.select().from(guildMembers).where(eq(guildMembers.userId, u)).for('update'),
        (tx, u) => tx.insert(memberRoles).values({ guildId, userId: u, roleId }),
      ],
      'services/relationships.ts blockUser': [
        (tx, u) => tx.delete(relationships).where(eq(relationships.targetId, u)),
        (tx, u) => tx.insert(relationships).values({ userId: other, targetId: u, type: 'blocked' }),
      ],
    };
    for (const [name, [first, then]] of Object.entries(actions)) {
      const user = await createUser();
      await addMember(guildId, user);
      await db.insert(relationships).values({ userId: other, targetId: user, type: 'friend' });
      let deletion!: Promise<unknown>;
      await db.transaction(async (tx) => {
        await first(tx, user);
        deletion = purgeAccount(user);
        await new Promise((r) => setTimeout(r, 150));
        await then(tx, user);
      });
      await deletion;
      const [row] = await db.select().from(schema.users).where(eq(schema.users.id, user));
      expect(row!.deletedAt, name).not.toBeNull();
      for (const t of [guildMembers, memberRoles]) {
        expect(await db.select().from(t).where(eq(t.userId, user)), name).toEqual([]);
      }
      expect(await db.select().from(relationships).where(eq(relationships.targetId, user)), name).toEqual([]);
    }
  });

  // A friendship is two rows. The other person's request takes their own row
  // first, whichever way round the two were written; the deletion took them as
  // they lay in the table.
  it('nor does it clash with a friend who blocks, accepts or unfriends the account', async () => {
    const { relationships } = schema;
    for (const accountFirst of [true, false]) {
      const [user, friend] = [await createUser(), await createUser()];
      const rows = [
        { userId: user, targetId: friend, type: 'friend' as const },
        { userId: friend, targetId: user, type: 'friend' as const },
      ];
      for (const row of accountFirst ? rows : rows.reverse()) await db.insert(relationships).values(row);
      let deletion!: Promise<unknown>;
      await db.transaction(async (tx) => {
        const drop = (a: bigint, b: bigint) =>
          tx.delete(relationships).where(and(eq(relationships.userId, a), eq(relationships.targetId, b)));
        await drop(friend, user);
        deletion = purgeAccount(user);
        await new Promise((r) => setTimeout(r, 150));
        await drop(user, friend);
      });
      await deletion;
      const [row] = await db.select().from(schema.users).where(eq(schema.users.id, user));
      expect(row!.deletedAt).not.toBeNull();
    }
  });

  it('a purged server takes its channels and messages with it', async () => {
    const owner = await createUser();
    const guildId = await createGuild(owner);
    const channelId = await createChannel(guildId);
    const messageId = await createMessage(channelId, { authorId: owner, content: 'hello' });

    await purgeGuild(guildId);

    expect(await guildExists(guildId)).toBe(false);
    expect(await channelExists(channelId)).toBe(false);
    expect(await messageExists(messageId)).toBe(false);
  });

  it('keeps the report when the server it was filed in is purged', async () => {
    const owner = await createUser();
    const guildId = await createGuild(owner);
    const reportId = nextSnowflake();
    await db.insert(schema.reports).values({
      id: reportId,
      guildId,
      reporterId: owner,
      targetType: 'message',
      targetUserId: owner,
      messageContent: 'the reported text',
      reason: 'harassment',
    });

    await purgeGuild(guildId);

    const [report] = await db
      .select()
      .from(schema.reports)
      .where(eq(schema.reports.id, reportId));
    expect(report).toBeTruthy();
    // The server is gone, so the id must be — but the record of what happened,
    // and where, survives. Deleting a server can't erase the evidence.
    expect(report!.guildId).toBeNull();
    expect(report!.guildName).toBe('Seed Guild');
    expect(report!.messageContent).toBe('the reported text');
    await db.delete(schema.reports).where(eq(schema.reports.id, reportId));
  });

  it('deletes server messages but keeps DM history, still under the old name', async () => {
    const leaver = await createUser();
    const friend = await createUser();
    const guildId = await createGuild(friend);
    await addMember(guildId, leaver);
    const channelId = await createChannel(guildId);
    const serverMsg = await createMessage(channelId, { authorId: leaver, content: 'in a server' });
    const dmChannel = await createDmChannel([leaver, friend]);
    const dmMsg = await createMessage(dmChannel, { authorId: leaver, content: 'in a dm' });

    const [before] = await db
      .select({ username: schema.users.username })
      .from(schema.users)
      .where(eq(schema.users.id, leaver));

    await purgeAccount(leaver);

    expect(await messageExists(serverMsg)).toBe(false);

    const [dm] = await db.select().from(schema.messages).where(eq(schema.messages.id, dmMsg));
    expect(dm!.content).toBe('in a dm');
    // Still attributed: the tombstone keeps the author resolvable, which is the
    // whole reason the row survives.
    expect(dm!.authorId).toBe(leaver);

    const [tomb] = await db.select().from(schema.users).where(eq(schema.users.id, leaver));
    expect(tomb!.username).toBe(before!.username);
    expect(tomb!.deletedAt).not.toBeNull();
  });

  it("rolls back a channel's watermark that named a purged message", async () => {
    const leaver = await createUser();
    const friend = await createUser();
    const guildId = await createGuild(friend);
    await addMember(guildId, leaver);
    const general = await createChannel(guildId);
    const kept = await createMessage(general, { authorId: friend, content: 'before the spam' });
    await createMessage(general, { authorId: leaver, content: 'older spam' });
    const spam = await createMessage(general, { authorId: leaver, content: '@everyone spam' });
    // A channel only they wrote in, and one where their message isn't the newest.
    const theirs = await createChannel(guildId);
    const alone = await createMessage(theirs, { authorId: leaver, content: 'alone' });
    const busy = await createChannel(guildId);
    await createMessage(busy, { authorId: leaver, content: 'mid-history' });
    const newest = await createMessage(busy, { authorId: friend, content: 'newest' });
    const setWatermark = (ch: bigint, id: bigint) =>
      db.update(schema.channels).set({ lastMessageId: id }).where(eq(schema.channels.id, ch));
    await setWatermark(general, spam);
    await setWatermark(theirs, alone);
    await setWatermark(busy, newest);

    await purgeAccount(leaver);

    const watermark = async (ch: bigint) => {
      const [r] = await db
        .select({ w: schema.channels.lastMessageId })
        .from(schema.channels)
        .where(eq(schema.channels.id, ch));
      return r!.w;
    };
    expect(await messageExists(spam)).toBe(false);
    expect(await watermark(general)).toBe(kept);
    expect(await watermark(theirs)).toBeNull();
    expect(await watermark(busy)).toBe(newest);
  });

  it('scrubs the account down to the name', async () => {
    const uid = await createUser();
    await db
      .update(schema.users)
      .set({ avatarUrl: '/cdn/123/a.png', bio: 'about me', isAdmin: true, totpEnabled: true })
      .where(eq(schema.users.id, uid));

    await purgeAccount(uid);

    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, uid));
    expect(row!.email).not.toMatch(/test\.local/);
    expect(row!.passwordHash).toBe('');
    expect(row!.avatarUrl).toBeNull();
    expect(row!.bio).toBeNull();
    expect(row!.isAdmin).toBe(false);
    expect(row!.totpEnabled).toBe(false);
    // The name is deliberately kept — see the DM test above.
    expect(row!.username).toBeTruthy();
  });

  it('removes the account from every server it was in', async () => {
    const owner = await createUser();
    const member = await createUser();
    const guildId = await createGuild(owner);
    await addMember(guildId, member);

    await purgeAccount(member);

    const rows = await db
      .select({ userId: schema.guildMembers.userId })
      .from(schema.guildMembers)
      .where(eq(schema.guildMembers.userId, member));
    expect(rows).toHaveLength(0);
  });

  it('drops the account\'s queued scheduled messages', async () => {
    const uid = await createUser();
    const peer = await createUser();
    const dm = await createDmChannel([uid, peer]);
    await db.insert(schema.scheduledMessages).values({
      id: nextSnowflake(),
      authorId: uid,
      channelId: dm,
      content: 'later',
      scheduledFor: new Date(Date.now() + 3600_000),
    });

    await purgeAccount(uid);

    const rows = await db
      .select({ id: schema.scheduledMessages.id })
      .from(schema.scheduledMessages)
      .where(eq(schema.scheduledMessages.authorId, uid));
    expect(rows).toHaveLength(0);
  });
});
