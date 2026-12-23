import { describe, expect, it } from 'vitest';
import { adultCutoffDob, ageOnDate } from '../src/lib/age';

const DAY = 24 * 60 * 60_000;

describe('the last birthday of an adult', () => {
  it('is a date that there was, on every day of eight years, and the next one is not enough', () => {
    for (let at = Date.UTC(2026, 0, 1); at < Date.UTC(2034, 0, 1); at += DAY) {
      const today = new Date(at);
      const last = adultCutoffDob(today);
      expect(new Date(last).toISOString().slice(0, 10), today.toISOString()).toBe(last);
      const next = new Date(Date.parse(last) + DAY).toISOString().slice(0, 10);
      expect([ageOnDate(last, today), ageOnDate(next, today)], today.toISOString()).toEqual([18, 17]);
    }
  });
});
