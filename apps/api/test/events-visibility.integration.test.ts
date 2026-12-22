import { describe, it, expect, afterAll, afterEach } from 'vitest';
import { Hono } from 'hono';
import { Permissions as P } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { guildsRouter } from '../src/routes/guilds';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { eventBus, setEventBus, type PublishedEvent } from '../src/gateway/bus';
import {
  createUser,
  createGuild,
  addMember,
  createRole,
  assignRole,
  addOverride,
  cleanupAll,
} from './seed';
import { probeDb, closeDb } from './db-available';

// A scheduled event held in a voice channel belongs to that channel: members
// who can't see the channel don't get it from the list, the per-event routes,
// or the gateway, and an event manager can't place one in (or reach one in) a
// channel hidden from them. Events with no channel stay guild-wide.

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping events-visibility tests — no database reachable');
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

/** The seed helper only makes text channels and categories. */
async function createVoiceChannel(guildId: bigint): Promise<bigint> {
  const id = nextSnowflake();
  await db.insert(schema.channels).values({ id, type: 'guild_voice', guildId, name: `voice-${id}` });
  return id;
}

const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();
const READ = P.VIEW_CHANNEL | P.READ_MESSAGE_HISTORY | P.CONNECT;

type EventDTO = { id: string; name: string };

async function createEvent(
  g: bigint,
  token: string,
  name: string,
  where: { channel: bigint } | { text: string },
): Promise<Response> {
  return send('POST', `/guilds/${g}/events`, token, {
    name,
    startAt: inAnHour(),
    ...('channel' in where
      ? { locationKind: 'voice_channel', locationChannelId: where.channel.toString() }
      : { locationKind: 'external', locationText: where.text }),
  });
}

describe.runIf(dbReady)('scheduled events follow channel visibility (route)', () => {
  const originalBus = eventBus();

  afterEach(() => setEventBus(originalBus));

  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  function captureBus(): PublishedEvent[] {
    const out: PublishedEvent[] = [];
    setEventBus({
      publish: (e) => {
        out.push(e);
      },
      publishRemote: () => undefined,
      subscribe: () => () => undefined,
    });
    return out;
  }

  it('a member does not see, open, or RSVP to an event in a channel hidden from them', async () => {
    const owner = await createUser();
    const member = await createUser();
    const g = await createGuild(owner, READ);
    await addMember(g, owner);
    await addMember(g, member);
    const hidden = await createVoiceChannel(g);
    await addOverride(hidden, 'role', g, 0n, P.VIEW_CHANNEL);
    const open = await createVoiceChannel(g);
    const ownerToken = await tokenFor(owner);

    const secret = await createEvent(g, ownerToken, 'Secret raid', { channel: hidden });
    expect(secret.status).toBe(201);
    const secretId = ((await secret.json()) as { event: EventDTO }).event.id;
    expect((await createEvent(g, ownerToken, 'Open night', { channel: open })).status).toBe(201);
    expect((await createEvent(g, ownerToken, 'Picnic', { text: 'The park' })).status).toBe(201);

    const memberToken = await tokenFor(member);
    const list = await send('GET', `/guilds/${g}/events`, memberToken);
    expect(list.status).toBe(200);
    const names = ((await list.json()) as { events: EventDTO[] }).events.map((e) => e.name);
    expect(names.sort()).toEqual(['Open night', 'Picnic']);

    const ownerList = await send('GET', `/guilds/${g}/events`, ownerToken);
    const ownerNames = ((await ownerList.json()) as { events: EventDTO[] }).events.map((e) => e.name);
    expect(ownerNames.sort()).toEqual(['Open night', 'Picnic', 'Secret raid']);

    // Every per-event route answers as for a missing event.
    expect((await send('GET', `/guilds/${g}/events/${secretId}`, memberToken)).status).toBe(404);
    expect((await send('GET', `/guilds/${g}/events/${secretId}/attendees`, memberToken)).status).toBe(404);
    expect(
      (await send('PUT', `/guilds/${g}/events/${secretId}/rsvp`, memberToken, { status: 'going' })).status,
    ).toBe(404);
    expect((await send('DELETE', `/guilds/${g}/events/${secretId}/rsvp`, memberToken)).status).toBe(404);

    // The owner still has it.
    expect((await send('GET', `/guilds/${g}/events/${secretId}`, ownerToken)).status).toBe(200);
  });

  it('an event manager cannot place an event in, or reach one in, a channel hidden from them', async () => {
    const owner = await createUser();
    const manager = await createUser();
    const g = await createGuild(owner, READ);
    await addMember(g, owner);
    await addMember(g, manager);
    const managerRole = await createRole(g, P.MANAGE_EVENTS, 1);
    await assignRole(g, manager, managerRole);
    const hidden = await createVoiceChannel(g);
    await addOverride(hidden, 'role', g, 0n, P.VIEW_CHANNEL);
    const managerToken = await tokenFor(manager);

    const placed = await createEvent(g, managerToken, 'Sneaky', { channel: hidden });
    expect(placed.status).toBe(400);
    // Same answer as for a channel that isn't in the guild at all.
    const otherGuild = await createGuild(owner, READ);
    const foreign = await createVoiceChannel(otherGuild);
    const foreignRes = await createEvent(g, managerToken, 'Elsewhere', { channel: foreign });
    expect(foreignRes.status).toBe(400);
    const msg = async (r: Response) => ((await r.json()) as { error: { message: string } }).error.message;
    expect(await msg(placed)).toBe(await msg(foreignRes));

    const byOwner = await createEvent(g, await tokenFor(owner), 'Staff meeting', { channel: hidden });
    const id = ((await byOwner.json()) as { event: EventDTO }).event.id;
    expect((await send('PATCH', `/guilds/${g}/events/${id}`, managerToken, { name: 'Renamed' })).status).toBe(404);
    expect((await send('DELETE', `/guilds/${g}/events/${id}`, managerToken)).status).toBe(404);

    // Nor can they move a visible event into the hidden channel.
    const open = await createVoiceChannel(g);
    const mine = await createEvent(g, managerToken, 'Mine', { channel: open });
    const mineId = ((await mine.json()) as { event: EventDTO }).event.id;
    const moved = await send('PATCH', `/guilds/${g}/events/${mineId}`, managerToken, {
      locationChannelId: hidden.toString(),
    });
    expect(moved.status).toBe(400);
  });

  it('broadcasts an event in a channel to that channel only, and takes it back when it moves', async () => {
    const owner = await createUser();
    const g = await createGuild(owner, READ);
    await addMember(g, owner);
    const voice = await createVoiceChannel(g);
    const token = await tokenFor(owner);

    const published = captureBus();
    const created = await createEvent(g, token, 'Game night', { channel: voice });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { event: EventDTO }).event.id;
    const createdEvents = published.filter((e) => e.t.startsWith('SCHEDULED_EVENT_'));
    expect(createdEvents).toEqual([
      expect.objectContaining({
        t: 'SCHEDULED_EVENT_CREATE',
        audience: { kind: 'channel', channelId: voice, guildId: g },
      }),
    ]);

    // Moved out of the channel: a delete to the channel's viewers, then the
    // update to the whole guild.
    published.length = 0;
    const moved = await send('PATCH', `/guilds/${g}/events/${id}`, token, {
      locationKind: 'external',
      locationChannelId: null,
      locationText: 'The park',
    });
    expect(moved.status).toBe(200);
    expect(
      published
        .filter((e) => e.t.startsWith('SCHEDULED_EVENT_'))
        .map((e) => [e.t, e.audience.kind]),
    ).toEqual([
      ['SCHEDULED_EVENT_DELETE', 'channel'],
      ['SCHEDULED_EVENT_UPDATE', 'guild'],
    ]);

    published.length = 0;
    expect((await send('DELETE', `/guilds/${g}/events/${id}`, token)).status).toBe(200);
    expect(published.filter((e) => e.t.startsWith('SCHEDULED_EVENT_'))).toEqual([
      expect.objectContaining({
        t: 'SCHEDULED_EVENT_DELETE',
        d: { event_id: id, guild_id: g.toString() },
        audience: { kind: 'guild', guildId: g },
      }),
    ]);
  });
});
