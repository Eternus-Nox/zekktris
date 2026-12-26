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

async function patch(route: string, userId: bigint, body: object) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const res = await app.request(`/api/v1${route}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
}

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
});
