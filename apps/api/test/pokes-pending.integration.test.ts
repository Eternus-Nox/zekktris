/**
 * Pending pokes (integration), behind the real createApp() stack.
 *
 * A poke stays PENDING for its recipient — on the DM list (`pendingPoke`),
 * kept in step across their devices by POKE_STATE — until they answer it:
 * poke back, send a live message in the DM, or dismiss it. Looking at the
 * DM's pokes only marks it seen. What has to hold:
 *
 *   - only the recipient sees it; it reports emoji / type / count / seen;
 *   - GET …/pokes marks it seen (still pending), POKE_STATE to them only;
 *   - poking back moves it to the other side; a message clears it, a
 *     scheduled message firing does not; dismiss clears it, idempotently;
 *   - older than 72 h, a closed DM, or across a block: not pending; a block
 *     resolves it for good; supervision still refuses the poke, and a pair
 *     it has come to keep apart has nothing pending (hidden, not resolved);
 *   - an intent token (watch/Siri) reads it but can't dismiss;
 *   - POKE carries the stored poke's id + created_at; the poke push says what
 *     happened and carries the 'poke' category + routing data on every
 *     transport.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { and, eq, sql } from 'drizzle-orm';
import { createApp } from '../src/server';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { createSession } from '../src/auth/sessions';
import { signAccessToken, signIntentToken } from '../src/auth/tokens';
import { __resetBlacklistStoreToMemory } from '../src/auth/session-blacklist';
import { Connection } from '../src/gateway/connection';
import { registry } from '../src/gateway/registry';
import { closeDMForUser } from '../src/services/dms';
import { blockUser, removeFriendOrRequest, unblockUser } from '../src/services/relationships';
import { fireScheduled } from '../src/services/scheduledMessages';
import { pendingForUser, POKE_PENDING_HOURS } from '../src/services/pokes';
import { apnsCollapseId, buildApnsPayload } from '../src/services/apns';
import { buildFcmMessage } from '../src/services/fcm';
import type { PushPayload } from '../src/services/push';
import { createUser, createDmChannel, addRelationship, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

// Capture pushes instead of sending them.
const pushed = vi.hoisted(() => [] as Array<{ userId: bigint; payload: PushPayload }>);
vi.mock('../src/services/push', async (orig) => ({
  ...(await orig<typeof import('../src/services/push')>()),
  sendToUser: vi.fn(async (userId: bigint, payload: PushPayload) => {
    pushed.push({ userId, payload });
    return 1;
  }),
  sendToUsers: vi.fn(async () => 0),
}));

// A test can make the poke route's in-transaction resolve fail the way a
// server without migration 0138 would: a real SQL error inside the
// transaction (which aborts it unless it is contained in a savepoint).
const resolveFault = vi.hoisted(() => ({ failNext: false }));
vi.mock('../src/services/pokes', async (orig) => {
  const real = await orig<typeof import('../src/services/pokes')>();
  return {
    ...real,
    resolvePendingIn: async (...args: Parameters<typeof real.resolvePendingIn>) => {
      if (resolveFault.failNext) {
        resolveFault.failNext = false;
        const { sql: rawSql } = await import('drizzle-orm');
        await args[0].execute(rawSql`UPDATE pokes SET no_such_column = true WHERE false`);
      }
      return real.resolvePendingIn(...args);
    },
  };
});

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping pending-poke tests — no database reachable');
}

const app = createApp();

async function bearer(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
}
async function intent(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return `Intent ${(await signIntentToken({ userId, sessionId: session.id })).token}`;
}
async function call(method: string, path: string, auth: string, body?: unknown) {
  const headers: Record<string, string> = { authorization: auth };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(`/api/v1${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as any };
}

const poke = async (from: bigint, dm: bigint, pokeType = 'poke') =>
  call('POST', `/channels/${dm}/poke`, await bearer(from), { pokeType });
const dismiss = async (u: bigint, dm: bigint) => call('POST', `/channels/${dm}/pokes/dismiss`, await bearer(u));
const listPokes = async (u: bigint, dm: bigint) => call('GET', `/channels/${dm}/pokes`, await bearer(u));
const send = async (u: bigint, dm: bigint, content = 'hey') =>
  call('POST', `/channels/${dm}/messages`, await bearer(u), { content });

/** The caller's DM-list entry for `dm`. */
async function dmEntry(u: bigint, dm: bigint, auth?: string): Promise<Record<string, any> | undefined> {
  const r = await call('GET', '/users/@me/channels', auth ?? (await bearer(u)));
  expect(r.status).toBe(200);
  return (r.json.channels as Array<Record<string, any>>).find((c) => c.id === dm.toString());
}
const pendingOf = async (u: bigint, dm: bigint) => (await dmEntry(u, dm))?.pendingPoke;

type Frame = { t?: string; d?: Record<string, any> };
const conns: Connection[] = [];
function listen(userId: bigint, dmIds: bigint[]): Frame[] {
  const sent: Frame[] = [];
  const ws = {
    readyState: 1,
    OPEN: 1,
    send: (s: string) => sent.push(JSON.parse(s)),
    close: () => undefined,
  } as unknown as WebSocket;
  const conn = new Connection(ws);
  conn.markAuthenticated(userId, [], dmIds, []);
  registry.add(conn);
  registry.index(conn);
  conns.push(conn);
  return sent;
}
const framesOf = (sent: Frame[], t: string) => sent.filter((f) => f.t === t).map((f) => f.d!);

async function waitFor(check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function setName(userId: bigint, displayName: string) {
  await db.update(schema.users).set({ displayName }).where(eq(schema.users.id, userId));
}
async function pair() {
  const a = await createUser();
  const b = await createUser();
  await setName(a, 'Ari');
  await setName(b, 'Bo');
  const dm = await createDmChannel([a, b]);
  return { a, b, dm };
}
/** A poke row written straight to the table (the route throttles one poke
 *  per pair per 10 s), `hoursAgo` old. */
async function seedPoke(
  p: { dm: bigint; from: bigint; to: bigint },
  opts: { hoursAgo?: number; seen?: boolean; resolved?: boolean; pokeType?: string } = {},
) {
  const id = nextSnowflake();
  await db.insert(schema.pokes).values({
    id,
    channelId: p.dm,
    initiatorId: p.from,
    recipientId: p.to,
    pokeType: opts.pokeType ?? 'wave',
    createdAt: new Date(Date.now() - (opts.hoursAgo ?? 0) * 3_600_000),
    seen: opts.seen ?? false,
    resolved: opts.resolved ?? false,
  });
  return id;
}
function dobForAge(years: number): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

describe.runIf(dbReady)('pending pokes (integration)', () => {
  beforeAll(() => {
    registry.init();
  });
  afterEach(() => {
    for (const c of conns) registry.remove(c);
    conns.length = 0;
    pushed.length = 0;
    __resetBlacklistStoreToMemory();
  });
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('migration 0138 is journaled after 0137 and left `resolved` (default false) and its partial index', async () => {
    const journal = JSON.parse(
      readFileSync(new URL('../../../packages/db/migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string; when: number }> };
    const i = journal.entries.findIndex((e) => e.tag === '0138_poke_pending');
    expect(i).toBeGreaterThan(0);
    expect(journal.entries[i - 1]!.tag).toBe('0137_achievements_catalog');
    expect(journal.entries[i]!.idx).toBe(journal.entries[i - 1]!.idx + 1);
    expect(journal.entries[i]!.when).toBe(journal.entries[i - 1]!.when + 86_400_000);

    const [col] = (await db.execute(sql`
      SELECT column_default, is_nullable FROM information_schema.columns
       WHERE table_name = 'pokes' AND column_name = 'resolved'`)) as unknown as Array<{
      column_default: string;
      is_nullable: string;
    }>;
    // New pokes start pending; the first step's DEFAULT true only covered the
    // rows that existed when it ran.
    expect(col).toEqual({ column_default: 'false', is_nullable: 'NO' });
    const [idx] = (await db.execute(sql`
      SELECT indexdef FROM pg_indexes WHERE tablename = 'pokes' AND indexname = 'idx_pokes_pending'`)) as unknown as Array<{
      indexdef: string;
    }>;
    expect(idx!.indexdef).toMatch(/\(recipient_id, channel_id, id\) WHERE \(resolved = false\)/);
  });

  it('a poke is pending for its recipient only, and POKE carries the stored id + created_at', async () => {
    const { a, b, dm } = await pair();
    const bFrames = listen(b, [dm]);
    const r = await poke(a, dm, 'poke');
    expect(r.status).toBe(200);

    const [row] = await db.select().from(schema.pokes).where(eq(schema.pokes.channelId, dm));
    expect(row).toMatchObject({ resolved: false, seen: false, recipientId: b });
    const [ev] = framesOf(bFrames, 'POKE');
    expect(ev).toMatchObject({
      channel_id: dm.toString(),
      poke_type: 'poke',
      emoji: '👉',
      initiator_id: a.toString(),
      initiator_name: 'Ari',
      id: row!.id.toString(),
      created_at: row!.createdAt.toISOString(),
    });

    expect(await pendingOf(b, dm)).toEqual({
      id: row!.id.toString(),
      pokeType: 'poke',
      emoji: '👉',
      initiatorId: a.toString(),
      createdAt: row!.createdAt.toISOString(),
      count: 1,
      seen: false,
    });
    // The poker has nothing pending, and the DM still lists for them.
    const mine = await dmEntry(a, dm);
    expect(mine).toBeDefined();
    expect(mine!.pendingPoke).toBeUndefined();
  });

  it('the poke push says what happened and carries the poke category + routing data on every transport', async () => {
    const { a, b, dm } = await pair();
    expect((await poke(a, dm, 'heart')).status).toBe(200);
    await waitFor(() => pushed.some((p) => p.userId === b));
    const { payload } = pushed.find((p) => p.userId === b)!;
    expect(payload).toMatchObject({
      title: 'Ari',
      body: '❤️ sent you a heart',
      url: `/channels/@me/${dm}`,
      tag: `poke-${dm}`,
      // iPhone replaces the previous poke's notification by this.
      collapseId: `poke-${dm}`,
      mutableContent: true,
      category: 'poke',
      data: { pokeEmoji: '❤️', pokeType: 'heart', channelId: dm.toString() },
    });
    // Not a message: no Reply category.
    expect(payload.kind).toBeUndefined();
    expect(pushed.some((p) => p.userId === a)).toBe(false);

    expect(apnsCollapseId(payload)).toBe(`poke-${dm}`);
    const apns = JSON.parse(buildApnsPayload(payload));
    expect(apns.aps.category).toBe('poke');
    expect(apns.aps.alert).toEqual({ title: 'Ari', body: '❤️ sent you a heart' });
    expect(apns).toMatchObject({ pokeEmoji: '❤️', pokeType: 'heart', channelId: dm.toString() });
    const fcm = buildFcmMessage(payload, 'tok') as { data: Record<string, unknown> };
    expect(fcm.data).toMatchObject({
      channelId: dm.toString(),
      pokeType: 'heart',
      pokeEmoji: '❤️',
      tag: `poke-${dm}`,
      body: '❤️ sent you a heart',
    });
    for (const v of Object.values(fcm.data)) expect(typeof v).toBe('string');
  });

  it('GET …/pokes marks it seen but leaves it pending, and tells only the recipient (POKE_STATE)', async () => {
    const { a, b, dm } = await pair();
    // An older unseen poke too: count covers every unanswered one.
    await seedPoke({ dm, from: a, to: b }, { hoursAgo: 2 });
    expect((await poke(a, dm)).status).toBe(200);
    expect(await pendingOf(b, dm)).toMatchObject({ count: 2, seen: false, pokeType: 'poke' });

    const aFrames = listen(a, [dm]);
    const bFrames = listen(b, [dm]);
    const list = await listPokes(b, dm);
    expect(list.status).toBe(200);
    expect(list.json.unread).toBe(2);

    const pending = await pendingOf(b, dm);
    expect(pending).toMatchObject({ count: 2, seen: true, pokeType: 'poke' });
    expect(framesOf(bFrames, 'POKE_STATE')).toEqual([
      {
        channel_id: dm.toString(),
        pending: {
          id: pending.id,
          poke_type: 'poke',
          emoji: '👉',
          initiator_id: a.toString(),
          created_at: pending.createdAt,
          count: 2,
          seen: true,
        },
      },
    ]);
    expect(framesOf(aFrames, 'POKE_STATE')).toHaveLength(0);

    // Nothing left to flip: no second frame.
    expect((await listPokes(b, dm)).json.unread).toBe(0);
    expect(framesOf(bFrames, 'POKE_STATE')).toHaveLength(1);
  });

  it('poking back answers it — the pending poke moves to the other side', async () => {
    const { a, b, dm } = await pair();
    expect((await poke(a, dm)).status).toBe(200);
    const aFrames = listen(a, [dm]);
    const bFrames = listen(b, [dm]);
    expect((await poke(b, dm, 'wave')).status).toBe(200);

    expect(await pendingOf(b, dm)).toBeUndefined();
    expect(await pendingOf(a, dm)).toMatchObject({ pokeType: 'wave', emoji: '👋', count: 1, seen: false });
    // B's devices drop it; A's get the new POKE (and no POKE_STATE).
    await waitFor(() => framesOf(bFrames, 'POKE_STATE').length === 1);
    expect(framesOf(bFrames, 'POKE_STATE')[0]).toEqual({ channel_id: dm.toString(), pending: null });
    expect(framesOf(aFrames, 'POKE')).toHaveLength(1);
    expect(framesOf(aFrames, 'POKE_STATE')).toHaveLength(0);
    const rows = await db
      .select({ recipientId: schema.pokes.recipientId, resolved: schema.pokes.resolved, seen: schema.pokes.seen })
      .from(schema.pokes)
      .where(eq(schema.pokes.channelId, dm));
    expect(rows.find((r) => r.recipientId === b)).toEqual({ recipientId: b, resolved: true, seen: true });
  });

  it('a failing answer-resolve never costs the poke itself (savepoint)', async () => {
    const { a, b, dm } = await pair();
    expect((await poke(a, dm)).status).toBe(200);
    // B pokes back while resolving B's own pending poke blows up mid-transaction.
    resolveFault.failNext = true;
    expect((await poke(b, dm, 'fire')).status).toBe(200);
    expect(resolveFault.failNext).toBe(false);
    // B's poke was still stored and is pending for A, with its tally...
    expect(await pendingOf(a, dm)).toMatchObject({ pokeType: 'fire', count: 1 });
    const [tally] = await db
      .select()
      .from(schema.pokeTallies)
      .where(and(eq(schema.pokeTallies.initiatorId, b), eq(schema.pokeTallies.recipientId, a)));
    expect(tally?.pokeCount).toBe(1);
    // ...and only the answer was lost: A's poke still waits for B.
    expect(await pendingOf(b, dm)).toMatchObject({ pokeType: 'poke', count: 1 });
  });

  it('a live message answers it; a scheduled message firing does not', async () => {
    const { a, b, dm } = await pair();
    expect((await poke(a, dm)).status).toBe(200);

    // B's scheduled message fires (B isn't there): still pending.
    const [channel] = await db.select().from(schema.channels).where(eq(schema.channels.id, dm));
    const [author] = await db.select().from(schema.users).where(eq(schema.users.id, b));
    await fireScheduled({
      row: {
        id: nextSnowflake(),
        authorId: b,
        channelId: dm,
        content: 'scheduled hello',
        attachments: [],
        replyToMessageId: null,
        scheduledFor: new Date(),
        attempts: 0,
        lastError: null,
        claimedAt: new Date(),
        createdAt: new Date(),
      } as unknown as schema.ScheduledMessage,
      channel: channel!,
      author: author ?? null,
    });
    const fired = await db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, dm), eq(schema.messages.content, 'scheduled hello')));
    expect(fired).toHaveLength(1);
    expect(await pendingOf(b, dm)).toMatchObject({ count: 1 });

    // A's own message answers nothing of B's.
    expect((await send(a, dm, 'did you see?')).status).toBe(201);
    expect(await pendingOf(b, dm)).toMatchObject({ count: 1 });

    // B's live message does.
    const bFrames = listen(b, [dm]);
    expect((await send(b, dm, 'hi!')).status).toBe(201);
    await waitFor(async () => (await pendingOf(b, dm)) === undefined);
    await waitFor(() => framesOf(bFrames, 'POKE_STATE').length === 1);
    expect(framesOf(bFrames, 'POKE_STATE')[0]).toEqual({ channel_id: dm.toString(), pending: null });
  });

  it('dismiss clears it on the dismisser’s devices only, idempotently; DMs only', async () => {
    const { a, b, dm } = await pair();
    expect((await poke(a, dm)).status).toBe(200);
    const aFrames = listen(a, [dm]);
    const bFrames = listen(b, [dm]);

    const r = await dismiss(b, dm);
    expect(r).toEqual({ status: 200, json: { ok: true } });
    expect(await pendingOf(b, dm)).toBeUndefined();
    expect(framesOf(bFrames, 'POKE_STATE')).toEqual([{ channel_id: dm.toString(), pending: null }]);
    expect(framesOf(aFrames, 'POKE_STATE')).toHaveLength(0);

    // Again: still ok, nothing to tell anyone.
    expect((await dismiss(b, dm)).status).toBe(200);
    expect(framesOf(bFrames, 'POKE_STATE')).toHaveLength(1);
    // Dismissing doesn't touch the poker's side, and the history stays.
    expect((await listPokes(b, dm)).json.pokes).toHaveLength(1);

    // Not a recipient: 404. A group DM: 400.
    const stranger = await createUser();
    expect((await dismiss(stranger, dm)).status).toBe(404);
    const group = await createDmChannel([a, b, stranger], 'group_dm');
    expect((await dismiss(a, group)).status).toBe(400);
  });

  it('older than the window, a closed DM, or a poker who left: not pending', async () => {
    expect(POKE_PENDING_HOURS).toBe(72);
    const p = await pair();
    await seedPoke({ dm: p.dm, from: p.a, to: p.b }, { hoursAgo: POKE_PENDING_HOURS + 1 });
    expect(await pendingOf(p.b, p.dm)).toBeUndefined();
    const fresh = await seedPoke({ dm: p.dm, from: p.a, to: p.b }, { hoursAgo: POKE_PENDING_HOURS - 1 });
    // Only the unexpired one counts.
    expect(await pendingOf(p.b, p.dm)).toMatchObject({ id: fresh.toString(), count: 1 });

    // The recipient closed the DM: gone from their list, and from the map.
    const q = await pair();
    await seedPoke({ dm: q.dm, from: q.a, to: q.b });
    expect((await pendingForUser(q.b)).has(q.dm.toString())).toBe(true);
    await closeDMForUser({ channelId: q.dm, userId: q.b });
    expect((await pendingForUser(q.b)).has(q.dm.toString())).toBe(false);

    // The poker closed it: it can't be poked back there, so it isn't shown.
    const r = await pair();
    await seedPoke({ dm: r.dm, from: r.a, to: r.b });
    await closeDMForUser({ channelId: r.dm, userId: r.a });
    expect(await dmEntry(r.b, r.dm)).toBeDefined();
    expect(await pendingOf(r.b, r.dm)).toBeUndefined();

    // A resolved row is never pending (what 0138 made every old poke).
    const s = await pair();
    await seedPoke({ dm: s.dm, from: s.a, to: s.b }, { resolved: true });
    expect(await pendingOf(s.b, s.dm)).toBeUndefined();
  });

  it('a block hides it either way, refuses the poke, and resolves it for good', async () => {
    const { a, b, dm } = await pair();
    await seedPoke({ dm, from: a, to: b });
    await seedPoke({ dm, from: b, to: a });
    expect(await pendingOf(b, dm)).toBeDefined();

    // Hidden while a block stands, whichever side holds it (filter only).
    await addRelationship(a, b, 'blocked');
    expect(await pendingOf(b, dm)).toBeUndefined();
    expect(await pendingOf(a, dm)).toBeUndefined();
    expect((await poke(a, dm)).status).toBe(404);
    expect((await poke(b, dm)).status).toBe(404);
    await unblockUser(a, b);
    expect(await pendingOf(b, dm)).toBeDefined();

    // Blocking through the service resolves both directions and tells each
    // side's devices; lifting the block doesn't bring them back.
    const aFrames = listen(a, [dm]);
    const bFrames = listen(b, [dm]);
    await blockUser(b, a);
    expect(framesOf(bFrames, 'POKE_STATE')).toEqual([{ channel_id: dm.toString(), pending: null }]);
    expect(framesOf(aFrames, 'POKE_STATE')).toEqual([{ channel_id: dm.toString(), pending: null }]);
    await unblockUser(b, a);
    expect(await pendingOf(b, dm)).toBeUndefined();
    expect(await pendingOf(a, dm)).toBeUndefined();

    // Supervision still refuses the poke itself.
    const minor = await createUser({ dateOfBirth: dobForAge(15) });
    const adult = await createUser({ dateOfBirth: dobForAge(30) });
    const sdm = await createDmChannel([minor, adult]);
    const sr = await poke(adult, sdm);
    expect(sr.status).toBe(403);
    expect(sr.json.error.details).toEqual({ supervisionRestricted: 'dm' });
  });

  it('a pair supervision now keeps apart: hidden on both sides and in POKE_STATE, not resolved', async () => {
    // A guardian-linked minor gets the friends-only default.
    const parent = await createUser({ dateOfBirth: dobForAge(40) });
    const minor = await createUser({ dateOfBirth: dobForAge(15) });
    await db
      .insert(schema.parentChildLinks)
      .values({ parentId: parent, childId: minor, status: 'active', initiatedBy: 'parent' });
    const pal = await createUser({ dateOfBirth: dobForAge(30) });
    await addRelationship(minor, pal, 'friend');
    await addRelationship(pal, minor, 'friend');
    const dm = await createDmChannel([minor, pal]);

    // Friends: the poke goes through, and each side has one pending.
    expect((await poke(pal, dm)).status).toBe(200);
    await seedPoke({ dm, from: minor, to: pal });
    expect(await pendingOf(minor, dm)).toMatchObject({ initiatorId: pal.toString(), count: 1 });
    expect(await pendingOf(pal, dm)).toMatchObject({ initiatorId: minor.toString(), count: 1 });

    // They stop being friends: a poke back is refused now, so neither shows
    // as pending, though both still list the DM.
    await removeFriendOrRequest(pal, minor);
    const back = await poke(minor, dm);
    expect(back.status).toBe(403);
    expect(back.json.error.details).toEqual({ supervisionRestricted: 'dm' });
    expect(await dmEntry(minor, dm)).toBeDefined();
    expect(await pendingOf(minor, dm)).toBeUndefined();
    expect(await dmEntry(pal, dm)).toBeDefined();
    expect(await pendingOf(pal, dm)).toBeUndefined();
    // Looking at the pokes tells the minor's devices nothing is pending.
    const frames = listen(minor, [dm]);
    const list = await listPokes(minor, dm);
    expect(list.status).toBe(200);
    expect(list.json.unread).toBe(1);
    expect(framesOf(frames, 'POKE_STATE')).toEqual([{ channel_id: dm.toString(), pending: null }]);

    // Hidden, not answered: friends again inside the window, it is back.
    const rows = await db.select().from(schema.pokes).where(eq(schema.pokes.channelId, dm));
    expect(rows.every((r) => !r.resolved)).toBe(true);
    await addRelationship(minor, pal, 'friend');
    await addRelationship(pal, minor, 'friend');
    expect(await pendingOf(minor, dm)).toMatchObject({ initiatorId: pal.toString(), seen: true });
  });

  it('an intent token (watch / Siri) reads pendingPoke but cannot dismiss', async () => {
    const { a, b, dm } = await pair();
    expect((await poke(a, dm)).status).toBe(200);
    const token = await intent(b);
    const entry = await dmEntry(b, dm, token);
    expect(entry!.pendingPoke).toMatchObject({ pokeType: 'poke', count: 1, seen: false });
    const r = await call('POST', `/channels/${dm}/pokes/dismiss`, token);
    expect(r.status).toBe(403);
    expect(await pendingOf(b, dm)).toBeDefined();
    // ...and answers by poking back, which it may.
    expect((await call('POST', `/channels/${dm}/poke`, token, { pokeType: 'poke' })).status).toBe(200);
    expect(await pendingOf(b, dm)).toBeUndefined();
  });
});
