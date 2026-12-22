import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { GatewayEvent } from '@zekktris/shared/events';
import { db, schema } from '../src/db';
import { usersRouter } from '../src/routes/users';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { eventBus, type PublishedEvent } from '../src/gateway/bus';
import { createGuild, createUser, addMember, cleanupAll } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();

describe.skipIf(!dbReady)('the server bar', () => {
  const app = new Hono();
  app.onError(errorHandler);
  app.route('/users', usersRouter);
  const heard: PublishedEvent[] = [];
  let stop = () => {};
  beforeAll(() => {
    stop = eventBus().subscribe((e) => heard.push(e));
  });
  afterEach(async () => {
    heard.length = 0;
    await cleanupAll();
  });
  afterAll(async () => {
    stop();
    await closeDb();
  });

  async function someone() {
    const me = await createUser();
    const servers = [await createGuild(me), await createGuild(me)];
    for (const s of servers) await addMember(s, me);
    const elsewhere = await createGuild(await createUser());
    const { session } = await createSession({ userId: me, userAgent: 'test', ipAddress: null });
    const token = await signAccessToken({ userId: me, sessionId: session.id });
    const patch = async (path: string, body: unknown) => {
      const r = await app.request(`/users/@me/${path}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    return { me, servers: servers.map(String), elsewhere: String(elsewhere), patch };
  }
  const told = () => heard.filter((e) => e.t === GatewayEvent.SERVER_BAR_UPDATE);

  // The iPhone app leaves out what is nil. A new folder has no colour, so every
  // folder made on an iPhone was refused, and the app didn't say so.
  it('takes a new folder without a word on its colour', async () => {
    const { me, servers, patch } = await someone();
    const folder = { id: 'fldr_abcd1234', name: 'New Folder', guildIds: [servers[0]] };
    const r = await patch('guild-folders', { folders: [folder] });
    expect(r).toEqual({ status: 200, body: { folders: [{ ...folder, color: null }] } });
    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, me));
    expect(row!.guildFolders).toEqual([{ ...folder, color: null }]);
    // With one, and with an explicit null (the web), as before.
    for (const color of ['#5865f2', null]) {
      const again = await patch('guild-folders', { folders: [{ ...folder, color }] });
      expect(again.body).toEqual({ folders: [{ ...folder, color }] });
    }
    expect((await patch('guild-folders', { folders: [{ ...folder, color: 'red' }] })).status).toBe(400);
  });

  it('tells their own devices, and nobody else, what is kept', async () => {
    const { me, servers, elsewhere, patch } = await someone();
    const folder = { id: 'fldr_abcd1234', name: ' Games ', color: null, guildIds: [servers[1], elsewhere] };
    await patch('guild-folders', { folders: [folder] });
    await patch('guild-order', { guildIds: [servers[1], elsewhere, servers[0]] });
    expect(told()).toEqual([
      {
        t: GatewayEvent.SERVER_BAR_UPDATE,
        d: { guildFolders: [{ id: 'fldr_abcd1234', name: 'Games', color: null, guildIds: [servers[1]] }] },
        audience: { kind: 'user', userId: me },
      },
      {
        t: GatewayEvent.SERVER_BAR_UPDATE,
        d: { guildOrder: [servers[1], servers[0]] },
        audience: { kind: 'user', userId: me },
      },
    ]);
  });

  it('says nothing about a refused change', async () => {
    const { patch } = await someone();
    expect((await patch('guild-folders', { folders: [{ id: 'nope', name: 'x', guildIds: [] }] })).status).toBe(400);
    expect(told()).toEqual([]);
  });
});
