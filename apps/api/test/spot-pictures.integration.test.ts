/**
 * Pictures for the spots people see all day: profile pictures, server
 * pictures, webhook pictures and banners, through the real routes.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { createApp } from '../src/server';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { readImageHeader } from '../src/lib/imageHeader';
import { canShrinkPictures } from '../src/lib/media';
import { createBot } from '../src/services/bots';
import * as uploads from '../src/services/uploads';
import { nextSnowflake } from '../src/snowflake';
import { asFile, fixture, gif, png, scene } from './helpers/pictures';
import { addMember, cleanupAll, createChannel, createGuild, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const ready = (await probeDb()) && canShrinkPictures();
if (!ready) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping spot-pictures tests — no database reachable, or zk-media not built');
}

const app = createApp();
const kept: string[] = [];

/** Someone of their own for each test: there is a limit for each person. */
async function someone() {
  const id = await createUser();
  const { session } = await createSession({ userId: id, userAgent: 'test', ipAddress: null });
  return { id, authorization: `Bearer ${await signAccessToken({ userId: id, sessionId: session.id })}` };
}

async function send(route: string, who: { authorization: string }, file: File) {
  const body = new FormData();
  body.append('file', file);
  const res = await app.request(`/api/v1${route}`, { method: 'POST', headers: { authorization: who.authorization }, body });
  const json = (await res.json()) as any;
  return { status: res.status, json, message: json.error?.message as string | undefined };
}

/** What is stored behind an address of ours. */
async function stored(url: string) {
  expect(url).toMatch(/^\/cdn\/\d+\/[\w-]{22}\/(avatar|banner)\.\w+$/);
  const data = await fs.readFile(path.join(env.UPLOAD_DIR, url.slice('/cdn/'.length)));
  kept.push(path.join(env.UPLOAD_DIR, url.split('/')[2]!));
  return { ...readImageHeader(data)!, bytes: data.length };
}

describe.runIf(ready)('pictures for a spot', () => {
  let owner: Awaited<ReturnType<typeof someone>>;
  let guildId: bigint;

  beforeAll(async () => {
    owner = await someone();
    guildId = await createGuild(owner.id);
    await addMember(guildId, owner.id);
  });
  afterAll(async () => {
    for (const dir of kept) await fs.rm(dir, { recursive: true, force: true });
    await cleanupAll();
    await closeDb();
  });

  it('cuts and shrinks each picture to its spot, the same for people and servers', async () => {
    const me = await someone();
    const large = asFile(png(1300, 900, scene), 'me at the beach.png', 'image/png');

    const avatar = await send('/users/@me/avatar', me, large);
    expect(avatar.status).toBe(200);
    // The name on the person's device isn't part of the address.
    const mine = await stored(avatar.json.user.avatarUrl);
    expect(mine).toMatchObject({ format: 'webp', width: 512, height: 512, frames: 1 });
    expect(mine.bytes).toBeLessThan(large.size / 2);

    const banner = await send('/users/@me/banner', me, asFile(png(1672, 941, scene), 'b.png', 'image/png'));
    expect(await stored(banner.json.user.bannerUrl)).toMatchObject({ format: 'webp', width: 1440, height: 810 });

    const icon = await send(`/guilds/${guildId}/icon`, owner, large);
    expect(await stored(icon.json.guild.iconUrl)).toMatchObject({ width: 512, height: 512 });
    const guildBanner = await send(`/guilds/${guildId}/banner`, owner, large);
    expect(await stored(guildBanner.json.guild.bannerUrl)).toMatchObject({ width: 1300, height: 731 });
  });

  it('keeps a GIF moving, in both spots', async () => {
    const me = await someone();
    const file = asFile(gif(640, 480, 8), 'wave.gif', 'image/gif');
    const avatar = await send('/users/@me/avatar', me, file);
    expect(await stored(avatar.json.user.avatarUrl)).toMatchObject({ format: 'webp', width: 288, height: 288, frames: 8 });
    const banner = await send('/users/@me/banner', me, file);
    expect(await stored(banner.json.user.bannerUrl)).toMatchObject({ format: 'webp', width: 640, height: 360, frames: 8 });
    const icon = await send(`/guilds/${guildId}/icon`, owner, file);
    expect(await stored(icon.json.guild.iconUrl)).toMatchObject({ width: 288, frames: 8 });
  });

  it('goes by the file, not by what it is called', async () => {
    const me = await someone();
    // A phone that says JPEG for everything.
    const png1 = await send('/users/@me/avatar', me, asFile(png(700, 700, scene), 'x', 'application/octet-stream'));
    expect(await stored(png1.json.user.avatarUrl)).toMatchObject({ format: 'webp', width: 512 });
    // As an iPhone takes it: 4032 × 3024, by its 'ispe' box.
    const heic = Buffer.from('\0\0\0\x18ftypheic\0\0\0\0mif1heic\0\0\0\x14ispe\0\0\0\0\0\0\x0f\xc0\0\0\x0b\xd0', 'latin1');
    expect(readImageHeader(heic)).toMatchObject({ width: 4032, height: 3024 });
    const text = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
    for (const lie of [heic, text]) {
      const res = await send('/users/@me/avatar', me, asFile(lie, 'photo.jpg', 'image/jpeg'));
      expect(res).toMatchObject({ status: 400, message: 'Avatar must be a PNG, JPEG, GIF, or WebP image' });
    }
    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, me.id));
    expect(row!.avatarUrl).toBe(png1.json.user.avatarUrl);
  });

  it('turns a photo that was taken with the phone on its side', async () => {
    const me = await someone();
    const res = await send('/users/@me/banner', me, asFile(fixture('sideways.jpg'), 'x.jpg', 'image/jpeg'));
    // 20 wide and 40 high when it is upright.
    expect(await stored(res.json.user.bannerUrl)).toMatchObject({ width: 20, height: 11 });
  });

  it('says why it refuses one', async () => {
    const me = await someone();
    const send1 = (data: Buffer, type: string) => send('/users/@me/banner', me, asFile(data, 'x', type));
    const cut = png(400, 300, scene).subarray(0, 900);
    expect(await send1(cut, 'image/png')).toMatchObject({ status: 400, message: 'That image can’t be read. It may be damaged.' });
    // Tiny frames on a large canvas: little to send, much to draw.
    const long = gif(4, 4, 1200);
    long.writeUInt16LE(1200, 6);
    long.writeUInt16LE(1200, 8);
    expect(await send1(long, 'image/gif')).toMatchObject({ status: 400, message: 'That animation is too long. Try a shorter one.' });
    const huge = png(1, 1);
    huge.writeUInt32BE(20_000, 16);
    huge.writeUInt32BE(20_000, 20);
    expect((await send1(huge, 'image/png')).message).toMatch(/^Banner has too many pixels \(20000×20000\)/);
    expect(await send1(Buffer.alloc(26 * 1024 * 1024), 'image/png')).toMatchObject({ status: 413, message: 'Banner is too large (max 25 MB)' });
  });

  it('keeps a small GIF that is packed better than we could', async () => {
    const me = await someone();
    const res = await send('/users/@me/avatar', me, asFile(gif(2, 2, 2), 'dot.gif', 'image/gif'));
    const file = await stored(res.json.user.avatarUrl);
    expect(['gif', 'webp']).toContain(file.format);
    expect(file).toMatchObject({ width: 2, height: 2, frames: 2 });
  });

  it('puts the new one in the place of the old one', async () => {
    const me = await someone();
    const first = await send('/users/@me/avatar', me, asFile(png(60, 60, scene), 'a.png', 'image/png'));
    await stored(first.json.user.avatarUrl);
    const second = await send('/users/@me/avatar', me, asFile(png(80, 80, scene), 'b.png', 'image/png'));
    await stored(second.json.user.avatarUrl);
    const old = path.join(env.UPLOAD_DIR, first.json.user.avatarUrl.split('/')[2]);
    await expect.poll(() => fs.access(old).then(() => 'there', () => 'gone')).toBe('gone');
  });

  it('a bot gets one from whoever made it, and from nobody else', async () => {
    const [maker, stranger] = [await someone(), await someone()];
    const { bot } = await createBot({ ownerId: maker.id, username: `seen_${maker.id}`, displayName: 'Seen' });
    const route = `/users/@me/bots/${bot.id}/avatar`;
    const picture = (side: number) => asFile(png(side, 60, scene), 'a.png', 'image/png');

    const saved = vi.spyOn(uploads, 'saveUploadedFile');
    const refused = await send(route, stranger, picture(60));
    expect([refused.status, refused.message]).toEqual([403, 'You do not own this bot.']);
    expect((await send(`/users/@me/bots/${stranger.id}/avatar`, maker, picture(60))).status).toBe(404);
    expect(saved).not.toHaveBeenCalled();
    saved.mockRestore();

    const first = await send(route, maker, picture(600));
    expect(first.status).toBe(200);
    expect(first.json.bot).toMatchObject({ id: String(bot.id), botOwnerId: String(maker.id), displayName: 'Seen' });
    expect(await stored(first.json.bot.avatarUrl)).toMatchObject({ width: 60, height: 60 });
    // The maker's own stays what it was.
    const [own] = await db.select({ url: schema.users.avatarUrl }).from(schema.users).where(eq(schema.users.id, maker.id));
    expect(own!.url).toBeNull();

    const fileOf = (url: string) => path.join(env.UPLOAD_DIR, url.split('/')[2]!);
    const gone = (url: string) => expect.poll(() => fs.access(fileOf(url)).then(() => 'there', () => 'gone')).toBe('gone');
    const second = await send(route, maker, picture(80));
    await stored(second.json.bot.avatarUrl);
    await gone(first.json.bot.avatarUrl);

    const taken = await app.request(`/api/v1/users/@me/bots/${bot.id}`, {
      method: 'PATCH',
      headers: { authorization: maker.authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ avatarUrl: null }),
    });
    expect(((await taken.json()) as any).bot.avatarUrl).toBeNull();
    await gone(second.json.bot.avatarUrl);
  });

  it('is for those who may, and not without end', async () => {
    const stranger = await someone();
    const small = () => asFile(png(8, 8), 'a.png', 'image/png');
    expect((await send(`/guilds/${guildId}/banner`, stranger, small())).status).toBeGreaterThanOrEqual(403);

    const channelId = await createChannel(guildId);
    const webhookId = nextSnowflake();
    await db.insert(schema.webhooks).values({ id: webhookId, guildId, channelId, name: 'hook', token: `t${webhookId}`, createdBy: owner.id });
    const saved = vi.spyOn(uploads, 'saveUploadedFile');
    expect((await send(`/webhooks/${webhookId}/avatar`, stranger, small())).status).toBeGreaterThanOrEqual(403);
    expect(saved).not.toHaveBeenCalled();
    const mine = await send(`/webhooks/${webhookId}/avatar`, owner, asFile(png(600, 300, scene), 'a.png', 'image/png'));
    expect(await stored(mine.json.webhook.avatarUrl)).toMatchObject({ width: 300, height: 300 });
    expect(saved).toHaveBeenCalledTimes(1);

    const answers: number[] = [];
    for (let i = 0; i < 21; i++) {
      const res = await send('/users/@me/avatar', stranger, small());
      answers.push(res.status);
      if (res.status === 200) await stored(res.json.user.avatarUrl);
    }
    expect(answers).toEqual([...Array(20).fill(200), 429]);
  });
});
