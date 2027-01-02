/**
 * Nothing readable gets into an encrypted DM, whichever way it is sent
 * (integration): text, a file, a poll, an edit, a scheduled message when it is
 * written and when it is due. What is encrypted, a forward, and a DM that is
 * readable again because a guardian looks after one of the two go through.
 * And the streak reminder, which offers Reply, says whether the DM is
 * encrypted.
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { dmsRouter } from '../src/routes/dms';
import { messagesRouter } from '../src/routes/messages';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { closeDMForUser, enableE2ee } from '../src/services/dms';
import { fireScheduled } from '../src/services/scheduledMessages';
import { sweepStreakWarnings } from '../src/services/streaks';
import type { PushPayload } from '../src/services/push';
import { createUser, createDmChannel, createMessage, addRelationship, cleanupAll } from './seed';
import { probeDb, closeDb, holdAlone } from './db-available';

const pushed = vi.hoisted(() => [] as Array<{ userId: bigint; payload: PushPayload }>);
vi.mock('../src/services/push', async (orig) => ({
  ...(await orig<typeof import('../src/services/push')>()),
  sendToUsers: vi.fn(async () => 0),
  sendToUser: vi.fn(async (userId: bigint, payload: PushPayload) => {
    pushed.push({ userId, payload });
    return 1;
  }),
}));

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping nothing-readable tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/channels', messagesRouter);
app.route('/users/@me/channels', dmsRouter);

const SALT = 'c2FsdHNhbHRzYWx0c2FsdA==';
const VERIFIER = 'Q29ycmVjdFZlcmlmaWVyMDAwMDAwMDAwMDAwMDAwMD0=';
const SEALED = `zkE2EE/3:${'Q'.repeat(64)}`;
const REFUSED = {
  status: 403,
  error: {
    code: 'FORBIDDEN',
    message: 'This conversation is encrypted now. Open it again, then send.',
    details: { reason: 'encrypted' },
  },
};

async function call(method: string, path: string, userId: bigint, body?: unknown) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const token = await signAccessToken({ userId, sessionId: session.id });
  const isForm = body instanceof FormData;
  const res = await app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(isForm ? {} : { 'content-type': 'application/json' }),
    },
    body: isForm ? body : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as any;
  return { status: res.status, error: json?.error, json };
}
const send = (userId: bigint, dm: bigint, body: unknown) =>
  call('POST', `/channels/${dm}/messages`, userId, body);

function withFiles(payload: Record<string, unknown>, ...names: string[]): FormData {
  const form = new FormData();
  form.append('payload_json', JSON.stringify(payload));
  names.forEach((name, i) => {
    const file = new File([new Uint8Array(16).fill(7)], name, { type: 'application/octet-stream' });
    form.append(`files[${i}]`, file);
  });
  return form;
}

function dobForAge(years: number): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

async function chat(opts: { encrypted?: boolean; group?: boolean; supervised?: boolean } = {}) {
  const a = await createUser({ dateOfBirth: dobForAge(30) });
  const b = await createUser({ dateOfBirth: dobForAge(opts.supervised ? 15 : 30) });
  if (opts.supervised) {
    const parentId = await createUser({ dateOfBirth: dobForAge(40) });
    await db
      .insert(schema.parentChildLinks)
      .values({ parentId, childId: b, status: 'active', initiatedBy: 'parent' });
    await addRelationship(a, b, 'friend');
    await addRelationship(b, a, 'friend');
  }
  const dm = await createDmChannel([a, b], opts.group ? 'group_dm' : 'dm');
  if (opts.encrypted ?? true) await enableE2ee(dm, SALT, VERIFIER);
  return { a, b, dm };
}

const textsIn = async (dm: bigint) =>
  (
    await db
      .select({ content: schema.messages.content })
      .from(schema.messages)
      .where(eq(schema.messages.channelId, dm))
  ).map((m) => m.content);

const inAnHour = () => new Date(Date.now() + 3600_000).toISOString();

async function fire(authorId: bigint, dm: bigint, content: string) {
  const [channel] = await db.select().from(schema.channels).where(eq(schema.channels.id, dm));
  const [author] = await db.select().from(schema.users).where(eq(schema.users.id, authorId));
  const row = { authorId, channelId: dm, content, replyToMessageId: null };
  return fireScheduled({
    row: row as unknown as schema.ScheduledMessage,
    channel: channel!,
    author: author!,
  });
}

afterAll(async () => {
  if (!dbReady) return;
  await cleanupAll();
  await closeDb();
});

describe.runIf(dbReady)('nothing readable gets into an encrypted DM (integration)', () => {
  it('refuses text, files and polls, and stores nothing', async () => {
    const { a, dm } = await chat();
    const poll = { question: 'Tea?', options: ['Yes', 'No'], durationHours: 24 };
    for (const body of [
      { content: 'our door code is 4821' },
      withFiles({ content: '' }, 'IMG_1.jpg'),
      withFiles({ content: SEALED }, 'IMG_1.jpg.zke', 'IMG_2.jpg'),
      withFiles({ content: 'look at this' }, 'IMG_1.jpg.zke'),
      withFiles({ content: '', voiceMessage: { durationSeconds: 3, waveform: 'AAEC' } }, 'voice.m4a'),
      { content: '', poll },
      { content: SEALED, poll },
    ]) {
      expect(await send(a, dm, body)).toMatchObject(REFUSED);
    }
    expect(await textsIn(dm)).toEqual([]);
  });

  it('takes encrypted text and files, and a forward', async () => {
    const { a, dm } = await chat();
    const elsewhere = await chat({ encrypted: false });
    await db.insert(schema.dmRecipients).values({ channelId: elsewhere.dm, userId: a });
    const source = await createMessage(elsewhere.dm, { authorId: elsewhere.a, content: 'forward me' });
    for (const body of [
      { content: SEALED },
      withFiles({ content: '' }, 'IMG_1.jpg.zke', 'NOTES.PDF.ZKE'),
      withFiles({ content: SEALED }, 'IMG_1.jpg.zke'),
      { content: '', forwardFromMessageId: source.toString() },
    ]) {
      expect((await send(a, dm, body)).status).toBe(201);
    }
    expect(await textsIn(dm)).toHaveLength(4);
  });

  it('refuses an edit that would make a message readable', async () => {
    const { a, dm } = await chat();
    const id = await createMessage(dm, { authorId: a, content: SEALED });
    const edit = (content: string) =>
      call('PATCH', `/channels/${dm}/messages/${id}`, a, { content });
    expect(await edit('our door code is 4821')).toMatchObject(REFUSED);
    expect(await textsIn(dm)).toEqual([SEALED]);
    expect((await edit(`${SEALED}Qg==`)).status).toBe(200);
    expect(await textsIn(dm)).toEqual([`${SEALED}Qg==`]);
  });

  it('refuses a readable scheduled message, and one that comes due after encryption was turned on', async () => {
    const { a, dm } = await chat();
    const schedule = (content: string) =>
      call('POST', `/channels/${dm}/scheduled-messages`, a, { content, scheduledFor: inAnHour() });
    expect(await schedule('happy birthday')).toMatchObject(REFUSED);
    expect((await schedule(SEALED)).status).toBe(200);

    await expect(fire(a, dm, 'happy birthday')).rejects.toThrow(REFUSED.error.message);
    expect(await textsIn(dm)).toEqual([]);
    await fire(a, dm, SEALED);
    expect(await textsIn(dm)).toEqual([SEALED]);
  });

  it('holds for a group, and for someone whose peer has left', async () => {
    const group = await chat({ group: true });
    expect(await send(group.a, group.dm, { content: 'hello' })).toMatchObject(REFUSED);
    const alone = await chat();
    await db.delete(schema.dmRecipients).where(eq(schema.dmRecipients.userId, alone.b));
    expect(await send(alone.a, alone.dm, { content: 'hello' })).toMatchObject(REFUSED);
  });

  it('leaves a supervised child readable whose peer has left', async () => {
    const { a, b: child, dm } = await chat({ supervised: true });
    await db
      .delete(schema.dmRecipients)
      .where(and(eq(schema.dmRecipients.channelId, dm), eq(schema.dmRecipients.userId, a)));
    // As the app is told, by which it encrypts.
    const { json } = await call('GET', '/users/@me/channels', child);
    expect(json.channels).toEqual([expect.objectContaining({ id: dm.toString(), e2eeEnabled: false })]);
    expect((await send(child, dm, { content: 'hello' })).status).toBe(201);
    await fire(child, dm, 'on time');
    expect((await textsIn(dm)).sort()).toEqual(['hello', 'on time']);
  });

  it('leaves a plain DM alone, and one that supervision keeps readable', async () => {
    const plain = await chat({ encrypted: false });
    const supervised = await chat({ supervised: true });
    for (const { a, dm } of [plain, supervised]) {
      const sent = await send(a, dm, { content: 'hello' });
      expect(sent.status).toBe(201);
      const edited = await call('PATCH', `/channels/${dm}/messages/${sent.json.message.id}`, a, {
        content: 'hello again',
      });
      expect(edited.status).toBe(200);
      expect((await send(a, dm, withFiles({ content: '' }, 'notes.pdf'))).status).toBe(201);
      await fire(a, dm, 'on time');
      expect((await textsIn(dm)).sort()).toEqual(['', 'hello again', 'on time']);
    }
  });
});

describe.runIf(dbReady)('the streak reminder (integration)', () => {
  const channels: bigint[] = [];
  afterEach(async () => {
    // dm_streaks has no channel FK: cleanupAll doesn't reach it.
    await db.delete(schema.dmStreaks).where(inArray(schema.dmStreaks.channelId, channels.splice(0)));
  });

  async function endsToday({ a, b, dm }: { a: bigint; b: bigint; dm: bigint }) {
    channels.push(dm);
    const [userAId, userBId] = a < b ? [a, b] : [b, a];
    const lastCountedDay = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await db.insert(schema.dmStreaks).values({ channelId: dm, userAId, userBId, streak: 3, lastCountedDay });
  }

  it('tells the Reply action of both people whether the DM is encrypted', async () => {
    const done = await holdAlone('streak warnings');
    try {
      const cases = [
        { ...(await chat()), isE2EE: true },
        { ...(await chat({ encrypted: false })), isE2EE: false },
        { ...(await chat({ supervised: true })), isE2EE: false },
      ];
      for (const one of cases) await endsToday(one);
      await sweepStreakWarnings();
      for (const { a, b, dm, isE2EE } of cases) {
        for (const person of [a, b]) {
          const reminders = pushed.filter((p) => p.userId === person).map((p) => p.payload);
          expect(reminders).toEqual([
            expect.objectContaining({
              title: 'Streak about to expire',
              kind: 'message',
              data: { channelId: dm.toString(), isE2EE },
            }),
          ]);
        }
      }
    } finally {
      await done();
    }
  });

  it('asks nobody to keep one with somebody whose account is gone', async () => {
    const done = await holdAlone('streak warnings');
    try {
      const { a, b, dm } = await chat({ encrypted: false });
      await endsToday({ a, b, dm });
      await db.update(schema.users).set({ deletedAt: new Date() }).where(eq(schema.users.id, b));
      await sweepStreakWarnings();
      expect(await textsIn(dm)).toEqual([]);
      expect(pushed.filter((one) => one.userId === a)).toEqual([]);
    } finally {
      await done();
    }
  });

  it.each([
    ['in a chat that one of them has closed', ({ b, dm }: { a: bigint; b: bigint; dm: bigint }) => closeDMForUser({ channelId: dm, userId: b })],
    ['across a block', ({ a, b }: { a: bigint; b: bigint; dm: bigint }) => addRelationship(b, a, 'blocked')],
  ])('asks nobody to keep one %s', async (_where, happens) => {
    const done = await holdAlone('streak warnings');
    try {
      const { a, b, dm } = await chat({ encrypted: false });
      await endsToday({ a, b, dm });
      await happens({ a, b, dm });
      await sweepStreakWarnings();
      expect(await textsIn(dm)).toEqual([]);
      expect(pushed.filter((one) => one.userId === a || one.userId === b)).toEqual([]);
    } finally {
      await done();
    }
  });
});
