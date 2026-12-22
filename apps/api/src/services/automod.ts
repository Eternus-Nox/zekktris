/**
 * Automod
 * -------
 * Per-guild moderation rules that run on every message send and
 * reject content matching configured patterns.
 *
 * Rule types:
 *   - word_blocklist : the message contains a listed phrase
 *                      (case-insensitive, word-boundary matched)
 *   - link_filter    : it links to a listed domain (services/automodLinks.ts)
 *   - repeat_message : N identical sends within window_seconds
 *   - mention_spam   : N user/role mentions in one message
 *   - regex_pattern  : not available, see assertRuleTypeAvailable
 *
 * Performance notes
 * -----------------
 * The hot path is `checkMessage`, which runs once per message send in
 * any guild with automod configured. The DB read is an index-only scan
 * on the partial index (`enabled = true`); zero-row guilds pay only
 * the index probe.
 *
 * We deliberately do NOT cache rules in memory yet. The invalidation
 * surface (create / update / delete plus role-exemption changes) is
 * easy to get wrong, and the single indexed query is already cheap
 * for the throughput we're targeting. If profiling later shows this
 * becoming a bottleneck, an LRU<guildId, Rules[]> here with cache
 * busting in the CRUD helpers is the natural retrofit.
 *
 * Pattern matching
 * ----------------
 * Word-boundary regex, case-insensitive. Pattern strings are
 * regex-escaped before splicing so special characters in admin input
 * (`?`, `$`, `[`, etc.) don't blow up or behave unexpectedly. The
 * `\b` anchors mean a pattern of "ass" matches "ass" but not "class"
 * — the intuitive default. Admins who want partial-string matching
 * can include the partials in their patterns explicitly.
 *
 * Scans share time allowances per author (a person, a webhook or a bot) and
 * for the whole process; past one, the message is refused (see
 * CheckTimeBudget in services/automodBudget.ts).
 *
 * Every rule runs on every send and edit in its guild, so a guild has at
 * most MAX_AUTOMOD_RULES_PER_GUILD of them, and each message is read once
 * for all of its link_filter rules (services/automodLinks.ts).
 */

import { and, eq, sql } from 'drizzle-orm';
import { db, schema } from '../db';
import { nextSnowflake } from '../snowflake';
import { errors } from '../errors';
import { log } from '../log';
import { writeAudit } from './audit';
import { extractLinks, linkFilterMatches, type MessageLinks } from './automodLinks';
import { CheckTimeBudget, type BudgetStop, type CheckAuthor } from './automodBudget';

export type AutomodAction = 'block' | 'block_and_timeout' | 'log_only';
export type AutomodRuleType =
  | 'word_blocklist'
  | 'regex_pattern'
  | 'link_filter'
  | 'repeat_message'
  | 'mention_spam';

export interface CreateRuleInput {
  guildId: bigint;
  actorId: bigint;
  name: string;
  ruleType: AutomodRuleType;
  patterns?: string[];
  threshold?: number | null;
  windowSeconds?: number | null;
  action?: AutomodAction;
  timeoutSeconds?: number | null;
  exemptRoleIds?: string[];
  exemptChannelIds?: string[];
}

export interface UpdateRuleInput {
  actorId: bigint;
  name?: string;
  enabled?: boolean;
  patterns?: string[];
  threshold?: number | null;
  windowSeconds?: number | null;
  action?: AutomodAction;
  timeoutSeconds?: number | null;
  exemptRoleIds?: string[];
  exemptChannelIds?: string[];
}

// ── CRUD ────────────────────────────────────────────────────────────────────

/**
 * The most automod rules a guild can have, on or off. Each send and edit in
 * the guild runs all of its enabled rules, so the count bounds that work
 * (100 patterns a rule at most). A guild that had more before this cap keeps
 * them, but only its 25 oldest enabled rules run (see checkMessage).
 */
export const MAX_AUTOMOD_RULES_PER_GUILD = 25;

export async function listGuildRules(guildId: bigint): Promise<schema.AutomodRule[]> {
  return db
    .select()
    .from(schema.automodRules)
    .where(eq(schema.automodRules.guildId, guildId));
}

export async function createRule(input: CreateRuleInput): Promise<schema.AutomodRule> {
  assertRuleTypeAvailable(input.ruleType);
  const id = nextSnowflake();
  const row = await db.transaction(async (tx) => {
    // One create at a time per guild, so two at once can't both count 24
    // rules and make 26. The lock goes at commit or rollback.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'automod-rules:' + input.guildId.toString()}, 0))`,
    );
    const [existing] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.automodRules)
      .where(eq(schema.automodRules.guildId, input.guildId));
    if ((existing?.count ?? 0) >= MAX_AUTOMOD_RULES_PER_GUILD) {
      throw errors.badRequest(
        `A server can have up to ${MAX_AUTOMOD_RULES_PER_GUILD} automod rules. Delete one to add another.`,
      );
    }
    const [inserted] = await tx
      .insert(schema.automodRules)
      .values({
        id,
        guildId: input.guildId,
        name: input.name,
        ruleType: input.ruleType,
        patterns: input.patterns ?? [],
        threshold: input.threshold ?? null,
        windowSeconds: input.windowSeconds ?? null,
        action: input.action ?? 'block',
        timeoutSeconds: input.timeoutSeconds ?? null,
        exemptRoleIds: input.exemptRoleIds ?? [],
        exemptChannelIds: input.exemptChannelIds ?? [],
      })
      .returning();
    return inserted;
  });
  if (!row) throw errors.internal('Failed to create automod rule');

  await writeAudit({
    guildId: input.guildId,
    actorId: input.actorId,
    action: 'automod.rule_create',
    targetType: 'automod_rule',
    targetId: id,
    changes: { name: input.name, ruleType: input.ruleType },
  });

  return row;
}

export async function updateRule(
  ruleId: bigint,
  guildId: bigint,
  input: UpdateRuleInput,
): Promise<schema.AutomodRule> {
  // Build the patch object — only include fields the caller actually
  // specified. Using `undefined`-passthrough with Drizzle's `set` is
  // tempting but cleaner to be explicit so we don't accidentally
  // clear nullable columns on an unspecified update.
  const patch: Partial<typeof schema.automodRules.$inferInsert> = {
    updatedAt: new Date(),
  };
  if (input.name !== undefined) patch.name = input.name;
  if (input.enabled !== undefined) patch.enabled = input.enabled;
  if (input.patterns !== undefined) patch.patterns = input.patterns;
  if (input.threshold !== undefined) patch.threshold = input.threshold;
  if (input.windowSeconds !== undefined) patch.windowSeconds = input.windowSeconds;
  if (input.action !== undefined) patch.action = input.action;
  if (input.timeoutSeconds !== undefined) patch.timeoutSeconds = input.timeoutSeconds;
  if (input.exemptRoleIds !== undefined) patch.exemptRoleIds = input.exemptRoleIds;
  if (input.exemptChannelIds !== undefined) patch.exemptChannelIds = input.exemptChannelIds;

  const [row] = await db
    .update(schema.automodRules)
    .set(patch)
    .where(
      and(
        eq(schema.automodRules.id, ruleId),
        eq(schema.automodRules.guildId, guildId),
      ),
    )
    .returning();
  if (!row) throw errors.notFound('Automod rule');

  await writeAudit({
    guildId,
    actorId: input.actorId,
    action: 'automod.rule_update',
    targetType: 'automod_rule',
    targetId: ruleId,
    changes: input as unknown as Record<string, unknown>,
  });

  return row;
}

export async function deleteRule(ruleId: bigint, guildId: bigint, actorId: bigint): Promise<void> {
  const result = await db
    .delete(schema.automodRules)
    .where(
      and(
        eq(schema.automodRules.id, ruleId),
        eq(schema.automodRules.guildId, guildId),
      ),
    )
    .returning({ id: schema.automodRules.id });
  if (result.length === 0) throw errors.notFound('Automod rule');

  await writeAudit({
    guildId,
    actorId,
    action: 'automod.rule_delete',
    targetType: 'automod_rule',
    targetId: ruleId,
  });
}

// ── Enforcement ─────────────────────────────────────────────────────────────

/**
 * Check a message against all enabled automod rules for a guild.
 * Returns the FIRST matching rule (we don't keep scanning after a hit
 * — one violation is enough to reject the message, and stopping early
 * keeps the common "no violation" case as fast as possible). Rules that
 * block come before log_only ones, so a log_only match means none blocks.
 *
 * Returns null when no rule matches (the common path). Throws RATE_LIMITED
 * when the author is out of check time (see CheckTimeBudget), or the check
 * couldn't finish in the time it gets, before every rule that blocks was
 * tested: the message is refused, never let through unchecked. With only
 * log_only rules left there is nothing to refuse it for, and it goes through.
 */
export async function checkMessage(args: {
  guildId: bigint;
  channelId: bigint;
  userId: bigint;
  content: string;
  /** Links the message carries outside `content`; only link_filter reads
   *  them. */
  links?: readonly string[];
  memberRoleIds: bigint[];
  /** Set for a webhook execute (`userId` is then the webhook's creator). The
   *  checks' time is then charged to the webhook, not to its creator. */
  webhookId?: bigint;
  /** Set when `content` is not stored as message content (a forum post's
   *  title, a thread name, a poll's text, a forward's snapshot, a bot
   *  command's arguments): repeat_message is skipped, because it compares
   *  against the author's stored messages and would match text that merely
   *  restates one of them. */
  skipRepeatMessage?: boolean;
  /** The nonce of the send being checked. repeat_message doesn't count the
   *  message stored with it in this channel: that is this same send's first
   *  copy, and this check is its repeat (see listRecentContentByAuthor). */
  clientNonce?: string | null;
}): Promise<schema.AutomodRule | null> {
  // Index-only scan on the partial index. Zero-rule guilds pay only
  // the index probe + nothing-to-iterate cost. A guild over the rule cap
  // (it had more before the cap) runs only its oldest rules up to it.
  const rules = await db
    .select()
    .from(schema.automodRules)
    .where(
      and(eq(schema.automodRules.guildId, args.guildId), eq(schema.automodRules.enabled, true)),
    )
    .orderBy(schema.automodRules.id)
    .limit(MAX_AUTOMOD_RULES_PER_GUILD);
  if (rules.length === 0) return null;

  const memberRoleStrings = new Set(args.memberRoleIds.map((r) => r.toString()));
  const channelIdString = args.channelId.toString();
  const applicable = rules.filter(
    (rule) =>
      // Channel exemption: skip the rule entirely when the current
      // channel id is in the exempt list. Common case: profanity
      // allowed in #shitposting but blocked everywhere else.
      !rule.exemptChannelIds.includes(channelIdString) &&
      // Role exemption: any overlap between the member's roles and
      // the rule's exempt set is sufficient to bypass this rule. The
      // member can still trip OTHER rules — exemption is per-rule.
      !rule.exemptRoleIds.some((id) => memberRoleStrings.has(id)),
  );
  // The first match ends the check, so the rules that block go first and the
  // log_only ones after them (each in id order): a rule that only notes a
  // message must not let it past one that would have blocked it.
  applicable.sort((a, b) => Number(a.action === 'log_only') - Number(b.action === 'log_only'));
  // What several rules of one type read from the message, worked out once,
  // when the first of them needs it.
  let folded: string | undefined;
  let links: MessageLinks | undefined;
  let mentions: number | undefined;
  const author = await checkAuthor(args.userId, args.webhookId);
  // Word-list and link scans cost the author's and the process's time
  // allowances. Each runs only while the author has time left, and is charged
  // the moment it ends, before this check awaits anything: charged once the
  // check was over, the author's checks running at once all scanned before any
  // of their time was counted. Without time left, a rule that blocks gets the
  // message refused; at a log_only rule (none that blocks comes after it) the
  // check just ends, and this answers null.
  const scanStarts = (rule: schema.AutomodRule): number | null => {
    const stop = checkTimeBudget.exhausted(author, Date.now());
    if (stop === null) return performance.now();
    logCheckLimit('automod: an allowance for check time is used up', args.guildId, {
      allowance: stop.scope,
    });
    if (rule.action === 'log_only') return null;
    throw errors.rateLimited(retryAfterSeconds(stop));
  };
  const scanEnds = (started: number): number => {
    const ms = performance.now() - started;
    checkTimeBudget.charge(author, ms, Date.now());
    return ms;
  };
  // The word-list scans of this check, which share WORD_LIST_BUDGET_MS, and
  // the patterns they have looked for.
  let wordListMs = 0;
  const lookedFor = new Set<string>();

  for (const rule of applicable) {
    if (rule.ruleType === 'word_blocklist') {
      const started = scanStarts(rule);
      if (started === null) return null;
      folded ??= foldCase(args.content);
      const hit = blocklistMatch(
        args.content,
        rule.patterns,
        folded,
        started + WORD_LIST_BUDGET_MS - wordListMs,
        lookedFor,
      );
      wordListMs += scanEnds(started);
      if (hit === 'out of time') {
        logCheckLimit('automod: word-list rules ran out of time on a message', args.guildId);
        if (rule.action === 'log_only') return null;
        throw errors.rateLimited(1);
      }
      if (hit) {
        return rule;
      }
    }

    if (rule.ruleType === 'link_filter') {
      // One scan of the message serves every link_filter rule. It is linear
      // in the message's length (services/automodLinks.ts), so it needs no
      // time limit of its own.
      const started = scanStarts(rule);
      if (started === null) return null;
      links ??= extractLinks([args.content, ...(args.links ?? [])].join('\n'));
      const hit = linkFilterMatches(links, rule.patterns);
      scanEnds(started);
      if (hit) {
        return rule;
      }
    }

    if (rule.ruleType === 'mention_spam') {
      // Threshold: count user mentions + role mentions + mass
      // mentions (@everyone, @here). When the total is at or above
      // the rule's threshold, fire. Null/missing threshold disables
      // the rule (treated as no-op) rather than firing on every
      // message — defensive against a half-configured rule.
      if (rule.threshold && rule.threshold > 0) {
        mentions ??= countMentions(args.content);
        if (mentions >= rule.threshold) {
          return rule;
        }
      }
    }

    // Webhooks skip repeat_message: it is a per-member flood rule, while an
    // integration's output repeats by nature ("Build passed") and webhooks
    // are rate-limited per webhook instead. The member history below also
    // excludes webhook posts, which are stored under the creator's id.
    // Text that is not stored as a message skips it too (skipRepeatMessage).
    if (
      rule.ruleType === 'repeat_message' &&
      args.webhookId === undefined &&
      !args.skipRepeatMessage
    ) {
      // Threshold = how many identical messages within windowSeconds
      // triggers the rule. The current send counts as one of them,
      // so we need (threshold - 1) prior matches in history.
      if (rule.threshold && rule.threshold > 0 && rule.windowSeconds && rule.windowSeconds > 0) {
        const normalized = args.content.trim().toLowerCase();
        if (normalized.length === 0) continue;
        const { listRecentContentByAuthor } = await import('./messages');
        const recent = await listRecentContentByAuthor(
          args.userId,
          args.guildId,
          rule.windowSeconds,
          undefined,
          args.clientNonce ? { channelId: args.channelId, clientNonce: args.clientNonce } : null,
        );
        let priorMatches = 0;
        for (const r of recent) {
          if (r.trim().toLowerCase() === normalized) priorMatches++;
          if (priorMatches >= rule.threshold - 1) {
            return rule;
          }
        }
      }
    }
  }

  return null;
}

// The owner of each bot whose text was checked, and null for people, by user
// id. Neither ever changes.
const botOwners = new Map<string, string | null>();
const BOT_OWNERS_MAX = 10_000;

async function botOwnerOf(userId: bigint): Promise<string | null> {
  const key = userId.toString();
  let owner = botOwners.get(key);
  if (owner === undefined) {
    const [row] = await db
      .select({ ownerId: schema.users.botOwnerId })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    owner = row?.ownerId?.toString() ?? null;
    if (botOwners.size >= BOT_OWNERS_MAX) botOwners.clear();
    botOwners.set(key, owner);
  }
  return owner;
}

/** Whose time a check costs (see CheckTimeBudget). A webhook post's is the
    webhook's own, never its creator's, whose messages anyone with the token
    could otherwise get refused everywhere; a bot's likewise. */
async function checkAuthor(userId: bigint, webhookId?: bigint): Promise<CheckAuthor> {
  const ownerId = await botOwnerOf(userId);
  if (webhookId !== undefined) {
    return { webhookId: webhookId.toString(), creatorId: ownerId ?? userId.toString() };
  }
  return ownerId === null ? userId.toString() : { botId: userId.toString(), ownerId };
}

/** How long one check's word-list scans may take between them. A chat
    message takes well under a millisecond, and a webhook's ~50k characters
    against the rule cap's worth of words (2,500) about 50 ms on a fast
    machine; past it the message is refused (see blocklistMatch). */
const WORD_LIST_BUDGET_MS = 100;

/** A budget stop's wait, in whole seconds, for a 429's Retry-After. */
function retryAfterSeconds(stop: BudgetStop): number {
  return Math.max(1, Math.ceil(stop.retryAfterMs / 1000));
}

// Pre-compiled regexes for the mention-spam scanner. These are
// matched against every message-send in any guild that has a
// mention-spam rule, so compile-once-at-module-load is worth the
// few microseconds saved per call.
//
// User mention: <@123...> or <@!123...> (the legacy nickname form)
// Role mention: <@&123...>
// Mass mention: @everyone or @here as a literal substring
const USER_MENTION_RE = /<@!?\d+>/g;
const ROLE_MENTION_RE = /<@&\d+>/g;
const MASS_MENTION_RE = /@(?:everyone|here)/g;

/**
 * Count the user mentions + role mentions + mass mentions in a
 * message body. Used by mention_spam. Exported for testing.
 *
 * Mass mentions count as 1 each rather than getting a weighted
 * boost — admins set thresholds with that scale in mind, and the
 * UI surfaces "threshold N mentions" as a simple integer.
 */
export function countMentions(content: string): number {
  const userMatches = content.match(USER_MENTION_RE);
  const roleMatches = content.match(ROLE_MENTION_RE);
  const massMatches = content.match(MASS_MENTION_RE);
  return (
    (userMatches?.length ?? 0) +
    (roleMatches?.length ?? 0) +
    (massMatches?.length ?? 0)
  );
}

// Runs of UTF-16 units that aren't surrogates.
const NON_SURROGATE_RUN_RE = /[^\uD800-\uDFFF]+/g;

/**
 * `text` with every UTF-16 unit except surrogates upper-cased: the form in
 * which word_blocklist looks for a pattern before running its regex. A
 * case-insensitive regex without the u flag, like word_blocklist's, compares
 * one unit at a time by its upper case, so text it matches folds to exactly
 * the folded pattern and the folded message contains it: the substring test
 * only ever rules out patterns that can't match. Surrogates have no case and
 * stay as they are, so they fold one unit at a time as the regex reads them.
 * (Checked over every pair of units the regex matches case-insensitively.)
 */
function foldCase(text: string): string {
  return text.replace(NON_SURROGATE_RUN_RE, (run) => run.toUpperCase());
}

// word_blocklist patterns, keyed by the trimmed raw pattern: the pattern
// folded (see foldCase), and its word-boundary regex once one is needed. A
// pattern is looked for in the folded message first, a fast substring
// search, and its regex runs only when that finds it. A regex test tries
// every position, and a phrase the message nearly repeats costs it up to
// the phrase's length at each word: 25 rules of 100 such 200-character
// patterns took 60-90 ms on 4,000 characters, against under 10 ms this way.
// Compiling a regex (on its first test, ~30 µs for a long one) is skipped
// for patterns the message doesn't contain, too. Escaped literals can't
// backtrack (no ReDoS concern); the 'i'-only flag (no 'g'/'y')
// means a reused RegExp's .test() is stateless, so caching is
// behavior-preserving. The cache holds several guilds at the rule cap (25
// rules of 100 patterns), so one of them doesn't overflow it every message.
// Compiled ones are far fewer: a long phrase takes about 11 KB of V8's memory
// for code, which is 128 MB in all on some machines and ends the process when
// it runs out, and one account can own 10,000 phrases.
interface BlocklistPattern {
  folded: string;
  rx?: RegExp;
}
const blocklistPatternCache = new Map<string, BlocklistPattern>();
const BLOCKLIST_PATTERN_CACHE_MAX = 10_000;
const compiledPatterns = new Set<BlocklistPattern>();
const COMPILED_PATTERNS_MAX = 2_000;

function blocklistPattern(pat: string): BlocklistPattern {
  let entry = blocklistPatternCache.get(pat);
  if (entry === undefined) {
    if (blocklistPatternCache.size >= BLOCKLIST_PATTERN_CACHE_MAX) {
      blocklistPatternCache.clear();
      forgetCompiled();
    }
    entry = { folded: foldCase(pat) };
    blocklistPatternCache.set(pat, entry);
  }
  return entry;
}

function forgetCompiled(): void {
  for (const entry of compiledPatterns) entry.rx = undefined;
  compiledPatterns.clear();
}

function patternRegex(entry: BlocklistPattern, pat: string): RegExp {
  if (entry.rx === undefined) {
    if (compiledPatterns.size >= COMPILED_PATTERNS_MAX) forgetCompiled();
    // Word-boundary regex, case-insensitive. Patterns containing
    // whitespace (multi-word phrases) drop the leading/trailing \b
    // anchors at the spaces — \b doesn't fire mid-phrase the way
    // we'd want — so phrases match wherever they appear as a
    // contiguous substring with word boundaries at both ends.
    entry.rx = new RegExp(`\\b${escapeRegex(pat)}\\b`, 'i');
    compiledPatterns.add(entry);
  }
  return entry.rx;
}

/** How many phrases are compiled right now. For tests. */
export const compiledPatternCount = (): number => compiledPatterns.size;

/**
 * Case-insensitive, word-boundary substring match. True if any
 * pattern matches anywhere in the content. Used by word_blocklist.
 * `folded` is foldCase(content), for a caller testing several rules.
 *
 * Exported for unit testing — and so the future repeat_message rule
 * type can reuse the same primitive when it grows pattern support.
 */
export function messageMatchesPatterns(
  content: string,
  patterns: string[],
  folded?: string,
): boolean {
  if (patterns.length === 0) return false;
  const haystack = folded ?? foldCase(content);
  return blocklistMatch(content, patterns, haystack, Infinity, new Set()) === true;
}

/**
 * messageMatchesPatterns for checkMessage, which gives one check's word lists
 * only so long: it stops before the next pattern once `deadline`
 * (performance.now()) has passed. The substring test doesn't bound a scan: a
 * pattern the message does contain, but never between word boundaries, costs
 * its regex up to the pattern's length at every word, so 2,400 199-character
 * patterns near "ab ab ab ..." took 1.3 s on a webhook's 55k characters.
 * `lookedFor` holds the patterns this check has already looked for, and gets
 * this call's added: a pattern one rule didn't match, another rule's copy
 * won't either.
 */
function blocklistMatch(
  content: string,
  patterns: readonly string[],
  folded: string,
  deadline: number,
  lookedFor: Set<string>,
): boolean | 'out of time' {
  for (const raw of patterns) {
    const pat = raw.trim();
    if (pat.length === 0 || lookedFor.has(pat)) continue;
    if (performance.now() >= deadline) return 'out of time';
    lookedFor.add(pat);
    const entry = blocklistPattern(pat);
    if (!folded.includes(entry.folded)) continue;
    if (patternRegex(entry, pat).test(content)) return true;
  }
  return false;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Regex rules can't be saved. A pattern a backtracking engine takes hours over
 * holds up every message on the server, V8 can't be interrupted while it
 * compiles one, and no static check finds them all. Saving one never worked:
 * the database's check on rule types refused it with a 500, and still leaves
 * them out (migration 0140), so an older server can't store one either. They
 * come with an engine that runs in linear time.
 */
function assertRuleTypeAvailable(ruleType: AutomodRuleType): void {
  if (ruleType !== 'regex_pattern') return;
  throw errors.badRequest(
    "Regex rules aren't available yet. Use a word blocklist or a link filter instead.",
  );
}

/** The time automod's scans may take (see CheckTimeBudget). Exported for
    tests. */
export const checkTimeBudget = new CheckTimeBudget();

/** When a check out of time was last logged; one line a minute shows it is
    happening without letting one guild flood the log. */
let lastLimitLogAt = 0;

function logCheckLimit(msg: string, guildId: bigint, details: Record<string, string> = {}): void {
  if (Date.now() - lastLimitLogAt < 60_000) return;
  lastLimitLogAt = Date.now();
  log.warn(msg, { guildId: guildId.toString(), ...details });
}

/**
 * Match against a domain blocklist and/or the special token 'zk:invite'
 * (matches any link with /invite/ in its path — Zekktris invite links).
 *
 * Patterns are case-insensitive. A pattern "example.com" matches
 * links whose host IS "example.com" OR ends with ".example.com"
 * (subdomain match), so "evil.example.com" trips the same rule.
 * Which hosts a message has: services/automodLinks.ts.
 *
 * Returns true if ANY link in the content matches ANY pattern.
 * checkMessage reads a message once for all its link_filter rules;
 * this reads it on every call. Exported for testing.
 */
export function messageMatchesLinkFilter(content: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  return linkFilterMatches(extractLinks(content), patterns);
}
