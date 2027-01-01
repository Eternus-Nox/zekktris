/**
 * A picture's file is deleted when the picture is replaced or taken away, but
 * only if nothing else shows it. Anyone may name any address as their picture,
 * so naming that of someone else's and then taking it away deleted theirs.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// An upload folder of our own, set before src/env reads it: the sweep looks at
// everything that is in it.
vi.hoisted(() => {
  process.env.UPLOAD_DIR = `${process.env.TMPDIR || '/tmp'}/zekktris-pictures-in-use-${process.pid}-${Date.now()}`;
});

import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { jobs, runJob } from '../src/jobs';
import { createApp } from '../src/server';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { purgeAccount, purgeGuild } from '../src/services/purge';
import { runAttachmentGcSweep, saveUploadedFile } from '../src/services/uploads';
import { asFile, png } from './helpers/pictures';
import { addMember, cleanupAll, createChannel, createGuild, createMessage, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const ready = await probeDb();
const app = createApp();
const folder = (url: string) => path.join(env.UPLOAD_DIR, url.split('/')[2]!);

const picture = () => saveUploadedFile(asFile(png(8, 8), 'a.png', 'image/png'));

async function send(method: string, route: string, userId: bigint, body: object) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const res = await app.request(route.startsWith('/api') ? route : `/api/v1${route}`, {
    method,
    headers: { authorization: `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const answer = await res.text();
  expect(res.ok, answer).toBe(true);
  return JSON.parse(answer || '{}') as Record<string, { id: string; token: string }>;
}
const patch = (route: string, userId: bigint, body: object) => send('PATCH', route, userId, body);

describe.runIf(ready)('the file of a picture', () => {
  let someone: bigint;
  let theirs: string;
  let photo: string;

  beforeAll(async () => {
    someone = await createUser();
    theirs = (await picture()).url;
    await db.update(schema.users).set({ avatarUrl: theirs }).where(eq(schema.users.id, someone));
    // And one they sent.
    const messageId = await createMessage(await createChannel(await createGuild(someone)), { authorId: someone, content: 'x' });
    const sent = await picture();
    photo = sent.url;
    await db.insert(schema.attachments).values({
      id: sent.attachmentId,
      messageId,
      filename: 'a.png',
      contentType: 'image/png',
      size: sent.size,
      url: photo,
    });
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await cleanupAll();
    await fs.rm(env.UPLOAD_DIR, { recursive: true, force: true });
    await closeDb();
  });

  /** Names both of theirs as pictures of one's own, with something of one's own as the sign that the work is done. */
  const ways: Array<[string, (a: string, b: string) => Promise<void>]> = [
    [
      'taken away from a profile',
      async (a, b) => {
        const me = await createUser();
        await patch('/users/@me', me, { avatarUrl: a, bannerUrl: b });
        await patch('/users/@me', me, { avatarUrl: null, bannerUrl: null });
      },
    ],
    [
      'taken away from a server',
      async (a, b) => {
        const me = await createUser();
        const guildId = await createGuild(me);
        await addMember(guildId, me);
        await patch(`/guilds/${guildId}`, me, { iconUrl: a, bannerUrl: b });
        await patch(`/guilds/${guildId}`, me, { iconUrl: null, bannerUrl: null });
      },
    ],
    [
      'gone with a server',
      async (a, b) => {
        const guildId = await createGuild(await createUser());
        await db.update(schema.guilds).set({ iconUrl: a, bannerUrl: b }).where(eq(schema.guilds.id, guildId));
        await purgeGuild(guildId);
      },
    ],
    [
      'gone with an account',
      async (a, b) => {
        const me = await createUser();
        await db.update(schema.users).set({ avatarUrl: a, bannerUrl: b }).where(eq(schema.users.id, me));
        await purgeAccount(me);
      },
    ],
  ];
  it.each(ways)('%s: deleted, unless someone else has it', async (_way, take) => {
    const mine = [(await picture()).url, (await picture()).url] as const;
    await take(...mine);
    for (const url of mine) await expect.poll(() => existsSync(folder(url))).toBe(false);

    await take(theirs, photo);
    // Not waited for by the request that did it.
    await new Promise((go) => setTimeout(go, 300));
    expect([existsSync(folder(theirs)), existsSync(folder(photo))]).toEqual([true, true]);
  });

  it('stays if the hourly sweep cannot find out who uses it', async () => {
    const unused = (await picture()).url;
    const old = new Date(Date.now() - 2 * 3600_000);
    for (const url of [theirs, photo, unused]) await fs.utimes(folder(url), old, old);
    // The connection to the database breaks for one of the sweep's queries.
    const select = db.selectDistinct.bind(db);
    vi.spyOn(db, 'selectDistinct').mockImplementation(((fields: { url?: unknown }) => {
      if (fields?.url === schema.users.avatarUrl) throw new Error('CONNECTION_ENDED');
      return select(fields as never);
    }) as never);
    await runAttachmentGcSweep().catch(() => {});
    expect([existsSync(folder(theirs)), existsSync(folder(photo))]).toEqual([true, true]);

    vi.restoreAllMocks();
    await runAttachmentGcSweep();
    expect([theirs, photo, unused].map((url) => existsSync(folder(url)))).toEqual([true, true, false]);
  });

  it('stays if its address was given with the name of this server in front of it', async () => {
    const me = await createUser();
    const guildId = await createGuild(me);
    await addMember(guildId, me);
    const channelId = await createChannel(guildId);
    const files = [await picture(), await picture(), await picture(), await picture(), await picture(), await picture()].map(({ url }) => url);
    const whole = files.map((url) => `${new URL(env.PUBLIC_URL).origin}${url}`);
    const party = { name: 'A party', startAt: new Date(Date.now() + 86_400_000).toISOString(), locationKind: 'external', locationText: 'here' };

    await send('POST', `/channels/${channelId}/webhooks`, me, { name: 'One', avatarUrl: whole[0] });
    const { webhook } = await send('POST', `/channels/${channelId}/webhooks`, me, { name: 'Two' });
    await patch(`/webhooks/${webhook!.id}`, me, { avatarUrl: whole[1] });
    await send('POST', `/api/webhooks/${webhook!.id}/${webhook!.token}`, me, { content: 'x', avatar_url: whole[2] });
    await send('POST', `/guilds/${guildId}/events`, me, { ...party, imageUrl: whole[3] });
    const { event } = await send('POST', `/guilds/${guildId}/events`, me, party);
    await patch(`/guilds/${guildId}/events/${event!.id}`, me, { imageUrl: whole[4] });

    const old = new Date(Date.now() - 2 * 3600_000);
    for (const url of files) await fs.utimes(folder(url), old, old);
    await runAttachmentGcSweep();
    expect(files.map((url) => existsSync(folder(url)))).toEqual([true, true, true, true, true, false]);
  });

  it('stays if it is older than all there is: then it is of another database', async () => {
    // The accounts from when this channel was made are gone. Its files are not of another one.
    const [first] = await db.select({ id: schema.users.id }).from(schema.users).orderBy(schema.users.id).limit(1);
    const channel = first!.id - 2n;
    await db.insert(schema.channels).values({ id: channel, type: 'group_dm' });
    const [before, then, since] = [path.join(env.UPLOAD_DIR, '1'), path.join(env.UPLOAD_DIR, String(channel + 1n)), folder((await picture()).url)];
    const old = new Date(Date.now() - 2 * 3600_000);
    for (const one of [before, then]) await fs.mkdir(one);
    for (const one of [before, then, since]) await fs.utimes(one, old, old);
    try {
      expect(await runJob(jobs.find(({ name }) => name === 'unused-files')!)).toBe(true);
    } finally {
      await db.delete(schema.channels).where(eq(schema.channels.id, channel));
    }
    expect([before, then, since].map(existsSync)).toEqual([true, false, false]);
  });
});
