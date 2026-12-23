import { describe, it, expect, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { Permissions as P } from '@zekktris/shared/permissions';
import { signAccessToken } from '../src/auth/tokens';
import { createSession } from '../src/auth/sessions';
import { db, schema } from '../src/db';
import { eventBus } from '../src/gateway/bus';
import type { MessageDTO } from '../src/lib/dto';
import { errorHandler } from '../src/middleware';
import { dmsRouter } from '../src/routes/dms';
import { guildsRouter } from '../src/routes/guilds';
import { messagesRouter } from '../src/routes/messages';
import { usersRouter } from '../src/routes/users';
import { nextSnowflake } from '../src/snowflake';
import { addMember, cleanupAll, createChannel, createDmChannel, createGuild, createMessage, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = new Hono();
app.onError(errorHandler);
app.route('/channels', messagesRouter);
app.route('/users', usersRouter);
app.route('/users/@me/channels', dmsRouter);
app.route('/guilds', guildsRouter);

type Body = { message: MessageDTO; messages: MessageDTO[]; items: Array<{ message: MessageDTO }> };
async function ask(who: bigint, method: string, path: string, body?: object): Promise<{ status: number; json: Body }> {
  const { session } = await createSession({ userId: who, userAgent: 'test', ipAddress: null });
  const headers = {
    authorization: `Bearer ${await signAccessToken({ userId: who, sessionId: session.id })}`,
    'content-type': 'application/json',
  };
  const res = await app.request(path, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => null)) as Body };
}

/** The one update that goes out while `run` runs. */
async function update(run: () => Promise<unknown>): Promise<MessageDTO> {
  const told: MessageDTO[] = [];
  const stop = eventBus().subscribe((event) => {
    if (event.t === 'MESSAGE_UPDATE') told.push(event.d as MessageDTO);
  });
  await run();
  stop();
  expect(told).toHaveLength(1);
  return told[0]!;
}

/** A channel its owner alone is in, and a message there made of another. */
async function forwarded(more: object = {}) {
  const owner = await createUser();
  const guild = await createGuild(owner, P.VIEW_CHANNEL | P.READ_MESSAGE_HISTORY | P.SEND_MESSAGES);
  await addMember(guild, owner);
  const channel = await createChannel(guild);
  const source = await createMessage(channel, { authorId: owner, content: 'as it was' });
  const sent = await ask(owner, 'POST', `/channels/${channel}/messages`, { content: 'findable', forwardFromMessageId: String(source), ...more });
  expect(sent.status).toBe(201);
  return { owner, guild, channel, source, message: sent.json.message };
}

describe.skipIf(!dbReady)('a message', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  describe('says when it was read', () => {
    const [told, hidden] = [{ delivered: true, viewed: true }, { delivered: false, viewed: false }];
    const stamps = (m?: MessageDTO) => m && { delivered: m.deliveredAt !== null, viewed: m.viewedAt !== null };

    /** Nick wrote it, Bea read it. */
    async function read({ tells, type = 'dm' }: { tells: boolean; type?: 'dm' | 'group_dm' }) {
      const [nick, bea, otto] = [await createUser(), await createUser(), await createUser()];
      for (const who of [bea, otto]) await db.update(schema.users).set({ dmReadReceiptsEnabled: tells }).where(eq(schema.users.id, who));
      const dm = await createDmChannel(type === 'dm' ? [nick, bea] : [nick, bea, otto], type);
      const written = async (authorId: bigint) => {
        const id = await createMessage(dm, { authorId, content: 'findable', viewedAt: new Date() });
        await db.update(schema.messages).set({ deliveredAt: new Date(), pinned: true }).where(eq(schema.messages.id, id));
        await db.insert(schema.savedMessages).values({ userId: nick, messageId: id });
        return id;
      };
      return { nick, bea, dm, his: await written(nick), hers: await written(bea) };
    }

    /** What Nick is told, wherever he asks. */
    async function everywhere({ nick, dm }: { nick: bigint; dm: bigint }, message: bigint) {
      const of = async (path: string) => {
        const { messages, items } = (await ask(nick, 'GET', path)).json;
        return stamps((messages ?? items.map((item) => item.message)).find((m) => m.id === String(message)));
      };
      return {
        list: await of(`/channels/${dm}/messages`),
        single: stamps((await ask(nick, 'GET', `/channels/${dm}/messages/${message}`)).json.message),
        pins: await of(`/channels/${dm}/pins`),
        search: await of(`/channels/${dm}/messages/search?q=findable`),
        searchOfAll: await of('/users/@me/dms/search?q=findable'),
        saved: await of('/users/@me/saved'),
      };
    }
    const all = (what: object) => ({ list: what, single: what, pins: what, search: what, searchOfAll: what, saved: what });

    it('if its reader does', async () => {
      const it = await read({ tells: true });
      expect(await everywhere(it, it.his)).toEqual(all(told));
    });

    it('but not after its reader has closed the conversation', async () => {
      const it = await read({ tells: false });
      expect(await everywhere(it, it.his)).toEqual(all(hidden));
      expect((await ask(it.bea, 'DELETE', `/users/@me/channels/${it.dm}`)).status).toBe(200);
      expect(await everywhere(it, it.his)).toEqual(all(hidden));
      expect(stamps((await ask(it.nick, 'PATCH', `/channels/${it.dm}/messages/${it.his}`, { content: 'findable' })).json.message)).toEqual(hidden);
      // What Nick has read is Nick's to tell.
      expect(await everywhere(it, it.hers)).toEqual(all(told));
    });

    it('nor in a group', async () => {
      const it = await read({ tells: false, type: 'group_dm' });
      expect(await everywhere(it, it.his)).toEqual(all(hidden));
    });

    it('nor in what goes out after a vote', async () => {
      const it = await read({ tells: false });
      const [poll, option] = [nextSnowflake(), nextSnowflake()];
      await db.insert(schema.polls).values({ id: poll, messageId: it.his, question: 'Which?' });
      await db.insert(schema.pollOptions).values({ id: option, pollId: poll, text: 'this', position: 0 });
      expect(stamps(await update(() => ask(it.nick, 'POST', `/channels/${it.dm}/polls/${poll}/options/${option}/vote`)))).toEqual(hidden);
    });
  });

  it('is still a forward after a vote, and nobody is told who voted for what', async () => {
    const { owner, channel, message } = await forwarded({ poll: { question: 'Which?', options: ['a', 'b'], durationHours: 1 } });
    await db.insert(schema.reactions).values({ messageId: BigInt(message.id), userId: owner, emoji: 'x' });
    const { id, options } = message.poll!;
    const told = await update(() => ask(owner, 'POST', `/channels/${channel}/polls/${id}/options/${options[0]!.id}/vote`));
    expect(told).toMatchObject({
      forwardedFrom: message.forwardedFrom,
      reactions: [{ emoji: 'x', count: 1, me: false }],
      poll: { totalVoters: 1, myVotes: [], options: [{ voteCount: 1 }, { voteCount: 0 }] },
    });
  });

  it('is found whole in the search of a server', async () => {
    const { owner, guild, channel, message } = await forwarded();
    await db.insert(schema.reactions).values({ messageId: BigInt(message.id), userId: owner, emoji: 'x' });
    const [inChannel, inGuild] = [
      (await ask(owner, 'GET', `/channels/${channel}/messages/search?q=findable`)).json.messages,
      (await ask(owner, 'GET', `/guilds/${guild}/messages/search?q=findable`)).json.messages,
    ];
    expect(inGuild).toHaveLength(1);
    expect(inGuild).toEqual(inChannel);
  });

  it('shows nothing of one that has disappeared, before the sweep has got to it', async () => {
    const { owner, channel, source } = await forwarded();
    const seen = async () => (await ask(owner, 'GET', `/channels/${channel}/messages`)).json.messages.find((m) => m.forwardedFrom)!.forwardedFrom;
    const until = (ms: number) => db.update(schema.messages).set({ expiresAt: new Date(Date.now() + ms) }).where(eq(schema.messages.id, source));
    await until(60_000);
    expect(await seen()).toMatchObject({ content: 'as it was', deleted: false });
    await until(-1000);
    expect(await seen()).toMatchObject({ content: '', attachments: [], deleted: true });
  });
});
