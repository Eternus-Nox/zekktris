import { describe, it, expect, afterAll, afterEach, beforeAll } from 'vitest';
import { Hono } from 'hono';
import type { WebSocket } from 'ws';
import { eq } from 'drizzle-orm';
import { Permissions as P } from '@zekktris/shared/permissions';
import { canReachByDmOrCall } from '../src/services/relationships';
import { computeMemberChannelPermissions } from '../src/services/permissions';
import { getOrCreateDM, ensureRecipient } from '../src/services/dms';
import { db, schema } from '../src/db';
import { messagesRouter } from '../src/routes/messages';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { Connection } from '../src/gateway/connection';
import { registry } from '../src/gateway/registry';
import {
  createUser,
  createGuild,
  addMember,
  createDmChannel,
  addRelationship,
  trackChannel,
  cleanupAll,
} from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping DM-gating tests — no database reachable');
}

const has = (perms: bigint, bit: bigint) => (perms & bit) === bit;

describe.runIf(dbReady)('DM permission gating (integration)', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  describe('canReachByDmOrCall', () => {
    it('always allows reaching yourself', async () => {
      const a = await createUser();
      expect(await canReachByDmOrCall(a, a)).toBe(true);
    });

    it('allows a friend', async () => {
      const a = await createUser();
      const b = await createUser();
      await addRelationship(a, b, 'friend');
      expect(await canReachByDmOrCall(a, b)).toBe(true);
    });

    it('denies when blocked in either direction', async () => {
      const a = await createUser();
      const b = await createUser();
      await addRelationship(b, a, 'blocked'); // recipient blocked the sender
      expect(await canReachByDmOrCall(a, b)).toBe(false);
    });

    it('denies strangers with no shared context', async () => {
      const a = await createUser();
      const b = await createUser();
      expect(await canReachByDmOrCall(a, b)).toBe(false);
    });

    it('allows a server member when the recipient opted in and they share a guild', async () => {
      const owner = await createUser();
      const sender = await createUser();
      const recipient = await createUser({ allowDmsFromServerMembers: true });
      const g = await createGuild(owner, 0n);
      await addMember(g, sender);
      await addMember(g, recipient);
      expect(await canReachByDmOrCall(sender, recipient)).toBe(true);
    });

    it('still denies an opted-in recipient with no shared guild', async () => {
      const sender = await createUser();
      const recipient = await createUser({ allowDmsFromServerMembers: true });
      expect(await canReachByDmOrCall(sender, recipient)).toBe(false);
    });
  });

  describe('computeMemberChannelPermissions on a DM channel', () => {
    it('grants recipients the DM permission set and non-recipients nothing', async () => {
      const a = await createUser();
      const b = await createUser();
      const stranger = await createUser();
      const dm = await createDmChannel([a, b]);
      const perms = await computeMemberChannelPermissions(dm, a);
      expect(has(perms, P.VIEW_CHANNEL)).toBe(true);
      expect(has(perms, P.SEND_MESSAGES)).toBe(true);
      expect(has(perms, P.MANAGE_CHANNELS)).toBe(false); // DMs don't grant management
      expect(await computeMemberChannelPermissions(dm, stranger)).toBe(0n);
    });
  });

  describe('ensureRecipient', () => {
    it('resolves for a recipient and rejects a non-recipient', async () => {
      const a = await createUser();
      const b = await createUser();
      const stranger = await createUser();
      const dm = await createDmChannel([a, b]);
      await expect(ensureRecipient(dm, a)).resolves.toBeUndefined();
      await expect(ensureRecipient(dm, stranger)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('getOrCreateDM', () => {
    it('rejects DMing yourself', async () => {
      const a = await createUser();
      await expect(getOrCreateDM(a, a)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('rejects when the gate denies (blocked) without leaking existence', async () => {
      const a = await createUser();
      const b = await createUser();
      await addRelationship(a, b, 'blocked');
      await expect(getOrCreateDM(a, b)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('creates a DM for a reachable pair and is idempotent', async () => {
      const a = await createUser();
      const b = await createUser();
      await addRelationship(a, b, 'friend');
      const first = await getOrCreateDM(a, b);
      trackChannel(first.channelId);
      expect(first.created).toBe(true);
      const second = await getOrCreateDM(a, b);
      expect(second.created).toBe(false);
      expect(second.channelId).toBe(first.channelId);
      await expect(ensureRecipient(first.channelId, a)).resolves.toBeUndefined();
      await expect(ensureRecipient(first.channelId, b)).resolves.toBeUndefined();
    });
  });

  // A poke is a notification (a gateway event + a push), so it must face the
  // same 1:1 gates as sending a message. Blocking doesn't close the DM, and
  // POST /poke used to check neither a block nor supervision: a blocked user
  // could keep buzzing the person who blocked them.
  describe('POST /channels/:id/poke applies the DM send gates', () => {
    const app = new Hono();
    app.onError(errorHandler);
    app.route('/channels', messagesRouter);

    async function poke(userId: bigint, dm: bigint) {
      const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
      const token = await signAccessToken({ userId, sessionId: session.id });
      const res = await app.request(`/channels/${dm}/poke`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ pokeType: 'poke' }),
      });
      return { status: res.status, json: (await res.json().catch(() => null)) as any };
    }

    type Frame = { t?: string; d?: Record<string, unknown> };
    const conns: Connection[] = [];
    /** A live gateway connection for `userId`, recording every frame. */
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
    const storedPokes = (dm: bigint) =>
      db.select().from(schema.pokes).where(eq(schema.pokes.channelId, dm));

    beforeAll(() => {
      registry.init();
    });
    afterEach(() => {
      for (const c of conns) registry.remove(c);
      conns.length = 0;
    });

    function dobForAge(years: number): string {
      const d = new Date();
      d.setUTCFullYear(d.getUTCFullYear() - years);
      d.setUTCDate(d.getUTCDate() - 1);
      return d.toISOString().slice(0, 10);
    }

    it('404s a poke across a block in either direction, and nothing reaches the other side', async () => {
      // The recipient blocked the poker.
      const a = await createUser();
      const b = await createUser();
      const dm = await createDmChannel([a, b]);
      await addRelationship(b, a, 'blocked');
      const bFrames = listen(b, [dm]);
      const r = await poke(a, dm);
      expect(r.status).toBe(404);
      expect(r.json.error.code).toBe('NOT_FOUND');
      // The poker blocked the recipient: same answer, so the response never
      // says which side blocked.
      const c = await createUser();
      const d = await createUser();
      const dm2 = await createDmChannel([c, d]);
      await addRelationship(c, d, 'blocked');
      expect((await poke(c, dm2)).status).toBe(404);
      expect((await poke(d, dm2)).status).toBe(404);

      expect(bFrames.filter((f) => f.t === 'POKE')).toHaveLength(0);
      expect(await storedPokes(dm)).toHaveLength(0);
      expect(await storedPokes(dm2)).toHaveLength(0);
    });

    it('403s a supervision-restricted pair (supervisionRestricted: dm), both ways', async () => {
      // An unlinked minor is locked down (dmPolicy 'none'), even with a DM
      // that already exists.
      const minor = await createUser({ dateOfBirth: dobForAge(15) });
      const adult = await createUser({ dateOfBirth: dobForAge(30) });
      await addRelationship(minor, adult, 'friend');
      await addRelationship(adult, minor, 'friend');
      const dm = await createDmChannel([minor, adult]);
      const minorFrames = listen(minor, [dm]);
      for (const from of [adult, minor]) {
        const r = await poke(from, dm);
        expect(r.status).toBe(403);
        expect(r.json.error.details).toEqual({ supervisionRestricted: 'dm' });
      }
      expect(minorFrames.filter((f) => f.t === 'POKE')).toHaveLength(0);
      expect(await storedPokes(dm)).toHaveLength(0);
    });

    it('still pokes a reachable pair', async () => {
      const a = await createUser();
      const b = await createUser();
      const dm = await createDmChannel([a, b]);
      const bFrames = listen(b, [dm]);
      expect((await poke(a, dm)).status).toBe(200);
      expect(bFrames.filter((f) => f.t === 'POKE')).toHaveLength(1);
      expect(await storedPokes(dm)).toHaveLength(1);
    });
  });
});
