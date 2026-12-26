/**
 * What nobody expected somebody to send: it gets an answer that says so, not an
 * error page, and never breaks anything for the others.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { DEFAULT_EVERYONE_PERMISSIONS } from '@zekktris/shared/permissions';
import { client, db, schema } from '../src/db';
import { log } from '../src/log';
import { createApp } from '../src/server';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { addMember, assignRole, cleanupAll, createChannel, createDmChannel, createGuild, createMessage, createRole, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = createApp();
const NOBODY = '99999999999999999999'; // 20 digits, above what a bigint holds

async function call(user: bigint, method: string, path: string, body?: unknown) {
  const { session } = await createSession({ userId: user, userAgent: 'test', ipAddress: null });
  const form = body instanceof FormData;
  const res = await app.request(`/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${await signAccessToken({ userId: user, sessionId: session.id })}`,
      ...(body !== undefined && !form ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: form ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as any };
}

describe.runIf(dbReady)('odd input', () => {
  let owner: bigint, member: bigint, admin: bigint, guildId: bigint, channelId: bigint;
  beforeAll(async () => {
    [owner, member, admin] = [await createUser(), await createUser(), await createUser()];
    await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, admin));
    guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    for (const id of [owner, member]) await addMember(guildId, id);
    channelId = await createChannel(guildId);
  });
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('a body that is not the JSON it says it is: 400, and no line in the error log', async () => {
    const complaint = vi.spyOn(log, 'error');
    for (const body of ['{bad', '', '{"email":']) {
      const res = await app.request('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(res.status, body).toBe(400);
      expect(await res.json(), body).toMatchObject({ error: { code: 'BAD_REQUEST' } });
    }
    expect(complaint).not.toHaveBeenCalled();
    complaint.mockRestore();
  });

  it("a mention with too many digits goes through and doesn't break the list of whom it reaches", async () => {
    for (const nobody of [NOBODY, `${NOBODY}9`, '9223372036854775808']) {
      const content = `<@${member}> <@${nobody}> <@&${nobody}>`;
      const sent = await call(owner, 'POST', `/channels/${channelId}/messages`, { content });
      expect(sent.status, nobody).toBe(201);
    }
    const list = await call(member, 'GET', '/users/@me/mentions');
    expect(list.status).toBe(200);
    expect(list.json.mentions.map((m: any) => m.content)).toEqual(Array(3).fill('@Seed User @user @role'));
  });

  it('a place further down than numbers go is refused, and one at their end keeps nobody from adding', async () => {
    const roleId = await createRole(guildId, 0n);
    for (const path of [`/channels/${channelId}`, `/guilds/${guildId}/roles/${roleId}`]) {
      expect((await call(owner, 'PATCH', path, { position: 2 ** 31 })).status, path).toBe(400);
      expect((await call(owner, 'PATCH', path, { position: 7 })).status, path).toBe(200);
    }
    // As a file with a server in it may say.
    await db.update(schema.channels).set({ position: 2 ** 31 - 1 }).where(eq(schema.channels.id, channelId));
    const more = await call(owner, 'POST', `/guilds/${guildId}/channels`, { type: 'guild_text', name: 'below' });
    expect(more.status).toBe(201);
    await db.update(schema.channels).set({ position: 0 }).where(eq(schema.channels.id, channelId));
  });

  it('a percent sign is one', async () => {
    const messageId = await createMessage(channelId, { authorId: owner, content: 'x' });
    const at = `/channels/${channelId}/messages/${messageId}/reactions`;
    expect((await call(member, 'PUT', `${at}/%25/@me`)).status).toBeLessThan(300);
    expect((await call(member, 'PUT', `${at}/%25F0%259F%2591%258D/@me`)).status).toBeLessThan(300);
    const kept = await db.select().from(schema.reactions).where(eq(schema.reactions.messageId, messageId));
    expect(kept.map((r) => r.emoji).sort()).toEqual(['%', '👍']);

    expect((await call(admin, 'POST', '/admin/security/words', { word: 'zq 100%' })).status).toBe(201);
    const gone = await call(admin, 'DELETE', '/admin/security/words/zq%20100%25');
    expect(gone.status).toBe(200);
    expect(gone.json.words.map((w: any) => w.word)).not.toContain('zq 100%');
  });

  it('a file opens whatever its name is, and is saved under it', async () => {
    const names = ['Screenshot at 10.00.00\u202fAM.png', 'łódź — ’26 😀.png', "é'(b)c.png", '写真.png', 'plain.png'];
    for (const name of [...names, `${'a'.repeat(254)}😀.png`]) {
      const form = new FormData();
      form.set('payload_json', JSON.stringify({ content: 'look' }));
      form.set('files[0]', new Blob(['hello'], { type: 'text/plain' }), name);
      const sent = await call(owner, 'POST', `/channels/${channelId}/messages`, form);
      expect(sent.status, name).toBe(201);
      const file = sent.json.message.attachments[0];
      const res = await app.request(new URL(file.url, 'http://x').pathname);
      expect(res.status, name).toBe(200);
      expect(await res.text()).toBe('hello');
      const header = res.headers.get('content-disposition')!;
      expect(header).toMatch(/^(inline|attachment); filename="[\x20-\x7e]+"(; filename\*=UTF-8''[\w.%~!#$&+^`|-]+)?$/);
      const extended = /filename\*=UTF-8''(.*)$/.exec(header)?.[1];
      const saved = extended === undefined ? /filename="(.*)"/.exec(header)![1] : decodeURIComponent(extended);
      expect(saved).toBe(file.filename);
      if (names.includes(name)) expect(saved).toBe(name);
    }
  });

  it('a search finds what was typed, not everything', async () => {
    const [plain, percent] = [await createGuild(owner), await createGuild(owner)];
    await db.update(schema.guilds).set({ name: 'zqplain', discoverable: true }).where(eq(schema.guilds.id, plain));
    await db.update(schema.guilds).set({ name: 'zq_100%\\o', discoverable: true }).where(eq(schema.guilds.id, percent));
    await db.update(schema.users).set({ displayName: 'zq_50%' }).where(eq(schema.users.id, member));
    const found = async (user: bigint, path: string, q: string, list: 'guilds' | 'users') => {
      const res = await call(user, 'GET', `${path}?q=${encodeURIComponent(q)}`);
      expect(res.status, q).toBe(200);
      return res.json[list].map((x: any) => x.name ?? x.displayName);
    };
    for (const [user, path] of [[member, '/discovery'], [admin, '/admin/guilds']] as const) {
      expect(await found(user, path, 'ZQ', 'guilds')).toHaveLength(2);
      for (const q of ['zq_', '100%', '%\\', 'zq_100%\\o']) expect(await found(user, path, q, 'guilds'), q).toEqual(['zq_100%\\o']);
      for (const q of ['z_p', 'zq%n', '\\z']) expect(await found(user, path, q, 'guilds'), q).toEqual([]);
    }
    expect(await found(admin, '/admin/users', 'zq_', 'users')).toEqual(['zq_50%']);
    expect(await found(admin, '/admin/users', 'z__', 'users')).toEqual([]);
    // To compare each listed server with a text of any length takes long.
    expect((await call(member, 'GET', `/discovery?q=${'x'.repeat(201)}`)).status).toBe(400);
  });

  it('a line of dashes is nothing to look for, not that many a "not"', async () => {
    await createMessage(await createDmChannel([owner, member]), { authorId: owner, content: 'zqline' });
    await createMessage(channelId, { authorId: owner, content: 'zqline' });
    for (const place of [`/channels/${channelId}/messages`, `/guilds/${guildId}/messages`, '/users/@me/dms']) {
      for (const [q, found] of [['-'.repeat(200), 0], [`zqline ${'- '.repeat(40)}`, 1], ['zqline -zqline', 0]] as const) {
        const { status, json } = await call(member, 'GET', `${place}/search?q=${encodeURIComponent(q)}`);
        expect([status, json.messages?.length], `${place} ${q}`).toEqual([200, found]);
      }
    }
  });

  it('many searches at once hold up nobody else', async () => {
    const other = await client.reserve();
    // Until the end of this, no search can read a message.
    await other`BEGIN`;
    await other`LOCK TABLE messages`;
    const searches = Array.from({ length: 40 }, () => call(member, 'GET', `/guilds/${guildId}/messages/search?q=hello`));
    await new Promise((r) => setTimeout(r, 300));
    const me = call(member, 'GET', '/users/@me').then(({ status }) => status);
    const late = new Promise((r) => setTimeout(r, 2000, 'waited for the searches'));
    const first = await Promise.race([me, late]);
    await other`ROLLBACK`;
    other.release();
    expect(first).toBe(200);
    for (const { status } of await Promise.all(searches)) expect(status).toBe(200);
  });

  it('a number that no column holds is refused', async () => {
    const rule = { name: 'r', ruleType: 'repeat_message', threshold: 5, windowSeconds: 5 };
    const rules = `/guilds/${guildId}/automod-rules`;
    expect((await call(owner, 'POST', rules, rule)).status).toBe(201);
    for (const wrong of [{ threshold: 2 ** 31 }, { windowSeconds: 2 ** 31 }]) {
      expect((await call(owner, 'POST', rules, { ...rule, ...wrong })).status).toBe(400);
    }
    const role = { name: 'r', permissions: (1n << 63n).toString() };
    expect((await call(owner, 'POST', `/guilds/${guildId}/roles`, role)).status).toBe(400);
    for (const path of ['/admin/users?before=', '/admin/guilds/', '/users/@me/mentions?before=']) {
      expect([400, 404], path).toContain((await call(admin, 'GET', path + NOBODY)).status);
    }
    expect((await call(member, 'DELETE', `/users/@me/saved/${NOBODY}`)).status).toBe(400);
    const backup = (await call(owner, 'GET', `/guilds/${guildId}/export`)).json;
    const wrong = structuredClone(backup);
    wrong.channels[0].position = 2 ** 31;
    expect((await call(owner, 'POST', '/guilds/import', wrong)).status).toBe(400);
  });

  it('a year that Postgres does not know is refused in a cursor', async () => {
    const saved = async (day: string) => (await call(member, 'GET', `/users/@me/saved?cursor=${encodeURIComponent(`${day}T00:00:00.000Z_5`)}`)).status;
    for (const day of ['0000-01-01', '-000001-01-01', '+010000-01-01']) expect(await saved(day), day).toBe(400);
    expect(await saved('0001-01-01')).toBe(200);
  });

  it('nor in a time', async () => {
    const never = '0000-01-01T00:00:00.000Z';
    const event = { name: 'Never', startAt: '2100-01-01T00:00:00.000Z', endAt: '2100-01-02T00:00:00.000Z', locationKind: 'external', locationText: 'here' };
    const made = await call(owner, 'POST', `/guilds/${guildId}/events`, event);
    expect(made.status).toBe(201);
    for (const [method, path, body] of [
      ['PATCH', '/users/@me', { customStatusExpiresAt: never }],
      ['POST', `/guilds/${guildId}/events`, { ...event, startAt: never }],
      ['PATCH', `/guilds/${guildId}/events/${made.json.event.id}`, { startAt: never }],
      ['POST', `/channels/${channelId}/scheduled-messages`, { content: 'x', scheduledFor: never }],
    ] as const) {
      const refused = await call(owner, method, path, body);
      expect([refused.status, refused.json.error.details.issues.map((i: any) => i.message)], path).toEqual([400, ['Invalid ISO datetime']]);
    }
  });

  it('whoever and whatever does not exist is not found', async () => {
    const bot = await call(owner, 'POST', '/users/@me/bots', { username: `odd_${Date.now()}`, displayName: 'Odd' });
    expect(bot.status).toBe(200);
    const command = { name: 'play', description: 'plays' };
    for (const [method, path, body, what] of [
      ['PUT', '/users/@me/dm-nicknames/7', { nickname: 'Nobody' }, 'User'],
      ['POST', `/guilds/${guildId}/reports`, { targetType: 'user', targetUserId: '7', reason: 'spam' }, 'User'],
      ['POST', `/users/@me/bots/${bot.json.bot.id}/commands`, { ...command, guildId: '7' }, 'Guild'],
    ] as const) {
      const refused = await call(owner, method, path, body);
      expect([refused.status, refused.json], path).toMatchObject([404, { error: { code: 'NOT_FOUND', message: `${what} not found` } }]);
    }
    // There is no channel 0 either: the event needs one.
    const nowhere = { name: 'x', startAt: '2100-01-01T00:00:00.000Z', locationKind: 'voice_channel', locationChannelId: '0' };
    expect((await call(owner, 'POST', `/guilds/${guildId}/events`, nowhere)).status).toBe(400);
  });

  it('a stranger learns nothing about a server from its settings', async () => {
    const stranger = await createUser();
    for (const id of [guildId, 7n]) expect((await call(stranger, 'PATCH', `/guilds/${id}/discovery`, { discoverable: true })).status).toBe(403);
  });

  it('what the database complains about is not told', async () => {
    const insert = db.insert.bind(db);
    const broken = vi.spyOn(db, 'insert').mockImplementation(((table: any) => {
      if (table === schema.webhooks) throw new Error('column "secret" of the database');
      return insert(table);
    }) as typeof db.insert);
    const complaint = vi.spyOn(log, 'error').mockImplementation(() => {});
    const failed = await call(owner, 'POST', `/channels/${channelId}/webhooks`, { name: 'Hook' });
    broken.mockRestore();
    // Under this heading nobody but the log hears of it, in production.
    expect(complaint.mock.calls.map(([what]) => what)).toContain('unhandled error');
    complaint.mockRestore();
    expect(failed.status).toBe(500);
  });

  it('a poll that is over is as closed to those who may not end it as an open one', async () => {
    const author = await createUser();
    await addMember(guildId, author);
    const sent = await call(author, 'POST', `/channels/${channelId}/messages`, { content: '', poll: { question: 'Now?', options: ['yes', 'no'], durationHours: 1 } });
    expect(sent.status).toBe(201);
    const end = async (user: bigint) => (await call(user, 'POST', `/channels/${channelId}/polls/${sent.json.message.poll.id}/end`)).status;
    expect([await end(member), await end(author), await end(author), await end(owner), await end(member)]).toEqual([403, 204, 204, 204, 403]);
  });

  it('a backup brings in no channel that stands in anything but a category', async () => {
    const backup = (await call(owner, 'GET', `/guilds/${guildId}/export`)).json;
    const channel = (key: string, type: string, parentKey: string | null) => ({ ...backup.channels[0], key, name: key, type, parentKey });
    backup.channels = [
      channel('itself', 'guild_text', 'itself'), channel('text', 'guild_text', 'group'), channel('under text', 'guild_voice', 'text'),
      channel('group', 'guild_category', null), channel('group in group', 'guild_category', 'group'), channel('a', 'guild_text', 'b'), channel('b', 'guild_text', 'a'),
    ];
    const copy = await call(owner, 'POST', '/guilds/import', backup);
    expect(copy.status).toBe(201);
    const { channels } = (await call(owner, 'GET', `/guilds/${copy.json.guild.id}/channels`)).json;
    expect(channels).toHaveLength(7);
    const held = channels.filter((c: any) => c.parentId).map((c: any) => [c.name, channels.find((p: any) => p.id === c.parentId).name]);
    // Its owner can't be deleted while it exists.
    await db.delete(schema.guilds).where(eq(schema.guilds.id, BigInt(copy.json.guild.id)));
    expect(held).toEqual([['text', 'group']]);
  });

  it('a cut never leaves half an emoji: the entry in the audit log is kept', async () => {
    const [ruleId] = (await db.insert(schema.automodRules).values({
      id: BigInt(Date.now()), guildId, name: 'no', ruleType: 'word_blocklist', patterns: ['verboten'], action: 'block',
    }).returning()).map((r) => r.id);
    const content = `verboten ${'a'.repeat(70)}😀 and more`;
    expect(content.charCodeAt(79)).toBeGreaterThan(0xd7ff);
    expect((await call(member, 'POST', `/channels/${channelId}/messages`, { content })).status).toBeGreaterThanOrEqual(400);
    const [entry] = await db.select().from(schema.auditLogEntries)
      .where(and(eq(schema.auditLogEntries.guildId, guildId), eq(schema.auditLogEntries.targetId, ruleId!)));
    expect(entry?.changes).toMatchObject({ snippet: `verboten ${'a'.repeat(70)}…` });
  });

  it('lists come in one order, whatever happened to their rows', async () => {
    const messageId = await createMessage(channelId, { authorId: owner, content: 'x' });
    const people = [await createUser(), await createUser(), await createUser()];
    for (const id of people) await addMember(guildId, id);
    for (const userId of people) await db.insert(schema.reactions).values({ messageId, userId, emoji: '👍' });
    // A row that is written anew moves to the end of its table.
    await db.update(schema.users).set({ bio: 'new' }).where(eq(schema.users.id, people[0]!));
    const who = await call(owner, 'GET', `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent('👍')}`);
    expect(who.json.users.map((u: any) => u.id)).toEqual(people.map(String));

    const files = [1n, 2n, 3n].map((n) => BigInt(Date.now()) * 10n + n);
    for (const id of files) {
      await db.insert(schema.attachments).values({ id, messageId, filename: `${id}.png`, contentType: 'image/png', size: 1, url: `/cdn/${id}/a.png` });
    }
    await db.update(schema.attachments).set({ size: 2 }).where(eq(schema.attachments.id, files[0]!));
    const page = await call(owner, 'GET', `/channels/${channelId}/messages`);
    const shown = page.json.messages.find((m: any) => m.id === String(messageId));
    expect(shown.attachments.map((a: any) => a.id)).toEqual(files.map(String));

    const roles = [await createRole(guildId, 0n, 5), await createRole(guildId, 0n, 5), await createRole(guildId, 0n, 5)];
    for (const roleId of [...roles].reverse()) await assignRole(guildId, member, roleId);
    const { getMemberRoleIds } = await import('../src/services/members');
    expect(await getMemberRoleIds(guildId, member)).toEqual(roles);
  });
});
