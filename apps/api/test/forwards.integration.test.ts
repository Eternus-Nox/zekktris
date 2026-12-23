import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { Permissions as P } from '@zekktris/shared/permissions';
import { signAccessToken } from '../src/auth/tokens';
import { createSession } from '../src/auth/sessions';
import { db, schema } from '../src/db';
import { eventBus } from '../src/gateway/bus';
import { errorHandler } from '../src/middleware';
import { messagesRouter } from '../src/routes/messages';
import { nextSnowflake } from '../src/snowflake';
import type { ForwardSourceDTO, MessageDTO } from '../src/lib/dto';
import { addMember, addOverride, cleanupAll, createChannel, createGuild, createMessage, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = new Hono();
app.onError(errorHandler);
app.route('/channels', messagesRouter);

/**
 * Whoever reads a forward may have no right to read what it was made from. It
 * shows that as it was when it was forwarded, wherever it is shown.
 */
describe.skipIf(!dbReady)('a forward out of a hidden channel', () => {
  const people = {} as { owner: bigint; reader: bigint };
  let hidden: bigint;
  let open: bigint;

  async function ask(who: bigint, method: string, path: string, body?: object) {
    const { session } = await createSession({ userId: who, userAgent: 'test', ipAddress: null });
    const headers = {
      authorization: `Bearer ${await signAccessToken({ userId: who, sessionId: session.id })}`,
      'content-type': 'application/json',
    };
    const res = await app.request(`/channels/${path}`, { method, headers, body: body && JSON.stringify(body) });
    expect(res.status, `${method} ${path}`).toBeLessThan(300);
    return (await res.json().catch(() => null)) as { message: MessageDTO; messages: MessageDTO[] };
  }

  /** A source with a picture, and a forward of it in the open channel. */
  async function forwarded() {
    const source = await createMessage(hidden, { authorId: people.owner, content: 'as it was' });
    const file = { id: nextSnowflake(), messageId: source, contentType: 'image/png', size: 5, width: 640, height: 480 };
    await db.insert(schema.attachments).values({ ...file, filename: 'a.png', url: `/cdn/${file.id}/a.png`, thumbnailUrl: '/cdn/t/a.webp' });
    const { message } = await ask(people.owner, 'POST', `${open}/messages`, { content: 'look', forwardFromMessageId: String(source) });
    return { source, forward: BigInt(message.id) };
  }

  /** What the forward shows someone who can't open the hidden channel. */
  async function shown(forward: bigint): Promise<ForwardSourceDTO[]> {
    const list = (await ask(people.reader, 'GET', `${open}/messages`)).messages.find((m) => m.id === String(forward));
    const one = (await ask(people.reader, 'GET', `${open}/messages/${forward}`)).message;
    await ask(people.owner, 'PUT', `${open}/pins/${forward}`);
    const pinned = (await ask(people.reader, 'GET', `${open}/pins`)).messages.find((m) => m.id === String(forward));
    // Whoever has the channel open gets the whole message again when its own text changes.
    const told: MessageDTO[] = [];
    const stop = eventBus().subscribe((event) => {
      if (event.t === 'MESSAGE_UPDATE') told.push(event.d as MessageDTO);
    });
    await ask(people.owner, 'PATCH', `${open}/messages/${forward}`, { content: 'look at this' });
    stop();
    expect(told).toHaveLength(1);
    return [list, one, pinned, told[0]].map((m) => m!.forwardedFrom!);
  }

  beforeAll(async () => {
    people.owner = await createUser();
    people.reader = await createUser();
    const guild = await createGuild(people.owner, P.VIEW_CHANNEL | P.READ_MESSAGE_HISTORY);
    await addMember(guild, people.owner);
    await addMember(guild, people.reader);
    [hidden, open] = [await createChannel(guild), await createChannel(guild)];
    await addOverride(hidden, 'role', guild, 0n, P.VIEW_CHANNEL);
  });

  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('stays as it was when its source is edited', async () => {
    const { source, forward } = await forwarded();
    await ask(people.owner, 'PATCH', `${hidden}/messages/${source}`, { content: 'for insiders only' });
    for (const from of await shown(forward)) {
      expect(from).toMatchObject({ messageId: String(source), content: 'as it was', deleted: false });
      expect(from.channel?.id).toBe(String(hidden));
      expect(from.author?.id).toBe(String(people.owner));
      // The picture with all that is known about it, not only its address.
      expect(from.attachments).toMatchObject([{ filename: 'a.png', width: 640, thumbnailUrl: '/cdn/t/a.webp', isVoiceMessage: false }]);
    }
  });

  it('shows nothing of a source that was deleted', async () => {
    const { source, forward } = await forwarded();
    await ask(people.owner, 'DELETE', `${hidden}/messages/${source}`);
    for (const from of await shown(forward)) expect(from).toMatchObject({ content: '', attachments: [], deleted: true });
  });

  it('shows nothing of a source that is gone', async () => {
    const { source, forward } = await forwarded();
    await db.delete(schema.messages).where(eq(schema.messages.id, source));
    for (const from of await shown(forward)) {
      expect(from).toMatchObject({ messageId: String(source), channel: null, author: null, content: '', attachments: [], deleted: true });
    }
  });
});
