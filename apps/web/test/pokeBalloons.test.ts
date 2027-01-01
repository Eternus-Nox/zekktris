import { describe, it, expect } from 'vitest';
import { flightMs, pokeBalloons } from '../src/lib/pokeBalloons';

describe('the balloons of a poke', () => {
  it('are more for more pokes, and never more than thirty', () => {
    expect([0, 1, 2, 3, 5, 6].map((c) => pokeBalloons('1', c).length)).toEqual([14, 14, 18, 22, 30, 30]);
  });

  it('are the same for the same poke, and others for another', () => {
    expect(pokeBalloons('812', 2)).toEqual(pokeBalloons('812', 2));
    expect(pokeBalloons('812', 2)).not.toEqual(pokeBalloons('813', 2));
  });

  it('keep to the numbers all apps share', () => {
    for (let seed = 0; seed < 200; seed++) {
      for (const b of pokeBalloons(String(seed), 1 + (seed % 6))) {
        const within = (v: number, low: number, high: number) => expect(v >= low && v <= high, `${v}`).toBe(true);
        within(b.x, 0, 1);
        within(b.size, 26, 54);
        within(b.start, 0, 1400);
        within(b.rise, 2600, 4200);
        within(b.sway, 10, 28);
        within(b.period, 1600, 2600);
        within(b.tilt, 0, 12);
      }
    }
  });

  it('spread over the whole width, one to a strip, in mixed order', () => {
    const flock = pokeBalloons('5', 1);
    const strips = flock.map((b) => Math.floor(b.x * flock.length));
    expect([...strips].sort((a, b) => a - b)).toEqual(flock.map((_, i) => i));
    expect(strips).not.toEqual(flock.map((_, i) => i));
  });

  it('come small ones first, which are drawn behind the large ones', () => {
    const sizes = pokeBalloons('5', 3).map((b) => b.size);
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
  });

  it('are over when the last one is gone', () => {
    const flock = pokeBalloons('5', 1);
    expect(flightMs(flock)).toBe(Math.max(...flock.map((b) => b.start + b.rise)));
    expect(flightMs(flock)).toBeLessThanOrEqual(5600);
  });
});
