import { describe, expect, it } from 'vitest';
import { randomCode, randomId } from '../src/lib/ids';

describe('random ids', () => {
  it('are as long as asked for, safe in a URL, and all different', () => {
    for (const length of [1, 2, 3, 4, 16, 21, 64]) expect(randomId(length)).toMatch(new RegExp(`^[A-Za-z0-9_-]{${length}}$`));
    expect(randomId()).toHaveLength(21);
    expect(new Set(Array.from({ length: 10_000 }, () => randomId())).size).toBe(10_000);
  });

  it('use every letter about equally often, up to the last place', () => {
    const count = new Map<string, number>();
    for (let i = 0; i < 6400; i++) for (const c of [randomId(21)[20]!, randomId(16)[15]!]) count.set(c, (count.get(c) ?? 0) + 1);
    expect(count.size).toBe(64);
    // 200 expected; the odds against leaving this range are astronomical.
    for (const n of count.values()) expect(n).toBeGreaterThan(90);
    for (const n of count.values()) expect(n).toBeLessThan(330);
  });
});

describe('codes', () => {
  it('come from the given alphabet, evenly', () => {
    const count = new Map<string, number>();
    for (let i = 0; i < 3000; i++) for (const c of randomCode('abc', 3)) count.set(c, (count.get(c) ?? 0) + 1);
    expect([...count.keys()].sort()).toEqual(['a', 'b', 'c']);
    for (const n of count.values()) expect(Math.abs(n - 3000)).toBeLessThan(400);
    expect(randomCode('abc', 8)).toHaveLength(8);
  });
});
