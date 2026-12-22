/**
 * Link-filter hosts, found once per message
 * -----------------------------------------
 * A link_filter rule blocks links to the domains it lists (and to their
 * subdomains), and its `zk:invite` token blocks invite links. All of a
 * guild's link_filter rules are tested against one scan of the message: each
 * rule used to rescan it with a backtracking regex, which is quadratic on a
 * long run of letters with no dot in it (~9 ms a rule on 4,000 characters),
 * so stacking rules stalled every send and edit in the guild.
 *
 * The scan is a single linear pass, and it finds the hosts that regex found:
 *  - A host lies in a run of ASCII letters, digits, '.' and '-'. Any other
 *    character (space, bracket, quote, '@', ':', '/', '_', anything
 *    non-ASCII) ends the run, so a scheme or the punctuation around a link
 *    never sticks to its host.
 *  - It starts at the run's first letter or digit, and ends with the letters
 *    after the run's last dot that two or more letters follow (the TLD).
 *    Case doesn't matter.
 *  - A '/' right after a host starts that link's path, which runs to the
 *    next whitespace. Hosts in a path (a redirect's target, say) are not
 *    links of their own, and `/invite/` in a path makes an invite link.
 * One deliberate change: the regex wanted two characters before the TLD's
 * dot, so it never saw x.com or t.co. Those are hosts now.
 */

/** The pattern that blocks invite links rather than naming a domain. */
export const INVITE_TOKEN = 'zk:invite';

/** The longest a DNS name can be. Of a longer "host", only the parent
    domains this short are kept: domain patterns are at most 200 characters,
    so it still matches the same patterns, and the work per host is bounded. */
const MAX_HOST_LENGTH = 253;

export interface MessageLinks {
  /** Each host in the message and each parent domain of one, lower case:
      a.b.example.com gives a.b.example.com, b.example.com, example.com and
      com. A domain pattern matches when it is one of these. */
  readonly domains: ReadonlySet<string>;
  /** Some link's path contains /invite/. */
  readonly hasInvitePath: boolean;
}

// Runs of the characters a host is made of. One character class with nothing
// after it can't backtrack, so each run is read once.
const HOST_RUN_RE = /[A-Za-z0-9.-]+/g;
// A link's path: from its '/' to the next whitespace, read once.
const PATH_RE = /\S*/y;

const DOT = 0x2e;
const SLASH = 0x2f;

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiLetterOrDigit(code: number): boolean {
  return isAsciiLetter(code) || (code >= 0x30 && code <= 0x39);
}

/** The hosts of the links in `content` (see above). Linear in its length. */
export function extractLinks(content: string): MessageLinks {
  const domains = new Set<string>();
  let hasInvitePath = false;
  HOST_RUN_RE.lastIndex = 0;
  let run: RegExpExecArray | null;
  while ((run = HOST_RUN_RE.exec(content)) !== null) {
    const start = run.index;
    const end = start + run[0].length;
    // The TLD's dot: the last dot in the run with two letters after it.
    let dot = -1;
    for (let i = end - 3; i > start; i--) {
      if (
        content.charCodeAt(i) === DOT &&
        isAsciiLetter(content.charCodeAt(i + 1)) &&
        isAsciiLetter(content.charCodeAt(i + 2))
      ) {
        dot = i;
        break;
      }
    }
    if (dot < 0) continue;
    let hostStart = start;
    while (hostStart < dot && !isAsciiLetterOrDigit(content.charCodeAt(hostStart))) hostStart++;
    // Nothing but dots and dashes before the TLD; nor before any earlier dot.
    if (hostStart === dot) continue;
    let hostEnd = dot + 1;
    while (hostEnd < end && isAsciiLetter(content.charCodeAt(hostEnd))) hostEnd++;
    addDomains(domains, content.slice(hostStart, hostEnd).toLowerCase());
    // The rest of the run has no TLD dot left, so the next host is in a
    // later run: after this link's path, when it has one.
    if (hostEnd === end && content.charCodeAt(end) === SLASH) {
      PATH_RE.lastIndex = end;
      const path = PATH_RE.exec(content)?.[0] ?? '';
      if (!hasInvitePath && path.toLowerCase().includes('/invite/')) hasInvitePath = true;
      HOST_RUN_RE.lastIndex = end + path.length;
    }
  }
  return { domains, hasInvitePath };
}

function addDomains(domains: Set<string>, host: string): void {
  if (host.length <= MAX_HOST_LENGTH) domains.add(host);
  let dot = host.indexOf('.', Math.max(0, host.length - MAX_HOST_LENGTH - 1));
  while (dot >= 0) {
    domains.add(host.slice(dot + 1));
    dot = host.indexOf('.', dot + 1);
  }
}

/**
 * Whether a link_filter rule's patterns match the message's links: a domain
 * pattern matches that host and its subdomains (so "example.com" matches
 * evil.example.com, but not notexample.com), and `zk:invite` matches any
 * invite link. Patterns are trimmed and compared case-insensitively, the
 * invite token included.
 */
export function linkFilterMatches(links: MessageLinks, patterns: readonly string[]): boolean {
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    if (pattern === INVITE_TOKEN) {
      if (links.hasInvitePath) return true;
    } else if (pattern.length > 0 && links.domains.has(pattern)) {
      return true;
    }
  }
  return false;
}
