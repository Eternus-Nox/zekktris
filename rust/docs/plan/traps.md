# Traps: what comes out differently in Rust although everybody was careful

For whoever ports an area. Read part 1 once; it holds for every route. Then read
your area (part 2 onwards). Part 9 lists every regular expression that sees
input from outside, part 10 the formats that have to stay readable for both
programs, part 11 the faults of Node that turned up.

**What was measured.** "Node says" means: run in Node 26.2 (Unicode 17, ICU 78.3)
with the packages of the coming release: zod 4.6.7, hono 4.13.27,
@hono/node-server 2.1.13, postgres 3.4.11, drizzle 0.45.4. The working tree still has
zod 3.25 and hono 4.12 installed, and `apps/api/Dockerfile` still says
`node:20-alpine` (Unicode 15.1). zod 3 and 4 write different error messages, so
**the twin run must use the packages and the Node image that go live**, not
what is in `node_modules` today. Statements about Postgres are from its rules and
from reading the driver; no database was asked. They are marked (PG).

File names are relative to `apps/api/src` unless they start with `packages/`.
"js::x" is a function in the small module proposed in 1.0. What the `regex`, `url` and
`serde_json` crates do is from their documented rules; nothing was built.

**What was gone through.** A script listed every regular expression, `trim`, `slice`, sort, change of
case, number and date conversion, hash and raw statement in all 203 files; each kind was looked at everywhere. Read
from beginning to end were only the message routes and `services/messages.ts`, uploads, link previews, AutoMod,
mentions, `lib/validation.ts`, tokens, passwords, 2FA, field encryption, limits and the mail format. Everything else was read at
the places the script pointed to. There (members, rights, voice, events, admin, family, sessions) expect more of what a
script can't see: lists without an order, the order of checks, `null` against left out.

**The ten that bite first**: two ways of counting the length of a text (1.1) · the exact form of a
refusal (1.6) · bodies that are broken, empty or of another type (1.5) · times finer than a
millisecond (1.9) · lists without an order (1.11) · `\d \w \b \s` and `i` in the `regex` crate (1.2) ·
word filters (2.9) · file names in addresses and headers (2.13, 11.7) · formats that the other
program reads (10) · 16 MB per sign-in (5).

---

## 1. Everywhere

### 1.0 One module, `zk-core/src/js.rs`, with vectors made by Node

Most traps below are twenty small functions. Write them once and test them with a
table that Node wrote (`rust/tools/js-vectors.mjs` prints JSON, a Rust test reads
it), over all of U+0000 to U+10FFFF where that is possible. Nobody has to know
the rules by heart then, and a new Node or Rust version shows up as a red test.

| Function | Stands for |
|---|---|
| `len16(&str)` | `s.length` (in code; a schema's `.max()` is `chars().count()`, see 1.1) |
| `cut16(&str, n)` | `s.slice(0, n)`, with U+FFFD for half a pair |
| `is_space(char)`, `trim`, `trim_end`, `collapse_spaces` | `\s`, `trim()`, `replace(/\s+/g, ' ')` |
| `lower`, `upper_first` | `toLowerCase()`, `charAt(0).toUpperCase() + slice(1)` |
| `same_letter(char, char)` | the `i` flag without `u` |
| `number(&str) -> f64`, `print(f64)` | `Number(s)`, `z.coerce.number()`, `String(n)` |
| `encode_component`, `decode_param`, `decode_component` | `encodeURIComponent`, Hono's lenient decoding, the strict one |
| `parse_date`, `iso(ms)`, `utc(ms)` | `new Date(s)`, `toISOString()`, `toUTCString()` |
| `base64_lenient` | `Buffer.from(s, 'base64')` |
| `json(&[u8])` | `TextDecoder` + `JSON.parse` |

### 1.1 Text

**There are two ways of counting, side by side in the same server.**

| Where | Counts | 😀 | 👨‍👩‍👧 |
|---|---|---|---|
| `.min() .max() .length()` in a **schema**, with zod 4 (the release) | code points | 1 | 5 |
| the same with zod 3 (what runs today) | UTF-16 units | 2 | 8 |
| `s.length`, `s.slice()` in **code** | UTF-16 units | 2 | 8 |
| reactions (`services/reactions.ts:22`) | bytes | 4 | 18 |
| pet names, names in mails (`pets.ts:116`, `services/email.ts:251`) | code points | 1 | 5 |

(zod 4.6.7, `v4/core/checks.js:272`: "Strings are measured in Unicode code points, not UTF-16 units". Both versions run on the same input.)
- The password `😀😀😀😀` was long enough until now and is refused by the release. A message of
  4,000 emoji passes the release's schema (8,000 units) and was refused before.
- One text often meets both: a sticker's or a server's description passes the schema in code points, then
  `trimmed.length > MAX` in units (`services/discovery.ts:244`, `services/stickers.ts:51,61`, `services/security.ts:132`,
  `services/stage.ts:389`). A webhook's 2,000 emoji pass, then `.slice(0, 2000)` keeps 1,000 of them.
- Rust: `chars().count()` where Node has a schema, `js::len16` where Node has `.length`. Look at each one. Never `len()`, but for reactions.
- Lone surrogates count 1 in both.

**A cut can go through the middle of an emoji.** Then JavaScript has half a pair.
What happens to it depends on where it goes: into a `text` column, a log or a
mail it becomes U+FFFD (three bytes `EF BF BD`); in our JSON answers it is written
as `\ud83d`; in a `jsonb` column Postgres refuses it (22P02) and the whole
statement fails (PG); in `encodeURIComponent` it throws (`URIError`, a 500).
- Node: `('a'.repeat(49) + '😀').slice(0, 50)` ends in U+D83D, stored as `…a\u{FFFD}`.
- The places that cut text from people: 2.6 (thread name), 2.9 (AutoMod's audit
  entry), 2.12 (link previews), 2.13 (file names), 6.2
  (notifications), 6.3 (webhook texts). Rust's `&s[..n]` panics there; `chars().take(n)` cuts elsewhere.
- Rust: `cut16`, which ends in U+FFFD like the stored text. Where Node fails with
  a 500, cut before the pair instead and note it as an intended difference.

**`trim()` and `\s` are not Rust's whitespace.** They differ in two characters:
JavaScript counts U+FEFF and not U+0085; Rust (`trim()`, `char::is_whitespace`,
`\s` in the regex crate) counts U+0085 and not U+FEFF.
- `'\u{FEFF}x'.trim()` is `'x'` in Node, unchanged in Rust.
- Rust: `is_space(c) = c == '\u{FEFF}' || (c.is_whitespace() && c != '\u{85}')`.
  106 calls of `trim()`; never use `str::trim` in an area.

**Lower and upper case.** `toLowerCase()` and `str::to_lowercase` agree, also for
`İ` (gives two characters) and the Greek final sigma, as long as both know the same
Unicode version. Two places need care:
- `lib/validation.ts:249` (`capitalizeFirst`, every display name): only the first
  UTF-16 *unit* is changed. `ßmith` becomes `SSmith` (Rust agrees), but `𐐨abc` stays as it
  is, though Rust's `to_uppercase()` on the first `char` gives `𐐀abc`. It runs after the length check, so a name of 32 can be 33 long
  afterwards (`ŉ` + 31 letters); don't check again.
- Never `to_ascii_lowercase` for user names, mail addresses, words: `'\u{212A}evin'`
  (Kelvin sign) is the valid user name `kevin` in Node.

**Sorting text** (rare, see each area): `<` and `.sort()` without a function
compare UTF-16 units, Rust compares code points. `['～', '😀'].sort()` puts the emoji
first in Node, last in Rust. Compare with `encode_utf16()`. `localeCompare` is used
twice, both in backups (7.4).

**Unicode versions.** Node 26.2 knows 17.0, `regex-syntax` 0.8.12 has 16.0,
`unicode-normalization` 0.1.26 has 18.0, Rust's own tables may be another. For `\p{M}`,
`\p{Cf}` and NFKC on brand-new characters they will never agree completely. That is no
reason to worry; it is a reason to keep brand-new characters out of the stories.

### 1.2 Regular expressions

The `regex` crate is not JavaScript's engine. Its defaults differ even where a
pattern looks the same:

| In the pattern | Node (no `u` flag) | `regex` crate | Write instead |
|---|---|---|---|
| `\d` | `0-9` | every Unicode digit: `٣` passes | `[0-9]` |
| `\w`, `\b` | ASCII | Unicode letters | `(?-u:\w)`, `(?-u:\b)` |
| `\s` | with U+FEFF, without U+0085 | the other way round | `[\x09-\x0D\x20\xA0\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]` |
| `i` | `k` does not match `K` (U+212A), `s` not `ſ` | both match | `(?i-u:…)` for ASCII patterns |
| `.` | not `\n \r U+2028 U+2029` | not `\n` only | write the class |
| `^ $` with `m` | after all four of these | after `\n` only | split into lines by hand |
| `(?=…)`, `(?!…)`, `(?<!…)`, `\1` | works | error when it is built | code; see part 9 |
| `[^\uD800-\uDFFF]` | UTF-16 units | cannot be written | code |

- `/\bcat\b/.test('écat')` is true in Node, false in Rust. This decides who is pinged
  by `@everyoneé` (2.7) and what the word filters find (2.9).
- `$` without `m` means the very end in both (`'5\n'` does not match `^\d+$`).
- Nearly all patterns here are `^[class]{n,m}$`. As a line of code (`s.len() <= 20 &&
  s.bytes().all(…)`) they are shorter, faster and have none of these traps. The
  crate is only needed for AutoMod's own patterns, if they come back.

### 1.3 Numbers

| Text or JSON | Node | A careless port |
|---|---|---|
| query `limit=` (empty) | `Number('')` is 0, so "Too small: expected number to be >=1" | default 50, or "not a number" |
| `limit=0x10`, `1e1`, `5.0`, `+7`, `%205%20` | 16, 10, 5, 7, 5 | refused by `parse::<i64>()` |
| `limit=5.5` | "Invalid input: expected int, received number" | "not a number" |
| `limit=abc`, `limit=５` | "Invalid input: expected number, received NaN" | |
| body `{"x": 5.0}`, `1e2`, `-0` | whole numbers 5, 100, 0 | serde refuses 5.0 for an `i64` |
| body `1e999` | Infinity, a field error with the others | serde_json refuses the whole body |
| body `12345678901234567890` | rounded to a double; "expected int to be <=9007199254740991" | overflow error, or taken exactly |
| body `"5"` for a number | refused, "received string" | |

- Where: `z.coerce.number()` in `lib/validation.ts:401`, `routes/messages.ts:598` and in
  all of `env.ts`; `Number(…)` in 52 places, `z.number()` in 35.
- Rust: read every JSON number as `f64`, then "whole and below 2^53" by hand;
  `js::number` for text. Never `parse::<i64>()` on something from outside.
- **Printing.** `JSON.stringify` writes `5` for 5.0, `1e+21`, `1e-7`; serde_json writes
  `5.0`, `1e21`, `1e-7`. Use whole-number types wherever the value is one, and
  `js::print` for the rest (the few real fractions: 7.6).
- `Math.round(-2.5)` is -2 and `Math.round(2.5)` is 3; Rust's `round()` gives -3 and 3. Write
  `(x + 0.5).floor()`. 17 places. `toFixed` isn't used.
- `%` and `/` on `bigint` and negative numbers behave like Rust's.

### 1.4 Ids

`packages/shared/src/snowflake.ts:39`: 1 to 20 ASCII digits and below 2^63. `"007"` is
valid and means 7. `"９"` and `"+7"` are not; Rust's `parse::<i64>()` takes `+7`.
- An id that was given as `"007"` goes back as `"7"` where Node went through `BigInt`,
  and as `"007"` where it kept the text (`body.guildIds`, `clientNonce`, order lists).
- Several places use a pattern without the upper bound (`/^\d+$/`, `/^[0-9]+$/`:
  `routes/admin.ts:494,616,1200,1615…`, `routes/users.ts:878,2172,2292…`,
  `services/uploads.ts:827,1168`). There a number above 2^63 reaches Postgres, which
  answers "out of range" (22003), and Node answers **500** (PG). Rust's `Id` cannot hold
  it; answer as for an id that doesn't exist. Intended difference, or better: fix
  Node to use `isSnowflake` first.
- Bot and permission numbers: `lib/validation.ts:364` takes up to 20 digits,
  `99999999999999999999` included. Needs `u128`, or a check against 2^63 before the
  bits are masked; see 3.2.

### 1.5 A body on its way in

What Hono does before a route sees anything (`hono/validator`, measured):

1. **The content type decides.** Only `application/json` and `application/…+json`
   (any case, with or without `; charset`) are read. For anything else the body is
   not looked at and the value is `{}`: a request with `text/plain` gets "expected
   string, received undefined" for each required field, and **succeeds** where all
   fields are optional. Never 415.
2. Bytes that are not UTF-8 become U+FFFD, a byte order mark at the start is
   dropped, and a second one behind it (undici takes the first away, its decoder the
   other). `serde_json::from_slice` refuses both. Rust: `String::from_utf8_lossy`
   (the same replacement rule), drop up to two leading U+FEFF, then parse.
3. **Broken JSON, also an empty body with that content type, is answered with 500
   `INTERNAL`** and an error in the log: `errorHandler` (`middleware/index.ts:93`)
   doesn't know Hono's `HTTPException`. So does a content type with a comma in it.
   Fault of Node (11.1). Fix it there first, then both say 400.
4. `JSON.parse` takes what `serde_json` refuses: half a surrogate pair (`"\ud800"`),
   numbers beyond a double, nesting deeper than 128 (20,000 levels were fine).
   Both take doubled keys, the last one wins, but only if Rust goes through `Value`
   or a map: a derived struct answers "duplicate field".
5. `{"__proto__": …}` is an unknown key like any other.

Rust: one parser in `js.rs` that gives a small tree with numbers as `f64`. Written by hand it is
about 150 lines and does all of this. With `serde_json` one works around it: `1e999` and lone surrogates are errors
before any code of ours sees them. Refusing more than 128 levels is fine, an intended difference that hits nobody.

Other ways a body is read:
- `c.req.json().catch(() => ({}))` (`routes/messages.ts:707` and others; look for it
  in your area): broken JSON counts as "nothing sent" there. Without a validator the
  content type is not looked at.
- Limits: 8 MB for JSON, 100 MB for `/admin/backup/restore`, more for the upload addresses in `server.ts:50`, decided by path, method *and*
  `content-type` starting with `multipart/form-data` in lower case.

### 1.6 Refusals (zod)

The plan says `done()` "refuses with everything at once, in the form zod's issues
have today". The details that decide whether the twin run is quiet:

- **`details.issues`** is `[{path, message, code}]`, status 400,
  `VALIDATION_FAILED`, "Request validation failed". `path` is an array of strings and
  *numbers* (`["embeds", 0, "title"]`).
- **The texts are zod 4's**, where the schema gives none:

  | Rule | message | code |
  |---|---|---|
  | wrong type or missing | `Invalid input: expected string, received undefined` (`null`, `number`, `array`, `object`, `boolean`, `NaN`, `Infinity`) | `invalid_type` |
  | `min` / `max` on text | `Too small: expected string to have >=2 characters` / `Too big: expected string to have <=100 characters` | `too_small` / `too_big` |
  | on numbers | `Too small: expected number to be >=1`, `positive()`: `… to be >0` | same |
  | not whole | `Invalid input: expected int, received number` | `invalid_type` |
  | above 2^53 | `Too big: expected int to be <=9007199254740991` | `too_big` |
  | on lists | `Too small: expected array to have >=1 items` | same |
  | `enum` | `Invalid option: expected one of "true"\|"false"`, also when missing or of another type | `invalid_value` |
  | `literal` | `Invalid input: expected 1`, `… expected "zekktris.guild-backup"` | `invalid_value` |
  | `union` | `Invalid input`; but if only one member has the right type, that member's own issue | `invalid_union` |
  | `regex` | `Invalid string: must match pattern /^#[0-9a-fA-F]{6}$/` | `invalid_format` |
  | `url()`, `datetime()` | `Invalid URL`, `Invalid ISO datetime` | `invalid_format` |
  | `strict()` | `Unrecognized keys: "x", "y"`, path `[]`, after the fields' issues | `unrecognized_keys` |
  | `refine` | the given text, else `Invalid input` | `custom` |

- **Order**: the schema's order, not the request's. A wrong type ends that field;
  other rules on it go on: the user name `-` gives two issues (too short *and*
  characters).
- **Rules over the whole object** (`refine` on an object: a dozen, "At least one
  field is required", …) also run when a field was only too short or too long, but
  not when one had the wrong type. Two issues in one case, one in the other.
- After `transform(…).pipe(…)` the second half only runs if the first had no issue.
- A list with too many items gives only that issue, its items are not looked at. One with too
  few gives the issues of its items first, then its own.
- **Unknown keys are dropped**, and rules over the object see what is left:
  `{"zzz": 1}` to a PATCH is refused with "At least one field is required". Only
  `routes/admin.ts:1342-1364` is strict; `routes/webhooks.ts` keeps unknown keys but
  doesn't use them.
- **`null`**: allowed for `nullable()` and `nullish()`, refused for `optional()` and
  `default()`. The default comes only when the key is missing. `nullish().transform(c => c ?? null)`
  makes no difference between the two; an update where "missing" means "leave it" and
  `null` means "clear it" does.
- **Several checks on one route refuse one after the other**: path ids first, then
  query, then body, in the order they stand in the route. Each answers alone.
  Everything in the handler (limits, permissions, 404) comes after *all* of them,
  but look at each route, a few check first.
- `z.string().url()` is `new URL()`: `javascript:alert(1)`, `mailto:a@b`, `data:,x` and `http:x`
  pass; `//x.y` and `http://a b` don't. zod 4 also cuts spaces around it.
- `z.string().datetime()` wants `2026-12-22T10:00:00Z`: seconds are required, any number of
  decimals, capital `T` and `Z`, no offset, a real day (no 30 February, no 24:00).
  With `{offset: true}` (`routes/guilds.ts:1072`) `+01:00` too, but not `+0100`.
- **What zod 4 decides differently from zod 3** (both run on the same hundred inputs): lengths (1.1); `10:00Z` without seconds and `+0100` were
  valid and are refused now; `int()` stopped at nothing and stops at 2^53 now; `url()` gives the text back without spaces, tabs and line breaks. All messages are different.
  The apps on the phones and the web app always send seconds, so the times are no problem for installed versions.
- `z.string().email()` is zod's own pattern: ASCII only, no `..`, no address in quotes.
  Copy it from `zod/v4/core/regexes.js`; it has a look-ahead, so write it as code.

The browser and phone apps show `message` or the first issue's text to people. Some texts
therefore matter; the exact wording of the ones nobody sees (path ids) doesn't.
Suggestion: keep everything, it is one table.

### 1.7 Addresses, queries, headers

**Path** (measured with the real app)
- The route is found in the decoded path, but `%2F`, `%40`, `%25` and whatever else `decodeURI`
  leaves alone stay as they are for that; a parameter is then decoded once. `/reactions/a%2Fb/@me` gives `a/b`, `%252F` gives `%2F`.
- Broken escapes are kept, not refused: `%zz` gives `%zz`, `%E2%9D%A4%zz` gives `❤%zz`,
  `%ff` stays `%ff`. `percent_decode().decode_utf8()` fails or puts U+FFFD there.
- `+` in a path stays `+`.
- `.` and `..`, also as `%2e%2e`, are resolved before routing.
- So `/users/%40me` is not `/users/@me` but a bad id, 400, and so is `/users/@ME`. A slash at the
  end, a doubled slash or other case in the rest is 404.
- `HEAD` is answered by the `GET` route without a body (also with a 401). `OPTIONS` is 404.
- **Below `/users`, `/guilds`, `/channels`, `/admin` an unknown address is 401 without a
  token, not 404** (`use('*', requireAuth)`); below `/invites`, `/auth`, `/api/webhooks` it
  is 404. With a token `/users/nope` is not unknown either: it is `/users/:id` with
  a bad id, 400. So the sign-in check belongs to the prefix, not to the route.
- A proxy in front of two servers has to pass the path on byte for byte; decoding and
  encoding again turns `%252F` into `%2F`.
- hyper answers 400 itself where the address has a bare `"`, `<`, `>` or a space in it;
  Node takes the first three. No app sends them. An intended difference.

**Query**
- `+` is a space, names are decoded too, broken escapes are kept.
- The same name twice: with `validate('query')` the value is a list and is refused
  ("expected string, received array"); with `c.req.query('x')` the first one counts.
- `?a` and `?a=` both give `""`, which is not "missing": `optional()` and `default()`
  do nothing, and `z.coerce.number()` makes 0 of it.

**Headers**
- Values are Latin-1: a byte `E9` is `é`, one character. hyper's `to_str()` refuses every
  byte above 126. For `User-Agent` (stored, 512 units, `lib/request.ts:110`) turn each byte
  into the character with that number.
- `Authorization`: `Bearer`, `Bot` and `Intent` with a capital first letter and one space;
  `bearer x` is 401. More spaces after it are fine.
- Setting a header with a character above U+00FF throws in Node (a 500). Where it
  can happen: 2.13.

**Cookie** (`auth/cookies.ts`): exactly
`zekktris_refresh=…; Max-Age=2592000; Domain=…; Path=/api/v1/auth; HttpOnly; Secure; SameSite=Lax`,
cleared with an empty value and `Max-Age=0`. When reading: the first of two counts, quotes
around the value are dropped, `%61` is decoded.

**Address of the caller** (`lib/request.ts`): `X-Real-IP` first, then the *last* entry of
`X-Forwarded-For`, only with `TRUST_PROXY`. It is a key in Redis that both programs
share, so the text must be the same: `2001:0DB8::1` gives `2001:db8:0:0::/64`, but
`::ffff:1.2.3.4` stays as it is. Rust's `Ipv6Addr` prints `2001:db8::`; port the function
by its text, not by its idea. With another key somebody has both limits, one per program.

### 1.8 Answers

- `application/json` without a charset. `cache-control: no-store` on `/api`. The list of
  security headers is fixed (`secureHeaders()`), `x-request-id` comes back if it is
  1 to 64 of `[A-Za-z0-9_-]`, else a new one of 16.
- `undefined` is left out, `null` stays: the DTOs decide per field, `...(x ? {x} : {})` is
  all over the routes. In a list `undefined` becomes `null`.
- **Order of keys**: JavaScript puts keys that look like numbers first, in rising order,
  whatever the order of insertion. It matters where the answer is an object keyed by
  ids (unread counts, presence): the apps don't care, so compare JSON as values,
  never as text.
- What was `jsonb` comes back in Postgres's order (shorter keys first), without doubled
  keys, with numbers as Postgres prints them.
- Escapes are the same in both: `\b \f \n \r \t`, other control characters as `\u001f`;
  `/`, U+007F and U+2028 are not escaped.
- Times: `2026-12-22T10:00:00.120Z`, always three decimals.

### 1.9 Times

- **`Date` is whole milliseconds, Postgres stores microseconds.** Reading cuts the rest
  off: `…10:00:00.1239+00` is `.123`. Cut, don't round, and before comparing: with
  microseconds in Rust, `a < b` can be true where Node says "equal".
- **Rust must write milliseconds only.** Node writes `new Date().toISOString()`. Several
  guards read a time and later ask for the row with *that* time; they work today only
  because what was written had no microseconds. A row that Rust wrote with
  `10:00:00.123456` is never found again by Node. `Millis` has to be the only type that
  gets into a statement. Rows that `now()` wrote do have microseconds; for those the code
  uses `date_trunc('milliseconds', …)` (`services/savedMessages.ts:195`,
  `services/voice.ts:841`). Keep it.
- `now()` in SQL is the start of the transaction, `new Date()` the moment itself. Keep
  whichever stands there. Withdrawing a message lowers a mention count only where
  `read_states.updated_at` equals the message's `created_at` to the microsecond
  (`services/messages.ts:370,787`): both are `now()` of one transaction. With a time
  from the program in one of them it never matches again.
- `new Date(s)` takes nearly anything: `2026-02-30` is 2 March, `1` is January 2001, a
  time without zone is the server's local time. After `z.string().datetime()` none of
  that is left; look for `new Date(` on text that wasn't checked in your area.
- `toUTCString()` stands in a text people read (`errors.ts:152`, "You're muted until Thu,
  01 Jan 1970 00:00:00 GMT and can't post or talk."). Day with two digits, English names.
- Days are UTC days everywhere (streaks, pets, ages). Age: `lib/age.ts:24`; who was born on
  29 February has their birthday on 1 March.
- `date` columns are text `YYYY-MM-DD` in Node.

### 1.10 Postgres through Drizzle

- **Text cannot hold U+0000.** `"\u0000"` in a JSON body reaches Postgres and fails
  (22021 for text, 22P05 for `jsonb`), a 500 in Node (PG). Only some fields strip it
  (`stripUnsafeChars`, `cleanNameText`); message text doesn't. Rust gets the same error
  from the same statement; decide once in the frame what it is (400 would be right,
  in both).
- **No `ORDER BY`, no order.** 1.11 lists where the answer shows it.
- `DESC` puts NULL first: DMs without a message come first (`services/dms.ts:280`). True for
  copied SQL too; the trap is sorting again in Rust, where `None` is smallest.
- `count(*)::int` is a number, `count(*)`, `sum()` and `bigint` come as *text* in raw
  statements and as `bigint` in Drizzle's. In Rust: `i64`, and written as a string only if
  the DTO says so (`totalSeconds`, `size` are numbers in the JSON).
- `tokio-postgres` checks types: a `$1` compared with an enum column wants `$1::text::user_status`
  or a type of its own; `int4` columns want `i32`. The test that prepares every statement
  finds that, but not a missing `::text` in a comparison that would also be valid.
- Drizzle leaves out fields that are `undefined` in `set({…})`; `set({})` throws "No values to
  set" (a 500). For PATCH: build the update from what was *there*, `COALESCE($1, col)` cannot
  clear a field.
- Every default is the database's (`$default` and `$onUpdate` aren't used). `updated_at` never moves by
  itself: each statement sets it, or doesn't, and the twin run sees which.
- An empty list: `inArray(col, [])` is `false`, `notInArray(col, [])` is `true`; `= ANY('{}')` and
  `<> ALL('{}')` are the same.
- Errors: only `23505` (already there) is handled, in a dozen places, by asking the error's
  code; everything else is a 500. One transaction that failed is over: Node uses
  savepoints (`tx.transaction` inside a transaction) where it goes on afterwards. Copy them.
- A statement that had to wait for a row looks at that row as it is by then, but its sub-selects
  still count what was there when it began. Two who come into a call at the same moment would both
  be the first. So: lock the row with a statement of its own, then count (`voice/joining.rs`).
- Raw `sql` gives times as text in Postgres's format, not as `Date`.
- `EXTRACT(HOUR FROM created_at)` (the "Night Owl" achievement, `services/achievements.ts:547`) uses the time zone of the
  *connection*. Set `TimeZone=UTC` on every connection of both programs, or a server with
  another default counts other hours in one of them.

### 1.11 Lists without an order

These statements have no `ORDER BY`, and the answer shows the order in which Postgres
happened to give the rows. With other statements, other joins or `= ANY($1)` in place of
`IN (…)` it changes. Add an order to Node *first* (the last column), then both do the same:

| Where | What people see | Order to add |
|---|---|---|
| `services/messages.ts:1017` `loadAttachments` | order of the pictures in a message | `id` |
| `routes/messages.ts:1969` reactions of a page (the single-message path, `services/reactions.ts:126`, orders by `created_at`) | order of the reactions under a message, "first five" | `created_at, user_id` |
| `routes/messages.ts:1961,1965` mentions | `mentionedUserIds`, `mentionedRoleIds` | `user_id`, `role_id` |
| `routes/messages.ts:2910` who reacted | the names in the list; the ids were ordered, the people are not | order of `userIds` |
| `services/mentions.ts:118,182` | the same lists in the event of a new message | id |
| `services/automod.ts:101` rules of a server | the list in the settings | `id` |
| `services/security.ts:99` banned words | which word is reported when two match at one place | `word` |
| `services/emojis.ts:45`, `services/stickers.ts:69` | a server's emoji and stickers in the picker | `id` |
| `services/dms.ts:397,421,438` | the people of a group DM | `user_id`, or when they joined |
| `services/members.ts:192` | a member's `roleIds` | `role_id` |
| `services/voice.ts:1154` | who is in a voice channel | when they joined |
| `services/bots.ts:115,503,535`, `services/reactionRoles.ts:51` | bots, commands, reaction roles | `id` |
| `services/roles.ts:357`, `services/channels.ts` lists | equals: two roles with the same `position` | then `id` |
| `services/supervision.ts:1481` | "matched words" in a notice to parents | `word` |

More of them in your area: every `.from(` without `.orderBy(` whose rows reach an answer. The
twin run sees such a difference only now and then; that makes these the worst ones.

`ORDER BY created_at` alone is not enough either: rows of one statement have the same time.

### 1.12 What a limit is

- `Math.ceil(ms / 1000)` seconds, also in `details.retryAfterSeconds`; the header is at least 1.
- Redis: `INCR`, `PEXPIRE` only at 1, refused when the count is *above* the limit; the refused
  call has counted. If Redis fails, everybody passes (`lib/rateLimit.ts:127`).
- The key is `zekktris:ratelimit:<name>:<key>`; `name` is `rl-<count>-<window>` where none is given. One
  key, one script text, in both programs.

---

## 2. Messages (steps 1 to 3 read, 5 reactions, 6 files, 7 sending)

### 2.1 Reading (`routes/messages.ts:1828`)
- `limit` as in 1.3. `around` together with `before`/`after`: issue at path `[]`, "around is
  mutually exclusive with before/after"; it is reported together with a too large
  `limit`, but not together with a `limit` that isn't a number (1.6).
- Ids above 2^63 are refused by the schema here, so nothing reaches Postgres.
- Order: 1.11. Aggregated reactions are grouped by the first time an emoji appears.

### 2.2 Reactions (`routes/messages.ts:2570-2920`, `services/reactions.ts:22`)
- The emoji is decoded **twice**: by Hono and again with `decodeURIComponent`. A `%` in it
  (`/reactions/%25/@me`) throws `URIError`, a 500. `%252F` ends up as `/`. Fault of Node (11.4);
  one decoding in both.
- Two limits: 64 code points in the schema (400 with issues), then 64 **bytes** of UTF-8 in the service (400 `BAD_REQUEST`, "emoji must be 1..64 bytes"),
  after the sign-in, the channel and the message were looked up. 33 emoji pass the first and fail the second. No other check: `hello` is a valid
  reaction, `❤` and `❤️` (with U+FE0F) are two different ones. Don't normalise.
- Doubled: `ON CONFLICT DO NOTHING`, no event the second time, the answer is the same.

### 2.3 Sending (`routes/messages.ts:635`)
- No validator: the checks are in the handler, so the order is mute, channel and membership, **then**
  the body. A bad body to a foreign channel is 404, not 400.
- A JSON body is read whatever the content type says; broken JSON is `{}` and ends as
  "Message must have content or attachments".
- `attemptId` of a wrong type or length is dropped silently (`.catch(undefined)`), `nonce` of a wrong
  type is refused. A `nonce` with a character outside printable ASCII is not stored but still
  goes back in the event.
- Empty means `trim() === ''` in JavaScript's sense: a message of one U+FEFF is empty,
  one of U+0085 is not. The text itself is stored untrimmed.
- `durationHours` may have a fraction (`number()` without `int()`, `routes/messages.ts:155`); the end is `now + hours * 3600000` cut to a
  whole millisecond. Options are compared after trimming, letter by letter (`A` and `a` differ).
- A poll's or an attachment's texts run through 1.6: `.max(80)` comes before the trimming in
  `services/polls.ts:72`, so 81 characters with a space at the end are refused.

### 2.4 Files with a message (multipart)
Measured with the real reader (`middleware/multipartCompat.ts` on Node 26):

| Part | Node |
|---|---|
| `filename="ü😀.png"` in UTF-8 | kept |
| byte `FC` (Latin-1 ü) | U+FFFD, not refused |
| `filename="a%22b%0D%0A%41.png"` | only `%22`, `%0D`, `%0A` are decoded: `a"b\r\n%41.png` |
| `filename="a\"b.png"` | 400 "Malformed multipart body" |
| `filename=a b.png` without quotes | `a` (see 11.6) |
| `filename="x.png"; filename*=UTF-8''%C3%BC.png` | `ü.png`, the second one wins |
| `filename=""` | a file with the name `""`; not "no file" |
| file without `Content-Type` | `text/plain` |
| `Content-Type: IMAGE/PNG; Charset=X` | `image/png; charset=x`, all in lower case |
| lines ending in `\n` only; no closing `--XX--`; empty body | 400 |
| text before the first and after the last boundary; closing one without `\r\n` | fine |
| only `--XX--` | no fields, no error |
| the same name twice | a list; `payload_json`: the first; `files[0]`: the last |
| `payload_json` sent *with* a file name | counts as missing: `{}` |

- Names of the fields: `files[N]`, `thumbs[N]`, `files`. `files[007]` is 7. A field `files` gets the
  number of files so far, and may replace `files[1]`. The order in the message is by N, and
  `attachments[N]` in `payload_json` belongs to N, not to the position.
- The boundary: at most 70 characters, the whole header at most 256 bytes, else 400.
- The reader is `zk-app/src/form.rs`. It has this table as its test, and 60,000 random and damaged
  forms were read by both (`rust/tools/form-vectors.mjs`). Different on purpose: more than 200 parts,
  16 KB of lines above one of them or 8 MB of text in all are refused (Node has no limit there), and so
  is a part that says it is base64. Where one part has to be mended for an old Android app, Node reads
  the other parts more generously as well; Rust doesn't.

### 2.5 Nonces and "already sent"
- The advisory lock of slow mode takes two `int4`: the lowest 32 bits of channel and
  author, **with sign** (`BigInt.asIntN(32, id)`, `services/messages.ts:573`). `id as i32` in Rust is the same;
  `try_from` is not.
- Slow mode compares milliseconds and rounds seconds up.

### 2.6 Threads and posts (`routes/messages.ts:3260`)
- Name without a given one: whitespace (JavaScript's) to one space, trimmed, 50 UTF-16 units,
  or "New thread" if nothing is left. An emoji at the cut is stored as U+FFFD.
- A given name is 1 to 100 code points and is *not* trimmed: `" "` is a valid name.

### 2.7 Mentions (`services/mentions.ts:39`)
- `/<@!?(\d{1,20})>/g`, `/<@&(\d{1,20})>/g`; `<@7><@007>` is one person. An id of 20 digits above 2^63 goes
  to Postgres and makes the whole message fail with a 500 (PG); fault of Node (11.3). In Rust: skip it.
- `/(^|\s)@(everyone|here)(\b)/`: ASCII word boundary, JavaScript's whitespace.

  | Text | Node |
  |---|---|
  | `@everyoneé` | pings everybody |
  | `@everyone_x` | no |
  | `(@here)`, `x@here` | no |
  | U+FEFF before `@here` | yes |
  | U+0085 before `@here` | no |

- For AutoMod's "too many mentions" other patterns count (`services/automod.ts:465`): every
  occurrence, doubled ones too, `@everyone` anywhere, also inside words.

### 2.8 Search (`services/messages.ts:1516`)
- JavaScript's `trim()`, then `websearch_to_tsquery('english', …)`. An empty text with a filter finds
  everything the filter allows, without one an empty list.
- `q` over 200 code points is refused; nothing is cut.

### 2.9 AutoMod and the instance's banned words (`services/automod.ts:489-615`, `services/security.ts:86,211`)
The most delicate piece. Both are `new RegExp('\\b' + word + '\\b', 'i')`: word boundaries in ASCII, case
as in JavaScript without `u`. The third column was run, the last one follows from the crate's rules.

| Word | Text | Node | `regex` crate by default |
|---|---|---|---|
| `café` | `un café noir` | **no** | yes |
| `café` | `caféx` | **yes** | no |
| `слово` | `это слово тут` | **no** | yes |
| `c++` | `I like c++ a lot` | **no** | no |
| `c++` | `c++x` | **yes** | yes |
| `ask` | `aſk` | no | yes |
| `aßa` | `AẞA` | no | yes |

- So today no word that begins or ends with a letter outside ASCII is ever found in a normal
  sentence. For Russian, Greek or Arabic the filters do nothing. Fault of Node (11.5); decide what is right,
  change it in Node first, then port that.
- No regular expression is needed: find the word with folded letters, then look at the
  character on each side. `same_letter`: equal after `toUpperCase()` of each UTF-16 unit, unless that gives more
  than one unit or turns a non-ASCII letter into an ASCII one.
- The banned words are tried on the text, then on `foldForWordMatch(text)`: invisible characters out,
  NFKC, invisible characters out again (`lib/validation.ts:240`). `ﬁ` becomes `fi`, `Ａ` becomes `A`. The word that is
  reported is the leftmost, then the first in the list.
- AutoMod's list has a budget of 100 ms per message and a time account per person
  (`automodBudget.ts`), in the memory of one process and in *milliseconds of that machine's work*.
  Rust is faster, so it lets more through; no story can compare it.
- Audit entry: the first 80 units and `…` (`services/messageGates.ts:159`), into `jsonb`. With an emoji across the cut
  Postgres refuses the entry, and Node swallows the error: the entry is missing (PG). Use `cut16`.
- **Patterns that people stored** (`regex_pattern`, off today): the plan wants to bring them back with the
  `regex` crate. They were written for JavaScript. What doesn't compile (look-ahead, `\1`, `\/`,
  `\u00e9`, `[^]`, `{` alone) must be shown to the server's owner, and what compiles may
  mean something else (1.2). Neither mode of the crate is JavaScript: with Unicode on `\d \w \b \s i` mean more, with it off `.` is a byte.
  Translate the pattern first (`\d` to `[0-9]`, `\w` to `[0-9A-Za-z_]`, `\b` to `(?-u:\b)`, `\s` to the list in 1.2), and give each a
  size limit (`size_limit`): `\w{1000}{1000}` costs memory, not time.

### 2.10 Link filter (`services/automodLinks.ts:61`)
- Hosts are runs of ASCII letters, digits, `.` and `-`; the file's header has the rules. All positions are ASCII,
  so byte offsets are fine. `\S*` after the slash is JavaScript's whitespace (U+0085 belongs to the path).
- The pattern is `trim().toLowerCase()`; the limit of 253 is in units, equal to bytes here.

### 2.11 Read states, scheduled, disappearing
- `scheduledFor` as in 1.6 (`datetime()`), stored with three decimals: `.1239Z` becomes `.123`.
- The queue sorts by time in milliseconds, then by id as a number (`services/scheduledMessages.ts:241`).

### 2.12 Link previews (`services/embeds.ts`, `services/htmlMeta.ts`, `lib/mediaProxyUrl.ts`)
- Links: `/https?:\/\/[^\s<>"]+/gi`, then one after the other of `.,;!?)` is cut off the end; at most five, each once.
- `new URL()` is the WHATWG parser. The `url` crate is the same standard: `http://1.1` is
  `1.0.0.1`, `http://0x7f.1` is `127.0.0.1`, `http://[::ffff:127.0.0.1]` is `[::ffff:7f00:1]`, `http:\\x.y\z` is `http://x.y/z`. Don't write your own; the
  check against private addresses hangs on it. It is missing from the plan's list of crates.
- The page: bytes to UTF-8 with U+FFFD, **the first `MAX_PARSE_CHARS` UTF-16 units**, no other character set. Entities are
  decoded with `&amp;` first, so `&amp;lt;` becomes `<` (`services/embeds.ts:239`). Copy the order.
- Cut texts end in `…` at `max - 1` units, stored in `jsonb`: with half an emoji Postgres refuses the
  whole list, and the message has no preview (PG). Use `cut16`.
- Both ask for `gzip, deflate`; Node asked for `br` as well before. If a server sends that all the same, Node unpacks
  it, and in Rust there is no preview.
- `Location` is UTF-8, although Node reads headers as Latin-1: `/ü` becomes `/%C3%BC`, not `/%C3%83%C2%BC`.
- Rust has 4.5 s for all of it. Node has 5 s, and the time for looking up the names.
- `encodeURIComponent` leaves `! ' ( ) * ~ - _ .` as they are. The signature in
  `lib/mediaProxyUrl.ts:50` is over the text *before* it, the first 16 bytes of the HMAC in base64url. Both programs
  sign and check each other's, so a doubt here breaks every picture in old messages.
- Every message sent gets `embeds: []` at the end, not `null`, when it has no link.

### 2.13 File names and `/cdn` (`services/uploads.ts:413`, `routes/cdn.ts`)
- `sanitizeFilename`: what is after the last `/` or `\`; a *run* of control characters and `<>:"|?*\/` becomes one
  `_`; dots at the start become one `_`; `trim()`. `..\..\a<>b.png` is `a_b.png`, `...x` is `_x`, ` .x` is `.x` (the dots go before the trimming), `a/` and `"  "` are `untitled`.
- The address is `encodeURIComponent(name)`: `photo (1).png` is `photo%20(1).png`. It is compared **as text** with
  `users.avatar_url` and others (`routes/cdn.ts:200`); percent-encoding brackets as most crates do, finds nothing.
- Long names: at most 254 bytes in UTF-8, cut before what tells the kind (`.png`, `.mov.zke`), never in
  the middle of a letter (`shortened`). Linux takes 255 bytes, a Mac more: a test on a Mac doesn't show it.
- `Content-Disposition` gets the name as it is (`routes/cdn.ts:132`). With a character above U+00FF Node cannot set
  the header (`TypeError: Cannot convert argument to a ByteString`); see 11.7. Characters between U+0080 and U+00FF go
  out as one byte.
- The file's folder comes from the id and the key; the *name* on disk is the sanitized one, looked for as a
  decoded path segment. Compare bytes, no normalisation (a Mac's NFD name stays NFD).

---

## 3. Servers (steps 2, 3 and 5; backup of a server 5)

### 3.1 Names and descriptions (`lib/validation.ts:97-378`)
Three different cleanings; every field uses one of them:

| Function | Takes out | Used for |
|---|---|---|
| `stripUnsafeChars` | control characters except tab and `\n`; U+200B-200D, FEFF, 2060; bidi U+202A-202E, 2066-2069. `\r` goes too. **No trim** | bio, custom status, topic, descriptions |
| `cleanNameText` | everything invisible (`\p{Cf}`, default-ignorable, U+2800, controls) but keeps the flags of England, Scotland and Wales, U+200C/D and variation selectors; then its own trimming of the edges | names of servers, roles, channels, webhooks, people, nicknames, tags |
| `normalizePetName` | a third list | pets |

- `stripUnsafeChars` takes out U+200D, so 👨‍👩‍👧 in a bio falls apart into three people. That is how it is today.
- A name may be 1024 code points *before* cleaning (first refusal, "String must contain at most 100
  character(s)", still the text of zod 3) and 100 after (second refusal, zod 4's text). Two
  messages for "too long"; both are wanted by the twin run.
- `trimNameEdges` looks at UTF-16 units, but only at units that are whole characters.
  In Rust with `char`s it is the same, if `\p{M}` before a joiner is looked up by character.
- "Cannot be blank": nothing left after taking out whitespace, marks and invisible characters. `\u{301}\u{301}` is
  blank; U+2800 alone is "too short", since it was taken out before.
- `EMOJI_REGEX` has `\p{Extended_Pictographic}`: `©`, `®`, `™` count as emoji and are refused in a display name; digits don't.
- The `regex` crate has all these classes; Rust's standard library has none. Generate the ranges from Node into `js.rs`
  instead of pulling in the crate with its tables for this.

### 3.2 Permissions (`lib/validation.ts:364`)
- Text of up to 20 digits or a whole number up to 2^53. `99999999999999999999` passes the check, and what reaches the
  column is above 2^63: 500 (PG). With `u64` parsing it is refused earlier. Intended difference, 400.
- In the answers permissions are text, never numbers.
- The checks are `(a & p) === p` on whole numbers of any size; `ADMINISTRATOR` first. With `i64`: the same up to bit 62.

### 3.3 Order and positions
- Lists sorted in JavaScript are sorted by one key, and equals stay in the order Postgres gave
  (`services/guildBackup.ts:180,192`: roles and channels by `position`, no order in the statement). Rust's `sort_by_key` is stable
  too; `sort_unstable` isn't. The order underneath is the problem, see 1.11.
- `services/channels.ts:487` sorts ids as numbers for the locks. `channels.ts:812`: roles before members, then by id.

### 3.4 Discovery (`services/discovery.ts:111`)
- `ILIKE '%' + q + '%'` with `q` as it is: `%` and `_` typed by people are wildcards, `\` takes the meaning from the next
  character, at the end from our own `%`: `abc\` finds only what ends in `abc%` (PG). Somebody who "cleans" this in Rust finds other
  servers than Node; see 11.8. Only `services/uploads.ts:1002` escapes them.
- `offset` through `z.coerce.number()` as in 1.3.

### 3.5 Backup of a server (`services/guildBackup.ts`; in Rust `zk-app/src/backup.rs`)
- `permissions`, `allow`, `deny` are `/^\d+$/` without an upper bound, then `BigInt`: 1.4.
- Pictures are read with `Buffer.from(x, 'base64')`: never an error; it skips what isn't base64, takes `-_` too, stops at the
  first `=`. Use `base64_lenient`.
- The channel one lands in is the first by `position`, then by key as JavaScript compares text, which is by
  UTF-16 units: `🌷` comes before `\uffee`, by bytes it is the other way round.
- What is in a file twice (two roles for everyone, a key, a channel's exception for a role) is refused. A
  role that anybody may take and that has power, in itself or through an exception in the file, is brought
  in without the mark.
- A picture of more than 2.5 MB is left out of the file: with two of them and all the rest it stays below the
  8 MB that may come back. So is one whose address isn't one that we gave out.
- The export is a JSON file people keep. Its `format`, `version` and all keys stay.
- The name in `?name=` is checked like any server's, before the file is. The names and texts in the file are
  put right instead of refused, but for that of the server and what is too long even for the schema.

### 3.6 AutoMod rules, invites, audit log
- AutoMod's patterns are stored as sent; trimming happens when they are used.
- Audit entries are `jsonb` and shown as they are: `changes: input` in `services/automod.ts:198` stores the *whole* patch
  that came, `actorId` among it. `bigint` becomes text, fields that weren't sent are missing (`services/audit.ts:53`).
- Invite codes: `randomInt` over the alphabet (`lib/ids.ts:17`), no modulo. `rng.random_range` does the same.


### 3.7 Whole numbers that Postgres cannot hold
`z.number().int()` allows up to 2^53, `integer` columns end at 2^31. Without a `max` a large value is a 500 (22003) (PG):
`threshold`, `windowSeconds` (`routes/guilds.ts:1719,1732`), `color` and `position` in a backup (`routes/guilds.ts:314,338`), an
embed's `color` is safe (`jsonb`). In Rust `i32::try_from` fails earlier. One answer for both: 400.

---

## 4. Direct messages, friends, pokes, pets, streaks, achievements (step 4)

- **Encrypted text**: `/^zkE2EE\/\d+:/` (`services/messageGates.ts:29`): ASCII digits, at the very start. What it decides: previews in
  notifications, supervision, forwarding. The test is on untrimmed text.
- `publicKey` (`routes/users.ts:255`): 40 to 64 of base64 with `=` anywhere. It is never decoded; keep the text.
- **Pet names** (`packages/shared/src/pets.ts:109`): in this order: list of invisible characters out, whitespace runs to one space, trim; nothing left without
  U+200C/D: refused; more than 24 *code points*: refused (24 emoji are fine, 25 aren't); any control character left, U+0085 too: refused.
- **Invisible characters in the source.** `services/pets.ts:384-387` puts U+2060 (word joiner) after `\`, `]`, `<` and `@`, and before the `/` of
  `zkE2EE/`, so that a name can't make a mention. In an editor the replacement looks like `'$&'`, `'<'`, `'@$1'`. Write `\u{2060}`. The emoji in
  `services/achievements.ts` and the poke texts (`packages/db/src/schema/messages.ts:617`) have a U+FE0F that doesn't show either: copy strings by
  machine, never by typing. 28 messages have typographic `’ — …` in them.
- **Order of a pair**: `dm:<smaller id>:<larger id>`, compared as numbers (`services/dms.ts:134`), under
  `hashtext` (32 bits), while most other locks use `hashtextextended(…, 0)` (64 bits). 10.4 has all of them.
- **Achievements**: numbers in the texts with commas (`tier.toLocaleString('en-US')`, `1,000`), marks as `1k` from 1000 on (`${tier / 1000}k`: 2500 would be
  `2.5k`). Sorted: earned first in their order, then by `value / goal` as a double, highest first, equals in their order. For others: earned as
  they are, then by name in UTF-16 order, then by goal, all values 0 (`routes/users.ts:164`).
- Days are counted `AT TIME ZONE 'UTC'`, "between 1 and 5 AM" in the zone of the connection (1.10). Copy the statements.
- `lower(username) = $1` with JavaScript's `toLowerCase()` for `$1` (`routes/users.ts:1886`). Names are ASCII, so both agree.
- Friend request by name: one `@` at the start is cut off *before* the second trim: `"@ ann"` finds `ann`.
- The cursor of saved messages is `<ISO time>_<id>` (`routes/users.ts:2203`), read with `new Date()`: `1_5` is valid and means January 2001. Accept
  what we print, answer the rest with "Invalid cursor", path `["cursor"]`; a note as an intended difference.
- `guildIds` in the order of servers and in folders stay text: `"007"` is kept, or dropped because it isn't among the ids as text (`routes/users.ts:709`). Compare text with text.
- **The list of mentions** (`routes/users.ts:803`) replaces `<@id>` by names with `/<@!?(\d+)>/g`, no upper bound: 11.2. `<@007>` becomes `@user` there,
  since `"007"` isn't the key `"7"`.
- Voice settings (`routes/users.ts:1390`): any object whose `JSON.stringify` is at most 32,768 *units*. Measure what Rust would write (`5` not `5.0`), not
  what came in.

---

## 5. Accounts and family (step 8)

- **Mail addresses**: `trim()`, `toLowerCase()`, then the pattern. `\u{212A}elvin@example.com` is stored as `kelvin@example.com`. `jörg@…` is refused.
  The old rows were made by the same rule; an address that Rust lowers differently is another account.
- "Reserved" domains (`lib/validation.ts:47`): dots at the end are ignored, `invalid`, `localhost` and `bots.zekktris.local` with subdomains.
- **Passwords** go to scrypt as UTF-8, exactly as typed: no trim, no normalisation (`ä` as one or two code points are two passwords; the
  iPhone and a Mac may send different ones; nobody should "fix" that). Signing up asks for 8 to 200 code points, signing in takes 1 to 1024, so
  passwords from the old way of counting go on working. Format in 10.1.
- **Every sign-in takes 16 MB for the hash.** Node never does more than four at once (its thread pool); Tokio's `spawn_blocking` starts up to 512: 8 GB. Put a
  semaphore around scrypt (as many as cores, at most 4). The plan's "under 60 MB" holds only without a sign-in.
- Unknown account: a hash is made anyway (`verifyAgainstDummy`), so that the time doesn't tell. Keep it, also for bots' `bot-account-no-password-login`.
- **2FA** (`services/twoFactor.ts`): spaces inside the code are fine (`123 456`), `[0-9]{6}` only. Steps are tried in the order -1, 0, +1; the first that fits is stored,
  and it has to be larger than the last one. Base32 without padding, a recovery code from 10 random bytes, `XXXX-XXXX-XXXX-XXXX`; when read, `-` and whitespace go, then
  upper case. `otpauth://`: the label with `encodeURIComponent` (`Zekk%20tris%3Ajo'n%40x.y`), the query with `URLSearchParams` (`Zekk+tris`).
- **Codes for another device**: O becomes 0, I and L become 1, everything outside `0-9A-Z` goes (`ab-cd oi1l 9é` is `ABCD01119`). The device's name: only printable ASCII, 48
  characters, *not* trimmed again after the cut.
- **Quick sign-in code**: 8 random bytes, big-endian, modulo 10^16, 16 digits with zeros in front.
- **Date of birth**: exact issues for a bad one: `2010-1-1` gives "Enter your date of birth." *and* "Enter a valid date of birth."; `2026-02-30` gives the second one *and* "You must be at
  least 13 years old…"; the four rules all run (measured).
- `Accept-Language`: the first entry up to `,` and `;`, only if it looks like `de-DE`; `en_US` and `*` give null.
- "Same network" (`sameNetwork` in `auth/device-login-store.ts`): the first three numbers of IPv4, also of one that is wrapped (11.19), the first 48 bits of IPv6. An intended difference: what is no
  address at all (`1.2.3.400`) has no network in Rust, while Node reads some of that. No proxy writes such a thing.
- **Sign-in tokens** (`lib/jwt.ts:68`): the order of the checks decides between `TOKEN_EXPIRED` (the app gets a new one) and `TOKEN_INVALID` (it signs out): three parts, signature as
  *text*, `alg`, `crit`, then issuer and audience, and only then the time. Expired with a wrong audience is INVALID. `exp <= now` is expired, no leeway. A crate with a leeway of 60 seconds
  (`jsonwebtoken`'s default) or one that checks the time first is wrong. A signature with `=` at the end is INVALID.
- Passkeys (`lib/webauthn.ts`): `fromBase64url` is the one strict decoder (value or value with padding, no other spelling). The checks throw plain errors, which become one 400; the texts are only for the log.
  A counter that is not higher is refused only if one of both is above 0. `aws-lc-rs`, like OpenSSL, takes any 32 bytes for a key of Ed25519. Whether they are a point, and not one for which anybody can
  make signatures, both servers look themselves; whether a signature fits is never our own arithmetic. What Node says to 2,000 messages, keys and signatures is recorded (`rust/tools/passkey-vectors.mjs`).
- **Words parents watch for** (`services/supervision.ts:1364,1478`): split at `,`, `trim()`, `toLowerCase()`, 1 to 64 *units* each (longer ones are dropped without a word). Found *anywhere* in the text
  (`includes`, no word boundary), both in lower case; an edit only counts for words that weren't there before. All that were found, joined with `, `, 200 units.
  At most 500 for each child; of a request for which there isn't room none is added.
- **A second guardian** needs the yes of the first: until then the link stays `pending`, with `agreed_at`. That counts only while somebody holds; nobody becomes a guardian because
  another one leaves. Whoever says yes has to be one until the commit (`STAY` in `family/links.rs`). Not my child, nobody waits, holds already, ran out: one and the same 400.
  One who is banned for good is waited for by nobody (`has_a_say!`), but is still one of at most two. Both count whatever the child's age says: it may not be its real one.
- **After 30 days without an answer** what a child has asked for, and what waits for a guardian, is no different from none (`ran_out!`): every query that reads what is `pending` has to say so. What an adult
  has asked for stays.
- **A server that a guardian blocks** wins over every way in: each takes the lock `member:` first and only then looks (`is_kept_out`), as blocking does, which takes the child out in the same transaction.
  So whoever comes last finds the other. A new way in needs both. A child stays in a server of its own, until it hands that over: then it goes, in the same transaction.
  Its bots go with it, and what its webhooks send is refused like after a ban. A yes that lifts a block does so after the join: the other way round clashes with the deletion of the account.
  A server that neither of the two can know of is a 404, the same as none at all: else its id would tell its name.
- **What a guardian reads of a chat** (`routes/family.ts`): deleted and disappeared messages too, as they were. No other list shows them. A flag of another family is not found, like one that doesn't exist.
- Mails (`lib/mime.ts`, `services/email.ts`): subject in encoded words of at most 39 bytes, cut between characters; quoted-printable with 76 per line, spaces at the end of a line as `=20`; `Date` from
  `toUTCString()` with `+0000` in place of `GMT`; host names through `domainToASCII` (the `url`/`idna` crates). `maskEmail` keeps the first *code point*.

---

## 6. Voice (step 5), push (4), webhooks and bots (7)

### 6.1 LiveKit (`lib/livekit.ts`)
- Its answers may leave out every field that is zero, name fields in `snake_case` or `camelCase`, send `int64` as text and enums as a name or a number. `read()` handles all of these; a derived struct with
  required fields fails on an empty room. `#[serde(default, alias = …)]` on each.
- Tokens: fields that aren't set are left out, never `null`; `canPublishSources` in lower case. An empty list means "everything" to LiveKit, so it is refused.
- Room names `g<guild>-c<channel>` and `dm-c<channel>`, ASCII digits.

### 6.2 Notifications
- Text is cut at `PUSH_BODY_MAX - 1` units and `…` (`services/messagePush.ts:176`); with half an emoji `JSON.stringify` writes `\ud83d`, which Apple and Google get as it is. `cut16` gives U+FFFD: an intended difference.
- Whether an encrypted text goes along depends on its length in units, plus the picture's address and a fixed number.
- The size limits of Apple (4096) and Google are on the **bytes of our JSON**. What is dropped, and in which order, is in `services/pushBudget.ts`. Compare a payload just above and below the limit; a different way of writing the
  same JSON (order of keys doesn't matter, spaces do) moves the limit.
- Keys from the settings: `\n` typed as two characters becomes a line break, and the whole may be base64 (`services/apns.ts:58`, `fcm.ts:45`).
- Web Push: only hosts on the list (`services/push.ts:616`), tested on the text of the address as zod gives it back (1.6), not on `new URL().href`.
- ES256 signatures are the 64 raw bytes, not DER (`ring`: `ECDSA_P256_SHA256_FIXED_SIGNING`).
- The number on the app icon (`unreadBadgeCounts` in `services/readStates.ts`) counts mentions in a channel that the person can no longer see; the app's own lists leave it out. To ask for everyone's channels with every push would
  cost Node too much. Here it is known already: leave them out.

### 6.3 Incoming webhooks (`routes/webhooks.ts:285-405`)
- The schema's limits (2000, 4000, 256 …) are code points, the 50,000 and the cut at 2000 are units.
- Everything may be `null` or missing. `content` of spaces only counts as missing, then `msg`, then `text`, with `**title**\n` in front, cut at 2000 units; then `monitor`/`heartbeat` (`status` 1 or 0 exactly, `1.0` too).
- At most 10 embeds, and 50,000 units together: the first one that doesn't fit ends the list (`break`, not `continue`).
- Links must begin with `http://` or `https://` after `trim()`, any case; no `new URL()`.
- `avatar_url: null` beats `avatarUrl: "…"`: asked is whether the key is there, not whether it has a value.
- Limits are taken after the body was checked and *before* the token.
- Answer: 204 without a body.

### 6.4 Bots
- Signature: HMAC-SHA256 in hex over the bytes of the JSON that is sent (`services/bots.ts:348`). Sign the same bytes that go out; any order of keys is fine.
- Headers with the event's name; the token is looked up by its hash in hex.

---

## 7. Admin, storage, backups, jobs (step 9), settings (B)

1. Search in `ILIKE '%…%'` without escaping (`routes/admin.ts:510,1500`): as in 3.4.
2. `DELETE /security/words/:word` decodes twice like reactions (`decodedAgain`, `js::decoded_again`): what can't be decoded again is the word itself, so that one with a `%` can be removed, too.
3. Storage list: equals in the order of their ids, as numbers; sizes are plain numbers; `lastIndexOf('.')`, so `.zke` has the format `zke` and a file without a dot has `null`. `mtimeMs` whole milliseconds.
4. Backups: `takenAt.localeCompare` on ISO times equals the order of bytes (`services/backupSnapshots.ts:91`). File names `zekktris-YYYYMMDD-HHMMSS.tar.gz`.
   All servers in one file (`services/instanceBackup.ts`): 3.5 for each, but a server's name is put right, too, for nobody can be asked for a better one. 1,000 of them at most, the oldest, and
   `truncated` says that there are more. Whatever its content type is, the file is read as JSON. One that can't come back is an entry with `ok: false`, and the others come back.
5. `MAX(last_used_at)` in raw SQL comes as Postgres's text and goes through `new Date()` (`routes/admin.ts:554`).
6. Real fractions in answers are rare (the measurements on the admin's pages; a voice message's `durationSeconds` is whole). They are printed by `js::print`: `0.1 + 0.2` is `0.30000000000000004` in both, `5` never `5.0`.
7. `/metrics`: numbers as `String(n)`, lines ending in `\n`, `text/plain; version=0.0.4; charset=utf-8`.
8. Settings (`env.ts`): `Number('')` is 0, so `PORT=` (empty) is refused, not 3000, while the ones in `emptyAsUndefined` take the default; `TRUST_PROXY` is only true for `true` and `1`; `STREAK_WARN_ENABLED` is only false for `false` and `0`, so `no` means yes;
   `APNS_PRODUCTION` knows `no` and `off`. `zk-core` reads the same file; a setting that means something else in the other program is the worst kind of difference. One table, tested against `envSchema`.
9. A ban ends as JavaScript counts months in UTC (`setUTCMonth`): one month after 31 January is 3 March. A month of a tier is 30 days.
10. The log: one JSON object per line, `ts` first. An `Error` in Node's log has the message of the database with values in it; the plan forbids that for Rust, good.

---

## 8. Areas that write what the other program reads later

The gateway's specification (it comes into the repository with step A) covers the bus. Besides: `jsonb` columns are read by both. `tokio-postgres` with `serde_json` refuses nothing Node wrote, but `null` inside `jsonb` (`'null'::jsonb`) and SQL `NULL` are two things: Drizzle writes SQL NULL for
`null` (`embeds`, `changes`, `metadata`), Rust's `Json(Value::Null)` writes `'null'`. Then `IS NULL` in a statement is false. Use `Option<Json<T>>`.

## 9. Regular expressions that see text from outside

302 patterns stand in the code. Without settings, start-up, mail and Redis protocol and answers of our own programs, 158 are left. **There is no
back-reference anywhere.** Four have a look-around; the crate refuses to build them:

| Pattern | Where | In Rust |
|---|---|---|
| `^(?!.*\.\.)[a-z0-9_.]+$` | `packages/shared/src/constants.ts:20` (user names) | bytes are in the class, not empty, no `..` |
| `;[ \t]*(name\|filename)…(?=;\|$)` `gi` | `middleware/multipartCompat.ts:229` | a small parser, 2.4 |
| `^(\/cdn\/\d+\/)[A-Za-z0-9_-]{22}(?=\/)` | `middleware/index.ts:66` (log) | split at `/` |
| `^0+(?=.)` | `lib/request.ts:102` (address) | `trim_start_matches('0')`, or `0` if nothing is left |

(zod's own patterns for `email()` have look-aheads too, see 1.6. `env.ts:517` has look-behinds, only for settings.)

**These need care** (the letter says what of 1.2 bites: S whitespace, W word boundary, I the `i` flag, L lines, U UTF-16 units, P Unicode classes):

| Pattern | Where | |
|---|---|---|
| `(^\|\s)@(everyone\|here)(\b)` | `services/mentions.ts:41` | S W |
| `\b` word `\b` `i` (built) | `services/automod.ts:556` | W I |
| `\b(` words `)\b` `i` (built) | `services/security.ts:89` | W I |
| `https?:\/\/[^\s<>"]+` `gi` | `services/embeds.ts:74` | S; `ſ` in `httpſ` doesn't match in Node |
| `\S*` `y` | `services/automodLinks.ts:47` | S |
| `[^\uD800-\uDFFF]+` | `services/automod.ts:489` | U: upper case for everything but emoji and other characters above U+FFFF |
| `\s+` | `routes/messages.ts:3262`, `routes/auth.ts:487`, `services/email.ts:251`, `services/twoFactor.ts:72,119`, `packages/shared/src/pets.ts:113` | S |
| `[\s-]` | `services/twoFactor.ts:230` | S |
| the four classes with `\p{…}` | `lib/validation.ts:120,125,135,139,240,258` | S P, 3.1 |
| `^(content-disposition[ \t]*:)(.*)$` `gim`, `;\s*boundary=…` `i` | `middleware/multipartCompat.ts:234,164` | S I L |
| `^(?:"((?:[^"\\]\|\\[^])*)"\s*\|([^<>]*))<([^<>]*)>$` | `lib/mime.ts:77` | `[^]` is "any character": `(?s:.)` |
| `^\/cdn\/\d+\/(.+)$` | `services/guildBackup.ts:139` | `.` |
| `^image\/`, `^video\/`, `\.zke$`, `^https?:\/\/`, `^(https?:\/\/\|\/cdn\/)`, `multipart\/`, `^image\/(jpeg\|png)$`, `^[aeiou]`, all `i` | many | I: compare ASCII letters without case (`eq_ignore_ascii_case`), that is exact |
| `[\w-]`, `[\w+/-]` | `lib/webauthn.ts:177`, `lib/webPush.ts:87,125` | `\w` is ASCII |

**The other 114 are plain**: ASCII classes and anchors, or a fixed text. The only trap is `\d` (ASCII). `^\d{1,20}$`, `^\d+$`, `^[0-9]+$` are 1.4;
`^#[0-9a-fA-F]{6}$`, `^fldr_[A-Za-z0-9_-]{4,40}$`, `^[A-Za-z0-9_-]{22}$`, `{43}`, `^[a-z0-9_]{2,32}$` (emoji names), `^[a-z0-9_-]{1,32}$` (bot commands), `^[A-Za-z0-9+/=]+$` are one line of code each.

Replacing: `'$&'`, `'$1'` in a replacement text are special in JavaScript, `$1` and `${name}` in the crate (`$1a` is the group named `1a` there).
All patterns are built once and hold no state, but those with `g` or `y` used with `exec` do (`automodLinks.ts`); in Rust positions are passed along.

---

## 10. Formats both programs read and write

### 10.1 Secrets

| What | Exactly | Where |
|---|---|---|
| Password | `scrypt-v1$<salt, 32 hex>$<key, 128 hex>`, N 16384, r 8, p 1, 64 bytes; hex in lower case, upper case is read too | `auth/passwords.ts:20` |
| Bot's password | `bot-account-no-password-login`: three parts missing, so always wrong | `services/bots.ts:34` |
| Encrypted field | `enc:v1:<iv>:<tag>:<text>`, AES-256-GCM, 12 and 16 bytes, base64url without padding, no extra data. Anything without the prefix is plain text and is returned as it is. Old keys are tried in turn | `lib/fieldCrypto.ts:45` |
| The key for it | 64 hex digits, else base64 read leniently (both alphabets, with or without `=`), must give 32 bytes. 64 hex digits are *also* valid base64: hex first | `lib/fieldCrypto.ts:59` |
| Access token | JWT HS256, header `{"alg":"HS256","typ":"JWT"}`, `sid`, `sub`, `iat`, `exp`, `iss: zekktris`, `aud: zekktris-web`; ids are text | `auth/tokens.ts:54` |
| Token of the share sheet and Siri | the same with `upl: true`, `aud: zekktris-intents` | `auth/tokens.ts:134` |
| Refresh token | 32 bytes base64url; stored: SHA-256 of token, then `JWT_REFRESH_SECRET` as UTF-8, hex. The pepper comes *after*, it is no HMAC | `auth/tokens.ts:196` |
| Replaced refresh token (Redis) | key SHA-256(`zekktris.refresh-replay.v1` + old token); extra data SHA-256(user agent or `''`); base64 **with padding, standard alphabet** of iv, tag, text | `auth/refresh-replay.ts:419` |
| Bot token | prefix + 32 bytes base64url; stored SHA-256 hex over the whole text with the prefix | `services/bots.ts:39` |
| Webhook token | 24 bytes base64url, stored as it is | `services/webhooks.ts:60` |
| Mail links, password reset | 32 bytes base64url, stored SHA-256 hex | `services/emailVerification.ts:49`, `passwordReset.ts:31` |
| Decline a call | `v1.<user>.<channel>.<caller>.<ms>.<exp>.<sig>`, key HMAC(`JWT_SECRET`, `zekktris/call-decline/v1`) | `auth/callDeclineToken.ts:36` |
| Picture proxy | first 16 bytes of HMAC, base64url, key HMAC(`JWT_SECRET`, `zekktris/media-proxy/v1`) | `lib/mediaProxyUrl.ts:44` |
| Guardian's invite | first 8 bytes of HMAC big-endian `>> 2` as a number, key `…/guardian-invite-handle/v1` | `services/supervision.ts:122` |
| Bot events | `X-Zekktris-Signature`: HMAC-SHA256 hex, key the *text* `zkbsec_…`, not its bytes. Stored as an encrypted field: `zkbsec_` and 24 bytes in hex | `services/bots.ts:317-391` |
| Purge proof | SHA-256 hex of the text | `services/dms.ts:565` |

- User agent for the extra data: the 512 units of `getUserAgent`, Latin-1 bytes turned into characters and then hashed as **UTF-8** (1.7). With an `é` in it a careless port
  cannot open what Node sealed, and the person is signed out when an area moves.
- Make a file of examples with Node (fixed key, fixed random bytes), one per row, and read *and* write each in a Rust test. This is the one place where the twin run is
  blind: both sides start with rows they wrote themselves. Stories for it need rows written by the *other* program.

### 10.2 Ids
`(ms - 1704067200000) << 22 | worker << 12 | sequence`. The worker number is leased (`cluster.ts`); two programs with the same number make the same ids.
The ids are also an order: `id > marker` decides what is unread. Take the wall clock, as Node does, and wait if it goes back (`snowflake.ts`); a clock that only counts up from the start (`Instant`) drifts away from Node's.

### 10.3 Random codes
`randomBytes(n)[i] % alphabet.length` for sign-in codes (32 letters, no bias), `randomInt` for the others.

### 10.4 Locks
`side-by-side.md`, part I, has all of them with their text. Two things to get wrong: three use `hashtext` (32 bits: `dm:`, `supchild:`, `supparent:`), the others
`hashtextextended(…, 0)`; and slow mode takes two `int4`, the lowest 32 bits **with sign** (2.5).

---

## 11. Faults of Node that turned up

Fixed in Node on 2026-12-23, with a test each (`test/odd-input.integration.test.ts`,
`test/automod-blocklist.test.ts`, `test/text.test.ts`), so that the twin run doesn't hold up
a fault as the right answer. What the parts above say about these places is how it was before.

| | What Node does now |
|---|---|
| 11.1 | A body that isn't the JSON it says it is, or an empty one: 400 `BAD_REQUEST` with Hono's text (`Malformed JSON in request body`), not a 500 |
| 11.2, 11.3 | A mention counts only if `isSnowflake` (`packages/shared`) takes its number: up to 20 digits and below 2^63 |
| 11.4 | `decodedAgain` (`lib/text.ts`): decoded a second time for reactions and banned words, and left as it is where that fails |
| 11.5 | `wholeWords`: a word ends where no letter, mark, digit or `_` follows (`\p{L}\p{M}\p{N}_`), flags `iu`. AutoMod's quick search before it (`foldCase`) follows the same rule. `regex-lite` can't do it; `regex` with `(?i)` can, the edges are checked by hand |
| 11.6 | Left as it is: no app sends a file name with a space and no quotes |
| 11.7 | `filename="…"` in ASCII with `_` for the rest, then `filename*=UTF-8''…` with the real name |
| 11.8 | `likeLiteral` in every search |
| 11.9 | Ids go through `snowflakeSchema` or `isSnowflake`, integers have the column's bounds, permissions are below 2^63 |
| 11.10 | `cutText` never leaves half a pair: the emoji at the cut goes |
| 11.11 | zod 4's sentence everywhere |
| 11.12 | Every list has an order; the last key is always the id |

Found while step 6 was written, and mended the same way:

| | What Node does now |
|---|---|
| 11.13 | Whether a body is a form is asked exactly as Hono asks (`Multipart/Form-Data; …`). Before, one written with a capital letter went past all limits, and a small one could hold the process for many seconds |
| 11.14 | A name in `filename*=` that isn't escaped properly: 400 "Malformed multipart body", not a 500 |
| 11.15 | Names of files are cut by bytes (2.13), not a 500 from the disk |
| 11.16 | `/cdn/<id>/<key>/..%2F…` is 404, and nobody on the way may remember a file that isn't there |
| 11.17 | A server's file: 3.5 |

Found while step 8 was written:

| | What Node does now |
|---|---|
| 11.18 | Signing out, too, looks for the token before the last only if it can be one of ours (43 characters). There is no index on `sessions.previous_refresh_token_hash`, and nobody has to be signed in to ask |
| 11.19 | Two addresses like `::ffff:1.2.3.4` are one network only if the IPv4 ones in them are. Before, they all were, and whoever was asked to let a device in was told that it is close by |
| 11.20 | A second factor is switched on in one transaction that holds the account from looking at the secret until all is written, and beginning anew asks and writes in one step. Before, of two that confirmed at once each got codes to write down and only the last ones were good, and a secret that nobody had shown a code of could be switched on: its owner was locked out |
| 11.21 | After a session has begun, one more look at the account: is the password still the one that was checked, and are they neither banned nor gone? If not, the session ends and the answer is that of a wrong password. Before, whoever signed in with the old password while its owner changed it could stay: the change ends all sessions, but not one that is only about to begin |

And while calls were written:

| | What Node does now |
|---|---|
| 11.22 | Moving somebody tells nothing about a call that one can't see: `User is not in voice` for each of them. Before, anybody could find out who was in which call |
| 11.23 | Who of a group is told straight that somebody has hung up: the one with the lowest id, not whoever the database names first |
| 11.24 | Two devices of one person can come to a stage at once. Before, the second one got a 500 |

And while signing up was written:

| | What Node does now |
|---|---|
| 11.25 | Whoever may not have the name they want gets the use of their invite code back. Before, it was gone, and with a code for one person nobody could come with it any more |
| 11.26 | Whether the address or the name is taken is read from the name of the index. Before, it was looked for in the text of the error, and whoever wanted a taken name with `email` in it was told that their address is registered already |

And when the sign-ins were looked over once more:

| | What Node does now |
|---|---|
| 11.27 | A code for another device belongs to the session that has made it, and is good only as long as that is. And of several that are asked for at the same moment one is good. Before, all of them were, but only the last could be cancelled: another password, or signing out everywhere, left the others |
| 11.28 | Whoever is let in by a code, or by a yes on another device, stays only if that device is still signed in once their own session has begun (11.21 can't tell: the password is read after the code). And whoever ends all sessions looks twice: the second time also finds one that began during the first |
| 11.29 | Signing in with a passkey reads it together with the account, and a new passkey is stored only while the password is still the one that was asked for. A reset by mail can take all passkeys away. Before, one that was used or added in that moment got past it |

And while the staff's pages about people were written:

| | What Node does now |
|---|---|
| 11.30 | Of two admins who demote, ban or delete each other at the same moment, one stays: both accounts are held for that long, and the second has no rights any more. Before, nobody was left |
| 11.31 | A username, a birthday, a mute or a tier isn't written to an account that is deleted at the same moment |
| 11.32 | Whom somebody knows, whom they write with and the notes about them come in the same order each time |
| 11.33 | Whoever is banned is cut off right after their sessions have ended. Before, it came last, after the voice server had answered for them and each of their bots |

And while passkeys were moved:

| | What Node does now |
|---|---|
| 11.34 | How often a passkey has been used is compared and written in one step, and whoever finds it used or taken away in the meantime isn't let in |
| 11.35 | Somebody's passkeys come in the same order each time |
| 11.36 | A bot that wants to take a passkey away hears that this is for people, as with every other request about them. Before, it was asked for a password, which no bot has |
| 11.37 | A device has to ask for a fingerprint, a face or a PIN already when a passkey is made on it. Before, it only had to when somebody signed in |

And while its pages about the storage and the machine were written:

| | What Node does now |
|---|---|
| 11.38 | Of two that ask for the same work of the machine at the same moment, one has queued it. Before, it was done twice |
| 11.39 | A stored file is deleted under the lock of that file, and only if nothing shows it by then. Before, what came into use after the list had been read was lost |
| 11.40 | A picture that is made smaller takes the place of the old one only once the rows name it. If nobody knows how that ended, both files stay. Before, the old one went first, and with the database in trouble the picture was lost |
| 11.41 | A server in a file of all servers is looked at like one that comes alone: same limits, same kinds of channels, same addresses. Before, it was less closely, and what the database then refused ended as an error of ours |
| 11.42 | A file of all servers has all of them in it, or there is none. Before, a server that couldn't be read was left out without a word. A picture that can't be read is left out, as one that is gone |
| 11.43 | Such a file may have 100 MB when it comes back, not 8. And once it is there, which can take minutes, whoever sent it must still be an admin |
| 11.44 | If its version is another one, the answer repeats that only if it is a number |

And while its pages about servers, words and perks were written:

| | What Node does now |
|---|---|
| 11.45 | The servers in the list, and the people and servers that are new, come in the same order each time: the newest first, by their ids |
| 11.46 | How fast people may write, and what the perks are good for, is shown as it is now, whichever program has changed it. What each message needs of it may be 15 or 30 seconds old |
| 11.47 | A change of the settings with nothing in it changes nothing. Before, it ended as an error of ours |
| 11.48 | Words that nobody may write, the settings and the perks are changed only if whoever sent that is still an admin once all of it is there |
| 11.49 | No answer may be kept on the way unless it says so, also `/health` and `/metrics` |
| 11.50 | The log has no names of files and no words that nobody may write: `/cdn/<id>/[redacted]` |
| 11.51 | Everybody's last session stays, without its address and device, however long ago it ended. Before, all went five weeks after their last use, and an account older than a year then looked as if nobody had used it since it was made: it was deleted after five weeks away. Now a year without any sign of life counts: a session, a connection, a message |
| 11.52 | The staff's page counts as signed in only what hasn't run out |
| 11.53 | A category that was deleted is in nobody's list, also if something still hangs on it. To put a channel there says that it doesn't exist (404), and no longer that a right is missing |

---

## 12. For the twin run

**What has to cross** in "mixed", each way, or two programs that agree only with themselves pass:
sign in with a password the other one stored; renew with a refresh token the other one
   made, also after a lost answer, *with a user agent that has an `é`*; 2FA switched on by the other; a bot's token, a webhook's token, a mail link; a preview picture signed by the other; "decline" on a call; a guardian's invitation; a
   file uploaded there and opened here, with a name full of `’ ( ) é 😀`.

**Nasty values** for "shaken", per type (`apps/api/twin/shake.ts` has them; what is missing there belongs in there):
text: `""`, `" "`, U+FEFF, U+0085, U+0000, `"\ud800"`, U+2800, an emoji across the limit, limit and limit + 1 in code points *and* in units, `İ`, `ß`, U+212A, `%`, `\`, `'`; numbers: `0`, `-0`, `5.0`, `1e2`, `1e999`, 2^31,
   2^53 + 1, `"5"`; ids: `007`, `+7`, `٣`, 2^63 - 1, 2^63, 20 and 21 nines; query: `?a=`, `?a`, `?a=1&a=2`, `0x10`, `%zz`; bodies: none, empty, `null`, `[]`, broken, `text/plain`, with a byte order mark, bytes that aren't
   UTF-8, a doubled key, `__proto__`; in a message `<@…>` with each id above.

**Whose answer it was.** Everything that Rust leaves to Node compares Node with itself, and looks fine.
Invites named `warm+1` hid for days that joining by one was hardly compared: an address with a `+` in it goes to Node. `--tally` says `(Rust)` where Rust has answered.

**Intended differences**: what is a 500 in Node may be a 400 in both; hyper's 400 for a bare `"`, `<` or `>`
in an address (1.7). Parts 1.4, 1.5, 1.10, 3.2, 3.7, 4 and 11 have the first dozen. And:

- Another password and the end of what was signed in with the old one are one transaction in Rust: both or neither. In Node
  the sessions are ended after it. If the database fails in between, the password is new, and whoever was there stays.
- What the staff does to somebody is one transaction in Rust, with the end of their sessions and the line in the staff's log.
  In Node these come one after the other. If only the line can't be written, all the rest still counts in both.
- Of several who sign up at the same moment with a code for one more, Node may tell one that the code is used up, although
  their name is taken: it counts the use first and gives it back afterwards. Rust counts it in the transaction of the account.
- A date of birth in the years 1 to 99: Node reads the year 1 as 2001. Rust says what is stored.
- If what is stored about how a passkey can be reached isn't JSON, Rust leaves it out. Node answers with a 500.
- A server that the staff delete goes in one transaction in Rust, with the line in their log. Of two who do it at the same
  moment the second finds nothing. Node may take both for the first, and then there are two lines.
- What the perks are good for is written at once in Rust, in Node one value after the other. If the database fails in between,
  some of them are changed there.
