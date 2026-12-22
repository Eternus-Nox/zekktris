import { describe, it, expect, afterAll, beforeAll, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import { and, desc, eq, sql } from 'drizzle-orm';
import { Permissions as P } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { messagesRouter } from '../src/routes/messages';
import { guildsRouter } from '../src/routes/guilds';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { AppError } from '../src/errors';
import { nextSnowflake } from '../src/snowflake';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import {
  checkMessage,
  createRule,
  MAX_AUTOMOD_RULES_PER_GUILD,
  checkTimeBudget,
  updateRule,
} from '../src/services/automod';
import { createBot } from '../src/services/bots';
import { addBannedWord, getConfig, removeBannedWord } from '../src/services/security';
import { createUser, createGuild, addMember, createChannel, createMessage, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping automod-limits tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/channels', messagesRouter);
app.route('/guilds', guildsRouter);

const MEMBER = P.VIEW_CHANNEL | P.SEND_MESSAGES | P.READ_MESSAGE_HISTORY;
const NEEDLE = 'zklimitsneedle';

async function tokenFor(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
}
async function req(method: string, path: string, userId: bigint, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { authorization: await tokenFor(userId), 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const error = (json?.error ?? null) as { code: string; message: string } | null;
  return { status: res.status, json, error };
}
async function ruleCount(guildId: bigint): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.automodRules)
    .where(eq(schema.automodRules.guildId, guildId));
  return row!.n;
}
/** The guild's "rule triggered" audit entries, newest first. */
async function triggers(guildId: bigint) {
  return db
    .select()
    .from(schema.auditLogEntries)
    .where(
      and(
        eq(schema.auditLogEntries.guildId, guildId),
        eq(schema.auditLogEntries.action, 'automod.rule_triggered'),
      ),
    )
    .orderBy(desc(schema.auditLogEntries.id));
}
async function guildWithOwner() {
  const owner = await createUser();
  const g = await createGuild(owner, MEMBER);
  await addMember(g, owner);
  const ch = await createChannel(g);
  return { owner, g, ch };
}
const wordRule = (guildId: bigint, actorId: bigint, i: number) =>
  createRule({ guildId, actorId, name: `words ${i}`, ruleType: 'word_blocklist', patterns: [`zkcap${i}`] });

describe.runIf(dbReady)('automod limits', () => {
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

  // Each rule runs on every send and edit in its guild; nothing capped how
  // many a guild could have, so enough of them stalled the API.
  it(`allows ${MAX_AUTOMOD_RULES_PER_GUILD} rules a guild, on or off, and refuses the next with a plain 400`, async () => {
    const { owner, g } = await guildWithOwner();
    const rules = [];
    for (let i = 0; i < MAX_AUTOMOD_RULES_PER_GUILD; i++) rules.push(await wordRule(g, owner, i));

    const body = { name: 'one more', ruleType: 'word_blocklist', patterns: ['zkonemore'] };
    const refused = await req('POST', `/guilds/${g}/automod-rules`, owner, body);
    expect(refused.status).toBe(400);
    expect(refused.error?.message).toBe(
      'A server can have up to 25 automod rules. Delete one to add another.',
    );

    // A rule turned off still counts.
    const off = await req('PATCH', `/guilds/${g}/automod-rules/${rules[0]!.id}`, owner, { enabled: false });
    expect(off.status).toBe(200);
    expect((await req('POST', `/guilds/${g}/automod-rules`, owner, body)).status).toBe(400);

    // Deleting one makes room.
    expect((await req('DELETE', `/guilds/${g}/automod-rules/${rules[1]!.id}`, owner)).status).toBe(200);
    expect((await req('POST', `/guilds/${g}/automod-rules`, owner, body)).status).toBe(201);
    expect(await ruleCount(g)).toBe(MAX_AUTOMOD_RULES_PER_GUILD);
  });

  it('two creates at once cannot both take the last place: 30 at once make exactly 25', async () => {
    const { owner, g } = await guildWithOwner();
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) => wordRule(g, owner, i)),
    );
    const refused = results.filter((r) => r.status === 'rejected');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(MAX_AUTOMOD_RULES_PER_GUILD);
    expect(refused).toHaveLength(5);
    for (const r of refused) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(AppError);
      expect(((r as PromiseRejectedResult).reason as AppError).code).toBe('BAD_REQUEST');
    }
    expect(await ruleCount(g)).toBe(MAX_AUTOMOD_RULES_PER_GUILD);
  });

  it('a guild that had more rules before the cap runs only its oldest 25 enabled ones', async () => {
    const { owner, g, ch } = await guildWithOwner();
    // Inserted directly, the way rules stored before the cap are.
    const ids: bigint[] = [];
    for (let i = 0; i < 30; i++) {
      const id = nextSnowflake();
      ids.push(id);
      await db.insert(schema.automodRules).values({
        id,
        guildId: g,
        name: `legacy ${i}`,
        ruleType: 'word_blocklist',
        patterns: [i < 25 ? `zkold${i}` : NEEDLE],
      });
    }
    const check = (content: string) =>
      checkMessage({ guildId: g, channelId: ch, userId: owner, content, memberRoleIds: [] });
    expect((await check('say zkold3'))?.id).toBe(ids[3]);
    expect(await check(`say ${NEEDLE}`)).toBeNull();
    // With one of the oldest turned off, the next one in line runs.
    await db.update(schema.automodRules).set({ enabled: false }).where(eq(schema.automodRules.id, ids[0]!));
    expect((await check(`say ${NEEDLE}`))?.id).toBe(ids[25]);
  });

  it("refuses the messages of someone who used up their allowance, wherever word-list or link rules run, and only theirs", async () => {
    const { owner, g, ch } = await guildWithOwner();
    const needle = await createRule({
      guildId: g,
      actorId: owner,
      name: 'needle',
      ruleType: 'word_blocklist',
      patterns: [NEEDLE],
    });
    const spent = await createUser();
    const other = await createUser();
    await addMember(g, spent);
    await addMember(g, other);
    // A guild with only a link rule.
    const links = await guildWithOwner();
    const link = await createRule({
      guildId: links.g,
      actorId: links.owner,
      name: 'links',
      ruleType: 'link_filter',
      patterns: ['blocked.test'],
    });
    await addMember(links.g, spent);

    // Their allowance went on checks in some other guild of theirs.
    checkTimeBudget.charge(spent.toString(), 600, Date.now());

    const err = await checkMessage({
      guildId: g, channelId: ch, userId: spent, content: 'hello', memberRoleIds: [],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('RATE_LIMITED');
    // Not let through unchecked: the rule would have caught this.
    const sent = await req('POST', `/channels/${ch}/messages`, spent, { content: `x ${NEEDLE}` });
    expect(sent.status).toBe(429);
    expect(sent.error?.code).toBe('RATE_LIMITED');

    // Everyone else is checked as usual.
    expect(
      (await checkMessage({ guildId: g, channelId: ch, userId: other, content: NEEDLE, memberRoleIds: [] }))?.id,
    ).toBe(needle.id);
    // Link rules cost the same allowance, while everyone else's run as usual.
    const linkErr = await checkMessage({
      guildId: links.g, channelId: links.ch, userId: spent, content: 'hello', memberRoleIds: [],
    }).catch((e: unknown) => e);
    expect((linkErr as AppError).code).toBe('RATE_LIMITED');
    expect(
      (await checkMessage({
        guildId: links.g, channelId: links.ch, userId: other, content: 'see https://blocked.test/x', memberRoleIds: [],
      }))?.id,
    ).toBe(link.id);
    // A guild whose rules don't scan text (mention counts only) is unchanged.
    const counts = await guildWithOwner();
    await createRule({
      guildId: counts.g, actorId: counts.owner, name: 'mentions', ruleType: 'mention_spam', patterns: [], threshold: 5,
    });
    expect(
      await checkMessage({ guildId: counts.g, channelId: counts.ch, userId: spent, content: 'hello', memberRoleIds: [] }),
    ).toBeNull();
  });

  // A webhook post moderates up to ~50k characters of embed text, and a
  // guild of one's own can fill every word-list rule: its scans are charged
  // to the person (a webhook's creator), so they can't keep the API busy.
  it('charges word-list and link scans to the person', async () => {
    const { owner, g, ch } = await guildWithOwner();
    const patterns = Array.from({ length: 100 }, (_, i) => `zkheavy${i}word`);
    for (let i = 0; i < 3; i++) {
      await createRule({ guildId: g, actorId: owner, name: `heavy ${i}`, ruleType: 'word_blocklist', patterns });
    }
    await createRule({ guildId: g, actorId: owner, name: 'links', ruleType: 'link_filter', patterns: ['example.test'] });
    const poster = await createUser();
    const big = 'lorem ipsum dolor sit amet '.repeat(1_900); // ~51k characters
    expect(
      await checkMessage({ guildId: g, channelId: ch, userId: poster, content: big, memberRoleIds: [] }),
    ).toBeNull();
    // Charged to the person, so their next check after enough of these is
    // refused.
    expect(checkTimeBudget.exhausted(poster.toString(), Date.now())).toBeNull();
    checkTimeBudget.charge(poster.toString(), 500 - 1e-6, Date.now());
    const err = await checkMessage({
      guildId: g, channelId: ch, userId: poster, content: big, memberRoleIds: [],
    }).catch((e: unknown) => e);
    expect((err as AppError).code).toBe('RATE_LIMITED');
  });

  it("keeps checking people who cost little when the process's allowance is used up, and refuses who used a share of it", async () => {
    const { owner, g, ch } = await guildWithOwner();
    const rule = await wordRule(g, owner, 7);
    checkTimeBudget.charge('many-people', 1_100, Date.now());
    const light = await createUser();
    expect(
      (await checkMessage({ guildId: g, channelId: ch, userId: light, content: 'zkcap7', memberRoleIds: [] }))?.id,
    ).toBe(rule.id);
    const heavy = await createUser();
    checkTimeBudget.charge(heavy.toString(), 60, Date.now());
    const err = await checkMessage({
      guildId: g, channelId: ch, userId: heavy, content: 'hi', memberRoleIds: [],
    }).catch((e: unknown) => e);
    expect((err as AppError).code).toBe('RATE_LIMITED');
  });

  // One message against a pattern a backtracking engine takes hours over holds
  // up the whole server. No such rule was ever stored (the database's check on
  // rule types refused it), and none can be: not through the API, and not by
  // an older server after a rollback either.
  it('refuses a regex rule with a plain reason, and so does the database', async () => {
    const { owner, g } = await guildWithOwner();
    const res = await req('POST', `/guilds/${g}/automod-rules`, owner, {
      name: 'regex', ruleType: 'regex_pattern', patterns: ['free\\s*nitro'],
    });
    expect(res.status).toBe(400);
    expect(res.error?.message).toContain("Regex rules aren't available yet");
    await expect(
      db.insert(schema.automodRules).values({
        id: nextSnowflake(), guildId: g, name: 'direct', ruleType: 'regex_pattern', patterns: ['x'],
      }),
    ).rejects.toThrow();
    expect(await ruleCount(g)).toBe(0);
    // The other types v1.69 added save, which they never did either.
    for (const body of [
      { name: 'links', ruleType: 'link_filter', patterns: ['blocked.test'] },
      { name: 'watch', ruleType: 'word_blocklist', patterns: ['zkwatch'], action: 'log_only' },
    ]) {
      expect((await req('POST', `/guilds/${g}/automod-rules`, owner, body)).status).toBe(201);
    }
  });

  // log_only rules couldn't be saved before this release either, and the
  // first match ends a check: an older one that only notes a message let it
  // past a newer one that would have blocked it.
  it('a log_only rule never lets a message past one that blocks it', async () => {
    const { owner, g, ch } = await guildWithOwner();
    for (const [i, ruleType] of (['word_blocklist', 'link_filter'] as const).entries()) {
      const watched = `zkwatched${i}.test`;
      const bad = `zkbad${i}.test`;
      await createRule({ guildId: g, actorId: owner, name: `watch ${i}`, ruleType, patterns: [watched], action: 'log_only' });
      const blocks = await createRule({ guildId: g, actorId: owner, name: `block ${i}`, ruleType, patterns: [bad] });
      const member = await createUser();
      await addMember(g, member);
      const send = (content: string) => req('POST', `/channels/${ch}/messages`, member, { content });
      const both = await send(`https://${watched} https://${bad}`);
      expect(both.error?.code).toBe('AUTOMOD_BLOCKED');
      const [hit] = await triggers(g);
      expect(hit!.targetId).toBe(blocks.id);
      // By itself it is noted, and goes through.
      expect((await send(`https://${watched}`)).status).toBe(201);
      expect((await triggers(g))[0]!.changes).toMatchObject({ ruleName: `watch ${i}`, action: 'log_only' });
    }
  });

  // The spam throttle counted every attempt, and a refusal for want of time
  // says to try again: trying again got the sender throttled for ten minutes.
  it('an attempt refused for want of time to check it doesn’t count as spam, and says when to try again', async () => {
    const { owner, g, ch } = await guildWithOwner();
    await wordRule(g, owner, 1);
    const cfg = await getConfig();
    expect(cfg.spamEnabled).toBe(true);
    const member = await createUser();
    await addMember(g, member);
    const token = await tokenFor(member);
    const send = (content: string) =>
      app.request(`/channels/${ch}/messages`, {
        method: 'POST',
        headers: { authorization: token, 'content-type': 'application/json' },
        body: JSON.stringify({ content }),
      });
    checkTimeBudget.charge(member.toString(), 60_000, Date.now());
    for (let i = 0; i < cfg.spamMaxMessages + 5; i++) {
      const res = await send(`try ${i}`);
      expect(res.status).toBe(429);
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    }
    checkTimeBudget.reset();
    // Real sends still count, from the first.
    for (let i = 0; i < cfg.spamMaxMessages; i++) expect((await send(`sent ${i}`)).status).toBe(201);
    expect((await send('one more starts the cooldown')).status).toBe(201);
    const throttled = await send('and this is held back');
    expect(throttled.status).toBe(400);
    expect(((await throttled.json()) as { error: { message: string } }).error.message).toMatch(/too fast/);
  });

  // A person can have 25 bots. Counted as people, they gave their owner 26
  // allowances to keep the server busy with.
  it('charges a bot’s checks to it and its owner’s bots together, never to its owner', async () => {
    const { owner, g, ch } = await guildWithOwner();
    await wordRule(g, owner, 2);
    const { bot: first } = await createBot({ ownerId: owner, username: `b1_${owner}`, displayName: 'One' });
    const { bot: second } = await createBot({ ownerId: owner, username: `b2_${owner}`, displayName: 'Two' });
    const check = (userId: bigint) =>
      checkMessage({ guildId: g, channelId: ch, userId, content: 'hello', memberRoleIds: [] }).then(
        () => 'checked',
        (err: AppError) => err.code,
      );
    checkTimeBudget.charge({ botId: first.id.toString(), ownerId: owner.toString() }, 1_000, Date.now());
    expect(await check(first.id)).toBe('RATE_LIMITED');
    expect(await check(second.id)).toBe('RATE_LIMITED');
    expect(await check(owner)).toBe('checked');
  });

  // The web's rule editor sends channel exemptions; the routes used to drop
  // them, so an exemption never saved.
  it('saves channel exemptions on create and edit, and skips the rule there', async () => {
    const { owner, g, ch } = await guildWithOwner();
    const other = await createChannel(g);
    const created = await req('POST', `/guilds/${g}/automod-rules`, owner, {
      name: 'words',
      ruleType: 'word_blocklist',
      patterns: [NEEDLE],
      exemptChannelIds: [ch.toString()],
    });
    expect(created.status).toBe(201);
    const rule = created.json?.rule as { id: string; exemptChannelIds: string[] };
    expect(rule.exemptChannelIds).toEqual([ch.toString()]);
    const check = (channelId: bigint) =>
      checkMessage({ guildId: g, channelId, userId: owner, content: NEEDLE, memberRoleIds: [] });
    expect(await check(ch)).toBeNull();
    expect((await check(other))?.id.toString()).toBe(rule.id);

    const edited = await req('PATCH', `/guilds/${g}/automod-rules/${rule.id}`, owner, {
      exemptChannelIds: [other.toString()],
    });
    expect((edited.json?.rule as { exemptChannelIds: string[] }).exemptChannelIds).toEqual([
      other.toString(),
    ]);
    expect((await check(ch))?.id.toString()).toBe(rule.id);
    expect(await check(other)).toBeNull();
  });

  it('notes a watched word when a message is sent, not each time one is refused for want of time', async () => {
    const { owner, g, ch } = await guildWithOwner();
    const word = `zkwatchedword${owner}`;
    await addBannedWord(word, 'watch', owner);
    await createRule({ guildId: g, actorId: owner, name: 'words', ruleType: 'word_blocklist', patterns: ['zkother'] });
    const noted = () =>
      db
        .select({ id: schema.securityEvents.id })
        .from(schema.securityEvents)
        .where(and(eq(schema.securityEvents.userId, owner), eq(schema.securityEvents.kind, 'watch_word')));
    const send = () => req('POST', `/channels/${ch}/messages`, owner, { content: `well ${word}` });
    try {
      const spent = vi.spyOn(checkTimeBudget, 'exhausted').mockReturnValue({ scope: 'user', retryAfterMs: 1_000 });
      for (let i = 0; i < 3; i++) expect((await send()).status).toBe(429);
      spent.mockRestore();
      expect(await noted()).toEqual([]);
      expect((await send()).status).toBe(201);
      await vi.waitFor(async () => expect(await noted()).toHaveLength(1));
    } finally {
      vi.restoreAllMocks();
      await removeBannedWord(word);
    }
  });

  it('limits rule creates and edits to 20 a minute per person', async () => {
    const { owner, g } = await guildWithOwner();
    const created = await req('POST', `/guilds/${g}/automod-rules`, owner, {
      name: 'words',
      ruleType: 'word_blocklist',
      patterns: ['zkfirst'],
    });
    expect(created.status).toBe(201);
    const ruleId = (created.json?.rule as { id: string }).id;
    // Turning a rule off and on again (the way a slow rule comes back) counts.
    for (let i = 0; i < 19; i++) {
      const res = await req('PATCH', `/guilds/${g}/automod-rules/${ruleId}`, owner, { enabled: i % 2 === 0 });
      expect(res.status, `edit ${i}`).toBe(200);
    }
    const refused = await req('PATCH', `/guilds/${g}/automod-rules/${ruleId}`, owner, { enabled: true });
    expect(refused.status).toBe(429);
    expect(refused.error?.code).toBe('RATE_LIMITED');
    const refusedCreate = await req('POST', `/guilds/${g}/automod-rules`, owner, {
      name: 'more',
      ruleType: 'word_blocklist',
      patterns: ['zksecond'],
    });
    expect(refusedCreate.status).toBe(429);
    // Another admin is not held up by it.
    const other = await createUser();
    await addMember(g, other);
    await db.update(schema.guilds).set({ ownerId: other }).where(eq(schema.guilds.id, g));
    expect((await req('PATCH', `/guilds/${g}/automod-rules/${ruleId}`, other, { enabled: true })).status).toBe(200);
  });

  it('limits message edits to 30 in 10 seconds per person, moderators included', async () => {
    const { owner, ch } = await guildWithOwner();
    // Two hours old: only a moderator (the owner) may still edit it.
    const old = await createMessage(ch, {
      authorId: owner,
      content: 'first',
      createdAt: new Date(Date.now() - 2 * 3_600_000),
    });
    const started = Date.now();
    for (let i = 0; i < 30; i++) {
      const res = await req('PATCH', `/channels/${ch}/messages/${old}`, owner, { content: `edit ${i}` });
      expect(res.status, `edit ${i}`).toBe(200);
    }
    const refused = await req('PATCH', `/channels/${ch}/messages/${old}`, owner, { content: 'one too many' });
    // All 31 inside one window, or the limit has nothing to show.
    expect(Date.now() - started).toBeLessThan(9_000);
    expect(refused.status).toBe(429);
    expect(refused.error?.code).toBe('RATE_LIMITED');
  });
});
