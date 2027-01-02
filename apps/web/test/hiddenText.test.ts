/* Which words of a message are hidden, and what is left where only a line of it is shown. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { hiddenPlaces, withoutHidden } from '@zekktris/client';
import { clearForMs, wipedShare } from '../src/lib/hiddenText';
import { transformSlashCommand } from '../src/lib/slashCommands';

/** What a message says, and what of it is shown where the hidden words are left out. */
const CASES: [text: string, shown: string][] = JSON.parse(readFileSync(new URL('../../../packages/shared/test/hidden-text.json', import.meta.url), 'utf8'));

describe('hidden words', () => {
  it.each(CASES)('%j', (text, shown) => {
    expect(withoutHidden(text)).toBe(shown);
  });

  it('are found with their bars', () => {
    expect(hiddenPlaces('a ||b|| c ||d||')).toEqual([
      { from: 2, to: 7 },
      { from: 10, to: 15 },
    ]);
  });

  it('are found at once in a text made to take long', () => {
    for (const text of ['|| '.repeat(40_000), '||a '.repeat(40_001), '`'.repeat(100_001), '``` '.repeat(30_001), '||`a'.repeat(30_000)]) {
      const began = performance.now();
      hiddenPlaces(text);
      expect(performance.now() - began).toBeLessThan(200);
    }
  });

  it('are all of what /spoiler is given, bars or not', () => {
    for (const words of ['the cook', 'a||b', 'a|||b||||c', '|a|', 'a|', '`a`||b', 'a ||b|| c']) {
      expect(withoutHidden(transformSlashCommand(`/spoiler ${words}`).content), words).toBe('[hidden]');
    }
  });

  it('stay clear long enough to read them, and not for ever', () => {
    expect(clearForMs(10)).toBe(6_000);
    expect(clearForMs(4_000)).toBe(60_000);
  });

  it('are clear as far as somebody has wiped', () => {
    const boxes = [{ x: 0, y: 0, width: 120, height: 18 }];
    expect(wipedShare(boxes, [], 20)).toBe(0);
    const half = wipedShare(boxes, [{ x: 20, y: 9 }, { x: 40, y: 9 }], 20);
    expect(half).toBeGreaterThan(0.4);
    expect(half).toBeLessThan(0.6);
    expect(wipedShare(boxes, [{ x: 60, y: 9 }], 200)).toBe(1);
  });
});
