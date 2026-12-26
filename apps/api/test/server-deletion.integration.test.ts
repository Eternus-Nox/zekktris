/**
 * Deleting a server: it is gone for everyone at once, and then emptied in small
 * steps, so that nobody else waits for a big one (services/purge.ts).
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_EVERYONE_PERMISSIONS } from '@zekktris/shared/permissions';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { eventBus, setEventBus } from '../src/gateway/bus';
import { createApp } from '../src/server';
import { joinPublic } from '../src/services/discovery';
import { deleteGuild } from '../src/services/guilds';
import { acceptInvite, joinGuildByApproval } from '../src/services/invites';
import { addMemberRole, removeMemberRole, setMemberRoles } from '../src/services/members';
import { closeGuild, emptyGuild, finishRemovals, purgeFlaggedGuilds, purgeGuild } from '../src/services/purge';
import { nextSnowflake } from '../src/snowflake';
import { addMember, cleanupAll, createChannel, createGuild, createMessage, createRole, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = createApp();

async function request(method: string, path: string, userId: bigint, body?: object) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const authorization = `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
  const headers = { authorization, 'content-type': 'application/json' };
  const res = await app.request(`/api/v1${path}`, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function server() {
  const [owner, person] = [await createUser(), await createUser()];
  const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
  for (const id of [owner, person]) await addMember(guildId, id);
  return { owner, person, guildId, channelId: await createChannel(guildId) };
}
const isThere = async (guildId: bigint) =>
  (await db.$count(schema.guilds, eq(schema.guilds.id, guildId))) > 0;

describe.runIf(dbReady)('deleting a server', () => {
  const before = { bus: eventBus(), uploads: env.UPLOAD_DIR };
  const uploads = join(tmpdir(), `zk-deletion-${process.pid}`);
  let told: string[];

  beforeEach(() => {
    told = [];
    setEventBus({ publish: (e) => void told.push(e.t), publishRemote: () => {}, subscribe: () => () => {} });
    env.UPLOAD_DIR = uploads;
  });
  afterEach(() => {
    setEventBus(before.bus);
    env.UPLOAD_DIR = before.uploads;
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    rmSync(uploads, { recursive: true, force: true });
    await cleanupAll();
    await closeDb();
  });

  it('is gone for everyone before it is empty', async () => {
    const { owner, person, guildId, channelId } = await server();
    const messageId = await createMessage(channelId, { authorId: person, content: 'hello' });
    const call = await createChannel(guildId, { type: 'guild_voice' });
    await db.insert(schema.voiceStates).values({ userId: person, guildId, channelId: call, sessionId: 's' });
    await db.update(schema.guilds).set({ discoverable: true }).where(eq(schema.guilds.id, guildId));
    const code = `gone-${guildId}`;
    await db.insert(schema.invites).values({ code, guildId, channelId, inviterId: owner });
    const hook = (await request('POST', `/channels/${channelId}/webhooks`, owner, { name: 'News' })).body.webhook;
    const post = () =>
      app.request(`/api/webhooks/${hook.id}/${hook.token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'news' }),
      });
    expect((await post()).status).toBeLessThan(300);
    const other = await server();

    let deletion!: ReturnType<typeof request>;
    await db.transaction(async (tx) => {
      // Holds up the emptying, as a big server would.
      await tx.select().from(schema.messages).where(eq(schema.messages.id, messageId)).for('update');
      told.length = 0;
      deletion = request('DELETE', `/guilds/${guildId}`, owner);
      await vi.waitFor(() => expect(told).toContain('GUILD_DELETE'), 2000);

      for (const userId of [owner, person]) {
        expect((await request('GET', '/guilds', userId)).body.guilds).toEqual([]);
        expect((await request('GET', `/channels/${channelId}/messages`, userId)).status).toBe(404);
        expect((await request('GET', `/guilds/${guildId}/channels`, userId)).status).toBe(404);
        expect((await request('POST', `/invites/${code}`, userId)).status).toBe(404);
        expect((await request('POST', `/guilds/${guildId}/discovery/join`, userId)).status).toBe(404);
      }
      expect((await request('PATCH', `/guilds/${guildId}`, owner, { name: 'Mine' })).status).toBe(403);
      expect((await request('DELETE', `/guilds/${guildId}`, owner)).status).toBe(404);
      expect((await post()).status).toBe(401);
      expect(await db.$count(schema.voiceStates, eq(schema.voiceStates.guildId, guildId))).toBe(0);
      expect(await isThere(guildId)).toBe(true);
      // Elsewhere life goes on.
      const { status } = await request('POST', `/channels/${other.channelId}/messages`, other.person, { content: 'hi' });
      expect(status).toBe(201);
    });
    expect((await deletion).status).toBe(200);
    expect(await isThere(guildId)).toBe(false);
    expect(await isThere(other.guildId)).toBe(true);
    expect(told.filter((t) => t === 'VOICE_STATE_UPDATE' || t === 'GUILD_DELETE')).toEqual([
      'VOICE_STATE_UPDATE',
      'GUILD_DELETE',
    ]);
    const [note] = await db.select().from(schema.securityEvents).where(eq(schema.securityEvents.actorId, owner));
    expect(note).toMatchObject({ kind: 'guild_self_delete', guildId: null, guildName: 'Seed Guild' });
  });

  it('is answered after five seconds, and the rest goes on', async () => {
    const { person, guildId, channelId } = await server();
    const messageId = await createMessage(channelId, { authorId: person });
    const real = setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) =>
      real(run, ms === 5_000 ? 20 : ms)) as typeof setTimeout);
    await db.transaction(async (tx) => {
      await tx.select().from(schema.messages).where(eq(schema.messages.id, messageId)).for('update');
      await deleteGuild(guildId);
      expect(await isThere(guildId)).toBe(true);
    });
    await expect.poll(() => isThere(guildId)).toBe(false);
  });

  it('takes everything along: threads, replies, files on disk, in as many steps as it needs', async () => {
    const { person, guildId, channelId } = await server();
    const threadId = nextSnowflake();
    await db.insert(schema.channels).values({ id: threadId, type: 'public_thread', guildId, parentId: channelId });
    const other = await server();
    const stays = await createMessage(other.channelId, { authorId: person });

    // More than two steps in one channel, each message an answer to the one before.
    const ids = Array.from({ length: 1201 }, () => nextSnowflake());
    await db.insert(schema.messages).values(
      ids.map((id, n) => ({ id, channelId: n % 6 ? channelId : threadId, authorId: person, replyToId: ids[n - 1] ?? null })),
    );
    const file = (id: bigint) => join(uploads, id.toString());
    const photo = async (messageId: bigint) => {
      const id = nextSnowflake();
      mkdirSync(file(id), { recursive: true });
      writeFileSync(join(file(id), 'a.png'), 'picture');
      await db
        .insert(schema.attachments)
        .values({ id, messageId, filename: 'a.png', contentType: 'image/png', size: 7, url: `/cdn/${id}/a.png` });
      return id;
    };
    const photos = [await photo(ids[0]!), await photo(ids[600]!), await photo(ids.at(-1)!)];
    const kept = await photo(stays);
    const face = await photo(ids[1]!);
    await db.delete(schema.attachments).where(eq(schema.attachments.id, face));
    await db.update(schema.guildMembers).set({ avatarUrl: `/cdn/${face}/a.png` }).where(eq(schema.guildMembers.guildId, guildId));

    expect(await purgeGuild(guildId)).toEqual({ messages: 1201, files: 4 });
    expect(await isThere(guildId)).toBe(false);
    expect(await db.$count(schema.channels, inArray(schema.channels.id, [channelId, threadId]))).toBe(0);
    expect(await db.$count(schema.messages, inArray(schema.messages.id, ids))).toBe(0);
    for (const id of [...photos, face]) expect(existsSync(file(id))).toBe(false);
    expect(existsSync(file(kept))).toBe(true);
    expect(await db.$count(schema.messages, eq(schema.messages.id, stays))).toBe(1);
  });

  it('leaves its name with the reports and the events that stay', async () => {
    const [{ person, guildId }, other] = [await server(), await server()];
    await db.update(schema.guilds).set({ name: 'Gone Fishing' }).where(eq(schema.guilds.id, guildId));
    const [report, event, elsewhere] = [nextSnowflake(), nextSnowflake(), nextSnowflake()];
    const about = { targetUserId: person, targetType: 'user' as const, reason: 'spam' };
    await db.insert(schema.reports).values([{ ...about, id: report, guildId }, { ...about, id: elsewhere, guildId: other.guildId }]);
    const seen = { kind: 'spam_limited', userId: person, detail: 'fast' };
    await db.insert(schema.securityEvents).values([{ ...seen, id: event, guildId }, { ...seen, id: elsewhere, guildId: other.guildId }]);
    await purgeGuild(guildId);
    for (const [table, id] of [[schema.reports, report], [schema.securityEvents, event]] as const) {
      const rows = await db.select().from(table).where(inArray(table.id, [id, elsewhere])).orderBy(table.id);
      expect(rows).toMatchObject([
        { guildId: null, guildName: 'Gone Fishing' },
        { guildId: other.guildId, guildName: null },
      ]);
    }
    await db.delete(schema.securityEvents).where(inArray(schema.securityEvents.id, [event, elsewhere]));
    await db.delete(schema.reports).where(eq(schema.reports.id, report));
  });

  it('is finished later when the process ended in between, but only what was begun', async () => {
    const [half, now, flagged] = [await server(), await server(), await server()];
    for (const { guildId, channelId, person } of [half, now, flagged]) {
      await createMessage(channelId, { authorId: person });
      if (guildId !== flagged.guildId) await closeGuild(guildId);
    }
    const { guildId: gone, deletedAt } = { guildId: schema.guildRemovals.guildId, deletedAt: new Date('2024-01-01') };
    const ago = (minutes: number) => ({ begunAt: new Date(Date.now() - minutes * 60_000) });
    await db.update(schema.guildRemovals).set(ago(70)).where(eq(gone, half.guildId));
    await db.update(schema.guildRemovals).set(ago(50)).where(eq(gone, now.guildId));
    // From when a deletion was only a flag. Its members are still there too.
    await db.update(schema.guilds).set({ deletedAt }).where(eq(schema.guilds.id, flagged.guildId));

    await finishRemovals();
    const left = () => Promise.all([half, now, flagged].map((s) => isThere(s.guildId)));
    expect(await left()).toEqual([false, true, true]);
    // Of one owner at a time, and not what they still have.
    await purgeFlaggedGuilds(now.owner);
    expect(await left()).toEqual([false, true, true]);
    const open = await createGuild(flagged.owner);
    await purgeFlaggedGuilds(flagged.owner);
    expect(await left()).toEqual([false, true, false]);
    expect(await isThere(open)).toBe(true);
    await emptyGuild(now.guildId);
    expect(await left()).toEqual([false, false, false]);
  });

  it('is done once when two ask for it, and taken up again when it failed', async () => {
    const { person, guildId, channelId } = await server();
    await createMessage(channelId, { authorId: person });
    const both = await Promise.allSettled([deleteGuild(guildId), deleteGuild(guildId)]);
    expect(both.map((d) => d.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(told.filter((t) => t === 'GUILD_DELETE')).toHaveLength(1);

    const next = await server();
    await createMessage(next.channelId, { authorId: next.person });
    await closeGuild(next.guildId);
    vi.spyOn(db, 'select').mockImplementationOnce(() => {
      throw new Error('CONNECTION_ENDED');
    });
    const failed = await Promise.allSettled([emptyGuild(next.guildId), emptyGuild(next.guildId)]);
    expect(failed.map((d) => d.status)).toEqual(['rejected', 'rejected']);
    const [a, b] = await Promise.all([emptyGuild(next.guildId), emptyGuild(next.guildId)]);
    expect([a, b]).toEqual([{ messages: 1, files: 0 }, { messages: 1, files: 0 }]);
    expect(await isThere(next.guildId)).toBe(false);
  });

  // Each holds one thing and wants what the other has: Postgres stops the one
  // that has been waiting for a second, and that is the deletion.
  it('goes on when it gets in the way of someone else', async () => {
    const { person, guildId, channelId } = await server();
    const ids = [await createMessage(channelId), await createMessage(channelId), await createMessage(channelId)];
    const { guilds, guildMembers, messages } = schema;
    const clash = async (begin: () => Promise<unknown>, first: (tx: any) => Promise<unknown>, then: (tx: any) => Promise<unknown>) => {
      let deletion!: Promise<unknown>;
      await db.transaction(async (tx) => {
        await first(tx);
        deletion = begin();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await then(tx);
      });
      await deletion;
    };
    await clash(
      () => closeGuild(guildId),
      (tx) => tx.select().from(guildMembers).where(eq(guildMembers.userId, person)).for('update'),
      (tx) => tx.select().from(guilds).where(eq(guilds.id, guildId)).for('update'),
    );
    expect(await db.$count(guildMembers, eq(guildMembers.guildId, guildId))).toBe(0);
    // The one in the middle: whichever way the deletion goes, it has another by then.
    await clash(
      () => emptyGuild(guildId),
      (tx) => tx.select().from(messages).where(eq(messages.id, ids[1]!)).for('update'),
      (tx) => tx.select().from(messages).where(inArray(messages.id, ids)).for('update'),
    );
    expect(await isThere(guildId)).toBe(false);
  });

  it('nobody is left in it who came in at that moment', async () => {
    for (let n = 0; n < 45; n++) {
      const { owner, guildId, channelId } = await server();
      await db.update(schema.guilds).set({ discoverable: true }).where(eq(schema.guilds.id, guildId));
      const code = `late-${guildId}`;
      await db.insert(schema.invites).values({ code, guildId, channelId, inviterId: owner });
      const person = await createUser();
      const join = [
        () => acceptInvite(code, person),
        () => joinPublic({ guildId, userId: person }),
        () => joinGuildByApproval(guildId, person),
      ][n % 3]!;
      const close = async () => {
        await new Promise((resolve) => setTimeout(resolve, n % 9));
        return closeGuild(guildId);
      };
      const [joined, closed] = await Promise.allSettled([join(), close()]);
      expect(await db.$count(schema.guildMembers, eq(schema.guildMembers.guildId, guildId)), `round ${n}`).toBe(0);
      // Who did come in is told that it is gone.
      const members = closed.status === 'fulfilled' ? closed.value!.memberIds : [];
      expect(members.includes(person), `round ${n}`).toBe(joined.status === 'fulfilled');
    }
  });

  it('does not clash with roles that are given and taken', async () => {
    for (let n = 0; n < 12; n++) {
      const { owner, person, guildId } = await server();
      const roles = [await createRole(guildId, 0n), await createRole(guildId, 0n)];
      const [a, b] = roles as [bigint, bigint];
      const change = { guildId, userId: person, actorId: owner };
      const done = await Promise.allSettled([
        ...roles.map((roleId) => addMemberRole({ ...change, roleId })),
        setMemberRoles({ ...change, add: [b], remove: [a] }),
        ...roles.map((roleId) => removeMemberRole({ ...change, roleId })),
        purgeGuild(guildId),
        setMemberRoles({ ...change, add: [a], remove: [b] }),
      ]);
      const failed = done.flatMap((d) => (d.status === 'rejected' ? [d.reason] : []));
      expect(failed.map((e) => e.code).filter((code) => code !== 'NOT_FOUND' && code !== '23503'), `round ${n}`).toEqual([]);
      expect(await isThere(guildId)).toBe(false);
    }
  });
});
