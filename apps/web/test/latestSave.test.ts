import { describe, expect, it } from 'vitest';
import { LatestSave } from '../src/lib/latestSave';

const settle = () => new Promise((r) => setTimeout(r, 0));

function rig() {
  const asked: Array<{ value: string; done: (v: string) => void; fail: (e: Error) => void }> = [];
  const saved: string[] = [];
  const failed: string[] = [];
  const account = { value: '' };
  const s = new LatestSave<string>(
    (value) => new Promise((done, fail) => asked.push({ value, done, fail })),
    () => account.value,
    (v) => saved.push((account.value = v)),
    (e) => failed.push((e as Error).message),
  );
  return { s, asked, saved, failed, account };
}

describe('LatestSave', () => {
  it('sends one at a time, and only the newest of those that waited', async () => {
    const { s, asked, saved } = rig();
    s.push('a');
    s.push('b');
    s.push('c');
    expect(asked.map((x) => x.value)).toEqual(['a']);
    expect(s.busy).toBe(true);
    asked[0]!.done('A');
    await settle();
    expect(asked.map((x) => x.value)).toEqual(['a', 'c']);
    // The answer to "a" is older than what is on screen: nobody is told.
    expect(saved).toEqual([]);
    asked[1]!.done('C');
    await settle();
    expect(saved).toEqual(['C']);
    expect(s.busy).toBe(false);
    s.push('d');
    expect(asked.at(-1)!.value).toBe('d');
  });

  it('says so when the newest could not be saved, and not when an older one could not', async () => {
    const { s, asked, saved, failed } = rig();
    s.push('a');
    s.push('b');
    asked[0]!.fail(new Error('a failed'));
    await settle();
    asked[1]!.done('B');
    await settle();
    expect(saved).toEqual(['B']);
    expect(failed).toEqual([]);
    s.push('c');
    asked[2]!.fail(new Error('c failed'));
    await settle();
    expect(failed).toEqual(['c failed']);
    expect(s.busy).toBe(false);
  });

  it('tells what the account has when only the older one could be saved', async () => {
    const { s, asked, saved, failed } = rig();
    s.push('a');
    s.push('b');
    asked[0]!.done('A');
    await settle();
    asked[1]!.fail(new Error('b failed'));
    await settle();
    expect(saved).toEqual(['A']);
    expect(failed).toEqual(['b failed']);
  });

  it('keeps what another device changed meanwhile, and knows its own changes coming back', async () => {
    const { s, asked, saved, account } = rig();
    s.push('a');
    account.value = 'from the phone';
    asked[0]!.done('A');
    await settle();
    expect(saved).toEqual(['from the phone']);
    s.push('b');
    s.push('c');
    asked[1]!.done('B');
    account.value = 'B';
    await settle();
    asked[2]!.done('C');
    await settle();
    expect(saved).toEqual(['from the phone', 'C']);
  });
});
