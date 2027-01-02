/**
 * Markdown + mentions renderer
 * ----------------------------
 * Two-pass tokenizer.
 *
 * Pass 1 (block):  fenced code blocks (```optional-lang\n...\n```)
 *   Code blocks are taken verbatim — none of the inline rules below
 *   apply inside them. We split content into a sequence of {code|text}
 *   segments at ``` boundaries.
 *
 * Pass 2 (inline, applied to text segments only):
 *   **bold**            inline strong
 *   *italic* / _italic_ inline emphasis
 *   ~~strike~~          inline strikethrough
 *   `code`              inline monospace span
 *   <@id>  / <@!id>     user mention   → chip with display name
 *   <@&id>              role mention   → chip
 *   <#id>               channel mention → chip
 *   @everyone @here     mass mentions  → chip
 *   :emoji_name:        custom guild emoji → inline <img> if known
 *   https?://…          autolinked     → <a target="_blank">
 *   ||hidden||          under a fog until it is wiped away (app/HiddenWords)
 *
 * Nested inline formatting (e.g. `**bold _italic_**`) is intentionally not
 * recursive for v1 — the regex is greedy-first within a single segment but
 * doesn't recurse. The cost of full markdown nesting is a real parser
 * (~500 LOC) that we don't need yet.
 *
 * The function returns a `ReactNode` so callers can drop it inline.
 *
 * Resolving mentions: the renderer takes a `lookupUser` and `lookupChannel`
 * callback. When a mention can't be resolved, we render a faded "@unknown"
 * chip rather than the raw <@id> markup — it's still recognizable as a
 * mention, just less informative. Unresolved emoji — for example a
 * `:nonexistent:` token — fall back to literal text so users can still
 * see what they typed.
 */

import type { MouseEvent, ReactNode } from 'react';
import { HiddenRun, HiddenWords } from '../app/HiddenWords';
import { hiddenPlaces, type HiddenPlace } from '@zekktris/client';
import { SHRUG } from './slashCommands';
import type { Channel, GuildEmoji, PublicUser } from '@zekktris/client';

interface RenderContext {
  lookupUser(id: string): PublicUser | undefined;
  lookupChannel(id: string): Channel | undefined;
  /** Used to highlight mentions of the current user. */
  selfUserId: string | undefined;
  onChannelClick?: (channelId: string) => void;
  /** Open a user's profile when their @mention is clicked (view/add them). */
  onUserClick?: (user: PublicUser, e: MouseEvent) => void;
  /** Resolve a `:name:` token to a guild emoji DTO. Called for every
      potential emoji match in the inline pass. Return undefined to
      leave the token as plain text (graceful degradation when the
      emoji was deleted or doesn't exist for this guild). */
  lookupEmoji?(name: string): GuildEmoji | undefined;
}

/** Fill + text of a mention chip that pings the viewer (a mention of you,
 *  @everyone, @here): the ordinary accent chip (bg-accent/20 + accent-soft)
 *  one step stronger, so it stands out in every theme. The text is ink-1,
 *  not the accent: accent on accent/30 falls under 4.5:1 for Forest,
 *  Crimson, Blossom and Amethyst, while ink-1 keeps at least 7.8:1 (6:1
 *  hovered) on every background in every theme. */
const PINGS_YOU_CHIP = 'bg-accent/30 text-ink-1 ring-1 ring-inset ring-accent/40';

/** Stands for a hidden place while the marks around it are read. No message can
 *  have it: it is no character (Unicode keeps it for a program's own use). */
const PLACE = '\uFDD0';

// Inline pattern. Order matters: longer/more-specific patterns first so
// they win the "earliest start position" tie. Each capture group
// corresponds to one token kind; we identify which one matched by the
// index of the first non-undefined group in the match.
const INLINE_PATTERN = new RegExp(
  [
    '(\\*\\*[^*]+?\\*\\*)',          // 1: **bold**
    '(\\*[^*\\s][^*]*?\\*)',         // 2: *italic*
    '(_[^_\\s][^_]*?_)',             // 3: _italic_
    '(~~[^~]+?~~)',                  // 4: ~~strikethrough~~
    '(`[^`]+?`)',                    // 5: `inline code`
    '(<@!?\\d+>)',                   // 6: user mention
    '(<@&\\d+>)',                    // 7: role mention
    '(<#\\d+>)',                     // 8: channel mention
    '(@everyone|@here)',             // 9: mass mention
    '(:[a-z0-9_]{2,32}:)',           // 10: :emoji:
    `(https?:\\/\\/[^\\s<>"${PLACE}]+)`, // 11: url
    SHRUG.replace(/\W/g, '\\$&'),     // what /shrug writes: its signs are no marks
  ].join('|'),
  'g',
);

// Fenced code block — pass 1. A first line of its own may name the language
// (captured for a syntax highlighter later on). In ```code like this``` the
// first word is code. The DOTALL via [\s\S] means the body can span lines.
const FENCED_PATTERN = /```(?:([a-zA-Z0-9+#._-]*)\n)?([\s\S]*?)```/g;

interface Segment {
  kind: 'text' | 'code';
  content: string;
  /** Language hint from the opening fence; only present when kind==='code'. */
  lang?: string;
}

function splitFencedBlocks(content: string): Segment[] {
  const out: Segment[] = [];
  FENCED_PATTERN.lastIndex = 0;
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = FENCED_PATTERN.exec(content)) !== null) {
    if (m.index > cursor) out.push({ kind: 'text', content: content.slice(cursor, m.index) });
    out.push({ kind: 'code', content: m[2] ?? '', lang: m[1] || undefined });
    cursor = m.index + m[0].length;
  }
  if (cursor < content.length) out.push({ kind: 'text', content: content.slice(cursor) });
  return out;
}

/**
 * Detect whether a message is "emoji-only" — only resolvable CUSTOM
 * emoji tokens and whitespace, with at most JUMBO_MAX emoji. Such
 * messages render the emoji at a much larger size for visual punch.
 *
 * iOS parity (MessageViews.swift emojiOnly/jumboEmoji): only `:name:`
 * tokens that resolve via lookupEmoji count — 1-12 of them. Unicode
 * pictographs are ordinary text there, so a unicode-emoji-only message
 * renders at the normal body size on every platform. (A previous web
 * version also jumbo-ed unicode emoji, capped at 3, which diverged
 * both ways from iOS.)
 *
 * Anything else (letters, digits, punctuation, unicode emoji)
 * disqualifies the message.
 */
const JUMBO_MAX = 12;
const EMOJI_TOKEN_RE = /:[a-z0-9_]{2,32}:/g;

function isEmojiOnly(content: string, lookupEmoji?: (n: string) => unknown): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;
  let work = trimmed;
  let count = 0;

  // Replace `:name:` tokens with a sentinel character (only when they
  // actually resolve — unknown tokens stay literal text and disqualify).
  work = work.replace(EMOJI_TOKEN_RE, (m) => {
    const name = m.slice(1, -1);
    if (lookupEmoji && lookupEmoji(name)) {
      count++;
      return ' ';
    }
    return m; // unresolved — treat as text
  });

  // If anything non-whitespace remains, the message has actual text
  // (or unicode emoji, which render at normal size — see the doc
  // comment) mixed in — not jumbo. Also bail if no emoji were found
  // at all, or more than the cap.
  if (count === 0 || count > JUMBO_MAX) return false;
  if (work.replace(/\s+/g, '').length > 0) return false;
  return true;
}

/** `after` stands behind the last word, on the same line. */
export function renderMessageContent(content: string, ctx: RenderContext, after?: ReactNode): ReactNode {
  const places = hiddenPlaces(content);
  if (places.length > 0) return renderWithHidden(content, places, ctx, after);
  const segments = splitFencedBlocks(content);
  // Jumbo only applies when the entire message is one text segment
  // and it qualifies — code fences disqualify.
  const jumbo =
    segments.length === 1 &&
    segments[0]!.kind === 'text' &&
    isEmojiOnly(segments[0]!.content, ctx.lookupEmoji);
  const nodes: ReactNode[] = [];
  let key = 0;
  for (const seg of segments) {
    if (seg.kind === 'code') {
      nodes.push(<CodeBlock key={key++}>{seg.content}</CodeBlock>);
    } else {
      nodes.push(<RenderInline key={key++} content={seg.content} ctx={ctx} jumbo={jumbo} />);
    }
  }
  return (
    <>
      {nodes}
      {after}
    </>
  );
}

/** A message with ||hidden words||: what stands around them is read with a
 *  sign in their place, so that a style may begin before them and end behind. */
function renderWithHidden(content: string, places: readonly HiddenPlace[], ctx: RenderContext, after?: ReactNode): ReactNode {
  const blocks: ({ code: string } | { text: string; hidden: string[] })[] = [];
  const text = (more: string, hidden: string[] = []) => {
    const last = blocks.at(-1);
    if (last && 'text' in last) {
      last.text += more;
      last.hidden.push(...hidden);
    } else {
      blocks.push({ text: more, hidden });
    }
  };
  const open = (piece: string) => {
    for (const seg of splitFencedBlocks(piece.replaceAll(PLACE, ''))) {
      if (seg.kind === 'code') blocks.push({ code: seg.content });
      else text(seg.content);
    }
  };
  let at = 0;
  for (const { from, to } of places) {
    open(content.slice(at, from));
    text(PLACE, [content.slice(from + 2, to - 2)]);
    at = to;
  }
  open(content.slice(at));

  const last = blocks.length - 1;
  return (
    <>
      {blocks.map((b, i) => {
        if ('code' in b) return <CodeBlock key={i}>{b.code}</CodeBlock>;
        const behind = i === last ? after : null;
        if (b.hidden.length === 0) return [<RenderInline key={i} content={b.text} ctx={ctx} />, behind];
        return (
          <HiddenWords key={i} letters={b.hidden.map((words) => words.length)}>
            <RenderInline content={b.text} ctx={ctx} hidden={b.hidden.map((words) => hiddenWords(words, ctx))} />
            {behind}
          </HiddenWords>
        );
      })}
      {last >= 0 && 'code' in blocks[last]! && after}
    </>
  );
}

/** On one line with the rest, also where code stands in it. */
function hiddenWords(words: string, ctx: RenderContext): ReactNode {
  return splitFencedBlocks(words).map((seg, i) =>
    seg.kind === 'code' ? (
      <code key={i} className={INLINE_CODE}>
        {seg.content.trimEnd()}
      </code>
    ) : (
      <RenderInline key={i} content={seg.content} ctx={ctx} />
    ),
  );
}

/** A link without the full stop or bracket of the sentence around it, as on the
 *  phones. A bracket that was opened inside the link is part of it. */
function linkOf(found: string): string {
  let link = found;
  while (/[.,;!?)]$/.test(link)) {
    if (link.endsWith(')') && link.split(')').length <= link.split('(').length) break;
    link = link.slice(0, -1);
  }
  return link;
}

const INLINE_CODE = 'font-mono text-[0.9em] bg-bg-3 text-ink-1 px-1 py-px rounded';

function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="bg-bg-3 text-ink-1 rounded-md px-3 py-2 my-1 overflow-x-auto scrollbar-thin">
      <code className="font-mono text-[0.9em] whitespace-pre">{children}</code>
    </pre>
  );
}

function RenderInline({
  content,
  ctx,
  jumbo,
  hidden = [],
}: {
  content: string;
  ctx: RenderContext;
  /** When true, custom-emoji `<img>` render at jumbo size (the message
      is 1-12 resolvable custom emoji + whitespace — see isEmojiOnly). */
  jumbo?: boolean;
  /** What belongs where a PLACE stands, in this order. */
  hidden?: ReactNode[];
}) {
  const out: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  let place = 0;
  const words = (text: string): ReactNode => {
    if (!text.includes(PLACE)) return text;
    return text.split(PLACE).flatMap((t, i) => {
      if (i === 0) return [t];
      const n = place++;
      return [
        <HiddenRun key={`hidden${n}`} n={n}>
          {hidden[n]}
        </HiddenRun>,
        t,
      ];
    });
  };

  INLINE_PATTERN.lastIndex = 0; // global regex state hygiene
  for (const m of content.matchAll(INLINE_PATTERN)) {
    const start = m.index ?? 0;
    if (start > cursor) {
      out.push(words(content.slice(cursor, start)));
    }
    cursor = start + m[0].length;

    if (m[1]) {
      out.push(<strong key={key++}>{words(m[1].slice(2, -2))}</strong>);
    } else if (m[2]) {
      out.push(<em key={key++}>{words(m[2].slice(1, -1))}</em>);
    } else if (m[3]) {
      out.push(<em key={key++}>{words(m[3].slice(1, -1))}</em>);
    } else if (m[4]) {
      out.push(<s key={key++}>{words(m[4].slice(2, -2))}</s>);
    } else if (m[5]) {
      out.push(
        <code key={key++} className={INLINE_CODE}>
          {m[5].slice(1, -1)}
        </code>,
      );
    } else if (m[6]) {
      const id = m[6].replace(/[<@!>]/g, '');
      const user = ctx.lookupUser(id);
      const isSelf = id === ctx.selfUserId;
      const label = user ? `@${user.displayName}` : '@unknown';
      // Every mention chip is the theme's accent (iOS parity: MessageViews
      // richContent draws them all accent-soft on accent/20). One that pings
      // YOU — like @everyone / @here below — is a step stronger (denser fill,
      // accent ring, bright ink text) so it still stands out, instead of the
      // old fixed amber that ignored the theme.
      const userClassName = isSelf
        ? `inline-block ${PINGS_YOU_CHIP} hover:bg-accent/40 px-1 rounded font-medium`
        : 'inline-block bg-accent/20 text-accent-soft hover:bg-accent/30 px-1 rounded font-medium';
      out.push(
        user && ctx.onUserClick ? (
          // Tappable → opens the user's profile (view/add them). Anchored at
          // the click point via the real DOM event.
          <button
            key={key++}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              ctx.onUserClick!(user, e);
            }}
            className={userClassName}
            title={user.username}
          >
            {label}
          </button>
        ) : (
          <span key={key++} className={userClassName} title={user ? user.username : `user ${id}`}>
            {label}
          </span>
        ),
      );
    } else if (m[7]) {
      const id = m[7].replace(/[<@&>]/g, '');
      out.push(
        <span
          key={key++}
          className="inline-block bg-accent/20 text-accent-soft px-1 rounded font-medium"
          title={`role ${id}`}
        >
          @role
        </span>,
      );
    } else if (m[8]) {
      const id = m[8].replace(/[<#>]/g, '');
      const channel = ctx.lookupChannel(id);
      const label = channel?.name ? `#${channel.name}` : '#unknown';
      out.push(
        <button
          key={key++}
          type="button"
          onClick={() => ctx.onChannelClick?.(id)}
          className="inline-block bg-accent/20 text-accent-soft hover:bg-accent/30 px-1 rounded font-medium"
        >
          {label}
        </button>,
      );
    } else if (m[9]) {
      // @everyone / @here: pings the whole room, so the same stronger accent
      // chip as a mention of you.
      out.push(
        <span
          key={key++}
          className={`inline-block ${PINGS_YOU_CHIP} px-1 rounded font-medium`}
        >
          {m[9]}
        </span>,
      );
    } else if (m[10]) {
      // Custom emoji: `:name:`. Strip the colons, look it up against
      // the guild's emoji index. Hit → render as inline image with
      // the emoji name as alt + title (so screen readers announce
      // it and hover shows the source). Miss → fall through as plain
      // text. This protects us against (a) typos in `:name:` and
      // (b) deleted emoji rows that messages still reference.
      const name = m[10].slice(1, -1);
      const emoji = ctx.lookupEmoji?.(name);
      if (emoji) {
        out.push(
          <img
            key={key++}
            src={emoji.url}
            alt={`:${name}:`}
            title={`:${name}:`}
            // Jumbo (~44px) for emoji-only messages, otherwise 22px
            // inline. `align-text-bottom` keeps the bottom edge flush
            // with the surrounding text so two emoji on a line don't
            // bob relative to letters.
            className={
              jumbo
                ? 'inline-block w-[44px] h-[44px] align-text-bottom mx-0.5'
                : 'inline-block w-[22px] h-[22px] align-text-bottom mx-px'
            }
            loading="lazy"
            draggable={false}
          />,
        );
      } else {
        // Unknown emoji — render literally so the user sees their input.
        out.push(m[10]);
      }
    } else if (m[11]) {
      const link = linkOf(m[11]);
      out.push(
        <a
          key={key++}
          href={link}
          target="_blank"
          rel="noopener noreferrer"
          className="text-accent hover:underline break-all"
        >
          {link}
        </a>,
        m[11].slice(link.length),
      );
    } else {
      out.push(m[0]);
    }
  }
  if (cursor < content.length) {
    out.push(words(content.slice(cursor)));
  }
  // For jumbo messages, wrap the inline run in a larger-font span so the
  // whitespace between the jumbo `<img>` emoji spaces them proportionally
  // (only custom emoji + whitespace can be in a jumbo run — see
  // isEmojiOnly). The images themselves use their own jumbo class above.
  if (jumbo) {
    return <span className="text-[2.6rem] leading-tight">{out}</span>;
  }
  return <>{out}</>;
}
