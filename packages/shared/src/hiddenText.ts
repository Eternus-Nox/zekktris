/**
 * Hidden words in a message: ||like these||, or a whole text with /spoiler. The
 * apps lay a fog over them that somebody wipes away, and where only a line of a
 * message is shown (a reply, a list, a notification) they are left out.
 *
 * What is hidden is decided in the same way here, in the Rust server
 * (zk-app/src/hidden.rs) and in the phone apps (HiddenText): the cases in
 * ../test/hidden-text.json are in the tests of all of them.
 */

/** From the first bar to behind the last one. */
export interface HiddenPlace {
  from: number;
  to: number;
}

/** Between the bars stands something besides spaces, line ends and bars. */
const SOMETHING = /[^ \t\n\r|]/g;

/** Bars in code are bars: where the code that begins at `at` ends, or `at` if none does. */
function pastCode(text: string, at: number): number {
  if (text[at] !== '`') return at;
  if (text.startsWith('```', at)) {
    const end = text.indexOf('```', at + 3);
    if (end !== -1) return end + 3;
  }
  if (at + 1 >= text.length || text[at + 1] === '`') return at;
  return text.indexOf('`', at + 2) + 1 || at;
}

export function hiddenPlaces(text: string): HiddenPlace[] {
  const places: HiddenPlace[] = [];
  let at = text.includes('||') ? 0 : text.length;
  while (at < text.length) {
    const behind = pastCode(text, at);
    if (behind > at) {
      at = behind;
    } else if (!text.startsWith('||', at)) {
      at += 1;
    } else {
      SOMETHING.lastIndex = at + 2;
      const first = SOMETHING.exec(text);
      const end = first ? text.indexOf('||', first.index + 1) : -1;
      // Nothing further on can end either.
      if (end === -1) break;
      places.push({ from: at, to: end + 2 });
      at = end + 2;
    }
  }
  return places;
}

/** The text for a reply, a list or a notification: the hidden words aren't in it. */
export function withoutHidden(text: string): string {
  let out = '';
  let at = 0;
  for (const { from, to } of hiddenPlaces(text)) {
    out += `${text.slice(at, from)}[hidden]`;
    at = to;
  }
  return out + text.slice(at);
}
