/**
 * Validation primitives
 * ---------------------
 * Reusable Zod schemas. Routes compose these for their request bodies. Each
 * field corresponds to a constant from @zekktris/shared so the limits stay in
 * lockstep between client and server.
 */

import { z } from 'zod';
import {
  USERNAME_MIN_LENGTH,
  USERNAME_MAX_LENGTH,
  USERNAME_REGEX,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  DISPLAY_NAME_MAX_LENGTH,
  BIO_MAX_LENGTH,
  CUSTOM_STATUS_MAX_LENGTH,
  UserStatus,
} from '@zekktris/shared/constants';
import { isSnowflake } from '@zekktris/shared/snowflake';

/** Decimal string of a 64-bit snowflake. Use for path/body params. */
export const snowflakeSchema = z
  .string()
  .refine(isSnowflake, { message: 'Invalid snowflake id' });

/** A time in UTC. (Postgres knows no year 0.) */
export const timeSchema = z.string().datetime({ abort: true }).regex(/^(?!0000)/, 'Invalid ISO datetime');

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email('Must be a valid email address')
  .max(254, 'Email is too long');

/**
 * Where the server's own placeholder addresses live, which no person may
 * claim: deleted accounts under deleted.invalid, bots under
 * bots.zekktris.local (held first, a placeholder's address made the account
 * deletion or bot creation that writes it fail). .invalid and .localhost
 * never receive mail (RFC 6761). Not all of .local, .test or .example:
 * self-hosted instances on an office network, and test setups with a local
 * mail catcher, use them for real accounts.
 */
const RESERVED_EMAIL_TLDS = new Set(['invalid', 'localhost']);
const RESERVED_EMAIL_DOMAINS = ['bots.zekktris.local'];

export function isReservedEmailDomain(email: string): boolean {
  let domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  // A trailing root dot names the same domain. A loop rather than /\.+$/,
  // which backtracks quadratically on a long run of dots: a refine still
  // runs on input that failed the length check.
  let end = domain.length;
  while (end > 0 && domain.charAt(end - 1) === '.') end--;
  domain = domain.slice(0, end);
  if (RESERVED_EMAIL_TLDS.has(domain.slice(domain.lastIndexOf('.') + 1))) return true;
  return RESERVED_EMAIL_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
}

/**
 * For an address being SET on an account (signup, email change, staff change).
 * Lookups — login, forgot-password — keep emailSchema, so an account that
 * already holds such an address can still sign in.
 */
export const newEmailSchema = emailSchema.refine(
  (email) => !isReservedEmailDomain(email),
  'That email domain can’t receive mail — use a real address',
);

export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(USERNAME_MIN_LENGTH, `Username must be at least ${USERNAME_MIN_LENGTH} characters`)
  .max(USERNAME_MAX_LENGTH, `Username must be at most ${USERNAME_MAX_LENGTH} characters`)
  .regex(USERNAME_REGEX, 'Username may only contain a-z, 0-9, underscore, and period');

/**
 * Strip characters that look invisible or that visually corrupt
 * surrounding text. Applied to free-form text fields rendered into
 * the UI (bio, custom status, server description, channel topic);
 * single-line names get the stricter cleanNameText below. React already
 * escapes HTML so we're not defending against XSS — these are
 * impersonation, list-break, and RTL-override vectors:
 *
 *   - C0/C1 control chars (NUL, ESC, etc.) — except plain newline +
 *     tab, which are useful in bios.
 *   - Zero-width chars (U+200B/C/D, U+FEFF, U+2060 word joiner) —
 *     "alice" and "alice\u200B" look identical but compare distinct.
 *   - Bidi formatting chars (U+202A–U+202E, U+2066–U+2069) — flip
 *     the display direction of trailing text. Classic file-rename
 *     attack vector ("evil\u202Egnp.exe" renders as "evilexe.png").
 *
 * Removal is silent: the field is normalized rather than rejected,
 * which avoids surfacing confusing error messages on paste of text
 * that happened to include a stray zero-width joiner.
 */
function stripUnsafeChars(s: string): string {
  return s
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, '') // C0/C1 minus \n (0x0A) and \t (0x09)
    .replace(/[\u200B-\u200D\uFEFF\u2060]/g, '') // zero-width + word joiner + BOM
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, ''); // bidi overrides
}

/**
 * Invisible characters in a single-line name. A name made only of them shows
 * as a blank author, and one hidden inside a word gets it past the word
 * filter while it still reads as the word. Matches the controls (minus tab,
 * newline and CR, which the name schemas reject instead), every format
 * character (\p{Cf}: bidi marks, overrides and isolates, soft hyphen, word
 * joiner and the invisible operators, BOM, …), every default-ignorable code
 * point (Hangul fillers, combining grapheme joiner, Khmer inherent vowels, …)
 * and the blank braille cell U+2800, which renders as a space.
 *
 * The first group captures an emoji tag sequence (black flag + tag letters +
 * cancel tag: the Scotland, England and Wales flags) so it survives whole;
 * tag characters anywhere else are hidden text and go.
 */
// eslint-disable-next-line no-control-regex
const NAME_INVISIBLE = /(\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F})|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u{2800}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** Matched by NAME_INVISIBLE but kept: ZWNJ/ZWJ (Persian, Indic scripts,
 *  emoji ZWJ sequences such as the family emoji) and the variation selectors
 *  (emoji vs text presentation, CJK and Mongolian variants). */
const NAME_KEEP = /^[\u{200C}\u{200D}\p{Variation_Selector}]$/u;

/** Single-line names reject these rather than silently joining the lines. */
const NAME_LINE_BREAK = /[\t\n\r\u{2028}\u{2029}]/u;

/** Characters that draw nothing by themselves: whitespace, combining marks
 *  with no letter under them (variation selectors are marks too), and every
 *  character NAME_INVISIBLE matches, including the joiners and flag tag
 *  characters cleanNameText keeps. So the answer is the same for raw text. */
// eslint-disable-next-line no-control-regex
const NO_INK = /[\s\p{M}\x00-\x1F\x7F-\x9F\u{2800}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** One UTF-16 unit of whitespace (every \s character is in the BMP). */
const SPACE_UNIT = /^\s$/;
const MARK = /^\p{M}$/u;
/** ZWNJ (U+200C) or ZWJ (U+200D). */
const isJoinerUnit = (unit: string) => unit === '\u200C' || unit === '\u200D';

/** Whether the code point that ends at index `i` is a combining mark. */
function markEndsAt(s: string, i: number): boolean {
  let from = i - 1;
  const unit = s.charCodeAt(from);
  if (unit >= 0xdc00 && unit <= 0xdfff && from > 0) {
    const high = s.charCodeAt(from - 1);
    if (high >= 0xd800 && high <= 0xdbff) from--;
  }
  return from >= 0 && MARK.test(s.slice(from, i));
}

/**
 * Trim whitespace, and joiners that join nothing, from both ends of a name.
 * A joiner straight after a combining mark stays even at the end: virama +
 * ZWJ spells a letter (the older Malayalam chillu spelling, U+0D28 U+0D4D
 * U+200D, ends many names). A loop, not an anchored regex: `\s+$` backtracks
 * quadratically over a long run of spaces.
 */
function trimNameEdges(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && (SPACE_UNIT.test(s.charAt(start)) || isJoinerUnit(s.charAt(start)))) {
    start++;
  }
  while (end > start) {
    const unit = s.charAt(end - 1);
    if (SPACE_UNIT.test(unit) || (isJoinerUnit(unit) && !markEndsAt(s, end - 1))) end--;
    else break;
  }
  return s.slice(start, end);
}

/**
 * Clean a single-line name: drop invisible characters (NAME_INVISIBLE, minus
 * NAME_KEEP), then trim the ends (trimNameEdges). Line breaks and tabs inside
 * the name are left for the schema to reject.
 */
export function cleanNameText(s: string): string {
  return trimNameEdges(
    s.replace(NAME_INVISIBLE, (ch: string, flag: string | undefined) =>
      flag ?? (NAME_KEEP.test(ch) ? ch : ''),
    ),
  );
}

/** True when the name draws at least one visible character. Letters aren't
 *  required: an emoji-only server or channel name is fine. */
export function hasVisibleChar(s: string): boolean {
  return s.replace(NO_INK, '').length > 0;
}

/** For fields where empty means "clear it": a blank-but-not-empty value
 *  becomes '' so the caller's existing empty handling takes over. */
function blankToEmpty(s: string): string {
  return hasVisibleChar(s) ? s : '';
}

const noLineBreak = (s: string) => !NAME_LINE_BREAK.test(s);

/**
 * The raw string a name field takes in, before cleaning. The cap sits far
 * above any real name, with room for whatever invisible characters a paste
 * brings along. It keeps the clean-up from working through a body of several
 * megabytes, since zod skips the transform once this check fails. Over the
 * cap, the field reports the message it gives for a name over its real limit.
 */
const RAW_NAME_MAX = 1024;
const rawName = (tooLong: string) => z.string().max(RAW_NAME_MAX, tooLong);
/** zod's own wording for .max(n), for fields that keep its default messages. */
const zodTooLong = (max: number) => `Too big: expected string to have <=${max} characters`;

/**
 * Schema for a required single-line name. Keeps zod's default min/max
 * messages, which these fields already returned.
 */
function singleLineNameSchema(what: string, min: number, max: number) {
  return rawName(zodTooLong(max))
    .transform(cleanNameText)
    .pipe(
      z
        .string()
        .min(min)
        .max(max)
        .refine(noLineBreak, `${what} cannot contain line breaks or tabs`)
        // Empty is already reported by min().
        .refine((s) => s.length === 0 || hasVisibleChar(s), `${what} cannot be blank`),
    );
}

/**
 * The form of `text` the word filter matches against, alongside the text
 * itself: every invisible character removed (the joiners and variation
 * selectors names keep included), then NFKC, which folds fullwidth letters,
 * ligatures and styled math letters to plain ones. Stripped again afterwards
 * because NFKC maps the halfwidth Hangul filler onto another invisible one.
 */
// eslint-disable-next-line no-control-regex
const MATCH_INVISIBLE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u{2800}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
export function foldForWordMatch(text: string): string {
  return text.replace(MATCH_INVISIBLE, '').normalize('NFKC').replace(MATCH_INVISIBLE, '');
}

/** The first so many characters, as zod counts them. */
const firstOf = (text: string, most: number) => (text.length <= most ? text : Array.from(text).slice(0, most).join(''));

/** For what comes in a file. By the rules above, but what breaks them is put
 *  right instead of refused. */
export function nameFromFile(name: string | null, most: number, otherwise: string): string {
  const onOneLine = cleanNameText((name ?? '').replace(/[\t\n\r\u2028\u2029]+/g, ' '));
  const tidy = cleanNameText(firstOf(onOneLine, most));
  return hasVisibleChar(tidy) ? tidy : otherwise;
}

export const textFromFile = (text: string | null, most: number): string | null =>
  text === null ? null : firstOf(stripUnsafeChars(text), most);

/** Capitalize the first character of a display name ("john" → "John").
 *  No-op when the first char isn't a lowercase letter (digit, symbol, emoji,
 *  or already capital), and surrogate-safe so an emoji-first name isn't
 *  corrupted. */
function capitalizeFirst(s: string): string {
  if (!s) return s;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Any emoji pictograph or flag (regional-indicator) character. The `u` flag is
 *  required for the Unicode property escapes. Extended_Pictographic covers the
 *  emoji set (😀 🔥 👋 …, plus ZWJ-sequence bases); Regional_Indicator covers
 *  flag pairs (🇺🇸). Used to keep display names text-only. */
const EMOJI_REGEX = /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u;

export const displayNameSchema = rawName(
  `Display name must be at most ${DISPLAY_NAME_MAX_LENGTH} characters`,
)
  .transform(cleanNameText)
  .pipe(
    z
      .string()
      .min(1, 'Display name cannot be empty')
      .max(DISPLAY_NAME_MAX_LENGTH, `Display name must be at most ${DISPLAY_NAME_MAX_LENGTH} characters`)
      .refine(noLineBreak, 'Display name cannot contain line breaks or tabs')
      .refine((s) => s.length === 0 || hasVisibleChar(s), 'Display name cannot be blank')
      .refine((s) => !EMOJI_REGEX.test(s), 'Display name cannot contain emoji'),
  )
  .transform(capitalizeFirst);

/**
 * Nickname schema (the private per-DM nickname) — same hygiene as a display
 * name. Empty is allowed here and left to the route ("enter a nickname, or
 * remove it"); a value that is blank once cleaned counts as empty.
 */
export const nicknameSchema = rawName(zodTooLong(32))
  .transform((s) => blankToEmpty(cleanNameText(s)))
  .pipe(z.string().max(32).refine(noLineBreak, 'Nickname cannot contain line breaks or tabs'));

/**
 * Name tag ("clan tag") label, up to 4 characters, with the name hygiene above.
 * A blank label comes back as '', which PATCH /users/@me turns into "no tag".
 */
export const tagLabelSchema = rawName(zodTooLong(4))
  .transform((s) => blankToEmpty(cleanNameText(s)))
  .pipe(z.string().max(4).refine(noLineBreak, 'Name tag cannot contain line breaks or tabs'));

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH, `Password must be at most ${PASSWORD_MAX_LENGTH} characters`);

export const bioSchema = z
  .string()
  .transform(stripUnsafeChars)
  .pipe(z.string().max(BIO_MAX_LENGTH))
  .nullable();
export const customStatusSchema = z
  .string()
  .transform(stripUnsafeChars)
  .pipe(z.string().max(CUSTOM_STATUS_MAX_LENGTH))
  .nullable();

/** User-settable status values. 'offline' is set automatically by presence; not a valid input. */
export const settableStatusSchema = z.enum([
  UserStatus.ONLINE,
  UserStatus.IDLE,
  UserStatus.DND,
  UserStatus.INVISIBLE,
]);

// ───────────────────────────────────────────────────────────────────────────
// Guild / role / channel / invite schemas
// ───────────────────────────────────────────────────────────────────────────

import {
  GUILD_NAME_MIN_LENGTH,
  GUILD_NAME_MAX_LENGTH,
  GUILD_DESCRIPTION_MAX_LENGTH,
  ROLE_NAME_MIN_LENGTH,
  ROLE_NAME_MAX_LENGTH,
  CHANNEL_NAME_MIN_LENGTH,
  CHANNEL_NAME_MAX_LENGTH,
  CHANNEL_TOPIC_MAX_LENGTH,
  SLOWMODE_MAX_SECONDS,
  INVITE_DEFAULT_TTL_SECONDS,
  INVITE_MAX_TTL_SECONDS,
} from '@zekktris/shared/constants';

export const guildNameSchema = singleLineNameSchema(
  'Server name',
  GUILD_NAME_MIN_LENGTH,
  GUILD_NAME_MAX_LENGTH,
);

export const guildDescriptionSchema = z
  .string()
  .transform(stripUnsafeChars)
  .pipe(z.string().max(GUILD_DESCRIPTION_MAX_LENGTH))
  .nullable();

export const roleNameSchema = singleLineNameSchema('Role name', ROLE_NAME_MIN_LENGTH, ROLE_NAME_MAX_LENGTH);

/** RGB packed as integer 0..0xFFFFFF. */
export const colorSchema = z.number().int().min(0).max(0xffffff);

/** What an integer column holds. */
export const int32 = () => z.number().int().min(-0x80000000).max(0x7fffffff);

/**
 * Webhook username override — the per-message persona name that
 * renders as the author label in chat. Same hygiene as user names:
 * stripping invisible/bidi chars prevents a webhook from impersonating
 * actual users via lookalike strings (e.g. "admin\u200B") or posting
 * under a blank name.
 */
export const webhookUsernameSchema = singleLineNameSchema('Username', 1, 80);

export const webhookNameSchema = singleLineNameSchema('Webhook name', 1, 80);

/**
 * Permission bitfields are bigint on the server but JSON-encoded as decimal
 * strings on the wire. Accept either a string of digits or a regular number.
 */
export const permissionsSchema = z
  .union([z.string().regex(/^\d{1,20}$/), z.number().int().nonnegative()])
  .transform((v): bigint => BigInt(v))
  // As much as the column holds.
  .refine((bits) => bits < 1n << 63n, 'Invalid permissions');

export const channelNameSchema = singleLineNameSchema(
  'Channel name',
  CHANNEL_NAME_MIN_LENGTH,
  CHANNEL_NAME_MAX_LENGTH,
);

export const channelTopicSchema = z
  .string()
  .transform(stripUnsafeChars)
  .pipe(z.string().max(CHANNEL_TOPIC_MAX_LENGTH))
  .nullable();

export const slowmodeSchema = z.number().int().min(0).max(SLOWMODE_MAX_SECONDS);

export const inviteTtlSchema = z.number().int().min(60).max(INVITE_MAX_TTL_SECONDS);
/** Re-exported for convenience in route handlers. */
export const INVITE_DEFAULT_TTL = INVITE_DEFAULT_TTL_SECONDS;

// ───────────────────────────────────────────────────────────────────────────
// Message schemas
// ───────────────────────────────────────────────────────────────────────────

import {
  MESSAGE_CONTENT_MAX_LENGTH,
  MESSAGES_PAGE_DEFAULT,
  MESSAGES_PAGE_MAX,
} from '@zekktris/shared/constants';

/** Empty content is allowed (attachments-only messages). Whitespace-only is allowed too. */
export const messageContentSchema = z
  .string()
  .max(MESSAGE_CONTENT_MAX_LENGTH, `Message content must be at most ${MESSAGE_CONTENT_MAX_LENGTH} characters`);

export const messagePageLimitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(MESSAGES_PAGE_MAX)
  .default(MESSAGES_PAGE_DEFAULT);

/**
 * Emoji string — accepts unicode codepoints or shortcodes. We don't try to
 * validate that it's "really" an emoji (regex over unicode is brittle); the
 * service-layer validateEmoji enforces a byte-length cap.
 */
export const emojiSchema = z.string().min(1).max(64);

// ───────────────────────────────────────────────────────────────────────────
// CDN URL schemas
// ───────────────────────────────────────────────────────────────────────────

/**
 * URL field for avatar / banner / icon inputs on PATCH/POST routes.
 *
 * Restricted to either null (clearing the field) OR a path beginning with
 * `/cdn/` — a server-produced CDN reference. We deliberately reject
 * arbitrary http(s) URLs:
 *
 *   - External URLs turn every place the avatar/banner/icon renders into
 *     a tracking beacon. Each viewing client fetches the asset, leaking
 *     IP / User-Agent / Referer to whatever domain the URL points at.
 *   - External URLs also bypass content moderation — there's no upload
 *     scan or content-type check, and the resource at the URL can change
 *     after submission.
 *   - Pointing at heavy resources is an indirect DoS / bandwidth-abuse
 *     vector for the target.
 *
 * The avatar/banner/icon upload routes (POST /@me/avatar, etc.) produce
 * the canonical /cdn/<id>/<filename> values; clients should use those
 * routes to set the field, and PATCH only to clear it (null) or to
 * reference an already-uploaded /cdn/ path.
 *
 * The pattern is intentionally simple: just the prefix check. We don't
 * try to validate <id>/<filename> structurally because the CDN layer
 * owns that schema and may evolve it; rejecting at the prefix is enough
 * to block the external-URL attack surface.
 */
export const cdnPathOrNullSchema = z
  .string()
  .max(2048)
  .regex(/^\/cdn\//, 'Must be a /cdn/ path produced by the upload flow')
  .nullable();

/**
 * Boolean query-string flag: exactly 'true' or 'false' (anything else is a
 * 400). Not z.coerce.boolean(), which is Boolean(value) and so turns the
 * string 'false' into true.
 */
export const queryBooleanSchema = z.enum(['true', 'false']).transform((v) => v === 'true');
