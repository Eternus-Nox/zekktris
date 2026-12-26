import { describe, expect, it } from 'vitest';
import { canShrinkPictures, toWebp } from '../src/lib/media';
import { png } from './helpers/pictures';

describe.runIf(canShrinkPictures())('pictures that are being made smaller', () => {
  it('of someone who sent many wait for each other, and nobody else waits for them', async () => {
    const large = png(1500, 1500);
    const done: string[] = [];
    const make = async (who: bigint, name: string, file = large) => {
      const made = await toWebp(file, { side: 480, quality: 70 }, who);
      done.push(made ? name : `${name}: none`);
    };
    // One that can't be read holds nothing up.
    const mine = [make(1n, 'a'), make(1n, 'b', Buffer.from('nothing')), make(1n, 'c'), make(1n, 'd'), make(1n, 'e'), make(1n, 'f')];
    await Promise.all([...mine, make(2n, 'theirs')]);
    expect(done.filter((name) => name !== 'theirs')).toEqual(['a', 'b: none', 'c', 'd', 'e', 'f']);
    expect(done.indexOf('theirs')).toBeLessThan(3);
  });
});
