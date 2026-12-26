/**
 * Pictures that people upload for others to see: which ones are taken, who gets
 * them, and that a file stays as long as something still shows it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// The sweep looks at everything that is in the folder.
vi.hoisted(() => {
  process.env.UPLOAD_DIR = `${process.env.TMPDIR || '/tmp'}/zekktris-pictures-shown-${process.pid}-${Date.now()}`;
});

import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { Permissions as P } from '@zekktris/shared/permissions';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import { createApp } from '../src/server';
import { deleteUnusedPictures, runAttachmentGcSweep, saveUploadedFile } from '../src/services/uploads';
import { nextSnowflake } from '../src/snowflake';
import { asFile, gif, png } from './helpers/pictures';
import { addMember, assignRole, cleanupAll, createChannel, createDmChannel, createGuild, createMessage, createRole, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const ready = await probeDb();
const app = createApp();
const PNG = 'image/png';
const folder = (url: string) => path.join(env.UPLOAD_DIR, url.split('/')[2]!);
const picture = async () => (await saveUploadedFile(asFile(png(8, 8), 'a.png', PNG))).url;

async function call(userId: bigint, method: string, route: string, body?: object) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const authorization = `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
  const form = body instanceof FormData;
  const res = await app.request(`/api/v1${route}`, {
    method,
    headers: { authorization, ...(body && !form ? { 'content-type': 'application/json' } : {}) },
    body: form ? body : body && JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}
const form = (fields: Record<string, string | File>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};

describe.runIf(ready)('pictures that others see', () => {
  let owner: bigint, guildId: bigint, channelId: bigint;
  beforeAll(async () => {
    __setRateLimitRedis(null);
    owner = await createUser();
    guildId = await createGuild(owner, P.VIEW_CHANNEL | P.SEND_MESSAGES);
    await addMember(guildId, owner);
    channelId = await createChannel(guildId);
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    __setRateLimitRedis(undefined);
    await cleanupAll();
    await fs.rm(env.UPLOAD_DIR, { recursive: true, force: true });
    await closeDb();
  });

  it('what a webhook looked like stays with what it wrote', async () => {
    const [first, second, unseen] = [await picture(), await picture(), await picture()];
    const { webhook } = (await call(owner, 'POST', `/channels/${channelId}/webhooks`, { name: 'News' })).json;
    const look = async (avatarUrl: string | null) =>
      expect((await call(owner, 'PATCH', `/webhooks/${webhook.id}`, { avatarUrl })).status).toBe(200);
    const write = async () => {
      const res = await app.request(`/api/webhooks/${webhook.id}/${webhook.token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'news' }),
      });
      expect(res.status).toBeLessThan(300);
    };
    await look(unseen);
    await look(first);
    await write();
    await look(second);
    await write();
    expect((await call(owner, 'DELETE', `/webhooks/${webhook.id}`)).status).toBeLessThan(300);
    await expect.poll(() => existsSync(folder(unseen))).toBe(false);
    // Nor does the sweep take it.
    const old = new Date(Date.now() - 2 * 3600_000);
    for (const url of [first, second]) await fs.utimes(folder(url), old, old);
    await runAttachmentGcSweep();
    expect([first, second].map((url) => existsSync(folder(url)))).toEqual([true, true]);

    await db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.authorOverrideAvatar, first));
    await runAttachmentGcSweep();
    expect([first, second].map((url) => existsSync(folder(url)))).toEqual([false, true]);
  });

  it('a webhook may write with any address for its picture, and the index takes it', async () => {
    const { webhook } = (await call(owner, 'POST', `/channels/${channelId}/webhooks`, { name: 'Odd' })).json;
    const file = await picture();
    // Three bytes each, and nothing in it that could be packed.
    const long = String.fromCharCode(...Array.from({ length: 1018 }, (_, i) => 0x4e00 + ((i * 7919) % 20_000)));
    for (const avatar_url of [`/cdn/${long}`, `/cdn/${'9'.repeat(1000)}`, `/cdn/${file.split('/')[2]}0/x`]) {
      const res = await app.request(`/api/webhooks/${webhook.id}/${webhook.token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'odd', avatar_url }),
      });
      expect(res.status).toBe(204);
    }
    // And it is no other file's number.
    await deleteUnusedPictures([file]);
    expect(existsSync(folder(file))).toBe(false);
  });

  it('nobody has a file deleted by guessing its number', async () => {
    const someone = await createUser();
    // On its way: nothing shows it yet.
    const sent = await picture();
    const [, , id, key, name] = sent.split('/') as [string, string, string, string, string];
    for (const guess of [`/cdn/${id}/${'A'.repeat(22)}/${name}`, `/cdn/${id}/${name}`, `/cdn/${id}/%2e%2e`, `/cdn/${id}/`, `/cdn/${id}/${key}`]) {
      for (const avatarUrl of [guess, null]) expect((await call(someone, 'PATCH', '/users/@me', { avatarUrl })).status, guess).toBe(200);
    }
    const mine = await picture();
    for (const avatarUrl of [mine, null]) await call(someone, 'PATCH', '/users/@me', { avatarUrl });
    await expect.poll(() => existsSync(folder(mine))).toBe(false);
    await new Promise((go) => setTimeout(go, 200));
    expect(existsSync(path.join(folder(sent), key, name))).toBe(true);
  });

  it('everything that shows one is served one', async () => {
    const someone = await createUser();
    await addMember(guildId, someone);
    const dm = await createDmChannel([owner, someone]);
    const at = Object.fromEntries(
      await Promise.all(['member', 'event', 'webhook', 'wrote', 'group', 'nobody'].map(async (what) => [what, await picture()])),
    ) as Record<string, string>;
    await db.update(schema.guildMembers).set({ avatarUrl: at.member }).where(eq(schema.guildMembers.userId, someone));
    await db.insert(schema.scheduledEvents).values({
      id: nextSnowflake(), guildId, creatorId: owner, name: 'Tea', startAt: new Date(Date.now() + 3600_000), locationKind: 'external', locationText: 'here', imageUrl: at.event,
    });
    await db.insert(schema.webhooks).values({ id: nextSnowflake(), guildId, channelId, name: 'x', avatarUrl: at.webhook, token: 'x' });
    await db.update(schema.messages).set({ authorOverrideAvatar: at.wrote }).where(eq(schema.messages.id, await createMessage(channelId, { authorId: owner })));
    await db.update(schema.channels).set({ dmIconUrl: at.group }).where(eq(schema.channels.id, dm));
    const served = async (url: string) => (await app.request(url)).status;
    for (const [what, url] of Object.entries(at)) expect(await served(url), what).toBe(what === 'nobody' ? 404 : 200);
    // The number alone isn't enough.
    const [, , id, , name] = at.wrote!.split('/');
    expect(await served(`/cdn/${id}/${'A'.repeat(22)}/${name}`)).toBe(404);
  });

  it('asks the database nothing about a file that is not there', async () => {
    const asked = [vi.spyOn(db, 'select'), vi.spyOn(db, 'selectDistinct'), vi.spyOn(db, 'execute')];
    const nowhere = ['/cdn/123/a.png', `/cdn/123/${'A'.repeat(22)}/a.png`];
    for (const url of nowhere) expect((await app.request(url)).status).toBe(404);
    // Nor when somebody had one of those as their picture, and changes it.
    expect(await deleteUnusedPictures([...nowhere, null, 'https://example.com/a.png'])).toBe(0);
    for (const way of asked) expect(way).not.toHaveBeenCalled();
  });

  it('takes no picture that claims too much, whatever it is called', async () => {
    const huge = png(1, 1);
    huge.writeUInt32BE(30_000, 16);
    huge.writeUInt32BE(30_000, 20);
    const moving = gif(2, 2, 1);
    const frame = moving.indexOf(Buffer.from([0x2c, 0, 0, 0, 0, 2, 0, 2, 0]));
    moving.writeUInt16LE(30_000, frame + 5);
    moving.writeUInt16LE(30_000, frame + 7);
    const event = (await call(owner, 'POST', `/guilds/${guildId}/events`, { name: 'x', startAt: '2100-01-01T00:00:00.000Z', endAt: '2100-01-02T00:00:00.000Z', locationKind: 'external', locationText: 'here' })).json.event;
    for (const [data, type] of [[huge, PNG], [moving, 'image/gif']] as const) {
      for (const [n, called] of ['a', 'a.txt', `a.${type.slice(6)}`].entries()) {
        const file = asFile(data, called, type);
        const answers = [
          await call(owner, 'POST', `/guilds/${guildId}/emojis`, form({ name: `huge_${n}`, file })),
          await call(owner, 'POST', `/guilds/${guildId}/stickers`, form({ name: `huge ${n}`, file })),
          await call(owner, 'POST', `/guilds/${guildId}/event-image-uploads`, form({ file })),
          await call(owner, 'POST', `/guilds/${guildId}/events/${event.id}/image`, form({ file })),
        ];
        for (const { status, json } of answers) {
          expect([status, json.error?.message], called).toEqual([400, 'image is too large to process (30000×30000 exceeds the 100 megapixel limit)']);
        }
      }
    }
  });

  it('takes nothing as a picture that it does not know', async () => {
    const event = (await call(owner, 'POST', `/guilds/${guildId}/events`, { name: 'x', startAt: '2100-01-01T00:00:00.000Z', endAt: '2100-01-02T00:00:00.000Z', locationKind: 'external', locationText: 'here' })).json.event;
    // Phones can read those, whatever size they claim.
    const tiff = asFile(Buffer.from('II*\0\x08\0\0\0\x02\0\0\x01\x04\0\x01\0\0\0\x30\x75\0\0', 'latin1'), 'a.png', PNG);
    for (const [route, more] of [['emojis', { name: 'scan' }], ['stickers', { name: 'scan' }], ['event-image-uploads', {}], [`events/${event.id}/image`, {}]] as const) {
      const { status, json } = await call(owner, 'POST', `/guilds/${guildId}/${route}`, form({ ...more, file: tiff }));
      expect([status, json.error?.message], route).toEqual([400, 'That image can’t be read. It may be damaged.']);
    }
  });

  it('the picture of an event is the one that was just uploaded', async () => {
    const upload = async () => (await call(owner, 'POST', `/guilds/${guildId}/event-image-uploads`, form({ file: asFile(png(8, 8), 'a.png', PNG) }))).json.url;
    const event = { name: 'Tea', startAt: '2100-01-01T00:00:00.000Z', endAt: '2100-01-02T00:00:00.000Z', locationKind: 'external', locationText: 'here' };
    const [first, second] = [await upload(), await upload()];
    const made = await call(owner, 'POST', `/guilds/${guildId}/events`, { ...event, imageUrl: first });
    expect([made.status, made.json.event?.imageUrl]).toEqual([201, first]);
    const change = (imageUrl: unknown) => call(owner, 'PATCH', `/guilds/${guildId}/events/${made.json.event.id}`, { imageUrl });
    expect((await change(second)).json.event.imageUrl).toBe(second);
    expect((await change('https://example.com/tea.png')).json.event.imageUrl).toMatch(/tea\.png/);
    for (const wrong of ['cdn/1/a.png', '//cdn/', 'tea', `/cdn/${'x'.repeat(2048)}`]) {
      const refused = await change(wrong);
      expect([refused.status, refused.json.error.code], wrong.slice(0, 20)).toEqual([400, 'VALIDATION_FAILED']);
    }
    expect((await change(null)).json.event.imageUrl).toBe(null);
  });

  it('no more than fifty emojis or stickers, however many are sent at once', async () => {
    const full = await createGuild(owner, 0n);
    await addMember(full, owner);
    const about = (n: number) => ({ id: nextSnowflake(), guildId: full, name: `has_${n}`, url: `/cdn/1/${n}.png`, uploadedBy: owner });
    await db.insert(schema.guildEmojis).values(Array.from({ length: 48 }, (_, n) => about(n)));
    await db.insert(schema.stickers).values(Array.from({ length: 48 }, (_, n) => about(n)));
    const stored = async () => (await fs.readdir(env.UPLOAD_DIR)).length;
    for (const what of ['emojis', 'stickers']) {
      const before = await stored();
      const file = asFile(png(8, 8), 'a.png', PNG);
      const answers = await Promise.all(Array.from({ length: 8 }, (_, n) => call(owner, 'POST', `/guilds/${full}/${what}`, form({ name: `new_${n}`, file }))));
      expect(answers.map((a) => a.status).sort(), what).toEqual([201, 201, 400, 400, 400, 400, 400, 400]);
      expect((await call(owner, 'GET', `/guilds/${full}/${what}`)).json[what]).toHaveLength(50);
      expect(await stored(), what).toBe(before + 2);
    }
    // And one name once.
    const other = await createGuild(owner, 0n);
    await addMember(other, owner);
    const same = await Promise.all([1, 2, 3].map(() => call(owner, 'POST', `/guilds/${other}/emojis`, form({ name: 'wave', file: asFile(png(8, 8), 'a.png', PNG) }))));
    expect(same.map((a) => a.status).sort()).toEqual([201, 409, 409]);
  });

  describe('a server in a file', () => {
    let backup: any;
    beforeAll(async () => {
      await db.update(schema.channels).set({ name: 'tea-room' }).where(eq(schema.channels.id, channelId));
      backup = (await call(owner, 'GET', `/guilds/${guildId}/export`)).json;
    });
    const bring = async (change: (b: any) => void, name = '') => {
      const file = structuredClone(backup);
      change(file);
      return call(owner, 'POST', `/guilds/import${name && `?name=${encodeURIComponent(name)}`}`, file);
    };

    it('is for those who may see all of it', async () => {
      const [manager, admin] = [await createUser(), await createUser()];
      for (const [id, may] of [[manager, P.MANAGE_GUILD], [admin, P.ADMINISTRATOR]] as const) {
        await addMember(guildId, id);
        await assignRole(guildId, id, await createRole(guildId, may));
      }
      expect((await call(manager, 'GET', `/guilds/${guildId}/export`)).status).toBe(403);
      expect((await call(admin, 'GET', `/guilds/${guildId}/export`)).status).toBe(200);
    });

    it('is made only so often for one person', async () => {
      const other = await createUser();
      const theirs = await createGuild(other, 0n);
      await addMember(theirs, other);
      const answers: number[] = [];
      for (let n = 0; n < 12; n++) answers.push((await call(other, 'GET', `/guilds/${theirs}/export`)).status);
      expect(answers).toEqual([...Array(10).fill(200), 429, 429]);
    });

    it('comes without a picture that nobody could see', async () => {
      const of = (data: Buffer) => ({ dataBase64: data.toString('base64'), contentType: PNG, filename: 'a.png' });
      const { status, json } = await bring((b) => (b.images = { icon: of(Buffer.from('MM\0*')), banner: of(png(8, 8)) }));
      expect([status, json.guild.iconUrl, json.guild.bannerUrl]).toEqual([201, null, expect.stringMatching(/^\/cdn\//)]);
      await db.delete(schema.guilds).where(eq(schema.guilds.id, BigInt(json.guild.id)));
    });

    it('names and texts are put right, the way the routes would have them', async () => {
      const role = { key: 'r', isEveryone: false, color: 0xffffff, position: 1, permissions: '0', hoist: false, mentionable: false, selfAssignable: false, description: `\u202e${'d'.repeat(300)}` };
      const { status, json } = await bring((b) => {
        const channel = { ...b.channels[0], type: 'guild_text', topic: `\u200b${'t'.repeat(3000)}`, rateLimitPerUser: 86_400, parentKey: null };
        b.roles.push(
          ...['\u200b\u2800', 'a\u202eb\nc', '🌷'.repeat(100), 'Kids\u200d'].map((name, n) => ({ ...role, key: `r${n}`, name, position: n + 1 })),
        );
        b.channels = ['', null, '\u00ad', 'a\tb', 'y'.repeat(150)].map((name, n) => ({ ...channel, key: `c${n}`, name, position: n }));
        Object.assign(b.guild, { description: 'e'.repeat(4000), welcomeMessageTemplate: `\u2066${'w'.repeat(1500)}`, rulesContent: `\u200b${'r'.repeat(15_000)}`, afkTimeoutSeconds: 1, systemChannelKey: null, welcomeChannelKey: null, afkChannelKey: null });
        b.overrides = [];
      });
      expect(status).toBe(201);
      const id = BigInt(json.guild.id);
      const roles = await db.select().from(schema.roles).where(eq(schema.roles.guildId, id)).orderBy(schema.roles.position, schema.roles.id);
      expect(roles.map((r) => r.name)).toEqual(['@everyone', 'Role', 'ab c', '🌷'.repeat(100), 'Kids']);
      expect(roles[1]!.description).toBe('d'.repeat(200));
      const channels = await db.select().from(schema.channels).where(eq(schema.channels.guildId, id)).orderBy(schema.channels.position);
      expect(channels.map((c) => c.name)).toEqual(['channel', 'channel', 'channel', 'a b', 'y'.repeat(100)]);
      expect(channels[0]).toMatchObject({ topic: 't'.repeat(1024), rateLimitPerUser: 21_600 });
      const [guild] = await db.select().from(schema.guilds).where(eq(schema.guilds.id, id));
      expect(guild).toMatchObject({ description: 'e'.repeat(1024), welcomeMessageTemplate: 'w'.repeat(1000), rulesContent: 'r'.repeat(10_000), afkTimeoutSeconds: 60 });
      await db.delete(schema.guilds).where(eq(schema.guilds.id, id));
    });

    it('what the routes made comes back as it was', async () => {
      const { json } = await bring((b) => Object.assign(b.guild, { description: 'two\nlines 🌷' }), '  Tea \u200b house ');
      const id = json.guild.id;
      expect(json.guild).toMatchObject({ name: 'Tea  house', description: 'two\nlines 🌷' });
      const again = (await call(owner, 'GET', `/guilds/${id}/export`)).json;
      expect(again.channels.map((c: any) => c.name)).toEqual(backup.channels.map((c: any) => c.name));
      await db.delete(schema.guilds).where(eq(schema.guilds.id, BigInt(id)));
    });

    it('a colour that is none is refused, and so is a name that nobody can see', async () => {
      for (const color of [-1, 0x1000000]) expect((await bring((b) => (b.roles[0].color = color))).status).toBe(400);
      for (const name of ['\u200b\u200b\u200b', 'x', 'a\nb', 'n'.repeat(101)]) {
        const refused = await bring(() => {}, name);
        expect([refused.status, refused.json.error.code], name).toEqual([400, 'VALIDATION_FAILED']);
      }
    });
  });
});
