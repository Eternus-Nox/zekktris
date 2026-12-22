/**
 * link_filter rules read a message's links with a linear scan
 * (services/automodLinks.ts), once per message for all of a guild's rules.
 * The regex it replaced ran once per rule and was quadratic on a long run of
 * letters and digits with no TLD: 9 ms a rule on 4,000 characters, so a guild
 * with many rules stalled the API on every send and edit. The DB is stubbed:
 * checkMessage reads the rules below.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({ rules: [] as unknown[] }));

vi.mock('../src/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/db')>();
  // Two reads: the guild's rules, in order, and whether the author is a bot
  // (no).
  const select = () => {
    let rules = false;
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.where = () => chain;
    chain.orderBy = () => {
      rules = true;
      return chain;
    };
    chain.limit = async () => (rules ? state.rules : [{ ownerId: null }]);
    return chain;
  };
  return { ...real, db: { select } };
});

// The real scan, counted.
vi.mock('../src/services/automodLinks', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/automodLinks')>();
  return { ...real, extractLinks: vi.fn(real.extractLinks) };
});

import { checkMessage, messageMatchesLinkFilter, MAX_AUTOMOD_RULES_PER_GUILD } from '../src/services/automod';
import { extractLinks } from '../src/services/automodLinks';

let nextId = 1n;
function rule(ruleType: string, patterns: string[]) {
  const id = nextId++;
  return {
    id,
    guildId: 1n,
    name: `rule ${id}`,
    ruleType,
    enabled: true,
    patterns,
    threshold: null,
    windowSeconds: null,
    action: 'block',
    timeoutSeconds: null,
    exemptRoleIds: [],
    exemptChannelIds: [],
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}
const check = (content: string) =>
  checkMessage({ guildId: 1n, channelId: 2n, userId: 3n, content, memberRoleIds: [] });

function timed<T>(fn: () => T): { value: T; ms: number } {
  const started = performance.now();
  const value = fn();
  return { value, ms: performance.now() - started };
}

/** The regex the scan replaced, with its `+` relaxed to `*` so a one-letter
    name before the dot counts too (x.com, t.co: see below). It finds the
    same hosts, slowly; the scan must agree with it exactly. */
const REFERENCE_RE = /(?:https?:\/\/)?([a-z0-9][-a-z0-9.]*\.[a-z]{2,})(?:\/[^\s]*)?/gi;
function referenceLinks(content: string): { domains: string[]; hasInvitePath: boolean } {
  const domains = new Set<string>();
  let hasInvitePath = false;
  REFERENCE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = REFERENCE_RE.exec(content)) !== null) {
    const host = m[1]!.toLowerCase();
    domains.add(host);
    for (let i = host.indexOf('.'); i >= 0; i = host.indexOf('.', i + 1)) domains.add(host.slice(i + 1));
    if (/\/invite\//i.test(m[0])) hasInvitePath = true;
  }
  return { domains: [...domains].sort(), hasInvitePath };
}

/** Small seeded PRNG, so a failure reproduces. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

beforeEach(() => {
  vi.mocked(extractLinks).mockClear();
  state.rules = [];
});

describe('link_filter: which links a message has', () => {
  it('matches a host, its subdomains, any case, with or without a scheme, port or path', () => {
    expect(messageMatchesLinkFilter('check evil.com out', ['evil.com'])).toBe(true);
    expect(messageMatchesLinkFilter('see https://login.evil.com/a?b=c', ['evil.com'])).toBe(true);
    expect(messageMatchesLinkFilter('EVIL.COM:8080/x', [' Evil.Com '])).toBe(true);
    expect(messageMatchesLinkFilter('[click](https://evil.com/x)', ['evil.com'])).toBe(true);
    expect(messageMatchesLinkFilter('(evil.com), evil.com. evil.com!', ['evil.com'])).toBe(true);
    expect(messageMatchesLinkFilter('visit good.com', ['evil.com'])).toBe(false);
    // Only whole labels: notevil.com is not a subdomain of evil.com.
    expect(messageMatchesLinkFilter('visit notevil.com', ['evil.com'])).toBe(false);
    // An IP address has no letters-only TLD, so it is no host.
    expect(messageMatchesLinkFilter('http://192.168.0.1/x', ['0.1', '168.0.1'])).toBe(false);
    expect(messageMatchesLinkFilter('anything evil.com', [])).toBe(false);
    expect(messageMatchesLinkFilter('anything evil.com', ['  ', ''])).toBe(false);
  });

  it('skips the rest of a link after its host, as before: a host in a query string is not a link', () => {
    expect(messageMatchesLinkFilter('https://good.com/?u=evil.com', ['evil.com'])).toBe(false);
    expect(messageMatchesLinkFilter('https://good.com/?u=evil.com', ['good.com'])).toBe(true);
    // A port ends the host without a path, so later hosts are still read.
    expect(messageMatchesLinkFilter('good.com:80/r/evil.com', ['evil.com'])).toBe(true);
  });

  it('catches one-letter names before the TLD, which the old regex missed', () => {
    expect(messageMatchesLinkFilter('see x.com/abc', ['x.com'])).toBe(true);
    expect(messageMatchesLinkFilter('https://t.co/xyz', ['t.co'])).toBe(true);
  });

  it('zk:invite catches a link with /invite/ in its path; the token is trimmed and any case', () => {
    expect(messageMatchesLinkFilter('join https://zekktris.com/invite/abc123', ['zk:invite'])).toBe(true);
    expect(messageMatchesLinkFilter('join zekktris.com/INVITE/abc', [' ZK:Invite '])).toBe(true);
    expect(messageMatchesLinkFilter('see /invite/abc', ['zk:invite'])).toBe(false);
    expect(messageMatchesLinkFilter('zekktris.com/invites/abc', ['zk:invite'])).toBe(false);
    expect(messageMatchesLinkFilter('join https://zekktris.com/invite/abc123', ['evil.com'])).toBe(false);
  });

  it('matches a blocked domain at the end of a very long host, and never an over-long one', () => {
    const host = `${'a'.repeat(290)}.evil.com`;
    expect(messageMatchesLinkFilter(host, ['evil.com'])).toBe(true);
    expect(messageMatchesLinkFilter(host, [host])).toBe(false);
  });

  it('agrees exactly with the regex it replaced (one-letter names aside) on random text', () => {
    const tokens = [
      'a', 'b', 'Z', 'q', '0', '7', '.', '.', '-', '/', ' ', '\n', ':', '?', '#', '_', 'é', ' ',
      'https://', 'http://', '/invite/', '/Invite/', '.com', '.co', '.c', '.io', 'x', 'www.', 'ab', '..',
    ];
    const rand = mulberry32(1234);
    for (let i = 0; i < 20_000; i++) {
      let s = '';
      const n = Math.floor(rand() * 14);
      for (let k = 0; k < n; k++) s += tokens[Math.floor(rand() * tokens.length)];
      const got = extractLinks(s);
      const want = referenceLinks(s);
      expect({ s, domains: [...got.domains].sort(), hasInvitePath: got.hasInvitePath }).toEqual({ s, ...want });
    }
  });

  it('reads 4,000 characters in linear time, whatever their shape', () => {
    const shapes = [
      'a'.repeat(4_000),
      'a.'.repeat(2_000),
      '.a'.repeat(2_000),
      'a-'.repeat(2_000),
      'ab.'.repeat(1_333),
      'a.bc'.repeat(1_000),
      '9.'.repeat(2_000),
      'a/'.repeat(2_000),
      `https://x.co/${'a'.repeat(3_987)}`,
    ];
    for (const content of shapes) {
      extractLinks(content); // warm
      const { ms } = timed(() => {
        for (let i = 0; i < 10; i++) extractLinks(content);
      });
      expect(ms / 10, content.slice(0, 12)).toBeLessThan(5);
    }
  });
});

describe('link_filter rules in checkMessage', () => {
  // 25 rules (the cap) of 100 domains each.
  const linkRules = () =>
    Array.from({ length: MAX_AUTOMOD_RULES_PER_GUILD }, (_, r) =>
      rule('link_filter', Array.from({ length: 100 }, (_, p) => `blocked-${r}-${p}.example`)),
    );

  it('scans a message once for all of its rules, quickly, even on a long run with no TLD', async () => {
    state.rules = linkRules();
    const content = 'a'.repeat(4_000);
    await check(content); // warm
    vi.mocked(extractLinks).mockClear();
    const started = performance.now();
    expect(await check(content)).toBeNull();
    // The old regex took about 9 ms a rule here: some 230 ms for 25.
    expect(performance.now() - started).toBeLessThan(50);
    expect(extractLinks).toHaveBeenCalledTimes(1);
  });

  it('still finds the rule a link breaks, after reading the message once', async () => {
    state.rules = linkRules();
    const last = state.rules[state.rules.length - 1] as { id: bigint };
    const hit = await check('go to https://www.blocked-24-99.example/now and blocked-3-1.examplex');
    expect(hit?.id).toBe(last.id);
    expect(extractLinks).toHaveBeenCalledTimes(1);
  });

  it('does not read links when a guild has no link_filter rule', async () => {
    state.rules = [rule('word_blocklist', ['zkword']), rule('mention_spam', [])];
    expect(await check('evil.com zk')).toBeNull();
    expect(extractLinks).not.toHaveBeenCalled();
  });
});
