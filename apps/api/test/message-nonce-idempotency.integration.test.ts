/**
 * Idempotent message sends: POST /channels/:id/messages with a nonce it has
 * already stored (same sender, same channel) answers with the message the
 * first request stored, and stores, broadcasts and pushes nothing again.
 *
 * The bug this pins: a send whose request reached the server but whose answer
 * was lost (a Wi-Fi to cellular handoff, a dropped tunnel connection) was sent
 * again with the same nonce — by the iPhone app's automatic replay of a
 * request that failed with "network connection lost", by Android's or the
 * browser's HTTP stack, or by Retry — and every repeat was stored as a new
 * message: the recipient saw it twice and got two notifications.
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, client, schema } from '../src/db';
import { messagesRouter } from '../src/routes/messages';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import * as messages from '../src/services/messages';
import * as push from '../src/services/push';
import * as dispatch from '../src/gateway/dispatch';
import * as uploads from '../src/services/uploads';
import * as bots from '../src/services/bots';
import * as polls from '../src/services/polls';
import * as readStates from '../src/services/readStates';
import { nextSnowflake } from '../src/snowflake';
import {
  createUser,
  createGuild,
  addMember,
  createChannel,
  createDmChannel,
  cleanupAll,
  Permissions as P,
} from './seed';
import { probeDb, closeDb } from './db-available';
import { canShrinkPictures } from '../src/lib/media';
import { png as makePng } from './helpers/pictures';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping message nonce idempotency tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/channels', messagesRouter);

const MEMBER = P.VIEW_CHANNEL | P.SEND_MESSAGES | P.READ_MESSAGE_HISTORY | P.ATTACH_FILES;

async function bearer(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
}

type Sent = { status: number; json: Record<string, unknown> | null; message: Record<string, unknown> | null };

async function post(authorization: string, channelId: bigint, body: Record<string, unknown>): Promise<Sent> {
  const res = await app.request(`/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: res.status, json, message: (json?.message as Record<string, unknown>) ?? null };
}

async function postFile(authorization: string, channelId: bigint, payload: Record<string, unknown>): Promise<Sent> {
  const fd = new FormData();
  fd.append('payload_json', JSON.stringify(payload));
  fd.append('files[0]', new File([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])], 'notes.txt', { type: 'text/plain' }));
  const res = await app.request(`/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { authorization },
    body: fd,
  });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: res.status, json, message: (json?.message as Record<string, unknown>) ?? null };
}

async function postImage(authorization: string, channelId: bigint, payload: Record<string, unknown>): Promise<Sent> {
  const png = makePng(64, 48);
  const fd = new FormData();
  fd.append('payload_json', JSON.stringify(payload));
  fd.append('files[0]', new File([new Uint8Array(png)], 'photo.png', { type: 'image/png' }));
  const res = await app.request(`/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { authorization },
    body: fd,
  });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: res.status, json, message: (json?.message as Record<string, unknown>) ?? null };
}

async function rowsIn(channelId: bigint) {
  return db
    .select({
      id: schema.messages.id,
      nonce: schema.messages.clientNonce,
      authorId: schema.messages.authorId,
      deletedAt: schema.messages.deletedAt,
    })
    .from(schema.messages)
    .where(eq(schema.messages.channelId, channelId));
}

async function addRepeatRule(guildId: bigint): Promise<void> {
  const id = nextSnowflake();
  automodRuleIds.push(id);
  await db.insert(schema.automodRules).values({
    id,
    guildId,
    name: 'No repeats',
    ruleType: 'repeat_message',
    threshold: 2,
    windowSeconds: 300,
    action: 'block_and_timeout',
    timeoutSeconds: 600,
  });
}

async function timedOutUntil(guildId: bigint, userId: bigint): Promise<Date | null> {
  const [row] = await db
    .select({ until: schema.guildMembers.communicationDisabledUntil })
    .from(schema.guildMembers)
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)));
  return row!.until;
}

const botIds: bigint[] = [];
const automodRuleIds: bigint[] = [];

describe.runIf(dbReady)('idempotent message sends (nonce)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await cleanupAll();
    // Bots aren't tracked by the seed helpers; their guild (and its channels'
    // messages) went with cleanupAll.
    if (botIds.length) await db.delete(schema.users).where(inArray(schema.users.id, botIds));
    if (automodRuleIds.length) {
      await db.delete(schema.automodRules).where(inArray(schema.automodRules.id, automodRuleIds));
    }
    await closeDb();
  });

  it('a repeated send is answered with the stored message: one row, one broadcast, one push', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    const broadcasts = vi.spyOn(dispatch, 'messageCreate');
    const pushes = vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    const first = await post(auth, dm, { content: 'hello once', nonce: 'nonce-1' });
    expect(first.status).toBe(201);
    expect(first.message!.nonce).toBe('nonce-1');
    await vi.waitFor(() => expect(pushes).toHaveBeenCalledTimes(1));

    const again = await post(auth, dm, { content: 'hello once', nonce: 'nonce-1' });
    expect(again.status).toBe(201);
    // The same message, as the sender's app needs it to settle its bubble:
    // the stored id, the text, the author, and the nonce it sent.
    expect(again.message!.id).toBe(first.message!.id);
    expect(again.message!.content).toBe('hello once');
    expect(again.message!.nonce).toBe('nonce-1');
    expect((again.message!.author as Record<string, unknown>).id).toBe(a.toString());

    const rows = await rowsIn(dm);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.nonce).toBe('nonce-1');
    expect(broadcasts).toHaveBeenCalledTimes(1);

    // A different send afterwards pushes normally. Its push is the second and
    // last one: the repeat started none (each push carries its message's
    // collapse id, so a stray one would show here).
    const next = await post(auth, dm, { content: 'and again', nonce: 'nonce-2' });
    expect(next.status).toBe(201);
    expect(next.message!.id).not.toBe(first.message!.id);
    await vi.waitFor(() => expect(pushes).toHaveBeenCalledTimes(2));
    const collapseIds = pushes.mock.calls.map(([targets, payloadFor]) => payloadFor(targets[0]!).collapseId);
    expect(collapseIds).toEqual([`msg-${first.message!.id}`, `msg-${next.message!.id}`]);
    expect(broadcasts).toHaveBeenCalledTimes(2);
  });

  it('two copies of one send racing each other store one message, and both get it', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    for (let i = 0; i < 4; i++) {
      const nonce = `race-${i}`;
      const [x, y] = await Promise.all([
        post(auth, dm, { content: `racing ${i}`, nonce }),
        post(auth, dm, { content: `racing ${i}`, nonce }),
      ]);
      expect([x.status, y.status]).toEqual([201, 201]);
      expect(x.message!.id).toBe(y.message!.id);
    }
    expect(await rowsIn(dm)).toHaveLength(4);
  });

  it('a repeat that passes the early check (first attempt still in flight) is caught by the unique index', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    const first = await post(auth, dm, { content: 'in flight', nonce: 'late-1' });
    expect(first.status).toBe(201);

    // The early lookup misses (as when the first attempt hasn't committed),
    // so the repeat reaches the insert, which stores nothing; the route then
    // answers with the stored message.
    const lookup = vi.spyOn(messages, 'findMessageByClientNonce').mockResolvedValueOnce(null);
    const broadcasts = vi.spyOn(dispatch, 'messageCreate');
    const again = await post(auth, dm, { content: 'in flight', nonce: 'late-1' });
    expect(again.status).toBe(201);
    expect(again.message!.id).toBe(first.message!.id);
    // The early check, the catch, then the answer's second look (still there).
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(broadcasts).not.toHaveBeenCalled();
    expect(await rowsIn(dm)).toHaveLength(1);
  });

  it('createMessage with a stored nonce writes nothing and throws DuplicateSendError', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const input = { channelId: dm, authorId: a, guildId: null, allowEveryoneMention: false, clientNonce: 'svc-1' };
    const created = await messages.createMessage({ ...input, content: 'stored' });
    const [before] = await db
      .select({ last: schema.channels.lastMessageId })
      .from(schema.channels)
      .where(eq(schema.channels.id, dm));

    await expect(messages.createMessage({ ...input, content: 'stored' })).rejects.toBeInstanceOf(
      messages.DuplicateSendError,
    );
    const [after] = await db
      .select({ last: schema.channels.lastMessageId })
      .from(schema.channels)
      .where(eq(schema.channels.id, dm));
    expect(after!.last).toBe(before!.last);
    expect(after!.last).toBe(created.message.id);
    expect(await rowsIn(dm)).toHaveLength(1);

    // Concurrently: exactly one stores, the other is the duplicate.
    const settled = await Promise.allSettled([
      messages.createMessage({ ...input, clientNonce: 'svc-2', content: 'x' }),
      messages.createMessage({ ...input, clientNonce: 'svc-2', content: 'x' }),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(messages.DuplicateSendError);
    expect(await rowsIn(dm)).toHaveLength(2);
  });

  it('only the same sender in the same channel: other channels, other senders and no nonce all store', async () => {
    const a = await createUser();
    const b = await createUser();
    const c = await createUser();
    const dmAB = await createDmChannel([a, b]);
    const dmAC = await createDmChannel([a, c]);
    const group = await createDmChannel([a, b, c], 'group_dm');
    const authA = await bearer(a);
    const authB = await bearer(b);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    // The same nonce in two different channels: two messages.
    const one = await post(authA, dmAB, { content: 'hi', nonce: 'shared' });
    const two = await post(authA, dmAC, { content: 'hi', nonce: 'shared' });
    expect([one.status, two.status]).toEqual([201, 201]);
    expect(one.message!.id).not.toBe(two.message!.id);

    // Two senders with the same nonce in one channel: two messages.
    const fromA = await post(authA, group, { content: 'hey', nonce: 'same' });
    const fromB = await post(authB, group, { content: 'hey', nonce: 'same' });
    expect(fromA.message!.id).not.toBe(fromB.message!.id);
    expect(await rowsIn(group)).toHaveLength(2);

    // No nonce: every send is its own message, as before.
    await post(authA, dmAB, { content: 'no nonce' });
    await post(authA, dmAB, { content: 'no nonce' });
    let rows = await rowsIn(dmAB);
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.nonce === null)).toHaveLength(2);

    // A nonce that isn't printable ASCII (a NUL here, which Postgres can't
    // take as text) stays an echo token, as before: echoed, never stored.
    const odd = 'x\u0000y';
    const p1 = await post(authA, dmAB, { content: 'odd', nonce: odd });
    const p2 = await post(authA, dmAB, { content: 'odd', nonce: odd });
    expect([p1.status, p2.status]).toEqual([201, 201]);
    expect(p1.message!.nonce).toBe(odd);
    expect(p1.message!.id).not.toBe(p2.message!.id);
    rows = await rowsIn(dmAB);
    expect(rows).toHaveLength(5);
    expect(rows.filter((r) => r.nonce === null)).toHaveLength(4);
  });

  it('a repeat into slowmode still gets its message (not a 429); a new send is still limited', async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    await addMember(g, member);
    const ch = await createChannel(g);
    await db.update(schema.channels).set({ rateLimitPerUser: 60 }).where(eq(schema.channels.id, ch));
    const auth = await bearer(member);

    const first = await post(auth, ch, { content: 'slow', nonce: 'slow-1' });
    expect(first.status).toBe(201);
    const again = await post(auth, ch, { content: 'slow', nonce: 'slow-1' });
    expect(again.status).toBe(201);
    expect(again.message!.id).toBe(first.message!.id);
    const fresh = await post(auth, ch, { content: 'too soon', nonce: 'slow-2' });
    expect(fresh.status).toBe(429);
    expect(await rowsIn(ch)).toHaveLength(1);
  });

  it('a repeat of a send that was then deleted is refused, and nothing is stored again', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    const first = await post(auth, dm, { content: 'regret', nonce: 'gone-1' });
    expect(first.status).toBe(201);
    await db
      .update(schema.messages)
      .set({ deletedAt: new Date() })
      .where(eq(schema.messages.id, BigInt(first.message!.id as string)));

    const again = await post(auth, dm, { content: 'regret', nonce: 'gone-1' });
    expect(again.status).toBe(409);
    expect(again.json).not.toHaveProperty('message');
    expect((again.json!.error as { details?: { reason?: string } }).details?.reason).toBe('deleted');
    expect(await rowsIn(dm)).toHaveLength(1);
  });

  it('a repeat of a send whose message has disappeared is refused the same way', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    const first = await post(auth, dm, { content: 'poof', nonce: 'expired-1' });
    expect(first.status).toBe(201);
    await db
      .update(schema.messages)
      .set({ expireAfterSeconds: 30, expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.messages.id, BigInt(first.message!.id as string)));

    const again = await post(auth, dm, { content: 'poof', nonce: 'expired-1' });
    expect(again.status).toBe(409);
    expect(await rowsIn(dm)).toHaveLength(1);
  });

  it('a repeated file send stores no second file; one caught at the insert deletes the files it saved', async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    await addMember(g, member);
    const ch = await createChannel(g);
    const auth = await bearer(member);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    const first = await postFile(auth, ch, { content: 'see file', nonce: 'file-1' });
    expect(first.status).toBe(201);
    expect(first.message!.attachments as unknown[]).toHaveLength(1);
    const messageId = BigInt(first.message!.id as string);

    // Caught early: nothing is saved at all.
    const save = vi.spyOn(uploads, 'saveUploadedFile');
    const again = await postFile(auth, ch, { content: 'see file', nonce: 'file-1' });
    expect(again.status).toBe(201);
    expect(again.message!.id).toBe(first.message!.id);
    expect(again.message!.attachments as unknown[]).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();

    // Caught at the insert (the early lookup missed): the file this attempt
    // saved is deleted again, and the message keeps its one attachment.
    vi.spyOn(messages, 'findMessageByClientNonce').mockResolvedValueOnce(null);
    const removed = vi.spyOn(uploads, 'deleteAttachmentFile');
    const late = await postFile(auth, ch, { content: 'see file', nonce: 'file-1' });
    expect(late.status).toBe(201);
    expect(late.message!.id).toBe(first.message!.id);
    expect(save).toHaveBeenCalledTimes(1);
    const savedId = (await save.mock.results[0]!.value) as { attachmentId: bigint };
    expect(removed).toHaveBeenCalledWith(savedId.attachmentId);

    const atts = await db
      .select({ id: schema.attachments.id })
      .from(schema.attachments)
      .where(eq(schema.attachments.messageId, messageId));
    expect(atts).toHaveLength(1);
    expect(await rowsIn(ch)).toHaveLength(1);
  });

  it('bots keep echo-only nonces: the same nonce twice is two messages', async () => {
    const owner = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    const ch = await createChannel(g);
    const { bot, token } = await bots.createBot({
      ownerId: owner,
      username: `nonce_bot_${owner.toString().slice(-8)}`,
      displayName: 'Nonce Bot',
    });
    botIds.push(bot.id);
    await addMember(g, bot.id);
    const auth = `Bot ${token}`;

    const x = await post(auth, ch, { content: 'tick', nonce: 'bot-nonce' });
    const y = await post(auth, ch, { content: 'tick', nonce: 'bot-nonce' });
    expect([x.status, y.status]).toEqual([201, 201]);
    expect(x.message!.nonce).toBe('bot-nonce');
    expect(x.message!.id).not.toBe(y.message!.id);
    const rows = await db
      .select({ nonce: schema.messages.clientNonce })
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, ch), eq(schema.messages.authorId, bot.id)));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.nonce === null)).toBe(true);
  });

  it('a repeat hides the delivered and read times of a recipient who has read receipts off', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    const first = await post(auth, dm, { content: 'seen?', nonce: 'rr-1' });
    expect(first.status).toBe(201);
    const at = new Date();
    await db
      .update(schema.messages)
      .set({ deliveredAt: at, viewedAt: at })
      .where(eq(schema.messages.id, BigInt(first.message!.id as string)));

    await db.update(schema.users).set({ dmReadReceiptsEnabled: false }).where(eq(schema.users.id, b));
    const hidden = await post(auth, dm, { content: 'seen?', nonce: 'rr-1' });
    expect(hidden.status).toBe(201);
    expect(hidden.message!.id).toBe(first.message!.id);
    expect(hidden.message!.deliveredAt).toBeNull();
    expect(hidden.message!.viewedAt).toBeNull();

    // With receipts on they are the sender's to see, as in the message list.
    await db.update(schema.users).set({ dmReadReceiptsEnabled: true }).where(eq(schema.users.id, b));
    const shown = await post(auth, dm, { content: 'seen?', nonce: 'rr-1' });
    expect(shown.message!.deliveredAt).toBe(at.toISOString());
    expect(shown.message!.viewedAt).toBe(at.toISOString());
  });

  it('a poll is stored with its message or not at all, and a repeat of a poll send gets it back', async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    await addMember(g, member);
    const ch = await createChannel(g);
    const auth = await bearer(member);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const broadcasts = vi.spyOn(dispatch, 'messageCreate');
    const poll = { question: 'Lunch?', options: ['Soup', 'Salad'], durationHours: 24 };

    // A poll the server refuses refuses the send: nothing is stored (the
    // message used to be stored first, then the poll refused).
    const bad = await post(auth, ch, { content: '', poll: { ...poll, options: ['Soup', 'Soup'] }, nonce: 'poll-bad' });
    expect(bad.status).toBe(400);
    expect(await rowsIn(ch)).toHaveLength(0);

    // A poll insert that fails rolls the message back with it.
    vi.spyOn(polls, 'insertPoll').mockRejectedValueOnce(new Error('database hiccup'));
    const failed = await post(auth, ch, { content: '', poll, nonce: 'poll-1' });
    expect(failed.status).toBe(500);
    expect(await rowsIn(ch)).toHaveLength(0);
    expect(broadcasts).not.toHaveBeenCalled();

    // The retry stores both, and a repeat of it gets the poll back too.
    const sent = await post(auth, ch, { content: '', poll, nonce: 'poll-1' });
    expect(sent.status).toBe(201);
    expect((sent.message!.poll as Record<string, unknown>).question).toBe('Lunch?');
    const again = await post(auth, ch, { content: '', poll, nonce: 'poll-1' });
    expect(again.status).toBe(201);
    expect(again.message!.id).toBe(sent.message!.id);
    expect((again.message!.poll as Record<string, unknown>).question).toBe('Lunch?');
    expect(((again.message!.poll as Record<string, unknown>).options as unknown[]).length).toBe(2);
    const pollRows = await db
      .select({ id: schema.polls.id })
      .from(schema.polls)
      .where(eq(schema.polls.messageId, BigInt(sent.message!.id as string)));
    expect(pollRows).toHaveLength(1);
    expect(await rowsIn(ch)).toHaveLength(1);
    expect(broadcasts).toHaveBeenCalledTimes(1);
  });

  it('only a send that carries a nonce names the nonce index as its ON CONFLICT arbiter', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const inserts: string[] = [];
    const previous = client.options.debug;
    client.options.debug = (_connection: number, query: string) => {
      if (/^insert into "messages"/i.test(query)) inserts.push(query);
    };
    try {
      const input = { channelId: dm, authorId: a, guildId: null, allowEveryoneMention: false };
      await messages.createMessage({ ...input, content: 'no nonce' });
      await messages.createMessage({ ...input, content: 'keyed', clientNonce: 'arbiter-1' });
    } finally {
      client.options.debug = previous;
    }
    // Everything without a nonce (webhooks, scheduled fires, bots, forum
    // posts) keeps working even if the index is missing or invalid.
    expect(inserts).toHaveLength(2);
    expect(inserts[0]).not.toMatch(/on conflict/i);
    expect(inserts[1]).toMatch(/on conflict \("channel_id","author_id","client_nonce"\) where client_nonce IS NOT NULL do nothing/i);
  });

  it('a repeat refused by slowmode because its first attempt landed meanwhile gets that message', async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    await addMember(g, member);
    const ch = await createChannel(g);
    await db.update(schema.channels).set({ rateLimitPerUser: 60 }).where(eq(schema.channels.id, ch));
    const auth = await bearer(member);

    const first = await post(auth, ch, { content: 'slow', nonce: 'gate-1' });
    expect(first.status).toBe(201);
    // The early check misses (the first attempt hadn't committed yet), then
    // slowmode sees that attempt's message and refuses.
    vi.spyOn(messages, 'findMessageByClientNonce').mockResolvedValueOnce(null);
    const again = await post(auth, ch, { content: 'slow', nonce: 'gate-1' });
    expect(again.status).toBe(201);
    expect(again.message!.id).toBe(first.message!.id);
    expect(await rowsIn(ch)).toHaveLength(1);
  });

  it('a repeat refused by the DM throttle gets its stored message; a new send is still throttled', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    // 20 sends per 10 s per DM: use them all up.
    for (let i = 0; i < 20; i++) {
      expect((await post(auth, dm, { content: `burst ${i}`, nonce: `burst-${i}` })).status).toBe(201);
    }
    const last = (await rowsIn(dm)).find((r) => r.nonce === 'burst-19')!;
    vi.spyOn(messages, 'findMessageByClientNonce').mockResolvedValueOnce(null);
    const again = await post(auth, dm, { content: 'burst 19', nonce: 'burst-19' });
    expect(again.status).toBe(201);
    expect(again.message!.id).toBe(last.id.toString());

    const fresh = await post(auth, dm, { content: 'one more', nonce: 'burst-20' });
    expect(fresh.status).toBe(429);
    expect(await rowsIn(dm)).toHaveLength(20);
  });

  it("automod's repeat rule doesn't count a repeat's own first copy: no block, no timeout", async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    await addMember(g, member);
    const ch = await createChannel(g);
    await addRepeatRule(g);
    const auth = await bearer(member);

    const first = await post(auth, ch, { content: 'same words', nonce: 'am-1' });
    expect(first.status).toBe(201);
    // A repeat that reaches the gates (the early check missed it).
    vi.spyOn(messages, 'findMessageByClientNonce').mockResolvedValueOnce(null);
    const again = await post(auth, ch, { content: 'same words', nonce: 'am-1' });
    expect(again.status).toBe(201);
    expect(again.message!.id).toBe(first.message!.id);
    expect(await timedOutUntil(g, member)).toBeNull();

    // The rule itself still works: saying it again, as a new send, trips it.
    const second = await post(auth, ch, { content: 'same words', nonce: 'am-2' });
    expect(second.status).toBe(400);
    expect(JSON.stringify(second.json)).toContain('AUTOMOD_BLOCKED');
    expect(await timedOutUntil(g, member)).not.toBeNull();
    expect(await rowsIn(ch)).toHaveLength(1);
  });

  it("the repeat rule's exception is the send's own channel: the same nonce elsewhere is a new message", async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    await addMember(g, member);
    const ch1 = await createChannel(g);
    const ch2 = await createChannel(g);
    await addRepeatRule(g);
    const auth = await bearer(member);

    expect((await post(auth, ch1, { content: 'spam spam', nonce: 'shared' })).status).toBe(201);
    // Same words and nonce in another channel: a separate message, so the
    // copy in the first channel counts and the rule trips.
    const elsewhere = await post(auth, ch2, { content: 'spam spam', nonce: 'shared' });
    expect(elsewhere.status).toBe(400);
    expect(JSON.stringify(elsewhere.json)).toContain('AUTOMOD_BLOCKED');
    expect(await timedOutUntil(g, member)).not.toBeNull();
    expect(await rowsIn(ch2)).toHaveLength(0);
  });

  it('the history the repeat rule reads leaves out only the stored copy of the send being checked', async () => {
    const owner = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    const ch = await createChannel(g);
    const other = await createChannel(g);
    const input = { channelId: ch, authorId: owner, guildId: g, allowEveryoneMention: false, content: 'dup' };
    await messages.createMessage({ ...input, clientNonce: 'hist-a' });
    await messages.createMessage({ ...input });
    await messages.createMessage({ ...input, clientNonce: 'hist-b' });
    await messages.createMessage({ ...input, channelId: other, clientNonce: 'hist-a' });

    const recent = (exclude: { channelId: bigint; clientNonce: string } | null) =>
      messages.listRecentContentByAuthor(owner, g, 300, 100, exclude);
    expect(await recent(null)).toHaveLength(4);
    // Only the copy in the send's own channel is left out; the NULL-nonce
    // row stays counted (the filter is NULL-safe), and so does the copy in
    // the other channel that carries the same nonce.
    expect(await recent({ channelId: ch, clientNonce: 'hist-a' })).toHaveLength(3);
    expect(await recent({ channelId: other, clientNonce: 'hist-a' })).toHaveLength(3);
    expect(await recent({ channelId: ch, clientNonce: 'nope' })).toHaveLength(4);
  });

  it('a send that fails after its message is stored, before anyone was sent it, is withdrawn; the Retry is the only copy', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const broadcasts = vi.spyOn(dispatch, 'messageCreate');
    const deletes = vi.spyOn(dispatch, 'messageDelete');

    vi.spyOn(messages, 'loadAttachments').mockRejectedValueOnce(new Error('database hiccup'));
    const failed = await post(auth, dm, { content: 'unlucky', nonce: 'retire-1' });
    expect(failed.status).toBe(500);
    expect(broadcasts).not.toHaveBeenCalled();
    let rows = await rowsIn(dm);
    expect(rows).toHaveLength(1);
    const withdrawn = rows[0]!;
    expect(withdrawn.nonce).toBeNull();
    expect(withdrawn.deletedAt).not.toBeNull();
    expect(deletes).toHaveBeenCalledWith({ messageId: withdrawn.id, channelId: dm, guildId: null });
    // The DM's watermark went back with it (nothing else was ever sent).
    const watermark = async () =>
      (
        await db
          .select({ last: schema.channels.lastMessageId })
          .from(schema.channels)
          .where(eq(schema.channels.id, dm))
      )[0]!.last;
    expect(await watermark()).toBeNull();

    // Retry: stored and sent out as the only copy, not answered with the
    // message nobody was sent.
    const retry = await post(auth, dm, { content: 'unlucky', nonce: 'retire-1' });
    expect(retry.status).toBe(201);
    expect(retry.message!.id).not.toBe(withdrawn.id.toString());
    expect(broadcasts).toHaveBeenCalledTimes(1);
    rows = await rowsIn(dm);
    const live = rows.filter((r) => r.deletedAt === null);
    expect(live).toHaveLength(1);
    expect(live[0]!.id.toString()).toBe(retry.message!.id);
    expect(live[0]!.nonce).toBe('retire-1');
    expect(await watermark()).toBe(live[0]!.id);
  });

  it("the Retry of a withdrawn send isn't held back by slowmode or the repeat rule", async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    await addMember(g, member);
    const ch = await createChannel(g);
    await db.update(schema.channels).set({ rateLimitPerUser: 60 }).where(eq(schema.channels.id, ch));
    await addRepeatRule(g);
    const auth = await bearer(member);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    // Twice the same words, both failing after the insert: each is withdrawn.
    vi.spyOn(messages, 'loadAttachments').mockRejectedValueOnce(new Error('database hiccup'));
    expect((await post(auth, ch, { content: 'same words', nonce: 'held-1' })).status).toBe(500);
    vi.spyOn(messages, 'loadAttachments').mockRejectedValueOnce(new Error('database hiccup'));
    expect((await post(auth, ch, { content: 'same words', nonce: 'held-1' })).status).toBe(500);

    // A withdrawn message neither starts the slowmode wait nor counts as a
    // repeat: the third try goes out, with no timeout.
    const retry = await post(auth, ch, { content: 'same words', nonce: 'held-1' });
    expect(retry.status).toBe(201);
    expect(await timedOutUntil(g, member)).toBeNull();
    const live = (await rowsIn(ch)).filter((r) => r.deletedAt === null);
    expect(live.map((r) => r.id.toString())).toEqual([retry.message!.id]);
  });

  it("an insert that finds the send already stored, and can't look it up, says so (409 already_sent)", async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    const first = await post(auth, dm, { content: 'once', nonce: 'lost-lookup-1' });
    expect(first.status).toBe(201);
    vi.spyOn(messages, 'findMessageByClientNonce')
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('database hiccup'));
    const again = await post(auth, dm, { content: 'once', nonce: 'lost-lookup-1' });
    expect(again.status).toBe(409);
    const error = again.json!.error as { message?: string; details?: { reason?: string } };
    expect(error.details?.reason).toBe('already_sent');
    // Shown as they are by the native apps and web's Forward: no claim that
    // it went out, since the first copy may have been withdrawn.
    expect(error.message).toBe("Couldn't tell if this message was sent. Check the conversation before sending it again.");

    // Its Retry is answered with the stored message.
    const retry = await post(auth, dm, { content: 'once', nonce: 'lost-lookup-1' });
    expect(retry.status).toBe(201);
    expect(retry.message!.id).toBe(first.message!.id);
    expect(await rowsIn(dm)).toHaveLength(1);
  });

  it("a send whose outcome can't be known keeps its files: a lost commit ack with the lookup failing too", async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    await addMember(g, member);
    const ch = await createChannel(g);
    const auth = await bearer(member);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    const realCreate = messages.createMessage;
    vi.spyOn(messages, 'createMessage').mockImplementationOnce(async (input) => {
      await realCreate(input);
      throw new Error('write CONNECTION_CLOSED');
    });
    // The early check finds nothing (nothing stored yet); the one after the
    // failure can't reach the database.
    vi.spyOn(messages, 'findMessageByClientNonce')
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('database hiccup'));
    const removed = vi.spyOn(uploads, 'deleteAttachmentFile');
    const failed = await postImage(auth, ch, { content: 'photo', nonce: 'unknown-1' });
    expect(failed.status).toBe(500);
    expect(removed).not.toHaveBeenCalled();

    // The message was stored: its Retry gets it, attachment intact. (Nothing
    // sends it out, then: with the lookup failing too, the route can't tell
    // its own commit went through, so it can't withdraw it. Best effort.)
    const retry = await postImage(auth, ch, { content: 'photo', nonce: 'unknown-1' });
    expect(retry.status).toBe(201);
    const attachments = retry.message!.attachments as Array<{ url: string }>;
    expect(attachments).toHaveLength(1);
    expect(removed).not.toHaveBeenCalled();
    expect(await rowsIn(ch)).toHaveLength(1);
  });

  it.runIf(canShrinkPictures())('a commit whose acknowledgement was lost is finished from the stored message: sent once, files and all', async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    await addMember(g, member);
    const ch = await createChannel(g);
    const auth = await bearer(member);
    const pushed = vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const broadcasts = vi.spyOn(dispatch, 'messageCreate');
    const deletes = vi.spyOn(dispatch, 'messageDelete');

    // createMessage commits, then the connection drops before its answer.
    // The message is this attempt's own (the id the route minted): a repeat
    // may already have been answered with it as sent, so the send is
    // finished with it rather than taken back.
    const realCreate = messages.createMessage;
    vi.spyOn(messages, 'createMessage').mockImplementationOnce(async (input) => {
      await realCreate(input);
      throw new Error('write CONNECTION_CLOSED');
    });
    const removed = vi.spyOn(uploads, 'deleteAttachmentFile');
    const sent = await postImage(auth, ch, { content: 'photo', nonce: 'ack-1' });
    expect(sent.status).toBe(201);
    expect(sent.message!.nonce).toBe('ack-1');
    expect(sent.message!.attachments as unknown[]).toHaveLength(1);
    // Out to the channel once, and nothing taken back.
    expect(broadcasts).toHaveBeenCalledTimes(1);
    expect(deletes).not.toHaveBeenCalled();
    let rows = await rowsIn(ch);
    expect(rows.map((r) => [r.id.toString(), r.nonce, r.deletedAt])).toEqual([[sent.message!.id, 'ack-1', null]]);
    // Its files stay with it, thumbnail included: none deleted.
    expect(removed).not.toHaveBeenCalled();
    const files = await db
      .select({ isThumbnail: schema.attachments.isThumbnail })
      .from(schema.attachments)
      .where(eq(schema.attachments.messageId, rows[0]!.id));
    expect(files.map((r) => r.isThumbnail).sort()).toEqual([false, true]);

    // Pushed once, under its own collapse id, like any send.
    await vi.waitFor(() => expect(pushed).toHaveBeenCalledTimes(1));
    const [[targets, payloadFor]] = pushed.mock.calls as unknown as [
      [bigint[], (u: bigint) => { collapseId?: string }],
    ];
    expect(payloadFor(targets[0]!).collapseId).toBe(`msg-${sent.message!.id}`);

    // The app's replay of the request whose answer was lost gets the same
    // message, and nothing goes out again.
    const repeat = await postImage(auth, ch, { content: 'photo', nonce: 'ack-1' });
    expect(repeat.status).toBe(201);
    expect(repeat.message!.id).toBe(sent.message!.id);
    expect(broadcasts).toHaveBeenCalledTimes(1);
    rows = await rowsIn(ch);
    expect(rows).toHaveLength(1);
    // A different send afterwards pushes normally: the second push, and the
    // last — the replay started none.
    expect((await post(auth, ch, { content: 'next', nonce: 'ack-2' })).status).toBe(201);
    await vi.waitFor(() => expect(pushed).toHaveBeenCalledTimes(2));
  });

  it('a commit whose acknowledgement was lost and that cannot be read back is withdrawn; the Retry is the only copy sent', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const broadcasts = vi.spyOn(dispatch, 'messageCreate');
    const deletes = vi.spyOn(dispatch, 'messageDelete');

    // The commit's answer is lost, and the database is still failing when
    // the route reads the message back to finish the send.
    const realCreate = messages.createMessage;
    vi.spyOn(messages, 'createMessage').mockImplementationOnce(async (input) => {
      await realCreate(input);
      throw new Error('write CONNECTION_CLOSED');
    });
    vi.spyOn(messages, 'reloadCreatedMessage').mockRejectedValueOnce(new Error('connection refused'));
    const failed = await post(auth, dm, { content: 'unlucky twice', nonce: 'ack-gone-1' });
    expect(failed.status).toBe(500);
    expect(broadcasts).not.toHaveBeenCalled();
    let rows = await rowsIn(dm);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.deletedAt).not.toBeNull();
    expect(rows[0]!.nonce).toBeNull();
    expect(deletes).toHaveBeenCalledWith({ messageId: rows[0]!.id, channelId: dm, guildId: null });

    const retry = await post(auth, dm, { content: 'unlucky twice', nonce: 'ack-gone-1' });
    expect(retry.status).toBe(201);
    expect(broadcasts).toHaveBeenCalledTimes(1);
    rows = await rowsIn(dm);
    expect(rows.filter((r) => r.deletedAt === null).map((r) => r.id.toString())).toEqual([retry.message!.id]);
  });

  it("a lost acknowledgement's message, read meanwhile, keeps hidden receipts hidden and isn't pushed to its reader", async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    await db.update(schema.users).set({ dmReadReceiptsEnabled: false }).where(eq(schema.users.id, b));
    const pushed = vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const broadcasts = vi.spyOn(dispatch, 'messageCreate');

    // Committed; then, before the lost acknowledgement surfaces, B's app
    // lists it (stamping it delivered and read) and acks it.
    const realCreate = messages.createMessage;
    vi.spyOn(messages, 'createMessage').mockImplementationOnce(async (input) => {
      const created = await realCreate(input);
      const at = new Date();
      await db
        .update(schema.messages)
        .set({ deliveredAt: at, viewedAt: at })
        .where(eq(schema.messages.id, created.message.id));
      await readStates.ack(b, dm, created.message.id);
      throw new Error('write CONNECTION_CLOSED');
    });
    const sent = await post(auth, dm, { content: 'read in the gap', nonce: 'gap-read-1' });
    expect(sent.status).toBe(201);
    // B has read receipts off: the times are theirs, in the answer and the
    // broadcast alike.
    expect(sent.message!.deliveredAt).toBeNull();
    expect(sent.message!.viewedAt).toBeNull();
    expect(broadcasts).toHaveBeenCalledTimes(1);
    const dto = broadcasts.mock.calls[0]![0].messageDTO as Record<string, unknown>;
    expect(dto.deliveredAt).toBeNull();
    expect(dto.viewedAt).toBeNull();

    // B has read it: no notification for it. The next message pushes as
    // usual, and is the only push.
    const next = await post(auth, dm, { content: 'and this', nonce: 'gap-read-2' });
    expect(next.status).toBe(201);
    await vi.waitFor(() => expect(pushed).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 100));
    expect(pushed).toHaveBeenCalledTimes(1);
    const [[targets, payloadFor]] = pushed.mock.calls as unknown as [
      [bigint[], (u: bigint) => { collapseId?: string }],
    ];
    expect(payloadFor(targets[0]!).collapseId).toBe(`msg-${next.message!.id}`);
  });

  it.each([
    ['disappeared (its clock ran out, the sweep not yet past it)', { expiresAt: new Date(Date.now() - 1000) }],
    ['deleted', { deletedAt: new Date() }],
  ])("a lost acknowledgement's message that %s meanwhile is answered as sent, then deleted, and never goes out", async (_label, gone) => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    const pushed = vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const broadcasts = vi.spyOn(dispatch, 'messageCreate');
    const deletes = vi.spyOn(dispatch, 'messageDelete');

    const realCreate = messages.createMessage;
    vi.spyOn(messages, 'createMessage').mockImplementationOnce(async (input) => {
      const created = await realCreate(input);
      await db.update(schema.messages).set(gone).where(eq(schema.messages.id, created.message.id));
      throw new Error('write CONNECTION_CLOSED');
    });
    const failed = await post(auth, dm, { content: 'blink', nonce: 'gap-gone-1' });
    expect(failed.status).toBe(409);
    expect((failed.json!.error as { details?: { reason?: string } }).details?.reason).toBe('deleted');
    expect(broadcasts).not.toHaveBeenCalled();
    expect(deletes).not.toHaveBeenCalled();
    // Its nonce stays with it: a Retry hears the same, and nothing is stored
    // or sent again.
    const retry = await post(auth, dm, { content: 'blink', nonce: 'gap-gone-1' });
    expect(retry.status).toBe(409);
    expect(broadcasts).not.toHaveBeenCalled();
    const rows = await rowsIn(dm);
    expect(rows.map((r) => r.nonce)).toEqual(['gap-gone-1']);
    // Nobody was notified of it: the next message's push is the only one.
    const next = await post(auth, dm, { content: 'next', nonce: 'gap-gone-2' });
    expect(next.status).toBe(201);
    await vi.waitFor(() => expect(pushed).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 100));
    expect(pushed).toHaveBeenCalledTimes(1);
  });

  it("a fresh store's broadcast carries the try's attemptId; a repeat's answer is marked repeated and goes out to nobody", async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const broadcasts = vi.spyOn(dispatch, 'messageCreate');

    const first = await post(auth, dm, { content: 'once', nonce: 'att-1', attemptId: 'try-1' });
    expect(first.status).toBe(201);
    expect(first.message!.repeated).toBeUndefined();
    const dto = broadcasts.mock.calls[0]![0].messageDTO as Record<string, unknown>;
    expect(dto.nonce).toBe('att-1');
    expect(dto.attemptId).toBe('try-1');

    // Another try of the same send: the stored message, marked as an earlier
    // try's, and no broadcast (so no echo with this try's id).
    const again = await post(auth, dm, { content: 'once', nonce: 'att-1', attemptId: 'try-2' });
    expect(again.status).toBe(201);
    expect(again.message!.id).toBe(first.message!.id);
    expect(again.message!.repeated).toBe(true);
    expect(again.message!.attemptId).toBeUndefined();
    expect(broadcasts).toHaveBeenCalledTimes(1);

    // Not a plain token: sent all the same, the id not echoed.
    const odd = await post(auth, dm, { content: 'odd', nonce: 'att-2', attemptId: 'try 3 <x>' });
    expect(odd.status).toBe(201);
    expect((broadcasts.mock.calls[1]![0].messageDTO as Record<string, unknown>).attemptId).toBeUndefined();
    // Over-long, or not a string: ignored too, never a reason to refuse it.
    const long = await post(auth, dm, { content: 'long', nonce: 'att-3', attemptId: 'x'.repeat(65) });
    expect(long.status).toBe(201);
    expect((broadcasts.mock.calls[2]![0].messageDTO as Record<string, unknown>).attemptId).toBeUndefined();
    const num = await post(auth, dm, { content: 'num', nonce: 'att-4', attemptId: 7 });
    expect(num.status).toBe(201);
    expect((broadcasts.mock.calls[3]![0].messageDTO as Record<string, unknown>).attemptId).toBeUndefined();
  });

  it('a withdrawal leaves a badge alone once something else has touched it: a later mention stays', async () => {
    const owner = await createUser();
    const alice = await createUser();
    const bob = await createUser();
    const dave = await createUser();
    const g = await createGuild(owner, MEMBER);
    for (const u of [owner, alice, bob, dave]) await addMember(g, u);
    const ch = await createChannel(g);
    const aliceAuth = await bearer(alice);
    const daveAuth = await bearer(dave);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const bobsBadge = async () => {
      const [row] = await db
        .select({ n: schema.readStates.mentionCount })
        .from(schema.readStates)
        .where(and(eq(schema.readStates.userId, bob), eq(schema.readStates.channelId, ch)));
      return row?.n ?? 0;
    };
    const earlier = await post(daveAuth, ch, { content: 'morning', nonce: 'later-0' });
    expect(earlier.status).toBe(201);

    // Alice's message mentions Bob (his badge 1); building what goes out
    // then fails. Meanwhile Bob's app acks the newest message it has, which
    // resets his badge, and Dave mentions him: his badge is 1 again, for
    // Dave's mention.
    vi.spyOn(messages, 'loadAttachments').mockImplementationOnce(async () => {
      await readStates.ack(bob, ch, BigInt(earlier.message!.id as string));
      expect(await bobsBadge()).toBe(0);
      expect((await post(daveAuth, ch, { content: `hey <@${bob}>`, nonce: 'later-2' })).status).toBe(201);
      throw new Error('database hiccup');
    });
    const failed = await post(aliceAuth, ch, { content: `look <@${bob}>`, nonce: 'later-1' });
    expect(failed.status).toBe(500);
    // Alice's message is withdrawn; Dave's mention stays on Bob's badge.
    expect(await bobsBadge()).toBe(1);
  });

  it("a lost acknowledgement's message still notifies a reader whose marker passed it unseen", async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    const pushed = vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    // Committed, then, while the acknowledgement is lost, B answers an
    // earlier notification: a send is a read, so B's marker moves past this
    // message, which B has never been sent.
    const realCreate = messages.createMessage;
    vi.spyOn(messages, 'createMessage').mockImplementationOnce(async (input) => {
      const created = await realCreate(input);
      const past = created.message.id + 1n;
      await db
        .insert(schema.readStates)
        .values({ userId: b, channelId: dm, lastMessageId: past, mentionCount: 0 })
        .onConflictDoUpdate({
          target: [schema.readStates.userId, schema.readStates.channelId],
          set: { lastMessageId: past },
        });
      throw new Error('write CONNECTION_CLOSED');
    });
    const sent = await post(auth, dm, { content: 'did you see this?', nonce: 'past-1' });
    expect(sent.status).toBe(201);
    // B is notified: only a marker AT the message says it was seen.
    await vi.waitFor(() => expect(pushed).toHaveBeenCalledTimes(1));
    const [[targets, payloadFor]] = pushed.mock.calls as unknown as [
      [bigint[], (u: bigint) => { collapseId?: string }],
    ];
    expect(targets.map(String)).toEqual([b.toString()]);
    expect(payloadFor(b).collapseId).toBe(`msg-${sent.message!.id}`);
  });

  it("an @everyone finished from its stored row doesn't badge whoever read it meanwhile", async () => {
    const owner = await createUser();
    const reader = await createUser();
    const other = await createUser();
    const g = await createGuild(owner, MEMBER | P.MENTION_EVERYONE);
    for (const u of [owner, reader, other]) await addMember(g, u);
    const ch = await createChannel(g);
    const auth = await bearer(owner);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const badge = async (u: bigint) => {
      const [row] = await db
        .select({ n: schema.readStates.mentionCount })
        .from(schema.readStates)
        .where(and(eq(schema.readStates.userId, u), eq(schema.readStates.channelId, ch)));
      return row?.n ?? 0;
    };

    // Committed; while the acknowledgement is lost, one viewer's app lists
    // it and acks it.
    const realCreate = messages.createMessage;
    vi.spyOn(messages, 'createMessage').mockImplementationOnce(async (input) => {
      const created = await realCreate(input);
      await readStates.ack(reader, ch, created.message.id);
      throw new Error('write CONNECTION_CLOSED');
    });
    const sent = await post(auth, ch, { content: '@everyone standup', nonce: 'evr-1' });
    expect(sent.status).toBe(201);
    // Everyone else gets the mention on their badge (after the answer: the
    // fan-out runs then); the one who read it doesn't.
    await vi.waitFor(async () => expect(await badge(other)).toBe(1));
    expect(await badge(reader)).toBe(0);
    expect(await badge(owner)).toBe(0);
  });

  it("a lost acknowledgement's message answered 'deleted' still starts the clocks its read covered", async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    const bAuth = await bearer(b);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    await db.insert(schema.dmSettings).values({ channelId: dm, ttlSecondsAfterRead: 3600 });
    const expiresAt = async (id: bigint) => {
      const [row] = await db
        .select({ at: schema.messages.expiresAt })
        .from(schema.messages)
        .where(eq(schema.messages.id, id));
      return row!.at;
    };
    // B's disappearing message, waiting for A to read it.
    const waiting = await post(bAuth, dm, { content: 'gone after you read it', nonce: 'clk-b' });
    expect(waiting.status).toBe(201);
    const wid = BigInt(waiting.message!.id as string);
    expect(await expiresAt(wid)).toBeNull();

    // A answers it (a send is a read). The commit's acknowledgement is lost,
    // and the answer is deleted (on A's other device) meanwhile.
    const realCreate = messages.createMessage;
    vi.spyOn(messages, 'createMessage').mockImplementationOnce(async (input) => {
      const created = await realCreate(input);
      await db
        .update(schema.messages)
        .set({ deletedAt: new Date() })
        .where(eq(schema.messages.id, created.message.id));
      throw new Error('write CONNECTION_CLOSED');
    });
    const t0 = Date.now();
    const answered = await post(auth, dm, { content: 'read it', nonce: 'clk-a' });
    expect(answered.status).toBe(409);
    expect((answered.json!.error as { details?: { reason?: string } }).details?.reason).toBe('deleted');
    // The commit moved A's read marker past B's message: its clock runs.
    const at = await expiresAt(wid);
    expect(at).not.toBeNull();
    expect(Math.abs(at!.getTime() - (t0 + 3_600_000))).toBeLessThan(5_000);
  });

  it("a failure after another attempt stored the message is answered with that one, never withdrawn", async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const broadcasts = vi.spyOn(dispatch, 'messageCreate');
    const deletes = vi.spyOn(dispatch, 'messageDelete');

    const first = await post(auth, dm, { content: 'only once', nonce: 'other-1' });
    expect(first.status).toBe(201);
    // The repeat's early check runs before the first copy is visible, and its
    // own insert then fails with an error that isn't the duplicate's (a
    // statement timeout, a dropped connection), storing nothing. The message
    // its catch finds isn't the id this attempt minted: it was sent already,
    // so it is the answer — withdrawing it would take a delivered message
    // back from everyone.
    vi.spyOn(messages, 'findMessageByClientNonce').mockResolvedValueOnce(null);
    vi.spyOn(messages, 'createMessage').mockRejectedValueOnce(
      new Error('canceling statement due to statement timeout'),
    );
    const repeat = await post(auth, dm, { content: 'only once', nonce: 'other-1' });
    expect(repeat.status).toBe(201);
    expect(repeat.message!.id).toBe(first.message!.id);
    expect(deletes).not.toHaveBeenCalled();
    expect(broadcasts).toHaveBeenCalledTimes(1);
    const rows = await rowsIn(dm);
    expect(rows.map((r) => [r.id.toString(), r.nonce, r.deletedAt])).toEqual([[first.message!.id, 'other-1', null]]);
  });

  it("a withdrawn message's mention comes off the badge, and its Retry counts it once", async () => {
    const owner = await createUser();
    const member = await createUser();
    const bob = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    await addMember(g, member);
    await addMember(g, bob);
    const ch = await createChannel(g);
    const auth = await bearer(member);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const bobsBadge = async () => {
      const [row] = await db
        .select({ n: schema.readStates.mentionCount })
        .from(schema.readStates)
        .where(and(eq(schema.readStates.userId, bob), eq(schema.readStates.channelId, ch)));
      return row?.n ?? 0;
    };

    // Stored (counted for Bob), then building what goes out fails: withdrawn.
    vi.spyOn(messages, 'loadAttachments').mockRejectedValueOnce(new Error('database hiccup'));
    const failed = await post(auth, ch, { content: `look <@${bob}>`, nonce: 'mention-1' });
    expect(failed.status).toBe(500);
    expect(await bobsBadge()).toBe(0);

    const retry = await post(auth, ch, { content: `look <@${bob}>`, nonce: 'mention-1' });
    expect(retry.status).toBe(201);
    expect(await bobsBadge()).toBe(1);
  });

  it('a repeat whose message is withdrawn while its answer is built is stored and sent as the only copy', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const broadcasts = vi.spyOn(dispatch, 'messageCreate');

    const first = await post(auth, dm, { content: 'in the gap', nonce: 'gap-1' });
    expect(first.status).toBe(201);
    expect(broadcasts).toHaveBeenCalledTimes(1);

    // The message is withdrawn while the repeat builds its answer, as when
    // the first attempt fails after storing it, before anyone was sent it.
    const realHydrate = messages.hydrateMessages;
    vi.spyOn(messages, 'hydrateMessages').mockImplementationOnce(async (rows, selfId) => {
      await messages.retireUnsentMessage(rows[0]!.id);
      return realHydrate(rows, selfId);
    });
    const repeat = await post(auth, dm, { content: 'in the gap', nonce: 'gap-1' });
    expect(repeat.status).toBe(201);
    expect(repeat.message!.id).not.toBe(first.message!.id);
    expect(repeat.message!.nonce).toBe('gap-1');
    expect(broadcasts).toHaveBeenCalledTimes(2);
    const live = (await rowsIn(dm)).filter((r) => r.deletedAt === null);
    expect(live.map((r) => r.id.toString())).toEqual([repeat.message!.id]);
    expect(live[0]!.nonce).toBe('gap-1');
  });

  it('a repeat caught at the insert whose first copy is withdrawn meanwhile gets a 409 its Retry settles', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);

    const first = await post(auth, dm, { content: 'caught', nonce: 'gap-2' });
    expect(first.status).toBe(201);

    // The early check misses it (the first attempt still in flight), the
    // insert catches the repeat, and by the time its answer is built that
    // first copy has been withdrawn.
    vi.spyOn(messages, 'findMessageByClientNonce').mockResolvedValueOnce(null);
    const realHydrate = messages.hydrateMessages;
    vi.spyOn(messages, 'hydrateMessages').mockImplementationOnce(async (rows, selfId) => {
      await messages.retireUnsentMessage(rows[0]!.id);
      return realHydrate(rows, selfId);
    });
    const repeat = await post(auth, dm, { content: 'caught', nonce: 'gap-2' });
    expect(repeat.status).toBe(409);
    expect((repeat.json!.error as { details?: { reason?: string } }).details?.reason).toBe('already_sent');

    // The nonce is free again: the Retry is stored and sent as the only copy.
    const retry = await post(auth, dm, { content: 'caught', nonce: 'gap-2' });
    expect(retry.status).toBe(201);
    expect(retry.message!.id).not.toBe(first.message!.id);
    const live = (await rowsIn(dm)).filter((r) => r.deletedAt === null);
    expect(live.map((r) => r.id.toString())).toEqual([retry.message!.id]);
  });

  it('a withdrawal whose watermark move fails still sends MESSAGE_DELETE', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const auth = await bearer(a);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const deletes = vi.spyOn(dispatch, 'messageDelete');

    // Building what goes out fails, and the database fails once more when
    // the withdrawal moves this channel's watermark back (a trigger that
    // refuses any UPDATE of this one channel row).
    const fn = `zk_test_fail_watermark_${dm}`;
    vi.spyOn(messages, 'loadAttachments').mockImplementationOnce(async () => {
      await client.unsafe(
        `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'watermark hiccup'; END $$`,
      );
      await client.unsafe(
        `CREATE TRIGGER ${fn} BEFORE UPDATE ON channels FOR EACH ROW WHEN (OLD.id = ${dm}) EXECUTE FUNCTION ${fn}()`,
      );
      throw new Error('database hiccup');
    });
    try {
      expect((await post(auth, dm, { content: 'unlucky', nonce: 'retire-wm-1' })).status).toBe(500);
    } finally {
      await client.unsafe(`DROP TRIGGER IF EXISTS ${fn} ON channels`);
      await client.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
    }
    const rows = await rowsIn(dm);
    expect(rows).toHaveLength(1);
    // The move back was refused (the trigger was there): the channel still
    // points at the withdrawn message.
    const [channel] = await db
      .select({ last: schema.channels.lastMessageId })
      .from(schema.channels)
      .where(eq(schema.channels.id, dm));
    expect(channel!.last).toBe(rows[0]!.id);
    expect(rows[0]!.deletedAt).not.toBeNull();
    expect(rows[0]!.nonce).toBeNull();
    // Withdrawn all the same, and devices are told to drop it.
    expect(deletes).toHaveBeenCalledWith({ messageId: rows[0]!.id, channelId: dm, guildId: null });
  });

  // Ids are minted before the transaction, so a later message can commit
  // first. These store the EARLIER id second (createMessage with its id), as
  // that race does.
  it("a message that commits after a later one doesn't move the channel's newest back", async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const earlier = nextSnowflake();
    const later = nextSnowflake();
    await messages.createMessage({ id: later, channelId: dm, authorId: b, content: 'later', guildId: null, allowEveryoneMention: false });
    await messages.createMessage({ id: earlier, channelId: dm, authorId: a, content: 'earlier', guildId: null, allowEveryoneMention: false });
    const [channel] = await db
      .select({ last: schema.channels.lastMessageId })
      .from(schema.channels)
      .where(eq(schema.channels.id, dm));
    expect(channel!.last).toBe(later);
  });

  it('a withdrawal that waits for an earlier send still committing leaves the newest on that send', async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    await messages.createMessage({ channelId: dm, authorId: a, content: 'before', guildId: null, allowEveryoneMention: false });
    const earlier = nextSnowflake();
    const later = nextSnowflake();
    await messages.createMessage({ id: later, channelId: dm, authorId: b, content: 'later', guildId: null, allowEveryoneMention: false });

    let withdrawn!: Promise<bigint | null>;
    // The earlier send, mid-commit: its message is in, and its GREATEST left
    // the watermark on `later` but holds the channel row.
    await client.begin(async (tx) => {
      const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx`INSERT INTO messages (id, channel_id, author_id, content)
               VALUES (${earlier.toString()}::bigint, ${dm.toString()}::bigint, ${a.toString()}::bigint, 'earlier')`;
      await tx`UPDATE channels
                  SET last_message_id = GREATEST(COALESCE(last_message_id, 0), ${earlier.toString()}::bigint)
                WHERE id = ${dm.toString()}::bigint`;
      // `later` is withdrawn meanwhile (its send failed after it committed):
      // moving the watermark back has to wait for the row.
      withdrawn = messages.retireUnsentMessage(later);
      await vi.waitFor(
        async () => {
          // From another connection: pg_stat_activity is snapshotted once
          // per transaction.
          const w = await db.execute<{ n: number }>(sql`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE ${me!.pid}::int = ANY(pg_blocking_pids(pid))`);
          expect(w[0]!.n).toBe(1);
        },
        { timeout: 5000, interval: 20 },
      );
    });
    expect(await withdrawn).toBe(dm);
    const [channel] = await db
      .select({ last: schema.channels.lastMessageId })
      .from(schema.channels)
      .where(eq(schema.channels.id, dm));
    // Not the message before `earlier`: that send is live.
    expect(channel!.last).toBe(earlier);
  });

  it("a mention that commits after its reader's later message isn't counted; one above the marker is", async () => {
    const owner = await createUser();
    const member = await createUser();
    const bob = await createUser();
    const g = await createGuild(owner, MEMBER);
    await addMember(g, owner);
    await addMember(g, member);
    await addMember(g, bob);
    const ch = await createChannel(g);
    const bobsBadge = async () => {
      const [row] = await db
        .select({ n: schema.readStates.mentionCount })
        .from(schema.readStates)
        .where(and(eq(schema.readStates.userId, bob), eq(schema.readStates.channelId, ch)));
      return row?.n ?? 0;
    };
    const mention = nextSnowflake();
    // Bob's own later message committed first: his marker is past the mention.
    await messages.createMessage({ id: nextSnowflake(), channelId: ch, authorId: bob, content: 'hi', guildId: g, allowEveryoneMention: false });
    await messages.createMessage({ id: mention, channelId: ch, authorId: member, content: `look <@${bob}>`, guildId: g, allowEveryoneMention: false });
    expect(await bobsBadge()).toBe(0);
    // A mention above his marker counts.
    await messages.createMessage({ id: nextSnowflake(), channelId: ch, authorId: member, content: `and <@${bob}>`, guildId: g, allowEveryoneMention: false });
    expect(await bobsBadge()).toBe(1);
  });

  it("a channel's pages and a single message give a nonce back, to its sender alone", async () => {
    const a = await createUser();
    const b = await createUser();
    const dm = await createDmChannel([a, b]);
    const authA = await bearer(a);
    const authB = await bearer(b);
    vi.spyOn(push, 'sendToUsers').mockResolvedValue(0);
    const updates = vi.spyOn(dispatch, 'messageUpdate');
    const first = String((await post(authA, dm, { content: 'pears one', nonce: 'a-1' })).message!.id);
    const theirs = String((await post(authB, dm, { content: 'pears two', nonce: 'b-1' })).message!.id);
    const without = String((await post(authA, dm, { content: 'pears three' })).message!.id);
    const last = String((await post(authA, dm, { content: 'pears four', nonce: 'a-2' })).message!.id);
    const get = async (authorization: string, path: string) => {
      const res = await app.request(`/channels/${dm}/${path}`, { headers: { authorization } });
      expect(res.status).toBe(200);
      return (await res.json()) as { messages: Array<Record<string, unknown>>; message: Record<string, unknown> };
    };
    const nonces = async (authorization: string, path: string) =>
      Object.fromEntries((await get(authorization, path)).messages.map((m) => [m.id, 'nonce' in m ? m.nonce : 'absent']));

    const toA = { [first]: 'a-1', [theirs]: 'absent', [without]: 'absent', [last]: 'a-2' };
    const toB = { [first]: 'absent', [theirs]: 'b-1', [without]: 'absent', [last]: 'absent' };
    for (const page of ['messages', `messages?around=${theirs}`]) {
      expect(await nonces(authA, page)).toEqual(toA);
      expect(await nonces(authB, page)).toEqual(toB);
    }
    expect(await nonces(authA, `messages?after=${without}`)).toEqual({ [last]: 'a-2' });
    expect(await nonces(authA, `messages?before=${theirs}`)).toEqual({ [first]: 'a-1' });
    expect((await get(authA, `messages/${first}`)).message.nonce).toBe('a-1');
    expect((await get(authB, `messages/${first}`)).message).not.toHaveProperty('nonce');
    expect((await get(authA, `messages/${without}`)).message).not.toHaveProperty('nonce');

    // Nor anywhere else: what finds a message there isn't waiting for a send.
    await db.update(schema.messages).set({ pinned: true }).where(eq(schema.messages.id, BigInt(first)));
    for (const list of ['messages/search?q=pears', 'pins']) {
      const found = (await get(authA, list)).messages;
      expect(found.map((m) => m.id)).toContain(first);
      expect(found.some((m) => 'nonce' in m)).toBe(false);
    }
    // An edit goes to everyone in the chat.
    const edit = await app.request(`/channels/${dm}/messages/${first}`, {
      method: 'PATCH',
      headers: { authorization: authA, 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'pears, edited' }),
    });
    expect(edit.status).toBe(200);
    expect(updates).toHaveBeenCalledTimes(1);
    expect(updates.mock.calls[0]![0].messageDTO).not.toHaveProperty('nonce');
  });
});
