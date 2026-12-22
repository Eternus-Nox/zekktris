/**
 * Server, channel and role names get the same single-line clean-up as display
 * names: invisible and bidi characters come out, and a name that would render
 * blank or span lines is refused. Emoji-only names, flags included, still
 * work. Invisible characters are written as escapes.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { guildsRouter } from '../src/routes/guilds';
import { channelsRouter } from '../src/routes/channels';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { createUser, createGuild, addMember, createChannel, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping server name hygiene tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/guilds', guildsRouter);
app.route('/channels', channelsRouter);

async function tokenFor(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return signAccessToken({ userId, sessionId: session.id });
}

function send(method: string, path: string, token: string, body: unknown) {
  return app.request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** A server owned by a fresh account, and that account's token. */
async function ownedGuild(): Promise<{ guildId: bigint; token: string }> {
  const owner = await createUser();
  const guildId = await createGuild(owner, 0n);
  await addMember(guildId, owner);
  return { guildId, token: await tokenFor(owner) };
}

async function guildName(guildId: bigint): Promise<string> {
  const [row] = await db
    .select({ name: schema.guilds.name })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId));
  return row!.name;
}

async function channelName(channelId: bigint): Promise<string | null> {
  const [row] = await db
    .select({ name: schema.channels.name })
    .from(schema.channels)
    .where(eq(schema.channels.id, channelId));
  return row!.name;
}

const BLANK_OR_MULTILINE = [
  '\u{3164}\u{3164}', // Hangul fillers
  '\u{2800}\u{2800}', // blank braille cells
  '\u{200E}\u{200F}\u{200D}', // direction marks and a joiner
  'Two\nLines',
  'Tab\tbed',
];

const FLAG_SCOTLAND = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';

describe.runIf(dbReady)('server, channel and role names', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('refuses a server name that would render blank or span lines', async () => {
    const { guildId, token } = await ownedGuild();
    for (const name of BLANK_OR_MULTILINE) {
      expect((await send('PATCH', `/guilds/${guildId}`, token, { name })).status).toBe(400);
    }
    expect(await guildName(guildId)).toBe('Seed Guild');
  });

  it('stores a server name without its bidi and invisible characters', async () => {
    const { guildId, token } = await ownedGuild();
    const res = await send('PATCH', `/guilds/${guildId}`, token, {
      name: '\u{2067}My\u{AD} Server\u{202E}',
    });
    expect(res.status).toBe(200);
    expect(await guildName(guildId)).toBe('My Server');
  });

  it('keeps an emoji-only channel name and refuses a blank one', async () => {
    const { guildId, token } = await ownedGuild();
    const channelId = await createChannel(guildId);
    const fire = '\u{1F525}\u{1F525}';
    expect((await send('PATCH', `/channels/${channelId}`, token, { name: fire })).status).toBe(200);
    expect(await channelName(channelId)).toBe(fire);

    for (const name of BLANK_OR_MULTILINE) {
      expect((await send('PATCH', `/channels/${channelId}`, token, { name })).status).toBe(400);
    }
    expect(await channelName(channelId)).toBe(fire);
  });

  it('refuses a blank role name and keeps a flag one whole', async () => {
    const { guildId, token } = await ownedGuild();
    for (const name of BLANK_OR_MULTILINE) {
      expect((await send('POST', `/guilds/${guildId}/roles`, token, { name })).status).toBe(400);
    }
    const res = await send('POST', `/guilds/${guildId}/roles`, token, { name: FLAG_SCOTLAND });
    expect(res.status).toBe(201);
    const { role } = (await res.json()) as { role: { name: string } };
    expect(role.name).toBe(FLAG_SCOTLAND);
  });
});
