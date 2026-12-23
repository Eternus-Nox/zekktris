/** Small things done to text in more than one place. */

/** At most this long, and never half a character at the end: Postgres takes no
 *  text with half an emoji in it. */
export function cutText(text: string, most: number): string {
  const cut = text.slice(0, most);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** `text` as a LIKE pattern that matches only itself. */
export const likeLiteral = (text: string): string => text.replace(/[\\%_]/g, (ch) => `\\${ch}`);

const LETTER = '[\\p{L}\\p{M}\\p{N}_]';

/** Finds any of these words, whole and in any case. (JavaScript's \b knows only
 *  ASCII: with it "café" is never found in a sentence, nor any Russian word.) */
export function wholeWords(words: string[]): RegExp {
  const each = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(?<!${LETTER})(${each.join('|')})(?!${LETTER})`, 'iu');
}

/** Hono has decoded an address already. Decoded once more for an app that
 *  encoded twice; a "%" that is meant as one stays. */
export function decodedAgain(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
