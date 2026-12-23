/**
 * Pictures that were uploaded before pictures were fitted to their spots get
 * fitted once, by themselves, and nobody's app is left with a dead address.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// An upload folder of our own, set before src/env reads it: the job takes every
// picture that it finds, and other test files store some too.
vi.hoisted(() => {
  process.env.UPLOAD_DIR = `${process.env.TMPDIR || '/tmp'}/zekktris-old-pictures-${process.pid}-${Date.now()}`;
});

import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { eventBus, setEventBus, type PublishedEvent } from '../src/gateway/bus';
import { readImageHeader } from '../src/lib/imageHeader';
import { canShrinkPictures } from '../src/lib/media';
import { getSetting, setSetting } from '../src/services/instanceSettings';
import { fitOldPictures } from '../src/services/oldPictures';
import * as spotPictures from '../src/services/spotPictures';
import { runAttachmentGcSweep, saveUploadedFile } from '../src/services/uploads';
import { executeWebhook } from '../src/services/webhooks';
import { nextSnowflake } from '../src/snowflake';
import { asFile, gif, png, scene } from './helpers/pictures';
import { addMember, cleanupAll, createChannel, createGuild, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const ready = (await probeDb()) && canShrinkPictures();
const SINCE = 'pictures.fitted_since';
const folder = (url: string) => path.join(env.UPLOAD_DIR, url.split('/')[2]!);

describe.runIf(ready)('pictures from before', () => {
  const before = eventBus();
  const events: PublishedEvent[] = [];
  let since: string | null;

  beforeAll(async () => {
    since = await getSetting(SINCE);
  });
  beforeEach(async () => {
    events.length = 0;
    setEventBus({ publish: (e) => void events.push(e), publishRemote: () => {}, subscribe: () => () => {} });
    await setSetting(SINCE, null);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    setEventBus(before);
    await cleanupAll();
  });
  afterAll(async () => {
    await setSetting(SINCE, since);
    await fs.rm(env.UPLOAD_DIR, { recursive: true, force: true });
    await closeDb();
  });

  /** As the routes used to: stored as it came, name and all. */
  async function old(data: Uint8Array, name: string, type: string) {
    const { url, size, attachmentId } = await saveUploadedFile(asFile(data, name, type));
    return { url, size, id: attachmentId };
  }
  const large = png(1300, 900, scene);
  const user = async (id: bigint) => (await db.select().from(schema.users).where(eq(schema.users.id, id)))[0]!;
  async function stored(url: string | null) {
    const data = await fs.readFile(path.join(env.UPLOAD_DIR, url!.slice('/cdn/'.length)));
    return { ...readImageHeader(data)!, bytes: data.length };
  }

  it('are fitted wherever they are, once, and everyone who sees them is told', async () => {
    const [id, other] = [await createUser(), await createUser()];
    const guildId = await createGuild(id);
    for (const member of [id, other]) await addMember(guildId, member);
    const [avatar, banner, icon, wide] = [
      await old(large, 'me at the beach.png', 'image/png'),
      await old(gif(200, 100, 5), 'banner.gif', 'image/gif'),
      await old(large, 'icon.png', 'image/png'),
      await old(large, 'wide.png', 'image/png'),
    ];
    await db.update(schema.users).set({ avatarUrl: avatar.url, bannerUrl: banner.url }).where(eq(schema.users.id, id));
    await db.update(schema.guilds).set({ iconUrl: icon.url, bannerUrl: wide.url }).where(eq(schema.guilds.id, guildId));

    expect(await fitOldPictures({ pauseMs: 0 })).toBe(4);

    const me = await user(id);
    expect(me.avatarUrl).toMatch(/\/avatar\.webp$/);
    expect(await stored(me.avatarUrl)).toMatchObject({ format: 'webp', width: 512, height: 512, frames: 1 });
    expect(await stored(me.bannerUrl)).toMatchObject({ width: 178, height: 100, frames: 5 });
    const [guild] = await db.select().from(schema.guilds).where(eq(schema.guilds.id, guildId));
    expect(await stored(guild!.iconUrl)).toMatchObject({ width: 512, height: 512 });
    expect(await stored(guild!.bannerUrl)).toMatchObject({ width: 1300, height: 731 });

    // Whoever is connected hears the new address, and until then the old one
    // still works.
    const told = events.filter((e) => e.t === 'USER_UPDATE').map((e) => (e.d as { user: Record<string, unknown> }).user);
    expect(told.at(-1)).toMatchObject({ id: String(id), avatar_url: me.avatarUrl, banner_url: me.bannerUrl });
    const guildTold = events.filter((e) => e.t === 'GUILD_UPDATE').at(-1)!.d as Record<string, unknown>;
    expect(guildTold).toMatchObject({ iconUrl: guild!.iconUrl, bannerUrl: guild!.bannerUrl });
    for (const { url } of [avatar, banner, icon, wide]) expect(existsSync(folder(url))).toBe(true);

    events.length = 0;
    expect(await fitOldPictures({ pauseMs: 0 })).toBe(0);
    expect(await user(id)).toEqual(me);
    expect(events).toEqual([]);
  });

  it('but not one uploaded since, one in a message, or one that cannot be read', async () => {
    const people = await Promise.all([1, 2, 3, 4, 5].map(() => createUser()));
    const [inMessage, damaged, elsewhere] = [
      await old(large, 'secret.png', 'image/png'),
      await old(large.subarray(0, 5000), 'half.png', 'image/png'),
      await old(large, 'other.png', 'image/png'),
    ];
    const guildId = await createGuild(people[0]!);
    const channelId = await createChannel(guildId);
    const messageId = nextSnowflake();
    await db.insert(schema.messages).values({ id: messageId, channelId, authorId: people[0]!, content: 'x' });
    await db.insert(schema.attachments).values({
      id: inMessage.id,
      messageId,
      filename: 'secret.png',
      contentType: 'image/png',
      size: inMessage.size,
      url: inMessage.url,
    });
    await fitOldPictures({ pauseMs: 0 }); // the first start
    const since = await old(large, 'new.png', 'image/png');
    const urls = [
      inMessage.url,
      damaged.url,
      since.url,
      `/cdn/${elsewhere.id}/..%2F${elsewhere.id}%2F..%2F..%2Fpackage.json`,
      '/cdn/99999999999999999999999999/a.png',
    ];
    for (const [i, id] of people.entries()) {
      await db.update(schema.users).set({ avatarUrl: urls[i] }).where(eq(schema.users.id, id));
    }
    expect(await fitOldPictures({ pauseMs: 0 })).toBe(0);
    const now = await db.select().from(schema.users).where(inArray(schema.users.id, people));
    expect(new Set(now.map((u) => u.avatarUrl))).toEqual(new Set(urls));
  });

  it('nor a webhook’s, whose messages each hold its address', async () => {
    const owner = await createUser();
    const guildId = await createGuild(owner);
    const channelId = await createChannel(guildId);
    const [webhookId, token] = [nextSnowflake(), `old-pictures-${nextSnowflake()}`];
    const hook = await old(large, 'hook.png', 'image/png');
    await db
      .insert(schema.webhooks)
      .values({ id: webhookId, channelId, guildId, name: 'hook', token, avatarUrl: hook.url, createdBy: owner });
    const { id } = await executeWebhook({ webhookId, token, content: 'built' });

    await fitOldPictures({ pauseMs: 0 });
    const longAgo = new Date(Date.now() - 2 * 3600_000);
    await fs.utimes(folder(hook.url), longAgo, longAgo);
    await runAttachmentGcSweep();

    const [message] = await db.select().from(schema.messages).where(eq(schema.messages.id, id));
    expect(await stored(message!.authorOverrideAvatar)).toMatchObject({ format: 'webp' });
  });

  it('and leave their old files for a month: a backup from before still names them', async () => {
    const id = await createUser();
    const { url } = await old(large, 'a.png', 'image/png');
    const longAgo = new Date(Date.now() - 2 * 3600_000);
    await fs.utimes(folder(url), longAgo, longAgo);
    await db.update(schema.users).set({ avatarUrl: url }).where(eq(schema.users.id, id));
    expect(await fitOldPictures({ pauseMs: 0 })).toBe(1);
    await runAttachmentGcSweep();
    expect(existsSync(folder(url))).toBe(true);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 24 * 3600_000);
    await runAttachmentGcSweep();
    expect(existsSync(folder(url))).toBe(false);
    expect(existsSync(folder((await user(id)).avatarUrl!))).toBe(true);
  });

  it('and never undoes a change made meanwhile', async () => {
    const id = await createUser();
    const guildId = await createGuild(id);
    const [first, icon] = [await old(large, 'first.png', 'image/png'), await old(large, 'icon.png', 'image/png')];
    await db.update(schema.users).set({ avatarUrl: first.url }).where(eq(schema.users.id, id));
    await db.update(schema.guilds).set({ iconUrl: icon.url }).where(eq(schema.guilds.id, guildId));
    const had = await fs.readdir(env.UPLOAD_DIR);
    // They pick another one while theirs is being made smaller.
    const make = spotPictures.saveSpotPicture;
    vi.spyOn(spotPictures, 'saveSpotPicture').mockImplementation(async (...args) => {
      const made = await make(...args);
      await db.update(schema.users).set({ avatarUrl: '/cdn/1/chosen.png' }).where(eq(schema.users.id, id));
      await db.update(schema.guilds).set({ iconUrl: null }).where(eq(schema.guilds.id, guildId));
      return made;
    });
    expect(await fitOldPictures({ pauseMs: 0 })).toBe(0);
    expect((await user(id)).avatarUrl).toBe('/cdn/1/chosen.png');
    expect(events).toEqual([]);
    // What was made for nothing is gone.
    expect(await fs.readdir(env.UPLOAD_DIR)).toEqual(had);
  });

  it('stops between two pictures when the server stops', async () => {
    const id = await createUser();
    const picture = await old(large, 'a.png', 'image/png');
    await db.update(schema.users).set({ avatarUrl: picture.url }).where(eq(schema.users.id, id));
    expect(await fitOldPictures({ pauseMs: 0, stopping: () => true })).toBe(0);
    expect((await user(id)).avatarUrl).toBe(picture.url);
  });
});
