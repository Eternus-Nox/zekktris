/**
 * How much of the server automod may take
 * ---------------------------------------
 * Automod reads every message on the one event loop that also serves REST and
 * the gateway. Its scans are linear in the text, but a guild can have 25 rules
 * of 100 patterns and a webhook post carries up to ~50k characters of embed
 * text, so someone with a guild of their own could keep the loop busy with
 * nothing but their own messages. The time word-list and link scans take is
 * therefore charged, over fixed windows, to whoever the text is from and to
 * this process.
 */

/**
 * Time spent per key over a fixed window: `exhausted` once a key has been
 * charged its budget, until its window ends.
 */
export class LongCheckAllowance {
  private readonly spent = new Map<string, { since: number; ms: number }>();

  private readonly budgetMs: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;

  constructor(
    budgetMs: number,
    windowMs: number,
    maxKeys = 10_000,
  ) {
    this.budgetMs = budgetMs;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  /** Whether `key` has used up its budget for the window it is in. */
  exhausted(key: string, now: number): boolean {
    return this.chargedMs(key, now) >= this.budgetMs;
  }

  /** What `key` was charged in the window it is in. */
  chargedMs(key: string, now: number): number {
    return this.current(key, now)?.ms ?? 0;
  }

  /** How long until `key`'s window ends (0 when it isn't in one). */
  windowLeftMs(key: string, now: number): number {
    const entry = this.current(key, now);
    return entry === undefined ? 0 : entry.since + this.windowMs - now;
  }

  /** Count `ms` against `key`; a window starts at its first charge. */
  charge(key: string, ms: number, now: number): void {
    let entry = this.current(key, now);
    if (entry === undefined) {
      if (this.spent.size >= this.maxKeys) this.prune(now);
      entry = { since: now, ms: 0 };
      this.spent.set(key, entry);
    }
    entry.ms += ms;
  }

  /** Forget every charge. For tests. */
  clear(): void {
    this.spent.clear();
  }

  private current(key: string, now: number): { since: number; ms: number } | undefined {
    const entry = this.spent.get(key);
    if (entry !== undefined && now - entry.since >= this.windowMs) {
      this.spent.delete(key);
      return undefined;
    }
    return entry;
  }

  /** Drop the keys whose window is over. If most are still in theirs, start
      everyone over: that beats growing without bound, and it takes as many
      new keys again before it can happen twice. */
  private prune(now: number): void {
    for (const [key, entry] of this.spent) {
      if (now - entry.since >= this.windowMs) this.spent.delete(key);
    }
    if (this.spent.size >= this.maxKeys / 2) this.spent.clear();
  }
}

/** Whose text a check is of: a person, by user id; a webhook post, by the
    webhook's id and its creator's; or a bot, by its own id and its owner's. */
export type CheckAuthor =
  | string
  | { webhookId: string; creatorId: string }
  | { botId: string; ownerId: string };

/** Which allowance stops a check: the process's, a person's, a webhook's or a
    bot's, or the one a person's webhooks, or bots, share. */
export type BudgetScope =
  | 'instance'
  | 'user'
  | 'webhook'
  | 'creator-webhooks'
  | 'bot'
  | 'owner-bots';

export interface BudgetStop {
  scope: BudgetScope;
  /** How long until that allowance's window ends. */
  retryAfterMs: number;
}

const INSTANCE_KEY = 'instance';

/** One allowance an author's checks draw on. */
interface AuthorKey {
  allowance: LongCheckAllowance;
  key: string;
  scope: BudgetScope;
}

/**
 * The time automod's scans of message text may take. Each is charged the
 * moment it ends, before the check awaits anything, so checks running at once
 * each see the time the others took. Quick scans are charged too, so the
 * allowance can't be dodged by keeping them short.
 *
 * The author is the person whose text it is. For a webhook post it is the
 * webhook together with a pool all of its creator's webhooks share, never the
 * creator: anyone with a webhook's token can post through it, and charging its
 * posts to the creator let them get the creator's own messages refused
 * everywhere. A webhook gets a person's allowance and the pool twice that, so
 * one busy webhook leaves its creator's others room, and making many webhooks
 * doesn't multiply what they may cost. Bots work the same way with their
 * owner. A pool spans every guild, so someone with the tokens of two of a
 * creator's webhooks can get that creator's other webhooks refused for the
 * rest of a minute; a pool per guild would let a person multiply what they may
 * cost by making guilds.
 *
 * Past an allowance the author's messages are refused (429) until its window
 * ends, never let through unchecked: otherwise anyone could switch the rules
 * off for themselves in every guild by using up their allowance in one of
 * their own. Once the process's is used up, only authors who have had a share
 * of their own (userShareWhenBusyMs) are refused, so a few dozen accounts
 * can't stop everyone's chat.
 *
 * The defaults are far beyond normal use: an ordinary check takes tens of
 * microseconds.
 */
export class CheckTimeBudget {
  /** People, by user id, webhooks, by "webhook:<id>", and bots, by
      "bot:<id>". */
  private readonly perUser: LongCheckAllowance;
  /** What one person's webhooks share, by "webhooks-of:<creatorId>", and
      their bots, by "bots-of:<ownerId>". */
  private readonly pools: LongCheckAllowance;
  private readonly instance: LongCheckAllowance;
  private readonly userShareWhenBusyMs: number;

  constructor(
    allowances: {
      perUser?: LongCheckAllowance;
      pools?: LongCheckAllowance;
      instance?: LongCheckAllowance;
      userShareWhenBusyMs?: number;
    } = {},
  ) {
    this.perUser = allowances.perUser ?? new LongCheckAllowance(500, 60_000, 50_000);
    this.pools = allowances.pools ?? new LongCheckAllowance(1_000, 60_000, 50_000);
    this.instance = allowances.instance ?? new LongCheckAllowance(1_000, 5_000);
    this.userShareWhenBusyMs = allowances.userShareWhenBusyMs ?? 50;
  }

  /** Whether another scan of `author`'s text may run at `now`: null when it
      may, else the allowance that stops it. */
  exhausted(author: CheckAuthor, now: number): BudgetStop | null {
    const keys = this.keysOf(author);
    for (const { allowance, key, scope } of keys) {
      if (allowance.exhausted(key, now)) {
        return { scope, retryAfterMs: allowance.windowLeftMs(key, now) };
      }
    }
    if (
      this.instance.exhausted(INSTANCE_KEY, now) &&
      keys.some(({ allowance, key }) => allowance.chargedMs(key, now) >= this.userShareWhenBusyMs)
    ) {
      return { scope: 'instance', retryAfterMs: this.instance.windowLeftMs(INSTANCE_KEY, now) };
    }
    return null;
  }

  /** Charge a scan's time to the author and the process. */
  charge(author: CheckAuthor, ms: number, now: number): void {
    this.instance.charge(INSTANCE_KEY, ms, now);
    for (const { allowance, key } of this.keysOf(author)) allowance.charge(key, ms, now);
  }

  /** Forget every charge. For tests. */
  reset(): void {
    this.perUser.clear();
    this.pools.clear();
    this.instance.clear();
  }

  /** The allowances `author`'s scans draw on. */
  private keysOf(author: CheckAuthor): AuthorKey[] {
    const { perUser, pools } = this;
    if (typeof author === 'string') return [{ allowance: perUser, key: author, scope: 'user' }];
    if ('webhookId' in author) {
      return [
        { allowance: perUser, key: `webhook:${author.webhookId}`, scope: 'webhook' },
        { allowance: pools, key: `webhooks-of:${author.creatorId}`, scope: 'creator-webhooks' },
      ];
    }
    return [
      { allowance: perUser, key: `bot:${author.botId}`, scope: 'bot' },
      { allowance: pools, key: `bots-of:${author.ownerId}`, scope: 'owner-bots' },
    ];
  }
}
