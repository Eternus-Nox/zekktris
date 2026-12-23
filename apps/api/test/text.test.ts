import { describe, expect, it } from 'vitest';
import { cutText, decodedAgain, likeLiteral, wholeWords } from '../src/lib/text';

describe('text', () => {
  it('is cut without leaving half an emoji', () => {
    expect(cutText('abc', 5)).toBe('abc');
    expect(cutText('abcdef', 3)).toBe('abc');
    expect(cutText('ab😀', 3)).toBe('ab');
    expect(cutText('ab😀', 4)).toBe('ab😀');
  });

  it('finds whole words, in every language and in any case', () => {
    const found = (word: string, text: string) => wholeWords(['nothing', word]).exec(text)?.[1] ?? null;
    expect(found('café', 'un Café noir')).toBe('Café');
    expect(found('слово', 'это Слово тут')).toBe('Слово');
    expect(found('c++', 'I like C++ a lot')).toBe('C++');
    expect(found('two words', 'say two words, please')).toBe('two words');
    expect(found('cat', 'cat')).toBe('cat');
    for (const text of ['caféx', 'xcafé', 'écafé', 'cafe\u0301e']) expect(found('café', text), text).toBeNull();
    for (const text of ['category', 'bobcat', 'écat', 'cat_1', 'cat5']) expect(found('cat', text), text).toBeNull();
    expect(found('a.b', 'axb')).toBeNull();
  });

  it('is searched for as it is', () => {
    expect(likeLiteral('50%_\\')).toBe('50\\%\\_\\\\');
  });

  it('a percent sign that is only one', () => {
    expect(decodedAgain('%')).toBe('%');
    expect(decodedAgain('👍')).toBe('👍');
    expect(decodedAgain('%F0%9F%91%8D')).toBe('👍');
  });
});
