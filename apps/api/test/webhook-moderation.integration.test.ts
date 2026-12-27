import { describe, it, expect, afterAll, beforeAll, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { Permissions as P } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { checkMessage, createRule, checkTimeBudget } from '../src/services/automod';
import { createWebhook, executeWebhook } from '../src/services/webhooks';
import { webhooksExecuteRouter } from '../src/routes/webhooks';
import { messagesRouter } from '../src/routes/messages';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import { createUser, createGuild, addMember, createChannel, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping webhook-moderation tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/api/webhooks', webhooksExecuteRouter);
app.route('/channels', messagesRouter);

// Webhook executes used to call createMessage directly, skipping the guild's
// banned-word / automod gate that every other send runs.
describe.runIf(dbReady)('webhook execute content moderation', () => {
  beforeAll(() => {
    __setRateLimitRedis(null); // the in-memory limiter, so counts are exact
  });
  beforeEach(() => {
    checkTimeBudget.reset();
  });
  afterAll(async () => {
    __setRateLimitRedis(undefined);
    await cleanupAll();
    await closeDb();
  });

  async function fixture(action: 'block' | 'block_and_timeout') {
    const owner = await createUser();
    const g = await createGuild(owner, P.VIEW_CHANNEL | P.SEND_MESSAGES);
    await addMember(g, owner);
    const ch = await createChannel(g);
    await createRule({
      guildId: g,
      actorId: owner,
      name: 'no-x',
      ruleType: 'word_blocklist',
      patterns: ['forbiddenword'],
      action,
      timeoutSeconds: action === 'block_and_timeout' ? 600 : undefined,
    });
    const wh = await createWebhook({ channelId: ch, actorId: owner, name: 'Hook' });
    return { owner, g, ch, wh };
  }
  const count = async (ch: bigint) =>
    (await db.select().from(schema.messages).where(eq(schema.messages.channelId, ch))).length;

  it('blocks automod-matched content and rich-embed text; clean posts still go through', async () => {
    const { ch, wh } = await fixture('block');
    await expect(
      executeWebhook({ webhookId: wh.id, token: wh.token, content: 'has forbiddenword' }),
    ).rejects.toMatchObject({ code: 'AUTOMOD_BLOCKED' });
    await expect(
      executeWebhook({
        webhookId: wh.id,
        token: wh.token,
        content: 'innocent',
        embeds: [{ url: '', kind: 'rich', description: 'sneaky forbiddenword here' }],
      }),
    ).rejects.toMatchObject({ code: 'AUTOMOD_BLOCKED' });
    expect(await count(ch)).toBe(0);

    await executeWebhook({ webhookId: wh.id, token: wh.token, content: 'all fine' });
    expect(await count(ch)).toBe(1);
  });

  it('a block_and_timeout rule blocks the post without timing out the webhook creator', async () => {
    const { owner, g, wh } = await fixture('block_and_timeout');
    await expect(
      executeWebhook({ webhookId: wh.id, token: wh.token, content: 'forbiddenword' }),
    ).rejects.toMatchObject({ code: 'AUTOMOD_BLOCKED' });
    const [member] = await db
      .select({ until: schema.guildMembers.communicationDisabledUntil })
      .from(schema.guildMembers)
      .where(and(eq(schema.guildMembers.guildId, g), eq(schema.guildMembers.userId, owner)));
    expect(member!.until).toBeNull();
  });

  it('repeat_message ignores webhook posts: integrations may repeat, and they are not the creator\'s messages', async () => {
    const owner = await createUser();
    const g = await createGuild(owner, P.VIEW_CHANNEL | P.SEND_MESSAGES);
    await addMember(g, owner);
    const ch = await createChannel(g);
    await createRule({
      guildId: g,
      actorId: owner,
      name: 'no-repeat',
      ruleType: 'repeat_message',
      threshold: 3,
      windowSeconds: 300,
    });
    const wh = await createWebhook({ channelId: ch, actorId: owner, name: 'CI' });
    for (let i = 0; i < 4; i++) {
      await executeWebhook({ webhookId: wh.id, token: wh.token, content: 'Build passed' });
    }
    expect(await count(ch)).toBe(4);
    // The creator's own send of the same text has no prior member messages.
    expect(
      await checkMessage({ guildId: g, channelId: ch, userId: owner, content: 'Build passed', memberRoleIds: [] }),
    ).toBeNull();
  });

  it('the link filter sees the addresses an embed opens or loads, not only the ones in its text', async () => {
    const { owner, g, ch, wh } = await fixture('block');
    await createRule({ guildId: g, actorId: owner, name: 'no-site', ruleType: 'link_filter', patterns: ['blocked.example'] });
    const execute = (embed: Record<string, unknown>) =>
      app.request(`/api/webhooks/${wh.id}/${wh.token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ embeds: [{ title: 'Read this', ...embed }] }),
      });
    const bad = 'https://sub.blocked.example/page';
    for (const embed of [
      { url: bad },
      { image: { url: bad } },
      { thumbnail: { url: bad } },
      { author: { name: 'A', icon_url: bad } },
      { footer: { text: 'F', icon_url: bad } },
      { description: `see ${bad}` },
    ]) {
      expect((await execute(embed)).status).toBe(400);
    }
    expect(await count(ch)).toBe(0);
    expect((await execute({ url: 'https://fine.example/page' })).status).toBe(204);
    // Word lists read the text only: an address isn't something it says.
    expect((await execute({ url: 'https://fine.example/forbiddenword' })).status).toBe(204);
  });

  it('has one limit, however its id is written', async () => {
    const { ch, wh } = await fixture('block');
    const execute = (id: string) =>
      app.request(`/api/webhooks/${id}/${wh.token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'all fine' }),
      });
    const id = wh.id.toString();
    for (let i = 0; i < 10; i++) expect((await execute(i % 2 ? id : id.padStart(20, '0'))).status).toBe(204);
    for (const same of [id, `0${id}`]) expect((await execute(same)).status).toBe(429);
    expect(await count(ch)).toBe(10);
  });

  // A webhook's posts are checked under time allowances like anyone's, but
  // they used to be charged to its creator: anyone with the token could use
  // up the creator's allowance and get the creator's own messages refused
  // everywhere. They cost the webhook's own allowance now, and one all of the
  // creator's webhooks share.
  it("charges a webhook's checks to it, not its creator: a busy webhook gets only its own executes refused", async () => {
    const { owner, g, ch, wh } = await fixture('block');
    const other = await createWebhook({ channelId: ch, actorId: owner, name: 'Other hook' });
    const third = await createWebhook({ channelId: ch, actorId: owner, name: 'Third hook' });
    const author = (hook: { id: bigint }) => ({
      webhookId: hook.id.toString(),
      creatorId: owner.toString(),
    });
    const execute = (hook: { id: bigint; token: string }) =>
      app.request(`/api/webhooks/${hook.id}/${hook.token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'all fine '.repeat(200) }),
      });
    const { session } = await createSession({ userId: owner, userAgent: 'test', ipAddress: null });
    const auth = `Bearer ${await signAccessToken({ userId: owner, sessionId: session.id })}`;
    let sent = 0;
    const ownSend = () =>
      app.request(`/channels/${ch}/messages`, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json' },
        body: JSON.stringify({ content: `all fine ${sent++}` }),
      });

    // The creator has all but used up their own allowance, and their
    // webhook's posts don't add to it.
    checkTimeBudget.charge(owner.toString(), 500 - 1e-6, Date.now());
    for (let i = 0; i < 3; i++) expect((await execute(wh)).status).toBe(204);
    expect(checkTimeBudget.exhausted(owner.toString(), Date.now())).toBeNull();
    expect((await ownSend()).status).toBe(201);

    // The webhook's executes use up its own allowance (all but used up
    // here), and then it is refused (429)...
    checkTimeBudget.reset();
    checkTimeBudget.charge(author(wh), 500 - 1e-6, Date.now());
    expect((await execute(wh)).status).toBe(204);
    const refused = await execute(wh);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('RATE_LIMITED');
    await expect(
      executeWebhook({ webhookId: wh.id, token: wh.token, content: 'all fine' }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    // ...while the creator still posts...
    expect((await ownSend()).status).toBe(201);
    expect(
      await checkMessage({
        guildId: g, channelId: ch, userId: owner, content: 'all fine', memberRoleIds: [],
      }),
    ).toBeNull();
    // ...and so do their other webhooks, until all of them together have
    // used up what they share (twice what one webhook gets).
    expect((await execute(other)).status).toBe(204);
    checkTimeBudget.charge(author(other), 500, Date.now());
    const pooled = checkTimeBudget.exhausted(author(third), Date.now());
    expect(pooled?.scope).toBe('creator-webhooks');
    expect((await execute(third)).status).toBe(429);
    expect((await ownSend()).status).toBe(201);
    // Someone else's webhook is unaffected.
    const elsewhere = await fixture('block');
    expect((await execute(elsewhere.wh)).status).toBe(204);
  });
});
