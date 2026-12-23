# 03 — What is loaded when someone connects

Scope: the access token, the session and ban checks, every query behind
IDENTIFY and RESUME, the READY frame, the rule that decides which channels a
person can view, and how to do that work once for many people.

Not here: frames, sequence numbers, timers, close handling and the replay
buffer (spec 01); the refresh after a permission change and signals that arrive
during IDENTIFY (spec 02); the presence recompute (spec 04); delivery stamps,
achievements and voice clean-up (spec 05).

[critic] marks what the review of 2026-12-22 changed (`07-critic.md`). Those changes are in
this file only: running `build/build.py` again would undo them.

**Sources.** `G/` = `apps/api/src/gateway/`, `S/` = `apps/api/src/services/`,
`A/` = `apps/api/src/auth/`, `L/` = `apps/api/src/lib/`,
`D/` = `packages/db/src/schema/`, `perm` = `packages/shared/src/permissions.ts`.
Quoted from the working tree of 2026-12-22, uncommitted changes included. Files
in `S/` were being edited by others: if a line number is off, search for the
function name. Section 12 lists the exact file versions.

**Evidence.** Rules with a mark were run against the real code, not only read.
Everything is in `rust/probes/03-identify-data/`:

| Mark | File | What it is |
| --- | --- | --- |
| [C] | `capture.json` | every SQL statement and raw frame of one real IDENTIFY and one RESUME |
| [X] | `paths.txt` | 32 ways to IDENTIFY or RESUME, and what came back |
| [T] | `token-vectors.json` | 53 tokens and what the real verifier said at a fixed clock |
| [U] | `self-user-vectors.json` | 12 `users` rows as Postgres text, and the exact JSON made from them |
| [V] | `spec/vectors/permissions.json` | 47 permission vectors made by the real resolver |
| [F] | `corpus.txt`, `corpus-sql.txt` | 5,283 random members in 520 random guilds, resolved by the real resolver |
| [M] | `scale.json`, `memory.mjs`, `slow.test.ts` | measurements |
| | `resolver.rs` | the Rust of 6.3 and 7.3, compiled, no difference on [V] and [F] |
| | `rules.py` | sections 2.2 and 5.2 as code, no difference on [T] and [U] |
| | `statements.sql` | the SQL of 4.2, every statement run as printed |

To run a probe again: from `apps/api`, under the test lock,
`pnpm exec vitest run --config <probes>/vitest.config.mts <probes>/<file>.test.ts`.
`build/build.py` puts this text together and checks every line number it cites;
`build/verify.py` compiles the Rust printed here and runs it.

**Words.** *Member*: a person with a `guild_members` row. *View*: the set of
channel ids of one guild that one person can view. *Live channel*: a row with
`deleted_at IS NULL`. Permissions are written as bits: `VIEW` = bit 1.

---

## 1. The short version

1. **Order.** Token (no I/O) → per-user limit (Redis) → session row → account,
   servers, DMs, read markers, friends → refuse if banned or deleted → work out
   the views → voice states → READY → only then does the connection get events.
2. **Token.** HS256 over the raw bytes of `JWT_SECRET`, issuer `zekktris`,
   audience `zekktris-web`, no leeway on the expiry. Bot tokens and the phones'
   30-day intent tokens are refused.
3. **A refusal is `INVALID_SESSION` plus close 4004, and only for facts**: bad
   token, session gone, account gone or banned. Anything that may pass (database
   error, limit) is a close **without** `INVALID_SESSION`. The web app stops
   reconnecting for good when IDENTIFY is answered with `INVALID_SESSION`.
4. **READY** has seven keys. Ids are strings, times are cut to milliseconds, the
   lists come in no particular order.
5. **Views need two bits**, `ADMINISTRATOR` and `VIEW_CHANNEL`, plus
   `MANAGE_CHANNELS` for empty categories. Timeouts, the rules gate, parental
   controls, mutes and archived threads play no part.
6. **Views are shared.** They depend on the owner flag, on the few roles that
   can matter, and on overrides that name the person. In a test guild of 3,000
   members with 2,933 different role sets there were 120 different views [M].
   Read a guild once, compute once per class of members, hand out pointers.
7. Node sends 14 statements before READY and up to 17 after it. Rust needs 7 per
   person, and 4 per batch of guilds shared by everybody who connects.

---

## 2. The access token

### 2.1 What Node issues

A compact JWT, made by A/tokens.ts:54-63 with the npm library `jose` 5.10. An
example, decoded [T]:

```json
{"alg":"HS256","typ":"JWT"}
{"sid":"393740778528051200","sub":"393740778263810048","iat":1800000000,"exp":1800000900,"iss":"zekktris","aud":"zekktris-web"}
```

| Claim | Type | Meaning |
| --- | --- | --- |
| `sub` | string, decimal | `users.id` |
| `sid` | string, decimal | `sessions.id`, the sign-in this token was issued for |
| `iat`, `exp` | integer seconds | `exp = iat + ACCESS_TOKEN_TTL_SECONDS` (default 900, at least 60; env.ts:95). Only Node uses that setting |
| `iss` | string | `zekktris` (A/tokens.ts:42) |
| `aud` | string | `zekktris-web` (A/tokens.ts:43) |

The key is the UTF-8 bytes of the `JWT_SECRET` setting exactly as given
(A/tokens.ts:30). It is usually 64 hex characters. **Do not hex-decode it**, do
not trim it. Node refuses to start when it is shorter than 32 characters
(env.ts:86).

### 2.2 Verifying

A/tokens.ts:65-89 and `jose`'s `jwtVerify`. This version accepts every token
Node issues and refuses everything Node refuses [T]:

```text
verify(token, unix_ms) -> (user_id, session_id) or refuse
  split at '.': exactly 3 parts
  header  = JSON object from base64url(part 1)
  header.alg must be "HS256"; a "crit" member: refuse
  want    = HMAC-SHA256(JWT_SECRET, part1 + "." + part2)     -- the text as received
  compare want with base64url(part 3) in constant time
  claims  = JSON object from base64url(part 2)
  iss must be present and equal "zekktris"
  aud must be present and equal "zekktris-web", or be an array that contains it
  now     = floor(unix_ms / 1000)
  exp     must be a number, and exp > now                    -- exp == now is expired
  nbf     if present: a number, and nbf <= now
  iat     if present: a number. It is NOT compared with the clock
  sub, sid must be strings of 1 to 19 digits that fit in i64
```

`typ` in the header is not looked at. Check the signature before you parse the
claims.

**Clock.** The wall clock of the machine, cut to whole seconds, no leeway in
either direction. A token whose `exp` is `now + 1` is still good at
`now + 0.999 s` [T]. If the two services ever run on different machines, keep
both on NTP: a gateway clock that runs ahead refuses tokens Node would still
accept, and the web app does not recover from that (3.4).

**Every reason to refuse looks the same outside** (3.3). Node tells expired from
invalid internally, but the gateway does not use it (G/server.ts:581).

### 2.3 Where this is stricter than Node

`jose` and JavaScript's `BigInt()` let nine odd forms through that no real token
has: no `exp` at all; a `sub` that is empty, hexadecimal, negative, padded with
spaces or larger than 64 bits; a signature with `=` padding, with a newline
after it, or with its two unused bits set [T]. All need the secret to make, or
change nothing about who signed. Refuse them.

### 2.4 Traps in JWT libraries

What follows about the usual Rust crate, `jsonwebtoken`, is from memory: this
machine has no network. Check your version.

- **Leeway.** It allows 60 s after `exp` by default. Set it to 0.
- **The boundary.** It treats `exp == now` as still good.
- **Missing claims.** It checks `aud` and `iss` only when they are present, unless
  they are listed as required. Here both must be present: the audience is all that
  keeps the intent token out (2.5).
- **Algorithm.** Allow HS256 only. HS384 and HS512 made with the right secret are
  refused [T].

Writing the ten lines of 2.2 by hand on top of `hmac`, `sha2` and `base64` avoids
all four.

### 2.5 Tokens that must not work here

| Token | Looks like | Why it is refused |
| --- | --- | --- |
| Intent token (Siri, widgets, watch, share sheet) | JWT, same secret, same issuer, 30 days | `aud` is `zekktris-intents` (A/tokens.ts:115). It may only list DMs, send a DM and poke. Accepting it would turn a widget's token into a 30-day key to every live event |
| Bot token | `zkbot_` + 43 characters | not three parts. Bots have no gateway. They use REST with `Authorization: Bot …` and get events as webhooks (A/middleware.ts:53-69, S/bots.ts). Answer as for any bad token [X] |
| Refresh token | 43 random characters | not three parts |
| Old brand `commune` | JWT | issuer |

The secret signs as well as it verifies: whoever has it can make a token for any
account. It belongs in the service's environment and nowhere else, never in a
log or an error text. The same goes for the token a client sends.

---

## 3. The steps

### 3.1 IDENTIFY

`{"op":2,"d":{"token":"…","properties":{…},"presence":{"active":true}}}`.
G/server.ts:563-857. `properties` is ignored by Node.

| # | Step | If not | Lines |
| --- | --- | --- | --- |
| 1 | the socket has no session yet, and no other IDENTIFY or RESUME is running on it | close 4005 `already authenticated`, no frame | 534-537, 564-567 |
| 2 | `d.token` is a non-empty string | refuse `missing token` | 568-572 |
| 3 | the token verifies (2.2) | refuse `invalid token` | 577-585 |
| 4 | per-user limit (3.5) | close 4008 `rate limited`, **no** `INVALID_SESSION` | 587-593 |
| 5 | the session row exists and `revoked_at` is NULL | refuse `session revoked` | 608-617 |
| 6 | read in parallel: the account, its guild ids, DM ids, read markers, friends | | 623-642 |
| 7 | the account row exists | refuse `user not found` | 643-647 |
| 8 | it is not banned now and not deleted (3.2) | refuse `account unavailable` | 657-661 |
| 9 | work out the views (section 6) | | 671-679 |
| 10 | the socket is still open | stop, index nothing | 686 |
| 11 | store the snapshot, `auth_session_id = sid`, the reported activity; a new replay buffer; stop the 15 s timer | | 688-697, G/connection.ts:233-268 |
| 12 | read voice states (5.5) | | 713-718 |
| 13 | send READY, sequence number 1 | | 723-750 |
| 14 | if still open: put the connection into the indexes. From here it gets events | | 757-758 |
| 15 | in the background: stamp waiting DMs as delivered (spec 05); recompute presence and announce it (spec 04); stamp `last_seen_at` | | 770-854 |

*refuse* `reason` = send `{"op":6,"d":{"resumable":false}}`, then close with
code 4004 and that reason.

`presence` counts only if it is an object whose `active` is a boolean
(G/server.ts:103-105). Otherwise the device counts as active and as not
reporting. A malformed one is not an error [X].

Any exception on the way (a failed query) closes with **4000 `internal error`**
and no `INVALID_SESSION` (G/server.ts:462-468) [M].

### 3.2 What "revoked" and "banned" mean exactly

- **Session.** Only the row's existence and `revoked_at` count. `expires_at` is
  not looked at, and neither is `sessions.user_id` [X]. The signed token already
  ties the two ids together, and an app has to refresh the session whenever a
  token runs out.
  A missing row reads as revoked: rows are deleted a week after they expire.
- **Ban.** `banned_at IS NOT NULL AND (banned_until IS NULL OR banned_until > now)`
  (S/instanceBans.ts:36-42), with `now` from the gateway's clock. A timed ban
  that is over is no ban, even while the columns are still set (an hourly job
  clears them). `banned_until` without `banned_at` is no ban [X].
- **Deleted.** `users.deleted_at IS NOT NULL`. The row of a deleted account stays
  as a tombstone; its sessions are gone, so step 5 usually catches it first.
- A muted account (`users.muted_at`) connects normally [X].
- Order matters when several apply: session, then missing account, then ban or
  deletion.

Why check at all when the token is valid: tokens live for 15 minutes. Without
the session check, "log out everywhere" would undo itself on the next reconnect
(G/server.ts:595-607).

### 3.3 RESUME

`{"op":4,"d":{"token":"…","session_id":"…","seq":42,"presence":{…}}}`.
G/server.ts:881-1024.

| # | Step | If not |
| --- | --- | --- |
| 1 | as IDENTIFY step 1; remember that a RESUME was tried on this socket (spec 04 needs it) | close 4005 |
| 2 | `token` a non-empty string, `session_id` a string, `seq` a number | `{"op":6,"d":{"resumable":false}}` and **leave the socket open** (:887-896) |
| 3 | token, limit, session row, account row, ban: as IDENTIFY, same codes and reasons (:901-945) | refuse, or 4008 |
| 4 | the socket is still open (:948) | stop |
| 5 | the session is held here, belongs to this user, and its buffer reaches back to `seq` (:953-981, spec 01) | `{"op":6,"d":{"resumable":false}}`, socket stays open |
| 6 | take over the old session; `auth_session_id` becomes the `sid` of the new token (:985-993) | |
| 7 | replay, RESUMED, index (:994-999, spec 01) | |
| 8 | read the friend ids, recompute presence with the snapshot's guilds and DMs, stamp `last_seen_at` (:1007-1017) | |

A RESUME loads no servers, DMs, read markers, views or voice states. The old
connection's snapshot is used as it is; signals kept it up to date. It stamps no
deliveries and starts no achievement sync.

Look the session up **after** the queries of step 3, so that events that arrive
meanwhile are in the buffer (:950-952).

### 3.4 What the apps do with each answer

Read in packages/client/src/gateway.ts:423-442, ios-native/Zekktris/Gateway.swift
and android-native `Gateway.kt`. No app reads the close code or the reason text.

| Answer | Web and desktop | iOS, Android |
| --- | --- | --- |
| `INVALID_SESSION` after IDENTIFY | **stops for good** until the page is reloaded or the person signs in again | refresh the token once, reconnect; then a slow retry |
| `INVALID_SESSION` after RESUME | IDENTIFY on the same socket | same |
| any close without it | reconnect after 1 s, doubling to 30 s | same |

So never send `INVALID_SESSION` for something that may pass. No app has a time
limit for READY: it may wait, as long as heartbeats are answered (spec 01; they
are, before IDENTIFY too).

### 3.5 The per-user limit

G/limits.ts:34-52, L/rateLimit.ts. IDENTIFY and RESUME share one count per
account. It is taken after the token verifies, before any query.

- Setting `GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER`, default 60, 0 switches it
  off. An empty string counts as not set (env.ts:324).
- Redis: `EVAL <script> 1 zekktris:ratelimit:gateway-identify-user:<user id> 60000`

  ```lua
  local c = redis.call('INCR', KEYS[1])
  if c == 1 then
    redis.call('PEXPIRE', KEYS[1], ARGV[1])
  end
  return {c, redis.call('PTTL', KEYS[1])}
  ```

  Refuse when the first number is **greater than** the limit: attempt 61.
- Redis fails or takes over 1 s: let the attempt through.
- Without `REDIS_URL`: Node counts in memory. [critic] The gateway doesn't start without it
  (spec 05, 9.6).
- A refused RESUME followed by IDENTIFY counts twice.

---

## 4. The statements

### 4.1 What Node sends

Copied from [C]; `LIMIT` and the literals `'friend'` and `'invisible'` are sent as
parameters too. 2 to 6 run in parallel, then 7 to 11, then 12, then 13 with 14.
The name before each statement is the index that serves it.

```sql
-- IDENTIFY, before READY ------------------------------------------------------
-- 1  sessions_pkey
select "revoked_at" from "sessions" where "sessions"."id" = $1 limit 1

-- 2  users_pkey. All 56 columns, password hash and 2FA secret included
select "id", "email", … from "users" where "users"."id" = $1 limit 1
-- 3  guild_members_user_idx
select "guild_id" from "guild_members" where "guild_members"."user_id" = $1
-- 4  dm_recipients_user_idx
select "channel_id" from "dm_recipients" where "dm_recipients"."user_id" = $1
-- 5  read_states primary key (user_id, channel_id)
select "read_states"."channel_id", "read_states"."last_message_id", "read_states"."mention_count", "channels"."guild_id" from "read_states" inner join "channels" on "channels"."id" = "read_states"."channel_id" where "read_states"."user_id" = $1
-- 6  relationships primary key (user_id, target_id), then a filter on type
select "target_id" from "relationships" where ("relationships"."user_id" = $1 and "relationships"."type" = 'friend')

-- 7-11, only if there is a guild. One parameter per guild id
-- 7  guilds_pkey
select "id", "owner_id" from "guilds" where "guilds"."id" in ($1, $2, …)
-- 8  channels_guild_idx (guild_id, position), then a filter on deleted_at
select "id", "guild_id", "parent_id", "type" from "channels" where ("channels"."guild_id" in ($1, $2, …) and "channels"."deleted_at" is null)
-- 9  roles_guild_idx
select "id", "guild_id", "position", "permissions" from "roles" where "roles"."guild_id" in ($1, $2, …)
-- 10 guild_members, the second time
select "guild_id" from "guild_members" where ("guild_members"."user_id" = $1 and "guild_members"."guild_id" in ($2, …))
-- 11 member_roles primary key (guild_id, user_id, role_id)
select "guild_id", "role_id" from "member_roles" where ("member_roles"."user_id" = $1 and "member_roles"."guild_id" in ($2, …))

-- 12 only if there is a channel. permission_overrides primary key
--    (channel_id, target_type, target_id). One parameter per CHANNEL id: every live
--    channel and every parent of one, also a deleted parent
select "channel_id", "target_type", "target_id", "allow", "deny" from "permission_overrides" where "permission_overrides"."channel_id" in ($1, …)

-- 13 only if a guild channel is visible. voice_states_by_channel_idx
select … from "voice_states" where "voice_states"."channel_id" in ($1, …)      -- every visible channel
-- 14 only if there is a DM
select … from "voice_states" where "voice_states"."channel_id" in ($1, …)      -- every DM channel

-- IDENTIFY, after READY -------------------------------------------------------
-- 15 (spec 05) then 16; at the same time 17 to 20
select "dm_read_receipts_enabled" from "users" where "users"."id" = $1 limit 1
-- 16 (spec 05) dm_recipients_user_idx, messages_pending_delivery_idx, channels_pkey
WITH pending AS (
  SELECT m.id FROM messages m
    JOIN dm_recipients dr ON dr.channel_id = m.channel_id AND dr.user_id = $1
    JOIN channels c ON c.id = m.channel_id AND c.type = 'dm'
   WHERE m.delivered_at IS NULL AND m.deleted_at IS NULL
     AND (m.author_id IS NULL OR m.author_id <> $2)
   ORDER BY m.id DESC LIMIT 500
)
UPDATE messages SET delivered_at = now()
 WHERE id IN (SELECT id FROM pending)
RETURNING id, channel_id, author_id
-- 17 (spec 04)
select "status", "chosen_status", "chosen_status_auto" from "users" where "users"."id" = $1 limit 1
-- 18 (spec 04) only if the status changes
update "users" set "status" = $1 where ("users"."id" = $2 and "users"."status" = $3 and "users"."chosen_status" = $4 and "users"."chosen_status_auto" = $5) returning "id"
-- 19, 20: 19 only when 18 went from or to 'offline'; 20 always. $1 is Node's clock in milliseconds
update "users" set "last_seen_at" = $1 where ("users"."id" = $2 and "users"."status" <> 'invisible')
-- 21-31 (spec 05) the achievement sync: 9 to 11 statements, at most once a minute per person

-- RESUME ----------------------------------------------------------------------
-- 1
select "revoked_at" from "sessions" where "sessions"."id" = $1 limit 1
-- 2
select "banned_at", "banned_until", "deleted_at" from "users" where "users"."id" = $1 limit 1
-- after RESUMED: 6, 17, maybe 18 and 19, 20 of the list above
```

Sources: 1 G/server.ts:608; 2-4 :623-632; 5 S/readStates.ts:333; 6
S/relationships.ts:57; 7-12 S/permissions.ts:826-879; 13, 14 S/voice.ts:1194;
15, 16 S/dms.ts:1527; 17, 18 G/presence.ts:412, 500; 19, 20 S/presence.ts:48.

### 4.2 What to send instead

The same facts in fewer statements. All were run as printed. *A* is per person
and can go out as one pipelined round trip. *B* is per batch of guilds and shared
(section 7). *C* comes last. *R* is for RESUME.

```sql
-- A1  session
SELECT revoked_at IS NOT NULL AS revoked FROM sessions WHERE id = $1;

-- A2  account
SELECT id, email, email_verified, username, display_name, avatar_url, banner_url, bio,
       avatar_decoration, status::text, chosen_status::text, chosen_status_auto,
       custom_status, custom_status_emoji, custom_status_expires_at,
       is_admin, is_moderator, locale, guild_order, guild_folders,
       dm_read_receipts_enabled, achievements_public, notify_achievements,
       notify_reactions, allow_dms_from_server_members, public_key,
       tag_label, tag_color, staff_color, staff_glow, show_subscription_tier,
       date_of_birth, dob_locked, created_at, updated_at,
       banned_at, banned_until, deleted_at
  FROM users WHERE id = $1;

-- A3  servers, with the roles held in each
SELECT gm.guild_id,
       COALESCE(array_agg(mr.role_id) FILTER (WHERE mr.role_id IS NOT NULL), '{}') AS role_ids
  FROM guild_members gm
  LEFT JOIN member_roles mr ON mr.guild_id = gm.guild_id AND mr.user_id = gm.user_id
 WHERE gm.user_id = $1
 GROUP BY gm.guild_id;

-- A4  DMs
SELECT channel_id FROM dm_recipients WHERE user_id = $1;

-- A5  read markers
SELECT c.guild_id, r.channel_id, r.last_message_id, r.mention_count
  FROM read_states r JOIN channels c ON c.id = r.channel_id WHERE r.user_id = $1;

-- A6  friends (for the presence announcement)
SELECT target_id FROM relationships WHERE user_id = $1 AND type = 'friend';

-- B1  owners. $1 = guild ids
SELECT id, owner_id FROM guilds WHERE id = ANY($1::int8[]);

-- B2  live channels
SELECT guild_id, id, parent_id, type::text
  FROM channels WHERE guild_id = ANY($1::int8[]) AND deleted_at IS NULL;

-- B3  roles, @everyone included
SELECT guild_id, id, permissions FROM roles WHERE guild_id = ANY($1::int8[]);

-- B4  overrides that can change who sees what
SELECT c.guild_id, o.channel_id, o.target_type::text, o.target_id, o.allow, o.deny
  FROM channels c
  JOIN permission_overrides o ON o.channel_id = c.id
 WHERE c.guild_id = ANY($1::int8[])
   AND ((o.allow | o.deny) & 3) <> 0;

-- C   voice states. $1 = guild ids of A3, $2 = channel ids of A4
SELECT user_id, channel_id, guild_id, session_id, self_mute, self_deaf
  FROM voice_states
 WHERE guild_id = ANY($1::int8[]) OR channel_id = ANY($2::int8[]);

-- R   RESUME: session and account in one. $1 = sid, $2 = sub. No row: session revoked
SELECT s.revoked_at IS NOT NULL AS revoked, u.id IS NOT NULL AS user_found,
       u.banned_at, u.banned_until, u.deleted_at
  FROM sessions s
  LEFT JOIN users u ON u.id = $2
 WHERE s.id = $1;
```

- **A1 to A6 at once, checked in the old order.** Refuse by 3.1 steps 5, 7, 8,
  whatever arrives first. Node waits for the session row before it asks for the
  rest; that only saves work for revoked sessions.
- **A3 replaces statements 3, 10 and 11** and reads membership and roles in one
  snapshot. Keep the join on `guild_id`: no index of `member_roles` starts with
  `user_id`, so `WHERE user_id = $1` alone walks the whole index [M].
- **B4 leaves out rows that cannot matter.** Visibility needs bits 0 and 1 only
  (mask 3), and every step works on each bit by itself. In the test guild 36 of
  597 rows remained [M]. It has **no** `deleted_at` test, on purpose: a deleted
  category still counts for a channel left behind in it (6.2, rule 6).
- **C reads by guild** instead of listing every visible channel. Keep a row when
  its `guild_id` is NULL (a DM), or when its `channel_id` is in the person's view
  of that guild. **Drop the rest**: they are people in voice channels this person
  must not know about (S/voice.ts:1195-1198). `voice_states.guild_id` is always
  the guild of the channel (S/voice.ts:198-221, 1326-1341).
- **C goes last**, right before READY, and is never cached. An event between C and
  the moment the connection is indexed is lost. iOS hangs up a call that READY
  does not list (5.7).
  [critic] In Node this gap is one query long. Keep it that short: write the presence
  entry before C, make people wait their turn before A1 and never between C and READY
  (section 8), and read C again whenever views had to be read again. Better, close it:
  keep the number of the last `VOICE_STATE_UPDATE` received per guild and per DM, and if
  one of the person's is higher than the number noted before C, read C again, at most
  three times. Otherwise someone who picks up a call in the gap is missing from the
  caller's list, and the caller's iPhone hangs up on them (AppStore.swift,
  `applyReadyVoiceStates`).
- Everything after READY: specs 04 and 05. A2 already holds the columns that
  statements 15 and 17 read again.
- **For many people at once** (repair after a lost signal, spec 02 section 12):
  A2 to A6 work with `= ANY($1::int8[])` when `user_id` joins the select list, and
  the `GROUP BY` of A3.

### 4.3 Types and limits

- All ids, `permissions`, `allow`, `deny`: `int8`, read as `i64`. `mention_count`:
  `int4`. `guild_order`, `guild_folders`: `jsonb`. The enum columns are cast to
  text so that no enum has to be registered.
- `= ANY(array)` instead of one parameter per id. Node's driver throws at 65,534
  parameters, and statement 12 has one per live channel in all of the person's
  servers. Such an account could never connect.
- `sessions`, `users`, `voice_states` and the lists are read outside any
  transaction. B1 to B4 need none either: a change that commits between them is
  followed by its signal, and the guild is read again (7.4).
- pgBouncer in transaction mode is a supported setup (`DB_PREPARED=false`,
  env.ts:476). Prepared statements must be possible to switch off.
- Connections: all processes together must stay under Postgres's
  `max_connections`, 100 by default. Node takes `DB_POOL_MAX` (10 in
  docker-compose).

---

## 5. READY

### 5.1 The frame

G/server.ts:723-750, G/connection.ts:431-446. The first dispatch of a session,
always `s` = 1. A real one, byte for byte [C]:

```json
{"op":0,"t":"READY","d":{"session_id":"HZCpy3ji1l1NRvx2rUOnD","user":{"id":"393747784009781248","email":"u-393747784009781248@test.local","emailVerified":false,"username":"u_393747784009781248","displayName":"Zoë \"Z\" 🐾","avatarUrl":"/cdn/123/avatar.webp","bannerUrl":null,"bio":"line one\nline two\ttab","avatarDecoration":null,"status":"dnd","chosenStatus":"dnd","effectiveStatus":"offline","customStatus":"busy","customStatusEmoji":"📚","customStatusExpiresAt":"2027-01-02T03:04:05.678Z","isAdmin":false,"isModerator":false,"locale":"en-US","guildOrder":["393747784156581888","393747784072695808"],"guildFolders":[{"id":"f1","name":"Work","color":null,"guildIds":["393747784072695808"]}],"dmReadReceiptsEnabled":true,"achievementsPublic":true,"notifyAchievements":true,"notifyReactions":true,"allowDmsFromServerMembers":false,"publicKey":"AAAA","tagLabel":"ZEK","tagColor":"#3dd7ec","staffColor":null,"staffGlow":false,"showSubscriptionTier":true,"dateOfBirth":"1990-02-03","canChangeDob":false,"createdAt":"2026-12-22T12:53:07.209Z","updatedAt":"2026-12-22T12:53:07.209Z"},"guilds":[{"id":"393747784072695808"},{"id":"393747784156581888"}],"private_channels":[{"id":"393747784185942016"},{"id":"393747784198524928"}],"read_state":[{"channelId":"393747784139804672","lastMessageId":"393747784215302144","mentionCount":0},{"channelId":"393747784148193280","lastMessageId":null,"mentionCount":3},{"channelId":"393747784185942016","lastMessageId":null,"mentionCount":1}],"voice_states":[{"userId":"393747784043335680","channelId":"393747784139804672","guildId":"393747784072695808","sessionId":"sess-other","selfMute":true,"selfDeaf":false},{"userId":"393747784030752768","channelId":"393747784185942016","guildId":null,"sessionId":"sess-peer","selfMute":false,"selfDeaf":true}],"features":{"presence_activity":true,"zekk_pet":true,"poke_state":true,"send_attempts":true}},"s":1}
```

Keys of `d`, in this order: `session_id`, `user`, `guilds`, `private_channels`,
`read_state`, `voice_states`, `features`. All are always there; empty lists are
`[]`. The type in packages/shared/src/events.ts also names `relationships`.
It is never sent.

`session_id`: 21 characters from `A-Za-z0-9_-` (nanoid, G/connection.ts:46).
Clients send it back as it is. Use a cryptographic random source: it is part of
what RESUME checks.

### 5.2 `user`

L/dto.ts:199-267. 35 keys in this order. "or null" = SQL NULL becomes `null`,
never a missing key.

| Key | JSON | Column | Rule |
| --- | --- | --- | --- |
| `id` | string | `id` | decimal digits |
| `email` | string | `email` | |
| `emailVerified` | bool | `email_verified` | |
| `username` | string | `username` | |
| `displayName` | string | `display_name` | |
| `avatarUrl` | string or null | `avatar_url` | as stored, no proxy rewriting |
| `bannerUrl` | string or null | `banner_url` | as stored |
| `bio` | string or null | `bio` | |
| `avatarDecoration` | string or null | `avatar_decoration` | |
| `status` | string | **`chosen_status`** | `online`, `idle`, `dnd` or `invisible`. Not the live status: old phone builds read it as their own pick |
| `chosenStatus` | string | `chosen_status`, `chosen_status_auto` | `online` if `chosen_status_auto` and `chosen_status = 'idle'`, else `chosen_status` (:192-197) |
| `effectiveStatus` | string | **`status`** | adds `offline`; `invisible` is not masked. Read before this device counts, so usually `offline` on a first connect |
| `customStatus` | string or null | `custom_status` | |
| `customStatusEmoji` | string or null | `custom_status_emoji` | |
| `customStatusExpiresAt` | time or null | `custom_status_expires_at` | sent even when it has passed; clients hide it |
| `isAdmin` | bool | `is_admin` | |
| `isModerator` | bool | `is_moderator` | |
| `locale` | string | `locale` | |
| `guildOrder` | array of strings, or null | `guild_order` | 5.6, jsonb |
| `guildFolders` | array | `guild_folders` | objects `id`, `name`, `color` (string or null), `guildIds` (strings). 5.6, jsonb |
| `dmReadReceiptsEnabled` | bool | `dm_read_receipts_enabled` | |
| `achievementsPublic` | bool | `achievements_public` | |
| `notifyAchievements` | bool | `notify_achievements` | |
| `notifyReactions` | bool | `notify_reactions` | |
| `allowDmsFromServerMembers` | bool | `allow_dms_from_server_members` | |
| `publicKey` | string or null | `public_key` | |
| `tagLabel` | string or null | `tag_label` | |
| `tagColor` | string or null | `tag_color` | |
| `staffColor` | string or null | `staff_color` | sent to anyone who has it, staff or not |
| `staffGlow` | bool | `staff_glow` | |
| `showSubscriptionTier` | bool | `show_subscription_tier` | |
| `dateOfBirth` | string or null | `date_of_birth` | `YYYY-MM-DD` |
| `canChangeDob` | bool | `dob_locked` | **not** `dob_locked` |
| `createdAt` | time | `created_at` | |
| `updatedAt` | time | `updated_at` | |

`GET /users/@me` returns the same object plus `subscriptionTier`,
`subscriptionExpiresAt`, `subscriptionInherited`, `subscriptionTitled` and
`subscriptionSource`. READY does **not** have them. Leave the keys out; a `null`
would read as "no tier".

### 5.3 `guilds` and `private_channels`

`[{"id":"…"}]`, nothing else. `guilds`: every `guild_members` row of the person.
`private_channels`: every `dm_recipients` row, 1:1 and group. A closed DM has no
row. Neither list is filtered: a server flagged `deleted_at` by an old version
whose member rows remain is still in it.

### 5.4 `read_state`

L/dto.ts:1076-1082. `{"channelId":"…","lastMessageId":"…" or null,"mentionCount":0}`.
The `read_states` rows of the person in channels they see, and in DMs. Joining a
server leaves one for each channel in it, also for the hidden ones: leave those
out, as `GET /users/@me/read-states` does.

### 5.5 `voice_states`

L/dto.ts:1110-1119. Who is in voice right now, in channels the person can view and
in their DMs.

```json
{"userId":"…","channelId":"…","guildId":"…" or null,"sessionId":"…","selfMute":true,"selfDeaf":false}
```

`guildId` is null for a DM call. `channelId` and `sessionId` are never null here
(they are in the live "left" event). The person's own row is included. One row
per user at most (`user_id` is the primary key). Guild rows come first, then DM
rows. No other column is sent.

### 5.6 `features` and formats

`features` is always exactly
`{"presence_activity":true,"zekk_pet":true,"poke_state":true,"send_attempts":true}`.
Apps hide a feature whose key is missing. Three of the four describe the REST API,
so keep the list in one place and change it only together with Node. Do **not**
send `zekk_pet_color`: installed apps would show a colour picker that was taken
back on purpose (G/server.ts:740-747).

| Kind | Rule | Checked |
| --- | --- | --- |
| ids | decimal string, no leading zeros | [C] |
| times | UTC, `YYYY-MM-DDTHH:MM:SS.mmmZ`, always three digits. Microseconds are **cut**, not rounded: `03:04:05.999999` gives `.999Z`. From Postgres microseconds: `micros.div_euclid(1000)` | [U] |
| strings | escape `"` `\` and characters below 0x20 only: `\b \t \n \f \r`, others as `\u001f` in lower case. Everything else stays raw UTF-8, `/`, DEL, U+2028 and emoji included. `serde_json` does the same (from memory) | [U] |
| layout | no spaces, keys in the order given | [C] |
| jsonb | Postgres returns object keys ordered by length, then bytes: `id`, `name`, `color`, `guildIds`. Keep that order (`serde_json` needs its `preserve_order` feature) and keep unknown keys | [U] |
| jsonb, old rows | if the value is a JSON **string**, parse its content as JSON and send that; if it does not parse, send the string. JSON `null` in `guild_order` is `null` [U]; in `guild_folders` it is `[]` (read) | [U] |
| order of lists | none. Node has no `ORDER BY` on any of them and no app relies on it | |

Byte equality is not needed by any app; they parse JSON. It is worth having
because it makes the two services easy to compare.

### 5.7 What the apps read from READY

| Field | Web, desktop | iOS | Android |
| --- | --- | --- | --- |
| `session_id`, `s` | for RESUME | same | same |
| `features` | all four | all four | `presence_activity`, `zekk_pet`, `poke_state` |
| `voice_states` | replaces the whole voice list | same, and **ends its own call if its row is missing**, or if the other person's row is missing in a 1:1 call; also rings for a call it finds | replaces, but keeps the people of the current call |
| `user.chosenStatus` | no | yes | yes |
| `read_state` | no (REST) | no (REST) | merged |
| `guilds`, `private_channels`, the rest of `user` | no | no | no |

A READY that is not the first one makes every app load its lists again over REST.
Current apps ignore much of the frame, but installed older builds may not: send
all of it.

iOS is why `voice_states` must be right: a view that lacks the voice channel, or
a stale list, hangs up a running call (AppStore.swift:4924-4939).

### 5.8 Size

1,060 bytes for an empty account. Add 28 per server, 28 per DM, about 89 per read
marker and 154 per voice state. Read markers dominate: joining a server creates
one for each of its channels that has messages (S/readStates.ts:50). 20 servers,
10 DMs and 1,000 markers make 91 KB; 50,000 such accounts 4.5 GB.

So write READY to the socket and drop it. Node also keeps it in the replay
buffer, as the frame with `s` = 1. No app can ask for it: it has no `session_id`
before READY, and READY carries `s` = 1. Spec 01, 10.3 says how the buffer works
without it. The same spec (12.2) found that an iPhone cannot receive a frame over
1 MiB. That is about 11,700 read markers.

---

## 6. Who can view a channel

Node: `listViewableGuildChannelIdsByGuild` (S/permissions.ts:817-1009) with
`computeBasePermissions` and `computeChannelPermissions` (perm:196-279) and
`reconcileCategoryVisibility` (S/permissions.ts:480-515).

### 6.1 The bits

`roles.permissions`, `permission_overrides.allow` and `.deny` are bit sets in a
signed 64-bit column. Bit number and name (perm:34-91):

```text
 0 ADMINISTRATOR        1 VIEW_CHANNEL         2 READ_MESSAGE_HISTORY  3 SEND_MESSAGES
 4 MANAGE_MESSAGES      5 ATTACH_FILES         6 EMBED_LINKS           7 ADD_REACTIONS
 8 USE_EXTERNAL_EMOJIS  9 MENTION_EVERYONE    10 MANAGE_CHANNELS      11 CREATE_INVITE
12 MANAGE_ROLES        13 KICK_MEMBERS        14 BAN_MEMBERS          15 CHANGE_NICKNAME
16 MANAGE_NICKNAMES    17 MODERATE_MEMBERS    18 MANAGE_GUILD         19 VIEW_AUDIT_LOG
20 MANAGE_WEBHOOKS     21 MANAGE_EMOJIS       22 MANAGE_INVITES       23 CONNECT
24 SPEAK               25 MUTE_MEMBERS        26 DEAFEN_MEMBERS       27 MOVE_MEMBERS
28 USE_VAD             29 PRIORITY_SPEAKER    30 STREAM               31 USE_EMBEDDED_ACTIVITIES
32 MANAGE_EVENTS       33 MANAGE_THREADS
all of them: 17179869183      a new server's @everyone: 1367378414
```

The gateway needs bits 0, 1 and 10. Use plain `i64` operations; negative values
work [V `high_and_negative_bitfields`].

"Has permission p" always means: bit 0 is set, **or** p is set (perm:121-125).

### 6.2 The rule

1. No `guild_members` row: no entry for the guild at all. This comes first, before
   ownership (S/permissions.ts:924). [V `owner_who_is_not_a_member`]
2. Only live channels count (`deleted_at IS NULL`, :841). A guild without any gives
   an empty view (:926-929).
3. The owner (`guilds.owner_id`) views every live channel (:940-947).
4. `base` = permissions of @everyone OR permissions of every held role (:930-941).
   @everyone is the role whose id **is the guild's id**; if the row is missing, 0.
   Role position plays no part.
5. `base` has `ADMINISTRATOR`: every live channel, as for the owner (:944-947).
6. Every other channel, except threads with a parent, starts from `base` and goes
   through two tiers: the overrides of its parent, if it has one, then its own
   (perm:255-267). So **any override on the channel beats any override on the
   category**, even an @everyone allow against a deny aimed at the member. This is
   not how Discord does it, and it is on purpose (perm:4-11). A parent that is
   deleted still counts with its overrides (:563-565): deleting a category deletes
   its channels, but one created or moved at that moment can be left behind, and it
   must stay as private as it was [V `child_of_a_deleted_category`].
7. Inside a tier: the @everyone override, then all overrides of held roles folded
   into one (all denies OR-ed, all allows OR-ed), then the member's own. Each time
   `bits = (bits & !deny) | allow` (perm:230-253). Between two roles allow wins,
   whatever their positions.
8. The channel is visible if the result has `VIEW_CHANNEL` or `ADMINISTRATOR`
   (:991, perm:276). The second is real: an administrator can write that bit into
   an override, and it opens that one channel.
9. A thread (`public_thread`) with a parent is visible exactly when rule 8 accepted
   its parent channel. Overrides on the thread itself are never read (:977,
   :994-999). A thread whose `parent_id` is NULL is an ordinary channel. A thread
   whose parent is deleted is hidden, except for rules 3 and 5.
10. Categories, last (:480-515). They are channels with their own row and go
    through rule 6 like any other. Then:
    - a category that is hidden but has a visible channel in it is added, because
      apps show the channel under its heading;
    - a category without a visible channel in it is removed, **unless** `base` has
      `MANAGE_CHANNELS`: those people need to see an empty category to put
      something into it. `MANAGE_CHANNELS` from an override does not count, and it
      never makes a hidden category visible;
    - rules 3 and 5 skip all of this. Owners and administrators see empty
      categories.

### 6.3 The code

Compiled, and run against the real resolver on every vector and on 5,283 random
members without a difference [V] [F].

```rust
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

const ADMINISTRATOR: i64 = 1 << 0;
const VIEW_CHANNEL: i64 = 1 << 1;
const MANAGE_CHANNELS: i64 = 1 << 10;
/// "Can view" means either of these two bits (hasPermission).
const SEES: i64 = ADMINISTRATOR | VIEW_CHANNEL;

#[derive(Clone, Copy, PartialEq)]
enum Kind { Category, Thread, Other } // guild_category, public_thread, every other type

/// One live channel row (deleted_at IS NULL).
#[derive(Clone, Copy)]
struct Channel { id: i64, parent: Option<i64>, kind: Kind }

#[derive(Clone, Copy, Default)]
struct Ov { allow: i64, deny: i64 }

impl Ov {
    /// Deny first, then allow: a bit in both ends up set.
    fn apply(self, bits: i64) -> i64 { (bits & !self.deny) | self.allow }
}

/// The permission_overrides rows of one channel.
#[derive(Default)]
struct Overrides {
    everyone: Option<Ov>,    // target_type 'role' and target_id = guild id
    roles: Vec<(i64, Ov)>,   // target_type 'role', any other target_id
    members: Vec<(i64, Ov)>, // target_type 'member', target_id = user id
}

/// Everything about one guild that decides who sees what.
struct Guild {
    id: i64,
    owner_id: i64,
    roles: HashMap<i64, i64>,           // role id -> permissions; @everyone has the guild's id
    channels: Vec<Channel>,             // live channels only
    overrides: HashMap<i64, Overrides>, // channel id -> rows, soft-deleted channels included
}

impl Guild {
    fn all(&self) -> Vec<i64> {
        let mut v: Vec<i64> = self.channels.iter().map(|c| c.id).collect();
        v.sort_unstable();
        v
    }

    /// Guild-wide permissions of somebody who is not the owner.
    fn base(&self, held: &[i64]) -> i64 {
        let everyone = self.roles.get(&self.id).copied().unwrap_or(0);
        held.iter().fold(everyone, |p, r| p | self.roles.get(r).copied().unwrap_or(0))
    }

    /// One tier: the overrides of `channel` on top of `bits`.
    fn tier(&self, channel: i64, user: Option<i64>, held: &[i64], mut bits: i64) -> i64 {
        let Some(o) = self.overrides.get(&channel) else { return bits };
        if let Some(e) = o.everyone { bits = e.apply(bits); }
        // All held roles are folded into ONE override before it is applied.
        let mut fold = Ov::default();
        for (role, ov) in &o.roles {
            if held.contains(role) && self.roles.contains_key(role) {
                fold.allow |= ov.allow;
                fold.deny |= ov.deny;
            }
        }
        bits = fold.apply(bits);
        if let Some((_, ov)) = o.members.iter().find(|(id, _)| Some(*id) == user) {
            bits = ov.apply(bits);
        }
        bits
    }

    /// The channels a member who is not the owner can view, sorted by id.
    /// `held` = their member_roles; `user` = None leaves member overrides out.
    fn viewable(&self, user: Option<i64>, held: &[i64]) -> Vec<i64> {
        let base = self.base(held);
        if base & ADMINISTRATOR != 0 { return self.all(); }

        // 1. Every channel but the threads that have a parent.
        let mut seen: HashSet<i64> = HashSet::new();
        for c in &self.channels {
            if c.kind == Kind::Thread && c.parent.is_some() { continue; }
            let mut bits = base;
            if let Some(p) = c.parent { bits = self.tier(p, user, held, bits); }
            bits = self.tier(c.id, user, held, bits);
            if bits & SEES != 0 { seen.insert(c.id); }
        }
        // 2. A thread is visible exactly when step 1 accepted its parent.
        let threads: Vec<i64> = self.channels.iter()
            .filter(|c| c.kind == Kind::Thread && c.parent.is_some_and(|p| seen.contains(&p)))
            .map(|c| c.id)
            .collect();
        seen.extend(threads);
        // 3. Categories. `headed` = parents of a visible channel that is no category.
        let headed: HashSet<i64> = self.channels.iter()
            .filter(|c| c.kind != Kind::Category && seen.contains(&c.id))
            .filter_map(|c| c.parent)
            .collect();
        for c in &self.channels {
            if headed.contains(&c.id) {
                seen.insert(c.id); // a hidden category comes back for its visible child
            } else if c.kind == Kind::Category && base & MANAGE_CHANNELS == 0 {
                seen.remove(&c.id); // a category with nothing to show goes
            }
        }
        let mut out: Vec<i64> = seen.into_iter().collect();
        out.sort_unstable();
        out
    }
}
```

The owner is handled by the caller (7.3): `all()`.

### 6.4 From rows to structs

- **roles**: B3, all of them, @everyone under the guild's id.
- **channels**: B2. `guild_category` → `Category`, `public_thread` → `Thread`, any
  other type → `Other`. No rule depends on text, voice, stage, forum or link.
- **overrides**: B4, grouped by `channel_id`. `target_type` decides how `target_id`
  is read: `role` with the guild's id is @everyone, `role` with another id is a
  role, `member` is a user. Never compare ids without looking at the type [V
  `target_type_is_part_of_the_key`]. The primary key allows one row per target.
- **held**: `role_ids` of A3 for this guild. @everyone is not in `member_roles`; if
  it ever were, nothing would change.
- Row order plays no part. Neither does the order of the result: it is used as a
  set. `viewable` sorts it so that equal views are equal arrays.

### 6.5 Worked examples

**A. Two tiers** [V `both_tiers_mixed`]. @everyone and roles A, B, C have no
permissions. The member holds A and B. `V` = VIEW_CHANNEL.

| Channel | Overrides | Category tier | Own tier | Visible |
| --- | --- | --- | --- | --- |
| 1100 category | everyone −V, A +V, B −V | (none) | 0 → everyone 0 → roles −V then +V → V | yes |
| 1101 in 1100 | none | V, as above | V | yes |
| 1102 in 1100 | everyone −V, C +V | V | everyone 0; C is not held | no |
| 1103 in 1100 | everyone −V, B +V | V | 0 → V | yes |
| 1104 in 1100 | A +V, member −V | V | V → member 0 | no |
| 1105 thread in 1103 | | | follows 1103 | yes |
| 1106 thread in 1104 | | | follows 1104 | no |

View: 1100, 1101, 1103, 1105.

**B. The heading comes back** [V `child_allow_reopens_and_rescues_the_category`].
@everyone has V. Category 1100: everyone −V. 1101 in it: everyone +V. 1102 in it:
nothing. Category tier takes V away from both children; 1101 gets it back from its
own tier. 1100 is hidden by itself but heads a visible channel, so it is added.
View: 1100, 1101.

**C. Empty categories** [V `empty_category_is_pruned`,
`manage_channels_keeps_empty_categories`]. @everyone has V. 1100 is an empty
category. 1110 is a category whose only channel 1111 has everyone −V. 1120 is a
plain channel. An ordinary member views 1120 only. A member whose role has
`MANAGE_CHANNELS` views 1100, 1110 and 1120.

**D. Allow beats deny between roles** [V `two_roles_allow_beats_deny`]. @everyone has
V. The member holds roles at positions 1, 5 and 9; the lowest allows V on 1101, the
two higher ones deny it. Folded: deny V, allow V → V stays. Visible.

### 6.6 Two differences on purpose

1. **The id of a deleted category is not put into a view.** Node adds it when a
   channel left behind in it is visible [V `child_of_a_deleted_category_that_opens_it`].
   Nothing is ever published for that id; a later refresh would only send a
   `CHANNEL_DELETE` for something the app never had.
2. **Roles of another guild are ignored**, for overrides too. That needs two bad rows
   which the API never writes [V `role_row_of_another_guild`]. REST ignores them as
   well.

**The refresh of spec 02 must use this function and B4.** Until the day this was
written, Node's gateway forgot the overrides of deleted categories, and sent the
messages of a private channel left behind in one to everyone. The working tree has
the fix (`withParents`, S/permissions.ts:563-565). [critic] Spec 02 described the old rule
(7.2 and appendix A) and has been corrected. A refresh by the old rule would open what
IDENTIFY keeps shut.

### 6.7 What plays no part

| Thing | Why not |
| --- | --- |
| timeout (`communication_disabled_until`) | stops sending, not seeing [V `timed_out_and_pending_members`] |
| rules gate (`membership_state = 'pending'`) | same [V] |
| instance mute, parental restrictions, servers a parent blocked | checked by REST when sending or joining (S/messageGates.ts, S/invites.ts:237, S/discovery.ts:352). A blocked server the child is already in keeps delivering |
| server bans | a banned person has no member row |
| archived threads (`thread_archived_at`) | read-only, still visible [V `archived_threads_still_count`] |
| `nsfw`, channel type, `CONNECT` | people see channels they may not join or are warned about [V `other_bits_do_not_matter`] |
| role position, `managed`, `hoist` | only for managing roles |
| `guilds.deleted_at` | never looked at on this path [V `soft_deleted_guild_still_counts`]. Such a server has no events of its own |

### 6.8 Node has the rule three times

| Function (S/permissions.ts) | Used by | Differs in |
| --- | --- | --- |
| `listViewableGuildChannelIdsByGuild` :817 | IDENTIFY | the reference |
| `listViewableGuildChannelIds` :321 | one member's roles changed; joining | ignores roles of another guild |
| `listViewableGuildChannelIdsForUsers` :600 | a channel, role or override changed | a thread **inside a thread** is visible if its parent happened to be read first. IDENTIFY hides it. The API cannot create one |

Otherwise they agree: compared on every vector, the first and the last also on 4,104
random members [V] [F]. In Rust: one function.

### 6.9 The vectors

`spec/vectors/permissions.json`: 47 vectors, 58 guilds. Each has the table rows as
input and what the real function returned.

- `expected`: guild id → channel ids, sorted. A guild that is missing there must be
  missing in your result. An empty list means present and empty.
- `expected_rust`, on two vectors: the answer of 6.6. Use it instead when present.
- `channels` holds soft-deleted rows too, with `deleted: true`. Your SQL would drop
  them; drop them when you build the structs. Keep the overrides of all channels.
- `base_permissions` and `rest_channel_permissions` are the full bit sets REST uses.
  They help to see which tier went wrong.
- `why` says what each vector is for. `constants` repeats 6.1.

To make them again: `vectors.test.ts` (scenarios in `scenarios.ts`).

---

## 7. Doing it once for many people

### 7.1 What it costs today

For every connect Node reads all channels, roles and overrides of every guild the
person is in, and walks them. In a guild with 500 channels, 60 roles and 597
overrides that is 1,158 rows and 8 to 10 ms per person [M]. 10,000 of its members
coming back after a restart read 11.6 million rows to compute the same few answers.

### 7.2 What a view depends on

Rules 1 to 10 use nothing about the person but this:

1. whether they own the guild;
2. which held roles matter;
3. the member overrides that name them.

A role **matters** if it gives `ADMINISTRATOR`, `VIEW_CHANNEL` or `MANAGE_CHANNELS`
and @everyone does not, or if some override row of it touches `VIEW_CHANNEL` or
`ADMINISTRATOR`. Proof: rule 4 looks at three bits of `base`; a role without a new
one among them changes nothing there. Rules 6 to 8 work bit by bit and end with a
question about two bits; an override row that has neither bit in `allow` or `deny`
changes neither. So people with the same set of roles that matter, whom no
override names, have the same view.

Colour, ping and title roles do not matter. That is what makes this work: 3,000
members of the test guild held 2,933 different sets of roles. Of the 60 roles 9
mattered, and 109 classes remained. With the 20 people named by an override and the
administrators there were 120 different views [M].

### 7.3 The code

```rust
/// One guild snapshot's answers, computed once per class of members.
struct Views {
    all: Arc<[i64]>,          // the owner's and every administrator's view
    relevant: HashSet<i64>,   // roles that can change what somebody sees
    named: HashSet<i64>,      // users with a member override that can
    classes: HashMap<Box<[i64]>, Arc<[i64]>>,
}

impl Views {
    fn new(g: &Guild) -> Views {
        let everyone = g.base(&[]);
        let mut relevant: HashSet<i64> = g.roles.iter()
            .filter(|(_, p)| *p & !everyone & (SEES | MANAGE_CHANNELS) != 0)
            .map(|(id, _)| *id)
            .collect();
        let mut named = HashSet::new();
        for o in g.overrides.values() {
            for (role, ov) in &o.roles {
                if (ov.allow | ov.deny) & SEES != 0 && g.roles.contains_key(role) { relevant.insert(*role); }
            }
            for (user, ov) in &o.members {
                if (ov.allow | ov.deny) & SEES != 0 { named.insert(*user); }
            }
        }
        Views { all: g.all().into(), relevant, named, classes: HashMap::new() }
    }

    /// The view of one member. `held` = their member_roles rows in this guild.
    fn of(&mut self, g: &Guild, user: i64, held: &[i64]) -> Arc<[i64]> {
        let mut key: Vec<i64> = held.iter().copied().filter(|r| self.relevant.contains(r)).collect();
        key.sort_unstable();
        key.dedup();
        if user == g.owner_id || g.base(&key) & ADMINISTRATOR != 0 { return self.all.clone(); }
        if self.named.contains(&user) { return g.viewable(Some(user), &key).into(); }
        self.classes.entry(key.into()).or_insert_with_key(|k| g.viewable(None, k).into()).clone()
    }
}
```

Checked like 6.3: `of` gives what `viewable` gives, for every member of [V] and [F].
Call it only for people with a member row (rule 1). It fills `classes` as it goes, so it
needs a lock or a single owner.

### 7.4 Reading guilds

One task owns all guild reads.

- It takes requests for guild ids and sends B1 to B4 once for **all** guilds asked
  for since the last batch. Requests that arrive while a batch runs wait for the
  next. However many people connect, one batch runs and one waits.
- A guild read before can be used again if all three hold:
  1. its read **began** after the last `viewability_invalidate` of scope `guild` for
     it arrived;
  2. the bus has had no interruption or gap since then (spec 02, section 12);
  3. the read began less than **10 s** ago.

  A read that is still running when such a signal arrives does not count either: read
  that guild again.
- [critic] **"Arrived" means received from Redis, not handled by the loop that delivers.**
  Spec 02, 7.2 dates every view with the number of the last message received. A view made
  from a copy may carry today's number only if every signal up to that number has been
  counted against the copy. So whoever reads from Redis records a signal against the copy
  **before** anyone can see its number, in one step. Left to the loop, this happens: the
  loop is busy with message 85, signal 91 (a channel was hidden) has been received, a
  device connects, notes 91, finds the old copy still usable and calls its view current as
  of 91. When the loop gets to 91, nobody is behind, and the person keeps the channel.
  Dating the view with the copy's own number is not a way out: the role change of one
  member then waits until the copy is 10 s old, and the random runs still fail.
- [critic] **`guild_remove` and `guild_drop` count against the copy as well.** Node deletes
  the channel overrides that name a leaver along with the membership
  (`purgeMemberGuildState`, S/members.ts:27-54) and sends no other signal. Someone who is
  kicked and returns within 10 s would get back, from the copy, the private channel an
  override had opened for them. That is the very bug the purge was written against.

  Failures in 100,000 random runs each, with delivery waiting for refreshes and without
  (`probes/07-critic/guild_copy_model.py`): both rules 0 and 0; signals counted when
  handled 2,116 and 368; the copy's own number 145 and 0; no `guild_remove` rule 589 and
  520.
- If A3 names a role the guild object does not have, read the guild again, once. A new
  role sends no such signal (nobody holds it yet), so this is how it is noticed.
- If the new rows equal the old ones, keep the old object. Its finished classes stay
  good, and people who connect later get the same arrays as those already there.

Why these rules: the signal is sent just after Node's commit. Someone who connects in
the few milliseconds between gets a view from before the change. The signal then
finds the connection, or is kept for its handshake (spec 02, 7.5), and a refresh
corrects it. That is what happens to everyone else who is connected. The 10 s limit
is for signals that never come: without it, one lost signal would make every later
connect wrong too, where Node reads the database each time.

What is **not** shared or kept: A1 to A6 and C. They are read fresh for every
connect. They decide who the person is and what they belong to.

### 7.5 Using it

- **IDENTIFY**: for each guild of A3, `views.of(guild, user, role_ids)`. The
  connection keeps guild id and pointer.
- **Refresh** (spec 02, 7.2): read the guild and the roles of the members who are
  connected, call `of` for each, then group the connections by the pair (old
  pointer, new pointer). Same pointer: nothing to do. Otherwise compute the
  difference and serialize the `CHANNEL_DELETE` and `CHANNEL_CREATE` frames **once
  per pair**; only `s` differs between connections.
- **Delivery**: keep the connections of a guild grouped by view pointer. Whether a
  view holds the channel is then asked once per group (some 100 times in the test
  guild) and not once per connection.
- **A view is never changed in place.** What a connection holds changes only through
  a refresh or a membership signal, because the app is owed frames for it. A newer
  guild object alone changes nothing for people who are connected.

### 7.6 Memory

Node keeps three structures per connection for this. With 2,000 visible channels in
20 guilds they take 248 KB [M], 12 GB for 50,000 connections.

Shared, a connection needs 24 bytes per guild. The arrays need 8 bytes per channel
and view: at most 480 KB for all 120 views of the test guild. A bit set over the
guild's channels would take 64 bytes per view. That is worth it only if measurements
ask for it.

**Threads pile up.** Archiving does not delete, so every thread and forum post ever
made is a live row, unless someone deleted it. A server with 20,000 posts would need
160 KB per view. Rule 9 offers a way out: leave threads out of the arrays, keep one
`thread id → parent id` map per guild for everybody, and look a thread up through its
parent. Only `all` differs, because owners and administrators also see a thread whose
parent is gone. Do this from the start if forums matter.

People named by an override get an array of their own, though it often equals another
one. Keep the arrays of a guild in a `HashSet<Arc<[i64]>>` and hand out the one that
is there. Drop a guild object 10 s after its read; the arrays live as long as someone
holds them.

---

## 8. Load, failures and races on this path

- **The 15 s timer.** Node closes with 4009 `IDENTIFY not received in time` when a
  connection is not authenticated 15 s after it opened, even if its IDENTIFY came at
  once and is waiting for the database. Seen: closed at 15,006 ms during a slow query
  [M]. When everybody reconnects at once, this throws out people who are being
  served, and they come back for another round. **Stop the timer when IDENTIFY or
  RESUME arrives.** [critic] When a RESUME is refused let it run on with what was left
  (spec 01, 5.2 and 15), never with a new 15 s: a RESUME without a session id is refused
  before the token check and any limit, so a client could keep a socket open for ever.
- **Pace.** Let a fixed number of connects load at a time (32 is a fair start) and
  queue the rest in order of arrival. After a restart send READY at a steady rate
  ([critic] by letting people *start* loading at that rate, not by holding back a READY
  that is finished: what it says grows old, see C in 4.2);
  spec 04, 16.4 proposes 300 per second, because each one makes the app fetch 8 to 15
  lists from Node.
- **Failures.** A failed or timed-out statement: close 4000 `internal error`, no
  `INVALID_SESSION`. Give statements a time limit (10 s), so that a stuck database
  does not hold sockets for good. A failed batch of guilds fails everyone who waits
  for it; the next request starts a new one.
- **The socket closes while it waits.** Drop it from the queue; nothing else to undo.
- **Changes during the load.** A kick, a role change or a ban that lands between the
  read and the indexing is lost in Node. Close the gap as spec 02, 7.5 says: register
  the handshake under the user id right after the token verifies, before A1.
- **Presence first.** Write the presence entry to Redis before READY goes out (spec
  02, section 10).
- **A session that never got READY is not resumable.** Node keeps one for 60 s when
  the load fails after step 11, and runs the "user left" timers for it.

Recommended order: verify, limit, register the handshake, A1-A6, refuse or go on,
guilds and views, presence entry, C, then in one step kept signals, READY and index
([critic] in this order: spec 02, 7.5 step 4), then the background work of specs 04 and 05.

---

## 9. Do not copy

| Node | Do | Clients depend on |
| --- | --- | --- |
| `SELECT` of all 56 `users` columns: password hash, 2FA secret, bot secret and voice settings into gateway memory | A2 | the 35 keys of 5.2 |
| all rows of all guilds, read again for every connect | section 7 | the view |
| `IN ($1, …, $n)` with one parameter per channel: 65,534 or more and that account can never connect | arrays | nothing |
| three id structures per connection, 248 KB for 2,000 channels | shared arrays (7.6) | nothing |
| READY kept in the replay buffer | drop it once written (5.8; spec 01, 10.3) | nothing |
| the 15 s timer runs while IDENTIFY is served | stop it on arrival (section 8) | nothing |
| the achievement sync: 9 to 11 statements per connect. No index helps one of them: it reads the whole `messages` table to find "X joined" notices (`achv.test.ts`) | hand it to Node, which works through a list at its own pace (spec 05, section 5) | the toast for an unlock |
| presence announced again on every connect: one frame to every connection in every shared guild, **N² frames when N people reconnect** | spec 04, section 16 | friends and DM peers see the right dot; the person's own frame with `chosen_status` after READY |
| `last_seen_at` written twice, status and receipt columns read again | one statement each (spec 04) | nothing |
| signals lost during IDENTIFY | spec 02, 7.5 | nothing |
| `expires_at` and the owner of the session row not checked | keep it that way: a check there could only refuse people Node lets in | |

---

## 10. Tests that catch a wrong port

1. All of [V], with the rows turned into structs in code. Then the same rows inserted
   into Postgres and read with B1 to B4.
2. A property test: random guilds, `views.of(…) == viewable(…)` for every member, and
   the same view for two members whose roles that matter are equal.
3. All of [T] with an injected clock. Expect "refused" for the nine of 2.3.
4. All of [U]: build `user` from the row, compare bytes.
5. Every line of [X] over a real socket: frame, close code, and whether the socket
   stays open.
6. `exp` = now, now + 1; an intent token; a bot token.
7. A database that fails during IDENTIFY: close 4000 and **no** op 6 frame.
8. A database that hangs for 20 s: the socket stays open and gets READY.
9. READY next to Node's for the same account in one database: equal after sorting the
   four lists.
10. Voice: someone in a voice channel the person cannot view is not in
    `voice_states`; someone in a DM call is, with `guildId` null; the person's own row
    is.
11. 1,000 connects of members of one guild at once: count the statements. B1 to B4 run
    a handful of times, not 1,000.
12. A role edit, then a connect within 10 s: the new view. The same with the signal
    held back: the old view, corrected when the signal arrives.
13. Limit 60: attempts 1 to 60 pass, 61 closes with 4008 and no op 6. Redis away:
    all pass.

---

## 11. Settings and constants

| Name | Value | Where |
| --- | --- | --- |
| `JWT_SECRET` | at least 32 characters, the same as Node's | env.ts:86 |
| issuer, audience | `zekktris`, `zekktris-web` | A/tokens.ts:42-43 |
| leeway | 0 s | A/tokens.ts:68 |
| `DATABASE_URL`, `DB_POOL_MAX`, `DB_PREPARED` | URL; 20 (10 in docker-compose); `false`. [critic] The gateway's own pool setting is `GATEWAY_DB_POOL_MAX`, 10 (spec 05, 9.6) | env.ts:58, 472, 476 |
| `REDIS_URL` | the limit of 3.5 | env.ts:63 |
| `GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER` | 60; 0 = off | env.ts:324 |
| limit key, window | `zekktris:ratelimit:gateway-identify-user:<user id>`, 60,000 ms | L/rateLimit.ts:119, G/limits.ts:27-37 |
| close codes used here | 4000, 4004, 4005, 4008 | G/types.ts:137-146 |
| bits | `ADMINISTRATOR` 1, `VIEW_CHANNEL` 2, `MANAGE_CHANNELS` 1024 | perm:36-50 |
| **new**: age limit of a guild copy | 10 s | 7.4 |
| **new**: connects loading at once, statement time limit | 32, 10 s | section 8 |

## 12. Source versions

`git hash-object` of the files as quoted. A different id means the file changed after
this was written.

```text
eb3c02ae3b3f  apps/api/src/gateway/server.ts
d6c35ff66c8d  apps/api/src/gateway/connection.ts
d4f155276a89  apps/api/src/gateway/limits.ts
696774ef64a8  apps/api/src/gateway/types.ts
4c5c37095091  apps/api/src/gateway/presence.ts
5f94106b954d  apps/api/src/auth/tokens.ts
f3b0c6f09daf  apps/api/src/lib/dto.ts
19382a1f1481  apps/api/src/lib/rateLimit.ts
d64bbfe1bcc6  apps/api/src/env.ts
17ee680ed25f  apps/api/src/services/permissions.ts
ad15c89d37bc  apps/api/src/services/readStates.ts
6e8e0c17d5fe  apps/api/src/services/voice.ts
5b0379bc554f  apps/api/src/services/relationships.ts
59b877fb08e0  apps/api/src/services/dms.ts
3b5976dc4ec6  apps/api/src/services/instanceBans.ts
503505d4b562  apps/api/src/services/presence.ts
a2a261b6d98c  packages/shared/src/permissions.ts
0b9767721bf0  packages/db/src/schema/users.ts
62fd549c2ee4  packages/db/src/schema/channels.ts
c0254ac0add0  packages/db/src/schema/guilds.ts
```

## Open questions

1. **Reusing a guild for up to 10 s** (7.4) leans on noticing lost signals (spec 02,
   12.3 A). If that is not built, set the age limit to 0: then every batch reads
   again, which is still one read per batch and not one per person.
2. **How many Postgres connections may the service take?** Node uses 10 to 20 of the
   default 100. Recommended: 10.
