/**
 * Link-preview metadata from a page's HTML
 * ----------------------------------------
 * A small forward-only scanner, not regexes over the body. The regexes this
 * replaced put two unbounded `[^>]*` runs around a repeatable attribute, so a
 * crafted page (`<meta content="x" ` repeated, no `>`) backtracked in cubic
 * time on the event loop: 20 KB took 3 s, a few hundred KB took hours.
 *
 * This walks the markup once, left to right, roughly the way an HTML
 * tokenizer does: tags, quoted attribute values (which may hold `>`),
 * comments, and script/style/title text that is jumped over whole. Every step
 * moves forward, so the cost is linear in the parsed size, and that size and
 * the tag count are capped as well.
 *
 * It reads only what a link preview uses: `<meta property|name … content>`,
 * the first icon `<link rel … href>`, and the first `<title>`. Values come
 * back with their HTML entities still encoded; callers decode what they keep.
 */

/** Parse at most this much of a page. The metadata normally sits in <head>,
    but some sites put it in the body (Next.js streams it there for crawlers it
    doesn't recognise), so this reaches well past a typical head. */
export const MAX_PARSE_CHARS = 1024 * 1024;
/** Stop after this many tags of any kind. */
const MAX_TAGS = 50_000;
/** Stop after this many <meta>/<link> tags. Real pages carry a few hundred
    at most; each one costs a little more than a plain tag. */
const MAX_META_LINK_TAGS = 2_000;
/** Longest attribute value kept. Previews cut text and URLs far shorter. */
const MAX_VALUE_CHARS = 8 * 1024;

export interface HtmlMeta {
  /** `<meta property="k" content="v">` for the requested keys (lower-cased):
      the first non-blank content wins. */
  property: Map<string, string>;
  /** `<meta name="k" content="v">`, the same way. */
  name: Map<string, string>;
  /** Text of the first <title>, or null when there is none. */
  title: string | null;
  /** href of the first `<link rel="icon" | "shortcut icon" | "apple-touch-icon">`. */
  iconHref: string | null;
}

const GT = 0x3e; // >
const SLASH = 0x2f;
const EQ = 0x3d;
const DQ = 0x22;
const SQ = 0x27;
const BANG = 0x21;
const QMARK = 0x3f;

/** HTML whitespace: tab, LF, FF, CR, space. */
function isSpace(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
}

function isAsciiAlpha(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

/** Elements whose content is text up to their end tag, not markup. A <meta>
    written inside a script string or a <title> is not a tag. */
const TEXT_ELEMENTS = new Set([
  'script',
  'style',
  'title',
  'textarea',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
]);

/** The attributes the preview reads, from the two tags it reads them on. */
interface WantedAttrs {
  property?: string;
  name?: string;
  content?: string;
  rel?: string;
  href?: string;
}

/** How the last tag read by readAttributes ended. */
interface TagEnd {
  /** It ended with `/>` (the slash outside any attribute value). */
  selfClosing: boolean;
}

/** `s[at, at + word.length)` equals `word` (lower-case ASCII), ignoring case. */
function equalsIgnoreCase(s: string, at: number, word: string): boolean {
  for (let k = 0; k < word.length; k++) {
    // | 0x20 lower-cases an ASCII capital and can't turn anything else into one.
    if ((s.charCodeAt(at + k) | 0x20) !== word.charCodeAt(k)) return false;
  }
  return true;
}

/** Which wanted attribute `s[start, end)` names, compared in place so a tag
    with a million junk attributes allocates nothing for them. */
function wantedAttr(s: string, start: number, end: number): keyof WantedAttrs | null {
  switch (end - start) {
    case 3:
      return equalsIgnoreCase(s, start, 'rel') ? 'rel' : null;
    case 4:
      if (equalsIgnoreCase(s, start, 'name')) return 'name';
      return equalsIgnoreCase(s, start, 'href') ? 'href' : null;
    case 7:
      return equalsIgnoreCase(s, start, 'content') ? 'content' : null;
    case 8:
      return equalsIgnoreCase(s, start, 'property') ? 'property' : null;
    default:
      return null;
  }
}

/**
 * Read a tag's attributes from `i` (just past its name) through its closing
 * `>`, following the tokenizer's rules: a quoted value runs to its matching
 * quote and may contain `>`; an unquoted one stops at whitespace or `>`. With
 * `into`, keeps the first value of each wanted attribute (duplicates are
 * ignored, as browsers do); no other value is copied. Sets `end.selfClosing`.
 * Returns the index just past `>`, or -1 when the text ends inside the tag.
 */
function readAttributes(s: string, i: number, into: WantedAttrs | null, end: TagEnd): number {
  const n = s.length;
  // A '/' between attributes, as opposed to one inside a value; it marks the
  // tag self-closed only when the '>' comes straight after it.
  let slash = false;
  while (i < n) {
    let c = s.charCodeAt(i);
    if (isSpace(c) || c === SLASH) {
      slash = c === SLASH;
      i++;
      continue;
    }
    if (c === GT) {
      end.selfClosing = slash;
      return i + 1;
    }
    slash = false;
    // The name runs to whitespace, '/', '>' or '='. A leading '=' is part of
    // it, so this always consumes at least one character.
    const nameStart = i;
    i++;
    while (i < n) {
      c = s.charCodeAt(i);
      if (isSpace(c) || c === SLASH || c === GT || c === EQ) break;
      i++;
    }
    const key = into ? wantedAttr(s, nameStart, i) : null;
    const keep = key !== null && into![key] === undefined;
    while (i < n && isSpace(s.charCodeAt(i))) i++;
    if (i >= n) return -1;
    let value = '';
    if (s.charCodeAt(i) === EQ) {
      i++;
      while (i < n && isSpace(s.charCodeAt(i))) i++;
      if (i >= n) return -1;
      c = s.charCodeAt(i);
      if (c === DQ || c === SQ) {
        const close = s.indexOf(c === DQ ? '"' : "'", i + 1);
        if (close === -1) return -1;
        if (keep) value = s.slice(i + 1, Math.min(close, i + 1 + MAX_VALUE_CHARS));
        i = close + 1;
      } else if (c !== GT) {
        const start = i;
        while (i < n) {
          c = s.charCodeAt(i);
          if (isSpace(c) || c === GT) break;
          i++;
        }
        if (keep) value = s.slice(start, Math.min(i, start + MAX_VALUE_CHARS));
      }
      // `name=>`: no value; the '>' closes the tag on the next pass.
    }
    // Anything else after the name starts the next attribute (or is '/'
    // or '>'), and the next pass reads it.
    if (keep) into![key!] = value;
  }
  return -1;
}

/** Index of the end tag `</name` (followed by whitespace, '/' or '>') at or
    after `from`, or -1. Case-insensitive. */
function findEndTag(s: string, name: string, from: number): number {
  const n = s.length;
  let at = from;
  while (true) {
    const lt = s.indexOf('</', at);
    if (lt === -1) return -1;
    const after = lt + 2 + name.length;
    if (after > n) return -1;
    if (equalsIgnoreCase(s, lt + 2, name)) {
      if (after === n) return -1;
      const c = s.charCodeAt(after);
      if (isSpace(c) || c === SLASH || c === GT) return lt;
    }
    at = lt + 2;
  }
}

/** Where a `<!…` construct starting at `lt` ends: a comment at its `-->`, a
    doctype or CDATA-ish bogus comment at its first `>`. -1 when it runs past
    the end of the text (browsers treat the rest as part of it too). */
function skipMarkupDeclaration(s: string, lt: number): number {
  if (s.startsWith('<!--', lt)) {
    // `<!-->` and `<!--->` are complete (empty) comments.
    if (s.charCodeAt(lt + 4) === GT) return lt + 5;
    if (s.startsWith('->', lt + 4)) return lt + 6;
    const close = s.indexOf('-->', lt + 4);
    return close === -1 ? -1 : close + 3;
  }
  const gt = s.indexOf('>', lt + 2);
  return gt === -1 ? -1 : gt + 1;
}

function takeMeta(attrs: WantedAttrs, keys: ReadonlySet<string>, out: HtmlMeta): void {
  const content = attrs.content?.trim();
  if (!content) return;
  const property = attrs.property?.trim().toLowerCase();
  if (property && keys.has(property) && !out.property.has(property)) {
    out.property.set(property, content);
  }
  const name = attrs.name?.trim().toLowerCase();
  if (name && keys.has(name) && !out.name.has(name)) {
    out.name.set(name, content);
  }
}

const ICON_RELS = new Set(['icon', 'shortcut icon', 'apple-touch-icon']);

function takeIcon(attrs: WantedAttrs, out: HtmlMeta): void {
  if (out.iconHref !== null || attrs.rel === undefined) return;
  const href = attrs.href?.trim();
  if (!href) return;
  const rel = attrs.rel.trim().toLowerCase().split(/[\t\n\f\r ]+/).join(' ');
  if (ICON_RELS.has(rel)) out.iconHref = href;
}

/**
 * Scan `html` for the requested `<meta>` keys (lower-case property/name
 * values), the first icon link and the first title. Linear in
 * min(html.length, MAX_PARSE_CHARS); never throws.
 */
export function parseHtmlMeta(html: string, metaKeys: ReadonlySet<string>): HtmlMeta {
  const s = html.length > MAX_PARSE_CHARS ? html.slice(0, MAX_PARSE_CHARS) : html;
  const n = s.length;
  const out: HtmlMeta = { property: new Map(), name: new Map(), title: null, iconHref: null };
  const tagEnd: TagEnd = { selfClosing: false };
  let titleSeen = false;
  let tags = 0;
  let metaLinkTags = 0;
  let i = 0;
  while (i < n) {
    const lt = s.indexOf('<', i);
    if (lt === -1 || lt + 1 >= n) break;
    const c = s.charCodeAt(lt + 1);
    if (c === BANG) {
      const end = skipMarkupDeclaration(s, lt);
      if (end === -1) break;
      i = end;
      continue;
    }
    if (c === QMARK) {
      // <?xml …?> and the like: a bogus comment up to the first '>'.
      const gt = s.indexOf('>', lt + 2);
      if (gt === -1) break;
      i = gt + 1;
      continue;
    }
    const isEndTag = c === SLASH;
    const nameStart = isEndTag ? lt + 2 : lt + 1;
    if (nameStart >= n || !isAsciiAlpha(s.charCodeAt(nameStart))) {
      if (isEndTag) {
        // `</` not followed by a letter: a bogus comment up to '>'.
        const gt = s.indexOf('>', nameStart);
        if (gt === -1) break;
        i = gt + 1;
      } else {
        i = lt + 1; // a bare '<' in text
      }
      continue;
    }
    let j = nameStart + 1;
    while (j < n) {
      const d = s.charCodeAt(j);
      if (isSpace(d) || d === SLASH || d === GT) break;
      j++;
    }
    if (++tags > MAX_TAGS) break;
    // Only short names can be ones we act on; skip the lower-casing otherwise.
    const tag = j - nameStart <= 10 ? s.slice(nameStart, j).toLowerCase() : '';
    const wantAttrs = !isEndTag && (tag === 'meta' || tag === 'link');
    const attrs: WantedAttrs | null = wantAttrs ? {} : null;
    const end = readAttributes(s, j, attrs, tagEnd);
    if (end === -1) break; // the text ends inside this tag
    i = end;
    if (isEndTag) continue;
    if (attrs) {
      if (++metaLinkTags > MAX_META_LINK_TAGS) break;
      if (tag === 'meta') takeMeta(attrs, metaKeys, out);
      else takeIcon(attrs, out);
      continue;
    }
    if (tag === 'plaintext') break; // everything after it is text
    // A self-closed one has no text to jump over: `<style/>` and `<title/>`
    // turn up in inline SVG, where `/>` does close them, and waiting for an
    // end tag that never comes would drop the rest of the page.
    if (TEXT_ELEMENTS.has(tag) && !tagEnd.selfClosing) {
      const close = findEndTag(s, tag, i);
      if (close === -1) break;
      if (tag === 'title' && !titleSeen) {
        titleSeen = true;
        out.title = s.slice(i, Math.min(close, i + MAX_VALUE_CHARS));
      }
      i = close; // the end tag is read on the next pass
    }
  }
  return out;
}
