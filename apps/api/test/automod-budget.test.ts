/**
 * The time automod's scans may take (services/automodBudget.ts), with injected
 * timings. That checkMessage charges it and refuses past it is in
 * automod-blocklist and automod-limits.integration.
 */
import { describe, it, expect } from 'vitest';
import { CheckTimeBudget, LongCheckAllowance } from '../src/services/automodBudget';

describe('LongCheckAllowance', () => {
  it('runs out once a key has spent its allowance, and comes back when the window ends', () => {
    const allowance = new LongCheckAllowance(1_000, 60_000);
    const t0 = 1_000_000;
    expect(allowance.exhausted('g1', t0)).toBe(false);
    for (let i = 0; i < 9; i++) allowance.charge('g1', 100, t0 + i);
    expect(allowance.exhausted('g1', t0 + 10)).toBe(false);
    allowance.charge('g1', 100, t0 + 10);
    expect(allowance.exhausted('g1', t0 + 11)).toBe(true);
    expect(allowance.exhausted('g2', t0 + 11)).toBe(false);
    // The window runs from the first charge.
    expect(allowance.exhausted('g1', t0 + 59_999)).toBe(true);
    expect(allowance.exhausted('g1', t0 + 60_000)).toBe(false);
    allowance.charge('g1', 100, t0 + 60_001);
    expect(allowance.exhausted('g1', t0 + 60_002)).toBe(false);
  });

  it('stays bounded in memory, dropping keys whose window is over first', () => {
    const full = new LongCheckAllowance(1_000, 60_000, 3);
    for (const key of ['a', 'b', 'c']) full.charge(key, 1_000, 0);
    expect(full.exhausted('c', 1)).toBe(true);
    full.charge('d', 1_000, 2); // everyone is still in their window: start over
    expect(full.exhausted('a', 3)).toBe(false);
    expect(full.exhausted('d', 3)).toBe(true);

    const old = new LongCheckAllowance(1_000, 60_000, 4);
    for (const key of ['old1', 'old2', 'old3']) old.charge(key, 1_000, 0);
    old.charge('live', 1_000, 30_000);
    old.charge('new', 10, 60_000);
    expect(old.exhausted('live', 60_001)).toBe(true);
  });

  it('adds up small charges: every check counts, not only long ones', () => {
    const allowance = new LongCheckAllowance(100, 60_000);
    for (let i = 0; i < 199; i++) allowance.charge('g', 0.5, i);
    expect(allowance.chargedMs('g', 200)).toBeCloseTo(99.5);
    expect(allowance.exhausted('g', 200)).toBe(false);
    allowance.charge('g', 0.5, 200);
    expect(allowance.exhausted('g', 201)).toBe(true);
    expect(allowance.windowLeftMs('g', 201)).toBe(60_000 - 201);
    expect(allowance.windowLeftMs('g', 60_000)).toBe(0);
  });
});

describe('CheckTimeBudget', () => {
  const t0 = 5_000_000;
  // Small allowances, so each is easy to reach.
  const budget = () =>
    new CheckTimeBudget({
      perUser: new LongCheckAllowance(50, 60_000),
      pools: new LongCheckAllowance(80, 60_000),
      instance: new LongCheckAllowance(300, 5_000),
      userShareWhenBusyMs: 10,
    });

  it('a person: refused past their allowance until their window ends, and only them', () => {
    const b = budget();
    b.charge('u1', 49, t0);
    expect(b.exhausted('u1', t0 + 1)).toBeNull();
    b.charge('u1', 1, t0 + 2);
    expect(b.exhausted('u1', t0 + 30)).toEqual({ scope: 'user', retryAfterMs: 60_000 - 30 });
    expect(b.exhausted('u2', t0 + 30)).toBeNull();
    expect(b.exhausted('u1', t0 + 60_000)).toBeNull();
  });

  it('the process: past its allowance, stops the people who have used a share of theirs; the rest still run', () => {
    const b = budget();
    // 30 people at 9 ms each and one at 30 ms: 300 ms, the whole allowance.
    for (let i = 0; i < 30; i++) b.charge(`light${i}`, 9, t0);
    b.charge('heavy', 30, t0);
    expect(b.exhausted('heavy', t0 + 1)).toEqual({ scope: 'instance', retryAfterMs: 5_000 - 1 });
    expect(b.exhausted('light0', t0 + 1)).toBeNull();
    expect(b.exhausted('new-person', t0 + 1)).toBeNull();
    expect(b.exhausted('heavy', t0 + 5_000)).toBeNull();
  });

  for (const [kind, make, own, pool] of [
    ['webhook', (id: string, by = 'c1') => ({ webhookId: id, creatorId: by }), 'webhook', 'creator-webhooks'],
    ['bot', (id: string, by = 'c1') => ({ botId: id, ownerId: by }), 'bot', 'owner-bots'],
  ] as const) {
    it(`a ${kind}: charged to it and to all of its owner's together, never to the owner`, () => {
      const b = budget();
      b.charge(make('x1'), 50, t0);
      expect(b.exhausted(make('x1'), t0 + 1)).toEqual({ scope: own, retryAfterMs: 60_000 - 1 });
      expect(b.exhausted('c1', t0 + 1)).toBeNull();
      // The owner's others run, until all of them together use up the pool.
      expect(b.exhausted(make('x2'), t0 + 1)).toBeNull();
      b.charge(make('x2'), 30, t0 + 2);
      expect(b.exhausted(make('x3'), t0 + 3)).toEqual({ scope: pool, retryAfterMs: 60_000 - 3 });
      // Someone else's, and an id that is also a user's, are apart.
      expect(b.exhausted(make('x3', 'c2'), t0 + 3)).toBeNull();
      expect(b.exhausted('x1', t0 + 3)).toBeNull();
    });
  }
});
