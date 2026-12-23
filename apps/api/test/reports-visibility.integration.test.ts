import { describe, it, expect, afterAll } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { Permissions as P } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { guildsRouter } from '../src/routes/guilds';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import {
  createUser,
  createGuild,
  addMember,
  createRole,
  assignRole,
  createChannel,
  addOverride,
  createMessage,
  cleanupAll,
} from './seed';
import { createReport, listReports } from '../src/services/reports';
import { probeDb, closeDb } from './db-available';

// A report keeps a copy of the reported message. These cover who may make
// that copy (only a member who can read the message where it is) and who may
// read it back (only a moderator who can read that channel), plus the
// channel-level permission behind "resolve and delete".

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping reports-visibility tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/guilds', guildsRouter);

async function tokenFor(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return signAccessToken({ userId, sessionId: session.id });
}
function send(method: string, path: string, token: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const READ = P.VIEW_CHANNEL | P.READ_MESSAGE_HISTORY;

type ReportDTO = { id: string; messageId: string | null; messageContent: string | null; status: string };

async function messageDeletedAt(id: bigint): Promise<Date | null | undefined> {
  const [m] = await db
    .select({ deletedAt: schema.messages.deletedAt })
    .from(schema.messages)
    .where(eq(schema.messages.id, id))
    .limit(1);
  return m?.deletedAt;
}

describe.runIf(dbReady)('reports: message snapshots follow channel access (route)', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('a member cannot report (and so copy) a message in a channel hidden from them', async () => {
    const owner = await createUser();
    const member = await createUser();
    const author = await createUser();
    const g = await createGuild(owner, READ | P.SEND_MESSAGES);
    for (const u of [owner, member, author]) await addMember(g, u);
    const hidden = await createChannel(g);
    await addOverride(hidden, 'role', g, 0n, P.VIEW_CHANNEL);
    const secret = await createMessage(hidden, { authorId: author, content: 'private plans' });
    const token = await tokenFor(member);

    const res = await send('POST', `/guilds/${g}/reports`, token, {
      targetType: 'message',
      messageId: secret.toString(),
      reason: 'spam',
    });
    expect(res.status).toBe(404);
    expect(await listReports(g, { status: 'all' })).toHaveLength(0);

    // Seeing the channel without its history is not enough either.
    const noHistory = await createChannel(g);
    await addOverride(noHistory, 'role', g, 0n, P.READ_MESSAGE_HISTORY);
    const old = await createMessage(noHistory, { authorId: author, content: 'before you came' });
    const res2 = await send('POST', `/guilds/${g}/reports`, token, {
      targetType: 'message',
      messageId: old.toString(),
      reason: 'spam',
    });
    expect(res2.status).toBe(404);

    // A message they can read is reported as before.
    const open = await createChannel(g);
    const visible = await createMessage(open, { authorId: author, content: 'hello' });
    const ok = await send('POST', `/guilds/${g}/reports`, token, {
      targetType: 'message',
      messageId: visible.toString(),
      reason: 'spam',
    });
    expect(ok.status).toBe(201);
    const [row] = await listReports(g, { status: 'all' });
    expect(row?.report.messageContent).toBe('hello');
  });

  it('a deleted or expired message cannot be reported', async () => {
    const owner = await createUser();
    const member = await createUser();
    const author = await createUser();
    const g = await createGuild(owner, READ | P.SEND_MESSAGES);
    for (const u of [owner, member, author]) await addMember(g, u);
    const ch = await createChannel(g);
    const deleted = await createMessage(ch, { authorId: author, content: 'gone', deletedAt: new Date() });
    const expired = await createMessage(ch, {
      authorId: author,
      content: 'expired',
      expiresAt: new Date(Date.now() - 60_000),
    });
    const token = await tokenFor(member);
    for (const id of [deleted, expired]) {
      const res = await send('POST', `/guilds/${g}/reports`, token, {
        targetType: 'message',
        messageId: id.toString(),
        reason: 'spam',
      });
      expect(res.status).toBe(404);
    }
    expect(await listReports(g, { status: 'all' })).toHaveLength(0);
  });

  it('the queue leaves out snapshots from channels the moderator cannot read', async () => {
    const owner = await createUser();
    const kickMod = await createUser();
    const reporter = await createUser();
    const author = await createUser();
    const g = await createGuild(owner, READ | P.SEND_MESSAGES);
    for (const u of [owner, kickMod, reporter, author]) await addMember(g, u);
    const modRole = await createRole(g, P.KICK_MEMBERS, 1);
    await assignRole(g, kickMod, modRole);
    const staff = await createChannel(g);
    await addOverride(staff, 'role', g, 0n, P.VIEW_CHANNEL);
    await addOverride(staff, 'member', reporter, READ, 0n);
    await addOverride(staff, 'member', author, READ | P.SEND_MESSAGES, 0n);
    const msg = await createMessage(staff, { authorId: author, content: 'staff-only words' });

    const filed = await send('POST', `/guilds/${g}/reports`, await tokenFor(reporter), {
      targetType: 'message',
      messageId: msg.toString(),
      reason: 'harassment',
    });
    expect(filed.status).toBe(201);

    const asMod = await send('GET', `/guilds/${g}/reports`, await tokenFor(kickMod));
    expect(asMod.status).toBe(200);
    const modBody = (await asMod.json()) as { reports: ReportDTO[] };
    expect(modBody.reports).toHaveLength(1);
    expect(modBody.reports[0]?.messageId).toBe(msg.toString());
    expect(modBody.reports[0]?.messageContent).toBeNull();

    const asOwner = await send('GET', `/guilds/${g}/reports`, await tokenFor(owner));
    const ownerBody = (await asOwner.json()) as { reports: ReportDTO[] };
    expect(ownerBody.reports[0]?.messageContent).toBe('staff-only words');

    // Resolving it doesn't hand the snapshot back either.
    const reportId = modBody.reports[0]!.id;
    const resolved = await send('PATCH', `/guilds/${g}/reports/${reportId}`, await tokenFor(kickMod), {
      action: 'resolve',
    });
    expect(resolved.status).toBe(200);
    const resolvedBody = (await resolved.json()) as { report: ReportDTO };
    expect(resolvedBody.report.status).toBe('resolved');
    expect(resolvedBody.report.messageContent).toBeNull();
  });

  it('a moderator neither sees nor handles a report about themselves', async () => {
    const owner = await createUser();
    const mod = await createUser();
    const reporter = await createUser();
    const g = await createGuild(owner, READ | P.SEND_MESSAGES);
    for (const u of [owner, mod, reporter]) await addMember(g, u);
    await assignRole(g, mod, await createRole(g, P.KICK_MEMBERS, 1));
    const about = (targetUserId: bigint) =>
      createReport({ guildId: g, reporterId: reporter, targetType: 'user', targetUserId, reason: 'harassment' });
    const [aboutMod, aboutOwner] = [await about(mod), await about(owner)];

    const queue = async (userId: bigint) => {
      const res = await send('GET', `/guilds/${g}/reports`, await tokenFor(userId));
      const body = (await res.json()) as { reports: ReportDTO[]; openCount: number };
      return { ids: body.reports.map((r) => r.id), open: body.openCount };
    };
    expect(await queue(mod)).toEqual({ ids: [String(aboutOwner.id)], open: 1 });
    expect(await queue(owner)).toEqual({ ids: [String(aboutMod.id)], open: 1 });

    const dismiss = async (id: bigint, userId: bigint) =>
      (await send('PATCH', `/guilds/${g}/reports/${id}`, await tokenFor(userId), { action: 'dismiss' })).status;
    expect(await dismiss(aboutMod.id, mod)).toBe(404);
    expect(await dismiss(aboutMod.id, owner)).toBe(200);
  });

  it('resolve-and-delete needs MANAGE_MESSAGES in the message channel itself', async () => {
    const owner = await createUser();
    const mod = await createUser();
    const author = await createUser();
    const g = await createGuild(owner, READ | P.SEND_MESSAGES);
    for (const u of [owner, mod, author]) await addMember(g, u);
    const modRole = await createRole(g, P.MANAGE_MESSAGES, 1);
    await assignRole(g, mod, modRole);
    const ch = await createChannel(g);
    // Guild-wide MANAGE_MESSAGES, taken away in this channel.
    await addOverride(ch, 'role', modRole, 0n, P.MANAGE_MESSAGES);
    const msg = await createMessage(ch, { authorId: author, content: 'bad message' });
    const report = await createReport({
      guildId: g,
      reporterId: owner,
      targetType: 'message',
      targetUserId: author,
      messageId: msg,
      channelId: ch,
      messageContent: 'bad message',
      reason: 'spam',
    });

    const denied = await send('PATCH', `/guilds/${g}/reports/${report.id}`, await tokenFor(mod), {
      action: 'resolve',
      moderation: 'delete_message',
    });
    expect(denied.status).toBe(403);
    expect(await messageDeletedAt(msg)).toBeNull();
    const [row] = await listReports(g, { status: 'all' });
    expect(row?.report.status).toBe('open');

    // The owner can, as before.
    const ok = await send('PATCH', `/guilds/${g}/reports/${report.id}`, await tokenFor(owner), {
      action: 'resolve',
      moderation: 'delete_message',
    });
    expect(ok.status).toBe(200);
    expect(await messageDeletedAt(msg)).not.toBeNull();
  });

  it('resolve-and-delete on a message that is already gone still resolves the report', async () => {
    const owner = await createUser();
    const author = await createUser();
    const g = await createGuild(owner, READ | P.SEND_MESSAGES);
    for (const u of [owner, author]) await addMember(g, u);
    const ch = await createChannel(g);
    const msg = await createMessage(ch, { authorId: author, content: 'bad message' });
    const report = await createReport({
      guildId: g,
      reporterId: owner,
      targetType: 'message',
      targetUserId: author,
      messageId: msg,
      channelId: ch,
      messageContent: 'bad message',
      reason: 'spam',
    });
    // The author deleted it after it was reported.
    await db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, msg));

    const res = await send('PATCH', `/guilds/${g}/reports/${report.id}`, await tokenFor(owner), {
      action: 'resolve',
      moderation: 'delete_message',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { report: ReportDTO };
    expect(body.report.status).toBe('resolved');
    // The snapshot is still there for the owner.
    expect(body.report.messageContent).toBe('bad message');
  });
});
