/**
 * Files can be on their way for minutes. Whoever is banned, muted, signed out
 * or thrown out of the server before all of it is there, sends nothing any more.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Permissions } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { createSession, rotateSession } from '../src/auth/sessions';
import { signAccessToken, signIntentToken } from '../src/auth/tokens';
import { createApp } from '../src/server';
import { addMember, cleanupAll, createChannel, createDmChannel, createGuild, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = createApp();
const { guildMembers, guilds, messages, sessions, users } = schema;

interface Sender {
  who: bigint;
  session: typeof schema.sessions.$inferSelect;
  guildId: bigint;
}
type Sent = { type: string; body: string };
const JSON_TEXT: Sent = { type: 'application/json', body: '{"content":"hello","name":"hello"}' };
const WITH_FILE: Sent = {
  type: 'multipart/form-data; boundary=b',
  body: ['--b', 'Content-Disposition: form-data; name="payload_json"', '', '{"content":"hello"}', '--b', 'Content-Disposition: form-data; name="files[0]"; filename="a.txt"', 'Content-Type: text/plain', '', 'hello', '--b--', ''].join('\r\n'),
};

/** One half of it, `ms` later what happens, and the other half. */
function slowly(body: string, ms: number, happens: () => Promise<unknown>): ReadableStream<Uint8Array> {
  const bytes = Buffer.from(body);
  return new ReadableStream({
    async start(controller) {
      controller.enqueue(bytes.subarray(0, bytes.length >> 1));
      await new Promise((resolve) => setTimeout(resolve, ms));
      await happens();
      controller.enqueue(bytes.subarray(bytes.length >> 1));
      controller.close();
    },
  });
}

describe.runIf(dbReady)('what is on its way for a while', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  /** The status, and how many messages and servers there are of theirs. */
  async function sends({ type, body }: Sent, happens: (sender: Sender) => Promise<unknown>, { to = 'messages', ms = 1100 } = {}): Promise<number[]> {
    const [owner, who] = [await createUser(), await createUser()];
    const guildId = await createGuild(owner, Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.ATTACH_FILES);
    await addMember(guildId, who);
    const channelId = to === 'dm' ? await createDmChannel([owner, who]) : await createChannel(guildId);
    const { session } = await createSession({ userId: who, userAgent: null, ipAddress: null });
    const claims = { userId: who, sessionId: session.id };
    const authorization = to === 'dm' ? `Intent ${(await signIntentToken(claims)).token}` : `Bearer ${await signAccessToken(claims)}`;
    const headers = { authorization, 'content-type': type };
    const path = to === 'guilds' ? '/api/v1/guilds' : `/api/v1/channels/${channelId}/messages`;
    const sent = slowly(body, ms, () => happens({ who, session, guildId }));
    const answer = await app.request(path, { method: 'POST', headers, body: sent, duplex: 'half' } as RequestInit);
    const made = [await db.$count(messages, eq(messages.authorId, who)), await db.$count(guilds, eq(guilds.ownerId, who))];
    await db.delete(guilds).where(eq(guilds.ownerId, who));
    return [answer.status, ...made];
  }

  const ban = ({ who }: Sender) => db.update(users).set({ bannedAt: new Date() }).where(eq(users.id, who));
  const mute = ({ who }: Sender) => db.update(users).set({ mutedAt: new Date() }).where(eq(users.id, who));
  const signOut = ({ session }: Sender) => db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, session.id));
  const throwOut = ({ who, guildId }: Sender) => db.delete(guildMembers).where(and(eq(guildMembers.guildId, guildId), eq(guildMembers.userId, who)));
  const renew = ({ session }: Sender) => rotateSession(session.id, session.refreshTokenHash);
  const nothing = async () => {};

  it.concurrent.each([
    ['a text', JSON_TEXT],
    ['a file', WITH_FILE],
  ])('%s is stored only if they still may', async (_, sent) => {
    const all = { nothing, renew, ban, signOut, mute, throwOut };
    const answers = await Promise.all(Object.values(all).map((happens) => sends(sent, happens)));
    expect(Object.fromEntries(Object.keys(all).map((name, i) => [name, answers[i]]))).toEqual({
      nothing: [201, 1, 0],
      renew: [201, 1, 0],
      ban: [401, 0, 0],
      signOut: [401, 0, 0],
      mute: [403, 0, 0],
      throwOut: [404, 0, 0],
    });
  });

  it.concurrent('and so is what the share sheet sends', async () => {
    const answers = await Promise.all([nothing, renew, ban, signOut].map((happens) => sends(WITH_FILE, happens, { to: 'dm' })));
    expect(answers).toEqual([[201, 1, 0], [201, 1, 0], [401, 0, 0], [401, 0, 0]]);
  });

  it.concurrent('and so is anything else', async () => {
    expect(await Promise.all([nothing, ban].map((happens) => sends(JSON_TEXT, happens, { to: 'guilds' })))).toEqual([[201, 0, 1], [401, 0, 0]]);
  });

  /** It was sent before the ban, as far as anyone can tell. */
  it.concurrent('what was there at once is not asked about again', async () => {
    expect(await sends(JSON_TEXT, ban, { ms: 0 })).toEqual([201, 1, 0]);
  });
});
