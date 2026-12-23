/**
 * word_blocklist looks for each pattern in the message, case-folded, before
 * running the pattern's word-boundary regex, so patterns the message can't
 * contain cost a substring search, not a regex test at every position. That
 * must never change what matches. The DB is stubbed: checkMessage reads the
 * rules below, and repeat_message reads the history `state.recent` gives.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
  rules: [] as unknown[],
  recent: (): Promise<string[]> => Promise.resolve([]),
}));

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

vi.mock('../src/services/messages', () => ({
  listRecentContentByAuthor: () => state.recent(),
}));

import {
  checkMessage,
  checkTimeBudget,
  compiledPatternCount,
  foldCase,
  messageMatchesPatterns,
} from '../src/services/automod';

let nextId = 1n;
function blocklistRule(
  patterns: string[],
  ruleType = 'word_blocklist',
  limits: { threshold: number; windowSeconds: number } | null = null,
  action = 'block',
) {
  const id = nextId++;
  return {
    id,
    guildId: 1n,
    name: `rule ${id}`,
    ruleType,
    enabled: true,
    patterns,
    threshold: limits?.threshold ?? null,
    windowSeconds: limits?.windowSeconds ?? null,
    action,
    timeoutSeconds: null,
    exemptRoleIds: [],
    exemptChannelIds: [],
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}
const check = (content: string) =>
  checkMessage({ guildId: 1n, channelId: 2n, userId: 3n, content, memberRoleIds: [] });

/** What word_blocklist matched before: each pattern's regex, run as is. */
function regexOnly(content: string, patterns: string[]): boolean {
  return patterns.some((raw) => {
    const pat = raw.trim();
    if (pat.length === 0) return false;
    const word = pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])${word}(?![\\p{L}\\p{M}\\p{N}_])`, 'iu').test(content);
  });
}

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
  state.rules = [];
  state.recent = () => Promise.resolve([]);
  checkTimeBudget.reset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('word_blocklist matching', () => {
  it('matches whole words and phrases in any case, as before', () => {
    expect(messageMatchesPatterns('a BAD word', ['bad'])).toBe(true);
    expect(messageMatchesPatterns('badword', ['bad'])).toBe(false);
    expect(messageMatchesPatterns('get FREE   nitro', ['free nitro'])).toBe(false);
    expect(messageMatchesPatterns('get FREE NITRO now', [' free nitro '])).toBe(true);
    expect(messageMatchesPatterns('anything', [])).toBe(false);
    expect(messageMatchesPatterns('anything', ['  '])).toBe(false);
  });

  it('agrees with the plain regex on letters whose case is tricky', () => {
    // Pairs that do and don't match each other case-insensitively: long s,
    // Kelvin and Angstrom signs, sharp s, final sigma, dotted/dotless i,
    // titlecase digraphs, ligatures, micro sign, astral (surrogate pair)
    // letters, lone surrogates, combining marks.
    const pieces = [
      'ß', 'ẞ', 'SS', 'ss', 'ſ', 'S', 's', 'K', 'k', 'K', 'Å', 'Å', 'å', 'Ǆ', 'ǅ', 'ǆ',
      'ς', 'σ', 'Σ', 'İ', 'i', 'I', 'ı', 'ﬀ', 'FF', 'ŉ', 'µ', 'μ', 'Μ', 'Ω', 'Ω', 'ω',
      '\u{10428}', '\u{10400}', '\uD801', '\uDC28', '\uDC00', 'é', 'É', 'é', 'ǈ', 'ǉ', 'Ǉ',
      ' ', '-', '_', '.', 'a', 'B', '1', 'x',
    ];
    const rand = mulberry32(99);
    const pick = () => pieces[Math.floor(rand() * pieces.length)]!;
    const flipCase = (s: string) =>
      [...s].map((ch) => (rand() < 0.5 ? ch.toUpperCase() : ch.toLowerCase())).join('');
    let matches = 0;
    for (let i = 0; i < 20_000; i++) {
      let pattern = '';
      for (let k = 1 + Math.floor(rand() * 3); k > 0; k--) pattern += pick();
      let content = '';
      for (let k = Math.floor(rand() * 4); k > 0; k--) content += pick();
      // Often put the pattern itself in, in some case, so matches are common.
      if (rand() < 0.6) content += (rand() < 0.5 ? ' ' : '') + flipCase(pattern) + (rand() < 0.5 ? ' ' : '');
      for (let k = Math.floor(rand() * 3); k > 0; k--) content += pick();
      const want = regexOnly(content, [pattern]);
      if (want) matches++;
      expect(messageMatchesPatterns(content, [pattern]), JSON.stringify({ content, pattern })).toBe(want);
    }
    expect(matches).toBeGreaterThan(1_000);
  });

  it('finds words of every language', () => {
    expect(messageMatchesPatterns('un café noir', ['CAFÉ'])).toBe(true);
    expect(messageMatchesPatterns('это Слово тут', ['слово'])).toBe(true);
    expect(messageMatchesPatterns('I like c++ a lot', ['c++'])).toBe(true);
    expect(messageMatchesPatterns('caféteria', ['café'])).toBe(false);
  });

  it('never rules out what the regex would find: every letter with case', () => {
    const letters: string[] = [];
    for (let c = 0x80; c < 0x20000; c++) {
      if (c < 0xd800 || c > 0xdfff) {
        const ch = String.fromCodePoint(c);
        if (/[\p{CWCF}\p{CWL}\p{CWU}\p{CWT}]/u.test(ch)) letters.push(ch);
      }
    }
    for (let c = 0x41; c < 0x7b; c++) letters.push(String.fromCharCode(c));
    expect(letters.length).toBeGreaterThan(2_500);
    const all = letters.join('');
    const missed: string[] = [];
    for (const ch of letters) {
      const same = all.match(new RegExp(ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')) ?? [];
      for (const other of same) if (foldCase(other) !== foldCase(ch)) missed.push(`${ch} ${other}`);
    }
    expect(missed).toEqual([]);
  });

  it('runs a regex only for the patterns the folded message contains', async () => {
    const near = (r: number) =>
      Array.from({ length: 100 }, (_, p) => 'a '.repeat(100).slice(0, 199) + String.fromCharCode(98 + ((r * 100 + p) % 20)));
    state.rules = Array.from({ length: 25 }, (_, r) => blocklistRule(near(r)));
    const content = 'a '.repeat(2_000);
    const test = vi.spyOn(RegExp.prototype, 'test');
    expect(await check(content)).toBeNull();
    expect(test).not.toHaveBeenCalled();
  });

  it('costs a few milliseconds a message at the rule cap, with near-miss phrases', async () => {
    // 25 rules (the cap) of 100 patterns, each 200 characters and one letter
    // off the message: running every regex took 60-90 ms on 4,000 characters.
    const near = (r: number) =>
      Array.from({ length: 100 }, (_, p) => 'a '.repeat(100).slice(0, 199) + String.fromCharCode(98 + ((r * 100 + p) % 20)));
    state.rules = Array.from({ length: 25 }, (_, r) => blocklistRule(near(r)));
    const content = 'a '.repeat(2_000);
    await check(content); // warm
    const started = performance.now();
    for (let i = 0; i < 5; i++) await check(content);
    expect((performance.now() - started) / 5).toBeLessThan(40);
  });

  it('still returns the rule a message breaks', async () => {
    const hit = blocklistRule(['zkbadword', 'other']);
    state.rules = [blocklistRule(['nothing here']), hit];
    expect((await check('so ZKBADWORD, then'))?.id).toBe(hit.id);
    expect(await check('so zkbadwordy, then')).toBeNull();
  });

  it('looks for a pattern once a check, however many rules list it', async () => {
    // The message has "zkdupe" in it, but not as a word, so each look at it
    // runs its regex.
    state.rules = [
      blocklistRule(['zkdupe', 'zkdupe']),
      blocklistRule([' zkdupe ']),
      blocklistRule(['zkdupe']),
    ];
    const test = vi.spyOn(RegExp.prototype, 'test');
    expect(await check('zkdupex and zkdupey')).toBeNull();
    expect(test).toHaveBeenCalledTimes(1);
  });
});

describe('word_blocklist time limit', () => {
  // 2,400 patterns (24 rules of 100), each "ab ab ... a" in a case mix of its
  // own: no two the same, so each is looked for, and the message has each
  // one, case-folded, so each runs its regex, at every word of the message,
  // failing only at its last letter. Run to the end, that took over a second
  // on a webhook's 55k characters.
  const variant = (i: number) => {
    let k = 0;
    return ('ab '.repeat(66) + 'a').replace(/a/g, () => ((i >> k++ % 12) & 1 ? 'A' : 'a'));
  };
  const heavyRules = (action = 'block') =>
    Array.from({ length: 24 }, (_, r) =>
      blocklistRule(
        Array.from({ length: 100 }, (_, p) => variant(r * 100 + p)),
        'word_blocklist',
        null,
        action,
      ),
    );
  const content = 'ab '.repeat(18_333);

  it('stops at its time limit and refuses the message (429), not letting it through unchecked', async () => {
    state.rules = heavyRules();
    await expect(check(content)).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
    // Stopped by the check's own limit, not by the author's allowance: that
    // refuses it as well, but only after half a second of scanning.
    expect(checkTimeBudget.exhausted('3', Date.now())).toBeNull();
  });

  it('never refuses a message for want of time when only log_only rules are left', async () => {
    // Out of time in the middle of the scan ...
    state.rules = heavyRules('log_only');
    expect(await check(content)).toBeNull();
    // ... or with nothing left of the author's allowance to begin with.
    checkTimeBudget.charge('3', 60_000, Date.now());
    expect(await check('hello')).toBeNull();
    // A rule that blocks is tested first, so it still gets the message refused.
    state.rules = [blocklistRule(['a'], 'word_blocklist', null, 'log_only'), blocklistRule(['b'])];
    await expect(check('hello')).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
  });

  it("charges the author's allowance with each scan as it ends, before the check awaits anything", async () => {
    // A word list the message doesn't break, then a repeat_message rule,
    // whose read of the author's history is held open until released.
    let release: (() => void) | undefined;
    state.recent = () => new Promise<string[]>((resolve) => (release = () => resolve([])));
    state.rules = [
      blocklistRule(['zknothing']),
      blocklistRule([], 'repeat_message', { threshold: 3, windowSeconds: 60 }),
    ];
    const message = 'nothing to see here '.repeat(100);
    // The author's allowance is all but used up: any scan's time uses it up.
    checkTimeBudget.charge('3', 500 - 1e-6, Date.now());
    const first = check(message);
    await vi.waitFor(() => expect(release).toBeDefined());
    // The first check has scanned and is waiting on the history: a second
    // check at the same time is refused. Charged only once the first check
    // was over, as before, it scanned as well.
    await expect(check(message)).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
    release!();
    expect(await first).toBeNull();
  });

  // Each compiled phrase takes some of V8's memory for code, which ends the
  // process when it runs out.
  it('compiles only so many phrases, and forgetting some changes no answer', () => {
    const word = (i: number) => `zk${i.toString(36)}zk`;
    const patterns = Array.from({ length: 5_000 }, (_, i) => word(i));
    // Contains every one of them, but never as a word of its own.
    const near = patterns.map((p) => `x${p}x`).join(' ');
    expect(messageMatchesPatterns(near, patterns)).toBe(false);
    expect(compiledPatternCount()).toBeLessThanOrEqual(2_000);
    for (const i of [0, 1, 2_500, 4_999]) {
      expect(messageMatchesPatterns(`see ${word(i)} here`, patterns)).toBe(true);
    }
    expect(messageMatchesPatterns(near, patterns)).toBe(false);
  });
});
