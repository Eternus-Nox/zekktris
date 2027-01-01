# The order of the work

A critique of `rust/docs/server.md`, by the critic for order, size and shape.
2026-12-22. Lines are lines of code in the working tree of that evening,
without comments and blank lines, unless a file:line says otherwise.

How the numbers came about: a script reads `apps/api/src` with TypeScript's own
type checker and follows every name from each route down, through imports,
dynamic imports and wrappers, up to the tables, events, limits, locks and
outside systems. It tells apart what runs before the answer and what is started
and not waited for (`void ...`). Checked by hand against the reaction and send
routes. Its limits: a table only named inside a computed string is missed; a
function that a route reaches only in one branch counts in full; and nothing here
was run, only read.

## In short

1. **The order drags half of the server in.** After wave 2 of the plan, 51 of
   323 routes (16 %) have moved and 10,100 of 22,800 lines of shared code
   (44 %) had to be there, among them push services, badges, pets, streaks,
   pokes, bots, link previews and LiveKit.
2. **One request is most of the traffic**, and it is cheap to move: all three
   apps ask the open conversation for new messages every 3 seconds. With the
   two voice lists and the stage list, four routes and 1,000 lines of shared
   code answer roughly eight of ten requests (worked out from the apps' timers,
   not measured).
3. **If direct messages, friends, push and badges come before voice, rights
   and sending, nothing has to be handed back to Node**, in any step. The
   plan's hand-over of notifications through Redis can be dropped.
4. **Sending goes near the end, not second.** It is one route with 681 lines
   of its own that reaches 7,500, and few people send much.
5. **Caddy with two upstreams does not do what the plan says.** Put
   `zk-server` into the api container, in front of Node. Then the update script
   and the way back stay as they are, and the Caddyfile changes by a few lines.

## 1. The plan's order, measured

"Before" is shared code (`services/`, `lib/`, events) that runs before the
answer, "after" what is started and not waited for. Both count only what no
earlier wave needed. The routes' own code comes on top.

| Wave | Routes | Own lines | New before | New with after | Running total with after |
|---|---|---|---|---|---|
| 1 reading, reactions, pins, typing, saved | 26 | 1,035 | 2,947 | 4,935 | 4,935 |
| 2 sending, uploads, AutoMod, threads, polls | 25 | 1,367 | 3,798 | 5,192 | 10,127 |
| 3 servers | 73 | 2,303 | 3,951 | 4,035 | 14,162 |
| 4 DMs, friends, pokes, pets, badges | 28 | 813 | 3,422 | 1,484 | 15,646 |
| 5 accounts, family | 75 | 2,039 | 3,745 | 3,892 | 19,538 |
| 6 voice, webhooks, bots, push | 42 | 931 | 1,552 | 1,628 | 21,166 |
| 7 admin, backups, jobs | 54 | 1,291 | 1,679 | 1,611 | 22,777 |

(Wave 7 without the jobs: another 2,900 lines are reached only from
`index.ts`. `main()` alone is 501. The plan gives them one word.)

What pulls the early waves wide:

- **Reactions (wave 1).** `PUT .../reactions/:emoji/@me` (messages.ts:2548) can
  give a role (reaction roles), which changes what someone may see, takes them
  out of hidden voice channels, and so needs LiveKit and the stage tables. After
  the answer: a badge check (`achievementsForUser`, 667 lines in one function)
  and a notification (APNs, FCM, Web Push, our own HTTP client). 1,382 lines
  before the answer, 3,279 with what follows. The three other reaction
  deletions, by moderators, need 330 to 350.
- **Sending (wave 2).** `POST .../messages` (messages.ts:635): 681 lines of its
  own, 3,372 before the answer, 7,514 with what follows, from 53 files. Ten kinds
  of work start after the answer (messages.ts:1319 to 1790): thread activity,
  badges, "delivered", link previews, bots, notifications, pokes, pets, streaks,
  streak badges.
- **Threads and posts (wave 2)** create channels, so they need the channel and
  rights code of wave 3 (`applyGuildPermissionChange`, LiveKit).
- **35 routes reach LiveKit; the plan has voice in wave 6.** 18 of them are in
  wave 3: whoever changes a right, a role, a channel or a membership may have to
  put somebody out of a call (`evictWhoMayNotConnect`, dispatch.ts).
- **`supervision.ts`** (family, wave 5) is reached by 75 routes from wave 1 on,
  but only by 60 to 125 of its 1,075 lines: "is this child allowed to". Those
  belong to step 2, the rest to accounts.

## 2. What the apps ask for most

Read from the apps, not measured. While somebody has the app in front of them:

| Request | How often | Where |
|---|---|---|
| `GET /channels/:id/messages?after=` for the open conversation | every 3 s | web `MessageView.tsx:416`, iPhone `AppStore.swift` (`openChannelPollTimer`), Android `AppStore.kt:6485` |
| `GET /guilds/:id/voice/states` for the open server | every 15 s | web `Shell.tsx:595`, iPhone every fifth tick of the same timer |
| `GET /channels/:id/voice/states` during a call | every 10 s | web `AppState.tsx:4201` |
| `GET /channels/:id/stage` on a stage | every 4 s | iPhone `Voice.swift:2361`, Android `StageScreen.kt:105` |
| `POST /channels/:id/typing` while typing | every 4 s | web `Typing.tsx:37` |
| `POST /auth/refresh` | every 15 min | `ACCESS_TOKEN_TTL_SECONDS` 900 |
| about 10 lists at each start and reconnect | per start | web `AppState.tsx`, "READY": servers, channels, members, roles, DMs, read states, notification settings, friends, nicknames, family |

Half an hour with a conversation open is 600 + 120 requests of the first two
kinds; starting, opening ten chats, sending 20 messages, typing and read marks
make 100 to 200. 1,000 people with the app open are about 330 requests a second
for new messages, almost all answered with `{"messages":[]}`.

That empty answer costs Node 7 statements in a server channel (channel; server,
membership, role ids; overrides; roles; messages) and 3 in a direct message,
plus one look into Redis for the session. In Rust it can be one statement for
the rights and one for the messages. **This one route is where the server gets
faster; every other one is about getting rid of Node.**

Before anybody relies on this: the API logs every request with its path. One
count over a day of `docker logs zekktris-api`, ids replaced by `:id`, gives the
true list and should go into the plan.

## 3. Proposed order

Rules: first what only reads; then what writes and tells the apps; then what
needs outside services; sending when everything it sets off is there; accounts
and admin last, because they are asked rarely and hurt most.

| Step | What | Routes | Own | New before | New with after | Why here |
|---|---|---|---|---|---|---|
| 0 | `zk-core`, the frame, passing on, the twin run | - | - | 2,100 (core) | | the gateway crate has much of it already: settings, log, database, Redis, tokens, limits, JSON, rights for lists |
| 1 | The message list and the three voice and stage lists | 4 | 233 | 1,018 | 1,077 | most of the traffic, the rights code and the message DTO, on the smallest area there is. Writes one thing: seen marks in DMs |
| 2 | All other lists the apps load: servers, channels, members, roles, emoji, events, DMs, friends, read states, searches, pins, saved, me | 53 | 1,189 | 2,374 | 2,374 | no row, no event, no outside call: going back costs nothing, and real traffic can judge it (section 8, A) |
| 3 | Small writes: read marks, typing, saved, pins, deleting messages and reactions of others, events, invites, reports, AutoMod rules, bots' settings, creating webhooks, nicknames, order of the server bar | 46 | 1,127 | 2,030 | 2,063 | rows and events, nothing outside |
| 4 | Direct messages, friends, pokes, pets, votes, badges, devices for push | 30 | 880 | 3,589 | 3,992 | brings push, badges and our HTTP client, which steps 5 and 7 start after their answers |
| 5 | Rights and voice: servers, channels, roles, members, bans, own reactions, calls, stages | 47 | 1,654 | 3,741 | 3,976 | 26 of the 35 routes that reach LiveKit, nearly all because a change of rights can put somebody out of a call. Goes live in two parts: rights, then calls and stages |
| 6 | Pictures and files: avatars, banners, icons, emoji, changing and deleting webhooks and stickers (their picture goes too), `/cdn`, import and export, clearing a channel | 17 | 504 | 1,061 | 1,061 | form uploads and files, tried on small pictures before the big one |
| 7 | Sending: messages, edits, threads, posts, webhooks, bot commands, link previews and their pictures | 8 | 1,081 | 2,303 | 3,085 | the hardest route, when all it sets off is written and proven |
| 8 | Accounts and family. In parts: sessions and sign-in; 2FA and passkeys; mail; family | 66 | 1,835 | 3,299 | 3,538 | hashes, tokens, mail |
| 9 | Admin, then the jobs | 52 | 1,276 | 1,679 | 1,611 | the jobs are another 2,900 lines |
| 10 | One program with the gateway; Node goes | | | | | |

After step 3 a third of all routes have moved (103 of 323), with 5,500 of 22,800
shared lines, and not one of them has needed push, LiveKit, mail or a file.

**No hand-over to Node is needed.** In this order nothing that Rust answers sets
off work that isn't in Rust yet. The plan's hand-over ("Rust hands them over
through Redis") would mean cutting 320 lines (messages.ts:1491 to 1814) out of
the send route, where they use about ten of its local variables, into a function
that works from ids, and a list with claims, only to throw both away later. If a
step has to be moved forward all the same: `SADD zekktris:gateway:achievements <user id>` already
exists for badges (gatewayJobs.ts), but works at most once a minute for each
person; the rest would need a list, as `side-by-side.md` (C) draws it.

**The gateway goes live first, alone.** Today it is "not in use yet"
(rust/README.md). Otherwise each area has to be judged twice, with Node holding
the connections and with the gateway holding them; and Node as a mere listener
drops part of what follows a change of rights (`side-by-side.md`, B).

### What has to be there first

Shared code by the step that first needs it, largest first.

| Step | Files (lines needed by then) |
|---|---|
| 0 | table definitions 1,664 (generated in Rust), `lib/redis` 456, `env` 254, `auth/middleware` 153, `cluster` 146, `multipartCompat` 124, `errors` 104, `lib/rateLimit` 103, `auth/tokens` 92, `session-blacklist` 81, `lib/request` 58, `lib/jwt` 56, `snowflake` 50, bus 63 |
| 1 | `permissions` 337, `lib/dto` 290, `messages` 106, `@shared/permissions` 98, `polls` 79, `mediaProxyUrl` 35 (its signature is in every message with a link preview), `voice` 33 |
| 2 | `messages` 314, `lib/dto` 303, `supervision` 241, `permissions` 145, `events` 127, `relationships` 113, `dms` 112, `savedMessages` 96, `pokes` 95, `members` 92, `bots` 82, `discovery` 70 |
| 3 | `events` 295, `bots` 184, `dispatch` 146, `fieldCrypto` 110, `dms` 109, `automod` 109, `readStates` 105, `lib/validation` 97, `webhooks` 84 |
| 4 | `achievements` 692, `pets` 440, `dms` 428, `push` 302, `relationships` 262, `apns` 237, `publicHttp` 219, `fcm` 182, `dispatch` 111 |
| 5 | `channels` 585, `voice` 530, `permissions` 353, `dispatch` 294, `members` 268, `guilds` 258, `stage` 235, `roles` 229, `lib/livekit` 177 |
| 6 | `guildBackup` 282, `uploads` 209, `imageHeader` 108, `media` 84, `stickers` 88, `emojis` 62, `webhooks` 61 |
| 7 | `messages` 445, `embeds` 246, `automod` 217, `htmlMeta` 215, `mediaProxy` 205, `messageGates` 130, `mentions` 123, `security` 105, `automodBudget` 102 |
| 8 | `supervision` 729, `twoFactor` 284, `smtp` 283, `accountChanges` 200, `refresh-replay` 191, `webauthn` 188, `purge` 181, `email` 159, `sessions` 157 |
| 9 | `livekitLive` 392, `uploads` 377, `livekitDiagnostic` 185, `metrics` 148, `backupSnapshots` 121 |

`permissions.ts` (859 lines, 127 routes), `lib/dto.ts` (615, 153) and
`dispatch.ts` (769, 122) are used by more than a third of the server. They
deserve the first and the most thorough review.

## 4. What has to move together

**Locks: nothing.** All of them are taken in Postgres and hold across programs,
as long as the key text is the same to the letter:

| Lock | Key | Taken by |
|---|---|---|
| Channel order of a server | `hashtextextended('channel-layout:' + guild, 0)` | creating, moving, deleting channels |
| Stored file | `hashtextextended('cdnfile:' + attachment, 0)` | uploads, clearing, storage |
| Vote | `hashtextextended(poll + ':' + user, 0)` | voting |
| Streak | `hashtextextended(channel, 0)`, no prefix | sending in a DM |
| Pet | `hashtextextended('pet:' + channel, 0)` | everything with pets, sending |
| Slow mode | two 32-bit numbers: the low 32 bits of channel and author, signed (`id as i32`) | sending |
| One DM per pair | `hashtext(pair)`, see `pairKey` in dms.ts | opening a DM |
| Family | `hashtext('supchild:' + child)`, then `hashtext('supparent:' + parent)` | linking, also a guardian's yes to another one |
| Somebody in a server | `hashtextextended('member:' + guild + ':' + user, 0)` | every way in, bans, a guardian who blocks the server for them, handing it over |
| Two people | `hashtextextended('suplink:' + lower + ':' + higher, 0)` | asking to be a guardian, or for one |
| Limits by count | `'automod-rules:' + guild`, `'scheduled-messages:' + user`, `'watch-words:' + child`, `'email-change:' + user`, all `hashtextextended(..., 0)` | creating those |

**Memory of the process.** Five things, each with a consequence:

| What | Routes | What to do |
|---|---|---|
| Anti-spam window, `security.ts:369` | sending, threads, posts, `commands/invoke` | move the four together (step 7). The plan has the first three in wave 2 and the last in wave 6: in between everybody has two windows |
| AutoMod settings and word lists, 15 s, cleared at once when an admin changes them | 11, from sign-up to webhooks | as long as the admin pages are in Node, a change reaches Rust up to 15 s late. Read them with the check in Rust, it is one row and a short list; or note it as an intended difference |
| Perk matrix, 30 s, cleared the same way | `GET /instance/monetization` (step 2), uploads, sending, `PUT /admin/monetization` | the page would show the old matrix right after saving. No cache in Rust: one row |
| Supervised children, 15 s | sending, editing, naming a pet | nothing: late today too |
| Storage scan, 20 s | admin, clearing a channel | nothing: a number on an admin page |

**Short-lived sign-in state** (quick login, device sign-in, passkey challenges,
replayed refresh tokens, revoked sessions) is in Redis, and in memory only
without `REDIS_URL`. So `zk-server` has to refuse to start without Redis, as the
gateway setting already does (env.ts:609).

**Ids.** Each process has a worker number in its ids, leased in Redis
(`zekktris:cluster:worker:<n>`, cluster.ts:88). `zk-server` has to lease one
too. And if `WORKER_ID` is set in `.env`, Node takes it without a lease
(cluster.ts:142), and a second program with the same settings would take it too:
both would then make the same primary keys. `zk-server` must ignore
`WORKER_ID`, and has to take a number that the lease shows as free and that is
not the pinned one. The last resort without Redis is a hash of the host name
(cluster.ts:82): in one container that is the same number for both, so
`zk-server` has to wait for Redis instead. The plan says only "ids".

## 5. Where the frame doesn't fit

The frame fits the usual route well. It lacks, or gets wrong:

| What the routes do | How many | What is missing |
|---|---|---|
| **The client goes away in the middle.** In Node a route always runs to its end. With hyper the function of a request is dropped when its connection closes (its default for HTTP/1, as I know its documentation; not looked up or tried here, so the first thing to test). A phone that loses its network just after sending: message stored, no event, no notification, nobody sees it | all that write | run every route as a task of its own (`tokio::spawn`), which the connection only waits for. A twin story that hangs up in the middle. This is the one gap that loses things without a trace |
| Form uploads, up to 10 files of 100 MB, `payload_json` beside them, bare part names from old Android builds (`multipartCompat`) | 10 | `cx.form()`: files to disk piece by piece, after the rights were checked. Node holds them in memory whole |
| Answers that aren't JSON: empty (204), a picture, text for Prometheus, a file with a stream behind it | 13 | `Answer` with a body of any kind; HEAD is answered like GET (Hono does it by itself) |
| Cookies set, read, deleted | 9 | in `Cx` and `Answer` |
| Four kinds of callers: `Bearer`, `Bot`, `Intent` (three routes only), nobody (26 routes). Besides: only people, not bots (24 routes), staff (49) | 323 | `caller()` alone would let a bot create bots. `person()`, `staff()`, `admin()`, `intent` as part of the route's line in `ROUTES`, so that a list shows who may ask what |
| Address, query and body are checked one after the other, each with its own answer | all with a body | `fields()` must not gather the three into one refusal |
| Changing only the fields that were sent (`.set(update)`) | 11 places: profile, server, channel, role, event, webhook, sticker, AutoMod rule, discovery, voice state, channel order | "one const per statement" can't say that. One small helper that joins `column = $n` from column names in the code |
| Optional filters (`and(...conds)`) | 17 places: message lists, searches, admin lists, audit log | for the message list one statement per case; for the rest `$2 IS NULL OR ...` is fine |
| Chosen columns, sums, joins | 471 of 628 selects, 87 joins | the struct per table fits a quarter of the statements. Say plainly: a statement may have its own small struct. And don't read whole `users` rows for a name and a picture, as `messages.ts` does today: the row holds the password hash |
| `publish()` | `dispatch.ts` does more than send: `refreshUserViewableChannels`, `evictWhoMayNotConnect`, `applyGuildPermissionChange` and `applyMemberRoleChange` read tables and call LiveKit, and 12 functions touch the live connections themselves (who gets what, who is thrown out), for which Rust has to send the signals | a module of its own, "what follows from a change of rights", with the signals the gateway knows. It is the heart of step 5 |
| `later()` | 110 places | what happens at the limit: a call must still ring. Two queues, or no limit for what a person waits for |
| Very long transactions: import of a server, deleting an account | 4 | no time limit from the frame, and not one of the pool's last connections |

Not a problem: server-sent events, redirects, conditional answers (ETag, 304) and
ranges. No route uses them; files on disk are served by Caddy.
Statements are prepared once per connection, unless a pooler is in between
(zk-core, db.rs).

## 6. Passing on: inside zk-server, but not as drawn

**Passing on inside `zk-server` is right**, Caddy choosing by path is not. The
list of moved routes would exist twice; `GET /channels/*/messages` moves in step
1 and `POST` to the same address in step 7, so Caddy would need methods and
patterns for 323 addresses; and whatever the two lists disagree on (a trailing
slash, `%2F`, HEAD) is a 404 that nobody expects. A proxy for what is unknown is
needed in any case.

**A container of its own with Caddy falling back to Node is not.** What the plan
draws doesn't happen by itself (as I know Caddy's documentation; not looked up or
tried here, there is no Caddy on this Mac):

- Caddy doesn't try a second server unless `lb_try_duration` is set, and doesn't
  remember that one is down unless `fail_duration` is. With `lb_policy first`
  alone, every request gets a 502 for as long as `zk-server` is away.
- With both set, a `zk-server` that takes connections and then hangs or answers
  500 is still "up". That is the likelier fault.
- Requests under way when it dies are lost, POSTs too. That is right (a second
  try could store a message twice), but "costs nothing" it is not.
- `scripts/update.sh` builds and rolls back `api proxy` by name (lines 254, 273
  and 337) and restarts `api` alone first. A third image would stay the old one
  at each update and the new one at each rollback. An old `zk-server` beside a new
  Node, or the other way round, is a state that nobody tests.
- After a restart of the machine `zk-server` may answer before Node has brought
  the database up to date (`depends_on` counts only at `up`).

**Instead: one container, two programs** (built like this, but with one address
for Caddy, and Node starts `zk-server`: [server.md](../server.md)). The api image has a Rust stage already
(`zk-media`). The entrypoint starts Node on port 3001 and, once Node is ready,
`zk-server` on 3000. If Node ends, the container ends, as today; if `zk-server`
ends, it is started again. Then:

- One image, so both are always from the same version, built, health-checked,
  rolled back by the update script as it is. Nothing new for the owner.
- `docker-compose.yml` stays the same but for the setting. In the Caddyfile,
  `/gateway` goes to 3001 while Node holds the connections, and the rest gets
  both addresses: `reverse_proxy api:3000 api:3001` with `lb_policy first`,
  `lb_try_duration 2s`, `fail_duration 5s`. The container is there, so a missing
  program is a refused connection, at once, and Node answers.
- The way back: `RUST_AREAS=` empty in `.env` and `docker compose up -d api`. The
  gateway holds the live connections, so nobody is thrown out.

**What passing on has to get right.** Each is a story for the twin run, Node
asked directly against Node behind `zk-server`:

1. An upload refused early (401, 403, 413, 429) while 100 MB are still coming:
   the answer has to arrive, not a broken connection.
2. An upload that takes 14 minutes. Node allows 15 (index.ts:37); no shorter
   limit in between, but 60 s for headers.
3. Node closes a quiet connection after 5 s (its default, checked with 26.2).
   Connections to it must be given up earlier, 4 s, or now and then a POST meets
   one that is just closing and fails.
4. The client gives up in the middle of an upload: Node has to see it.
5. `X-Real-IP` as Caddy set it. Every limit by address depends on it
   (lib/request.ts), and with a missing header all strangers share one.
6. `X-Request-Id`: made by `zk-server`, kept by Node, so that both logs agree.
7. A 1 GB upload doesn't show in the memory of `zk-server`.

What it costs an upload is one more copy inside the machine. That wasn't measured,
but the file comes in over an internet line many times slower than that. Step 6
ends it for pictures, step 7 for messages.

## 7. The numbers

- **Routes:** 317 under `/api/v1`, and six more: `/health`, `/health/ready`,
  `/metrics`, `/cdn` twice, `/api/webhooks/:id/:token`. `/metrics` isn't passed
  on by Caddy; whoever scrapes `api:3000` inside keeps it only if `zk-server`
  passes it on too.
- **Lines:** 69,000 with comments. Code: 9,800 in the routes, 22,800 shared,
  2,100 core, 1,700 table definitions, 2,900 jobs: about 39,000. Node's gateway
  (2,200) is not in that, it is written already.
- **Memory:** "under 60 MB for API and gateway together" holds on the last day,
  not before. Until then Node, the gateway and `zk-server` all run, and memory
  goes up a little with each step. What is saved comes from the gateway (now) and
  from switching Node off (step 10). So the way isn't worth much if it stops at
  step 7, and the plan should say so.
- **Postgres:** Node 10 (Compose), the gateway 10, `zk-server` 10, one or two for
  a backup: about 32 of the 100 that Postgres allows. No problem, but
  `zk-server` needs a setting of its own (`GATEWAY_DB_POOL_MAX` is the model): who
  has raised `DB_POOL_MAX` to 40 would otherwise be at 90.
- **Building:** the api image builds the Rust programs on the owner's machine at
  every update that touches `rust/`. Today that is `zk-media` with 21 crates; the
  gateway already has 79 (`cargo tree`), and HTTP, TLS and regular expressions
  come on top. Put the dependencies into a layer of their own, or every update
  builds them all again, and look at the space check in update.sh (3 and 6 GB)
  again. How long it takes wasn't measured.

## 8. What the plan should say and doesn't

- **A. Reads are judged by real traffic, not only by stories.** Stories play in
  worlds made for them. The real database has rows from every earlier version:
  files from before the long addresses, pictures of the old kind
  (`oldPictures.ts`, `cdnRekey.ts` exist because of them), messages without an
  author, forwards whose source is gone. For steps 1 and 2 let Node answer and
  let `zk-server` work out its own answer beside it, for a sample of requests;
  where they differ, ask both again (a message may have come in between) and log
  route, status and the path in the JSON, never a value. One GET writes: the
  message list marks DMs as seen. In this mode Rust leaves that out.
- **B. A read that fails in Rust is asked again at Node.** A panic, a 500, no
  answer within 5 seconds: for GET, `zk-server` passes the request on and logs
  the fault. A few lines, and the apps notice nothing. Never for writes.
- **C. Passing on goes live by itself first**, with no area moved, for a week. It
  touches every request and every upload; a fault in it should not be looked for
  in an area.
- **D. A count from the access log** (section 2) before step 1, and after each
  step the time per request from the same log, before and after. That shows
  whether a step brought anything.
- **E. The jobs.** 17 timers in `index.ts`, two in `gatewayJobs.ts`, 2,900 lines
  that no route reaches: finding old files, streak warnings, delivering scheduled messages,
  deleting inactive accounts, asking LiveKit who has left. One process runs them,
  the one that holds the lease in Redis (`leaderInterval`, cluster.ts). A job
  that moves has to be switched off in Node by the same setting that switches it
  on in Rust, and both must respect the same lease, or it runs twice (two
  warnings) or not at all.
- **F. How long there is a way back.** As long as Node's copy of a moved area may
  answer again, each change to that area has to be made twice. Set an end: the
  copy goes when the step after the next has been live for two weeks. And no new
  features in an area while it moves.
- **G. The gateway first** (section 3), and `zk-core` cut out of the gateway
  either before it goes live or once it has run quietly for some weeks. In between,
  moving reviewed code around is a risk for nothing. The gateway has an HTTP reader of its own
  (`httparse`, http.rs) and the plan wants `hyper`; step 10 puts both into one
  program. Decide now which one stays.

## 9. Faults in the plan, by weight

| Weight | What | Section |
|---|---|---|
| breaks the plan | Waves 1 and 2 need code from waves 3 to 6: LiveKit, push, badges, pets, streaks, bots | 1, 3 |
| breaks the plan | Caddy doesn't fall back to Node as drawn; "without the Rust server Node answers, at once" isn't true | 6 |
| serious | A client that leaves cancels the route in the middle | 5 |
| serious | A pinned `WORKER_ID` gives both programs the same ids | 4 |
| serious | Handing notifications to Node means taking the send route apart first; with another order it isn't needed | 3 |
| serious | A third image isn't built or rolled back by the update script | 6 |
| serious | `publish()` leaves out what a change of rights sets off | 5 |
| serious | Stories never see old rows | 8 A |
| serious | The jobs, and who runs them | 8 E |
| worth fixing | No forms, files, cookies, empty answers, kinds of callers in the frame | 5 |
| worth fixing | "One const per statement" and "one struct per table" don't fit 28 and 471 places | 5 |
| worth fixing | The four routes with the anti-spam window are in two waves | 4 |
| worth fixing | The memory target holds only at the end, and differs from the gateway's | 7 |
| worth fixing | 323 routes, not 317 | 7 |

## 10. All routes

By proposed step, then by area. **Lines**: the route's own / shared code before
the answer / with what follows it. **Services**: files in `services/`; behind the
`+` those needed only after the answer. **Reads**, **Writes**: tables; `rights`
stands for channels, guilds, guild_members, member_roles, roles,
permission_overrides and dm_recipients; `*` is written only after the answer.
**ev**: functions of `gateway/dispatch.ts`, so also signals and what follows from
a change of rights. Not repeated in each row: the sign-in check (Redis
`zekktris:revoked:session:`; for bots a row of `users`; for Intent tokens
`sessions` and `users`). `limit:` names the limiter
(`zekktris:ratelimit:<name>:`). No route calls another one. Shared inside the
route files: `loadChannelContext` (messages.ts, 26 routes) and small helpers.

How the table was made, for whoever wants to run it again: the scripts are in
the transcript of the critic before this one (`graph.mjs`, `lib.mjs`,
`areas.mjs`), with `info.mjs`, `steps.mjs` and `mktable.mjs` from this one.

### Step 1: What is asked all the time (4 routes)

| Route | Area, plan's wave | Lines | Services | Reads | Writes | Events, outside, limits, locks |
|---|---|---|---|---|---|---|
| GET /channels/:channelId/messages | read messages, 1 | 174 / 749 / 808 | channels dms messages permissions polls | rights users message_user_mentions message_role_mentions reactions stickers attachments polls poll_options poll_votes | messages* | ev after: messageViewed |
| GET /channels/:channelId/stage | stage, 6 | 21 / 351 / 351 | permissions stage | rights stage_participants | - | - |
| GET /channels/:channelId/voice/states | voice, 6 | 22 / 276 / 276 | channels dms permissions voice | rights voice_states | - | - |
| GET /guilds/:guildId/voice/states | voice, 6 | 16 / 344 / 344 | permissions voice | rights voice_states | - | - |

### Step 2: Lists the apps load at start and on opening something (53 routes)

| Route | Area, plan's wave | Lines | Services | Reads | Writes | Events, outside, limits, locks |
|---|---|---|---|---|---|---|
| GET /guilds/:guildId/audit-log | audit log, 3 | 30 / 204 / 204 | audit permissions | audit_log_entries users guilds guild_members member_roles roles | - | - |
| GET /guilds/:guildId/audit-log/export | audit log, 3 | 19 / 191 / 191 | audit permissions | audit_log_entries users guilds guild_members member_roles roles | - | - |
| GET /guilds/:guildId/automod-rules | automod rules, 2 | 13 / 157 / 157 | automod permissions | automod_rules guilds guild_members member_roles roles | - | - |
| GET /guilds/:guildId/bans | bans, 3 | 11 / 186 / 186 | bans permissions | bans users guilds guild_members member_roles roles | - | - |
| GET /guilds/:guildId/commands | bots, 6 | 11 / 67 / 67 | botOwner bots permissions | bot_commands users guild_members | - | - |
| GET /users/@me/bots | bots, 6 | 6 / 48 / 48 | bots | users | - | people only |
| GET /users/@me/bots/:id/commands | bots, 6 | 13 / 35 / 35 | bots | bot_commands users | - | people only |
| GET /channels/:channelId | channels, 3 | 16 / 348 / 348 | channels permissions | rights | - | - |
| GET /channels/:channelId/permissions | channels, 3 | 13 / 279 / 279 | channels permissions | rights | - | - |
| GET /guilds/:guildId/channels | channels, 3 | 39 / 381 / 381 | channels permissions | rights | - | - |
| GET /discovery | discovery, 3 | 26 / 76 / 76 | discovery | guilds | - | limit: discovery-list |
| GET /users/@me/channels | dms, 4 | 34 / 414 / 414 | dms pokes relationships streaks supervision | pokes dm_recipients relationships users child_restrictions parent_child_links dm_streaks channels | - | - |
| GET /users/@me/channels/:channelId/settings | dms, 4 | 16 / 40 / 40 | dms | dm_notification_prefs dm_settings dm_recipients | - | - |
| GET /users/@me/dm-nicknames | dms, 4 | 6 / 9 / 9 | dms | dm_nicknames | - | - |
| GET /guilds/:guildId/emojis | emoji + stickers, 3 | 11 / 30 / 30 | emojis permissions | guild_emojis guild_members | - | - |
| GET /guilds/:guildId/stickers | emoji + stickers, 3 | 11 / 31 / 31 | permissions stickers | stickers guild_members | - | - |
| GET /guilds/:guildId/events | events, 3 | 77 / 422 / 422 | events permissions | rights users event_rsvps scheduled_events | - | - |
| GET /guilds/:guildId/events/:eventId | events, 3 | 27 / 420 / 420 | events permissions | rights users event_rsvps scheduled_events | - | - |
| GET /guilds/:guildId/events/:eventId/attendees | events, 3 | 27 / 356 / 356 | events permissions | rights event_rsvps users scheduled_events | - | - |
| GET /users/@me/events | events, 3 | 82 / 402 / 402 | events permissions | rights scheduled_events event_rsvps users | - | - |
| GET /family/me | family, 5 | 4 / 212 / 212 | supervision | users parent_child_links child_restrictions | - | people only |
| GET /users/@me/relationships | friends, 4 | 23 / 26 / 26 | relationships | relationships users | - | - |
| GET /instance/info | instance, 7 | 11 / 0 / 0 | - | - | - | no sign-in |
| GET /instance/monetization | instance, 7 | 4 / 67 / 67 | instanceSettings monetization | instance_settings | - | memory: perk cache |
| GET /guilds/:guildId/invites | invites, 3 | 11 / 152 / 152 | invites permissions | invites guilds guild_members member_roles roles | - | - |
| GET /invites/:code | invites, 3 | 14 / 42 / 42 | invites | guild_members invites guilds | - | no sign-in |
| GET /guilds/:guildId/members | members, 3 | 18 / 133 / 133 | members permissions | guild_members users member_roles | - | - |
| GET /guilds/:guildId/members/:userId | members, 3 | 21 / 79 / 79 | members permissions | guild_members users member_roles | - | - |
| GET /guilds/:guildId/onboarding/stats | members, 3 | 33 / 133 / 133 | permissions | guild_members guilds member_roles roles | - | - |
| GET /channels/:channelId/pins | pins, 1 | 20 / 793 / 793 | channels dms messages permissions polls | rights users message_user_mentions message_role_mentions reactions messages attachments stickers polls poll_options poll_votes | - | - |
| GET /users/:id | profile, 5 | 28 / 170 / 170 | relationships subscriptions supervision | users parent_child_links subscriptions relationships guild_members | - | - |
| GET /users/@me | profile, 5 | 15 / 140 / 140 | subscriptions supervision | users parent_child_links subscriptions | - | - |
| GET /users/@me/notification-settings | push, 6 | 6 / 17 / 17 | notifications | notification_overrides | - | - |
| GET /channels/:channelId/messages/:messageId/reactions/:emoji | reactions, 1 | 55 / 346 / 346 | channels dms messages permissions reactions | rights users reactions messages | - | - |
| GET /channels/:channelId/attachments | read messages, 1 | 36 / 326 / 326 | channels dms messages permissions | rights messages attachments | - | - |
| GET /channels/:channelId/messages/:messageId | read messages, 1 | 38 / 515 / 515 | channels dms messages permissions reactions | rights users reactions attachments messages | - | - |
| GET /channels/:channelId/messages/search | read messages, 1 | 35 / 810 / 810 | channels dms messages permissions polls | rights users message_user_mentions message_role_mentions reactions messages attachments stickers polls poll_options poll_votes | - | - |
| GET /guilds/:guildId/messages/search | read messages, 1 | 34 / 469 / 469 | messageSearch messages permissions | rights messages users | - | - |
| GET /users/@me/dms/search | read messages, 1 | 25 / 556 / 556 | messages polls | users message_user_mentions message_role_mentions reactions messages channels attachments stickers polls poll_options poll_votes dm_recipients | - | - |
| GET /users/@me/mentions | read states, 1 | 58 / 856 / 856 | messages permissions polls | rights users message_user_mentions message_role_mentions reactions messages attachments stickers polls poll_options poll_votes | - | - |
| GET /users/@me/read-states | read states, 1 | 5 / 18 / 18 | readStates | read_states | - | - |
| GET /guilds/:guildId/reports | reports, 3 | 35 / 414 / 414 | permissions reports | rights reports users | - | - |
| GET /guilds/:guildId/reaction-roles | roles, 3 | 12 / 145 / 145 | permissions reactionRoles | reaction_roles guilds guild_members member_roles roles | - | - |
| GET /guilds/:guildId/roles | roles, 3 | 11 / 35 / 35 | permissions roles | roles guild_members | - | - |
| GET /guilds/:guildId/self-assignable-roles | roles, 3 | 11 / 40 / 40 | permissions roles | roles guild_members | - | - |
| GET /users/@me/saved | saved, 1 | 46 / 836 / 836 | messages permissions polls savedMessages | rights users message_user_mentions message_role_mentions reactions messages attachments stickers polls poll_options poll_votes saved_messages | - | - |
| GET /users/@me/saved/members | saved, 1 | 20 / 19 / 19 | savedMessages | saved_messages | - | - |
| GET /users/@me/scheduled-messages | scheduled, 2 | 18 / 12 / 12 | scheduledMessages | scheduled_messages | - | - |
| GET /guilds | servers, 3 | 5 / 42 / 42 | guilds | guilds guild_members | - | - |
| GET /guilds/:guildId | servers, 3 | 12 / 50 / 50 | guilds permissions | guilds guild_members | - | - |
| GET /channels/:channelId/threads | threads, 2 | 17 / 369 / 369 | channels dms permissions threads | rights | - | - |
| GET /users/@me/voice-prefs | voice prefs, 5 | 9 / 0 / 0 | - | users | - | - |
| GET /channels/:channelId/webhooks | webhooks, 6 | 11 / 320 / 320 | permissions webhooks | rights webhooks | - | - |

### Step 3: Small writes (46 routes)

| Route | Area, plan's wave | Lines | Services | Reads | Writes | Events, outside, limits, locks |
|---|---|---|---|---|---|---|
| DELETE /guilds/:guildId/automod-rules/:ruleId | automod rules, 2 | 17 / 172 / 172 | audit automod permissions | guilds guild_members member_roles roles | automod_rules audit_log_entries | - |
| PATCH /guilds/:guildId/automod-rules/:ruleId | automod rules, 2 | 32 / 232 / 232 | audit automod permissions | guilds guild_members member_roles roles | automod_rules audit_log_entries | limit: automod-rule-write |
| POST /guilds/:guildId/automod-rules | automod rules, 2 | 31 / 251 / 251 | audit automod permissions | guilds guild_members member_roles roles | automod_rules audit_log_entries | limit: automod-rule-write; lock: automod |
| DELETE /users/@me/bots/:id | bots, 6 | 13 / 22 / 22 | bots | - | users | people only |
| DELETE /users/@me/bots/:id/commands/:commandId | bots, 6 | 13 / 28 / 28 | bots | users | bot_commands | people only |
| PATCH /users/@me/bots/:id | bots, 6 | 15 / 146 / 146 | bots | - | users | people only |
| POST /users/@me/bots | bots, 6 | 17 / 168 / 168 | bots | - | users | people only |
| POST /users/@me/bots/:id/commands | bots, 6 | 21 / 77 / 77 | bots | users | bot_commands | people only |
| POST /users/@me/bots/:id/token | bots, 6 | 13 / 39 / 39 | bots | - | users | people only |
| PUT /users/@me/bots/:id/event-config | bots, 6 | 15 / 158 / 158 | bots | - | users | people only |
| PATCH /guilds/:guildId/discovery | discovery, 3 | 20 / 270 / 270 | audit discovery permissions | guild_members users member_roles roles | guilds audit_log_entries | ev: guildUpdate |
| DELETE /users/@me/dm-nicknames/:targetId | dms, 4 | 12 / 10 / 10 | dms | - | dm_nicknames | - |
| PUT /users/@me/dm-nicknames/:targetId | dms, 4 | 19 / 138 / 138 | dms security | security_banned_words security_config | dm_nicknames | memory: AutoMod cache |
| DELETE /guilds/:guildId/emojis/:emojiId | emoji + stickers, 3 | 17 / 216 / 216 | audit emojis permissions | guilds guild_members member_roles roles | guild_emojis audit_log_entries | ev: guildEmojisUpdate |
| PATCH /guilds/:guildId/emojis/:emojiId | emoji + stickers, 3 | 24 / 236 / 236 | audit emojis permissions | guilds guild_members member_roles roles | guild_emojis audit_log_entries | ev: guildEmojisUpdate |
| PATCH /guilds/:guildId/stickers/:stickerId | emoji + stickers, 3 | 25 / 268 / 268 | audit permissions stickers | guilds guild_members member_roles roles | stickers audit_log_entries | ev: guildStickersUpdate |
| DELETE /guilds/:guildId/events/:eventId | events, 3 | 16 / 366 / 366 | audit events permissions | rights | scheduled_events audit_log_entries | - |
| DELETE /guilds/:guildId/events/:eventId/rsvp | events, 3 | 15 / 309 / 309 | events permissions | rights scheduled_events | event_rsvps | - |
| PATCH /guilds/:guildId/events/:eventId | events, 3 | 50 / 634 / 634 | audit events permissions | rights users event_rsvps | scheduled_events audit_log_entries | - |
| POST /guilds/:guildId/events | events, 3 | 37 / 525 / 525 | audit events permissions | rights users event_rsvps | scheduled_events audit_log_entries | - |
| PUT /guilds/:guildId/events/:eventId/rsvp | events, 3 | 20 / 347 / 347 | events members permissions | rights scheduled_events | event_rsvps | - |
| DELETE /invites/:code | invites, 3 | 18 / 166 / 166 | audit invites permissions | guilds guild_members member_roles roles | invites audit_log_entries | - |
| POST /channels/:channelId/invites | invites, 3 | 25 / 349 / 349 | audit channels invites permissions | rights | invites audit_log_entries | limit: invite-create |
| POST /guilds/:guildId/onboarding/acknowledge | members, 3 | 23 / 144 / 144 | audit members permissions | users member_roles | guild_members audit_log_entries | ev: guildMemberUpdate |
| DELETE /channels/:channelId/pins/:messageId | pins, 1 | 31 / 842 / 842 | channels dms messages permissions polls | rights users message_user_mentions message_role_mentions reactions attachments stickers polls poll_options poll_votes | messages | ev: channelPinsUpdate messageUpdate |
| PUT /channels/:channelId/pins/:messageId | pins, 1 | 32 / 842 / 842 | channels dms messages permissions polls | rights users message_user_mentions message_role_mentions reactions attachments stickers polls poll_options poll_votes | messages | ev: channelPinsUpdate messageUpdate |
| POST /channels/:channelId/polls/:pollId/end | polls, 2 | 17 / 648 / 648 | messages permissions polls reactions stickers | rights messages message_user_mentions message_role_mentions stickers reactions poll_options poll_votes attachments users | polls | ev: messageUpdate; no JSON |
| PUT /users/@me/notification-settings | push, 6 | 12 / 40 / 40 | notifications | - | notification_overrides | - |
| DELETE /channels/:channelId/messages/:messageId/reactions | reactions, 1 | 24 / 328 / 328 | channels dms messages permissions reactions | rights messages | reactions | ev: reactionRemoveAll |
| DELETE /channels/:channelId/messages/:messageId/reactions/:emoji | reactions, 1 | 32 / 339 / 339 | channels dms messages permissions reactions | rights messages | reactions | ev: reactionRemoveAll |
| DELETE /channels/:channelId/messages/:messageId/reactions/:emoji/:userId | reactions, 1 | 34 / 351 / 351 | channels dms messages permissions reactions | rights messages | reactions | ev: reactionRemove |
| DELETE /users/@me/mentions/:messageId | read states, 1 | 11 / 10 / 10 | messages | - | message_user_mentions | - |
| POST /channels/:channelId/messages/:messageId/ack | read states, 1 | 47 / 431 / 484 | channels dms permissions readStates | rights users dm_settings | messages read_states | ev: messageExpiry channelAck; ev after: messageViewed |
| POST /guilds/:guildId/read | read states, 1 | 29 / 330 / 330 | permissions readStates | rights | read_states | ev: channelAck |
| POST /users/@me/mentions/clear | read states, 1 | 16 / 42 / 42 | readStates | - | read_states message_user_mentions | ev: channelAck |
| POST /guilds/:guildId/reports | reports, 3 | 79 / 293 / 293 | messages permissions reports | rights messages | reports | limit: report-create |
| DELETE /users/@me/saved/:messageId | saved, 1 | 12 / 16 / 16 | savedMessages | - | saved_messages | - |
| POST /users/@me/saved/:messageId | saved, 1 | 12 / 294 / 294 | channels messages permissions savedMessages | rights messages | saved_messages | - |
| DELETE /users/@me/scheduled-messages/:id | scheduled, 2 | 12 / 15 / 15 | scheduledMessages | - | scheduled_messages | - |
| POST /channels/:channelId/scheduled-messages | scheduled, 2 | 40 / 363 / 363 | botOwner channels dms instanceMutes messageGates permissions scheduledMessages | rights users | scheduled_messages | lock: scheduled |
| PATCH /users/@me/guild-folders | server order, 5 | 39 / 25 / 25 | - | guild_members | users | ev: serverBarUpdated |
| PATCH /users/@me/guild-order | server order, 5 | 29 / 14 / 14 | - | guild_members | users | ev: serverBarUpdated |
| POST /channels/:channelId/typing | typing, 1 | 41 / 333 / 333 | channels dms permissions relationships | rights users relationships | - | ev: typingStart |
| PATCH /users/@me/voice-prefs | voice prefs, 5 | 14 / 5 / 5 | - | - | users | - |
| POST /channels/:channelId/webhooks | webhooks, 6 | 18 / 417 / 417 | audit permissions webhooks | rights | webhooks audit_log_entries | - |
| DELETE /channels/:channelId/messages/:messageId | write messages, 2 | 38 / 328 / 328 | channels dms messages permissions | rights | messages channels | ev: messageDelete; row lock |

### Step 4: Direct messages, friends, push, badges (30 routes)

| Route | Area, plan's wave | Lines | Services | Reads | Writes | Events, outside, limits, locks |
|---|---|---|---|---|---|---|
| GET /users/:userId/achievements | achievements, 4 | 34 / 732 / 732 | achievements streaks | users webauthn_credentials channels dm_recipients audit_log_entries parent_child_links messages user_voice_stats poke_tallies user_achievements dm_pets dm_streaks reactions reaction_roles polls poll_votes relationships guild_members guilds | - | limit: achievements |
| GET /users/@me/achievements | achievements, 4 | 19 / 729 / 729 | achievements streaks | users webauthn_credentials channels dm_recipients audit_log_entries parent_child_links messages user_voice_stats poke_tallies user_achievements dm_pets dm_streaks reactions reaction_roles polls poll_votes relationships guild_members guilds | - | limit: achievements |
| DELETE /users/@me/channels/:channelId/e2ee-disable | dms, 4 | 39 / 328 / 328 | channels dms messages supervision | parent_child_links users dm_recipients attachments | messages channels | ev: messageDelete dmChannelUpdated publishDMChannelPerRecipient; row lock |
| PATCH /users/@me/channels/:channelId/notification-preview | dms, 4 | 13 / 37 / 37 | dms | dm_recipients | dm_notification_prefs | - |
| PATCH /users/@me/channels/:channelId/settings | dms, 4 | 70 / 678 / 2511 | botOwner channels dms instanceMutes messages relationships supervision + achievements apns embeds fcm push pushBudget streaks | dropped_push_endpoints webauthn_credentials dm_recipients audit_log_entries parent_child_links user_voice_stats poke_tallies dm_pets dm_streaks reactions reaction_roles polls poll_votes relationships guild_members guilds child_restrictions | messages dm_settings message_user_mentions channels read_states user_achievements* users* apns_device_tokens* push_subscriptions* | ev: dmSettingsUpdated messageExpiry messageCreate dmSubscribeRecipients publishMembershipRemote; ev after: achievementUnlock; push (after); badges (after); limit: dm-disappearing |
| POST /users/@me/channels | dms, 4 | 14 / 528 / 528 | channels dms relationships supervision | parent_child_links users relationships child_restrictions guild_members | channels dm_recipients | ev: dmChannelCreated publishDMChannelPerRecipient dmSubscribeRecipients publishMembershipRemote; lock: dm pair |
| PUT /users/@me/channels/:channelId/e2ee-enable | dms, 4 | 33 / 273 / 273 | channels dms supervision | parent_child_links users dm_recipients | channels | ev: dmChannelUpdated publishDMChannelPerRecipient |
| PUT /users/@me/channels/:channelId/e2ee-purge-proof | dms, 4 | 30 / 259 / 259 | channels dms supervision | parent_child_links users dm_recipients | channels | ev: dmChannelUpdated publishDMChannelPerRecipient |
| DELETE /users/@me/relationships/blocks/:targetId | friends, 4 | 12 / 15 / 15 | relationships | - | relationships | - |
| DELETE /users/@me/relationships/friends/:targetId | friends, 4 | 18 / 114 / 114 | relationships supervision | users child_restrictions parent_child_links | relationships | - |
| POST /users/@me/relationships/blocks | friends, 4 | 12 / 293 / 293 | pokes relationships supervision | users dm_recipients child_restrictions parent_child_links | relationships pokes | ev: pokeState |
| POST /users/@me/relationships/friends | friends, 4 | 45 / 1228 / 1245 | apns embeds fcm push pushBudget relationships supervision | users dropped_push_endpoints child_restrictions parent_child_links | apns_device_tokens push_subscriptions relationships | push; limit: friend-request |
| PUT /users/@me/relationships/friends/:targetId/accept | friends, 4 | 12 / 144 / 2000 | relationships supervision + achievements apns embeds fcm push pushBudget streaks | dropped_push_endpoints webauthn_credentials channels dm_recipients audit_log_entries parent_child_links messages user_voice_stats poke_tallies dm_pets dm_streaks reactions reaction_roles polls poll_votes guild_members guilds child_restrictions | relationships user_achievements* users* apns_device_tokens* push_subscriptions* | ev after: achievementUnlock; push (after); badges (after) |
| GET /users/@me/channels/:channelId/pet | pets, 4 | 18 / 421 / 421 | botOwner channels dms instanceMutes pets relationships supervision | users relationships child_restrictions parent_child_links dm_recipients dm_streaks dm_pets channels | - | - |
| PATCH /users/@me/channels/:channelId/pet | pets, 4 | 24 / 895 / 1003 | botOwner channels dms instanceMutes messages pets readStates relationships supervision | users parent_child_links child_watch_words dm_recipients relationships child_restrictions | dm_pets messages message_user_mentions channels read_states flagged_messages* | ev: channelAck messageCreate dmSubscribeRecipients publishMembershipRemote dmPetUpdate; ev after: familyFlagCreate; limit: dm-pet-rename; lock: pet; memory: child cache |
| POST /users/@me/channels/:channelId/pet/accept | pets, 4 | 13 / 909 / 909 | botOwner channels dms instanceMutes messages pets readStates relationships supervision | users dm_recipients dm_streaks relationships child_restrictions parent_child_links | dm_pets messages message_user_mentions channels read_states | ev: channelAck messageCreate dmSubscribeRecipients publishMembershipRemote dmPetUpdate; lock: pet |
| POST /users/@me/channels/:channelId/pet/decline | pets, 4 | 11 / 347 / 347 | channels dms pets readStates | users read_states messages dm_recipients channels | dm_pets | ev: channelAck messageCreate dmSubscribeRecipients publishMembershipRemote dmPetUpdate; lock: pet |
| POST /users/@me/channels/:channelId/pet/invite | pets, 4 | 19 / 923 / 923 | botOwner channels dms instanceMutes messages pets readStates relationships supervision | users dm_streaks dm_recipients relationships child_restrictions parent_child_links | dm_pets messages message_user_mentions channels read_states | ev: channelAck messageCreate dmSubscribeRecipients publishMembershipRemote dmPetUpdate; limit: dm-pet-invite; lock: pet; row lock |
| GET /channels/:channelId/pokes | pokes, 4 | 58 / 496 / 496 | channels dms permissions pokes relationships supervision | rights users relationships child_restrictions parent_child_links | pokes | ev: pokeState |
| POST /channels/:channelId/poke | pokes, 4 | 129 / 1544 / 3247 | apns botOwner channels dms embeds fcm instanceMutes notifications permissions pokes push pushBudget relationships supervision + achievements messages pets readStates streaks | rights dropped_push_endpoints webauthn_credentials audit_log_entries parent_child_links user_voice_stats dm_streaks reactions reaction_roles polls poll_votes relationships child_restrictions notification_overrides | pokes poke_tallies apns_device_tokens push_subscriptions dm_pets* user_achievements* users* messages* message_user_mentions* channels* read_states* | ev: poke; ev after: achievementUnlock channelAck messageCreate dmSubscribeRecipients publishMembershipRemote dmPetUpdate pokeState; push; badges (after); limit: poke-target poke-user; lock: pet |
| POST /channels/:channelId/pokes/dismiss | pokes, 4 | 21 / 519 / 519 | channels dms permissions pokes relationships supervision | rights relationships users child_restrictions parent_child_links | pokes | ev: pokeState |
| DELETE /channels/:channelId/polls/:pollId/options/:optionId/vote | polls, 2 | 22 / 389 / 389 | messages polls reactions stickers | messages message_user_mentions message_role_mentions channels stickers reactions polls poll_options attachments users | poll_votes | ev: messageUpdate; no JSON |
| POST /channels/:channelId/polls/:pollId/options/:optionId/vote | polls, 2 | 32 / 851 / 2704 | botOwner channels dms instanceMutes members messageGates messages permissions polls reactions stickers supervision + achievements apns embeds fcm push pushBudget streaks | rights dropped_push_endpoints webauthn_credentials audit_log_entries parent_child_links messages user_voice_stats poke_tallies dm_pets dm_streaks reactions reaction_roles polls relationships message_user_mentions message_role_mentions stickers poll_options attachments child_restrictions | poll_votes user_achievements* users* apns_device_tokens* push_subscriptions* | ev: messageUpdate; ev after: achievementUnlock; push (after); badges (after); no JSON; lock: vote |
| DELETE /users/@me/device-tokens/:token | push, 6 | 16 / 12 / 12 | apns push | - | apns_device_tokens | - |
| DELETE /users/@me/push-subscriptions/:id | push, 6 | 16 / 23 / 23 | push | dropped_push_endpoints | push_subscriptions | - |
| GET /users/@me/device-tokens | push, 6 | 15 / 7 / 7 | push | apns_device_tokens | - | - |
| GET /users/@me/push-subscriptions | push, 6 | 20 / 23 / 23 | push | dropped_push_endpoints push_subscriptions | - | - |
| GET /users/push/public-key | push, 6 | 7 / 7 / 7 | push | - | - | no sign-in |
| POST /users/@me/device-tokens | push, 6 | 60 / 149 / 149 | apns fcm push | - | apns_device_tokens | people only; limit: device-token |
| POST /users/@me/push-subscriptions | push, 6 | 48 / 125 / 125 | push | dropped_push_endpoints users | push_subscriptions | people only; limit: push-subscribe; row lock |

### Step 5: Voice, stages and rights (47 routes)

| Route | Area, plan's wave | Lines | Services | Reads | Writes | Events, outside, limits, locks |
|---|---|---|---|---|---|---|
| DELETE /guilds/:guildId/bans/:userId | bans, 3 | 16 / 171 / 171 | audit bans permissions | guilds guild_members member_roles roles | bans audit_log_entries | - |
| PUT /guilds/:guildId/bans/:userId | bans, 3 | 34 / 590 / 590 | audit bans members permissions stage voice | rights | voice_states stage_participants guild_members bans audit_log_entries member_roles permission_overrides child_requests | ev: userLeftGuild publishMembershipRemote voiceStateUpdate stageParticipantsUpdate; LiveKit |
| POST /guilds/:guildId/bots | bots, 6 | 39 / 456 / 456 | bots guilds members permissions | rights users | guild_members | ev: userJoinedGuild publishMembershipRemote |
| DELETE /channels/:channelId | channels, 3 | 45 / 929 / 929 | audit channels permissions stage voice | rights | voice_states stage_participants channels invites audit_log_entries | ev: voiceStateUpdate channelDelete stageParticipantsUpdate; LiveKit; lock: layout |
| DELETE /channels/:channelId/permissions | channels, 3 | 23 / 1258 / 1258 | audit channels members permissions stage voice | rights | stage_participants voice_states permission_overrides audit_log_entries | ev: applyGuildPermissionChange evictWhoMayNotConnect stageParticipantsUpdate applyGuildPermissionChangeLocal refreshUserViewableChannels; LiveKit |
| DELETE /channels/:channelId/permissions/:targetId | channels, 3 | 27 / 1224 / 1224 | audit channels members permissions stage voice | rights | stage_participants voice_states permission_overrides audit_log_entries | ev: applyGuildPermissionChange evictWhoMayNotConnect stageParticipantsUpdate applyGuildPermissionChangeLocal refreshUserViewableChannels; LiveKit |
| PATCH /channels/:channelId | channels, 3 | 49 / 1523 / 1523 | audit channels permissions stage voice | rights | stage_participants voice_states channels audit_log_entries | ev: applyGuildPermissionChange evictWhoMayNotConnect stageParticipantsUpdate applyGuildPermissionChangeLocal refreshUserViewableChannels channelUpdate; LiveKit; lock: layout; row lock |
| PATCH /guilds/:guildId/channels/positions | channels, 3 | 49 / 1472 / 1472 | audit channels permissions stage voice | rights | stage_participants voice_states channels audit_log_entries | ev: applyGuildPermissionChange evictWhoMayNotConnect stageParticipantsUpdate applyGuildPermissionChangeLocal refreshUserViewableChannels channelUpdate; LiveKit; lock: layout; row lock |
| POST /guilds/:guildId/channels | channels, 3 | 25 / 1190 / 1190 | audit channels permissions stage voice | rights | stage_participants voice_states channels audit_log_entries | ev: applyGuildPermissionChange evictWhoMayNotConnect stageParticipantsUpdate applyGuildPermissionChangeLocal refreshUserViewableChannels; LiveKit; lock: layout |
| PUT /channels/:channelId/permissions/:targetId | channels, 3 | 54 / 1395 / 1395 | audit channels permissions stage voice | rights | stage_participants voice_states permission_overrides audit_log_entries | ev: applyGuildPermissionChange evictWhoMayNotConnect stageParticipantsUpdate applyGuildPermissionChangeLocal refreshUserViewableChannels; LiveKit |
| POST /guilds/:guildId/discovery/join | discovery, 3 | 30 / 680 / 975 | audit discovery guilds joins members permissions raidProtection readStates supervision + messages welcome | rights users bans child_blocked_guilds parent_child_links child_restrictions | guild_members read_states audit_log_entries guilds messages* message_user_mentions* channels* | people only; ev: userJoinedGuild publishMembershipRemote; ev after: messageCreate |
| DELETE /users/@me/channels/:channelId | dms, 4 | 59 / 865 / 2733 | channels dms messages pets readStates voice + achievements apns embeds fcm push pushBudget streaks | dropped_push_endpoints webauthn_credentials audit_log_entries parent_child_links poke_tallies dm_streaks reactions reaction_roles polls poll_votes relationships guild_members guilds | dm_pets dm_recipients voice_states channels messages message_user_mentions read_states user_achievements* users* apns_device_tokens* push_subscriptions* user_voice_stats* | ev: channelAck messageCreate dmSubscribeRecipients publishMembershipRemote dmPetUpdate dmChannelClosedForUser voiceStateUpdate; ev after: achievementUnlock; push (after); LiveKit; badges (after); lock: pet |
| POST /invites/:code | invites, 3 | 16 / 710 / 1005 | audit guilds invites joins members permissions raidProtection readStates supervision + messages welcome | rights users bans child_blocked_guilds parent_child_links child_restrictions | invites guild_members read_states audit_log_entries guilds messages* message_user_mentions* channels* | people only; ev: userJoinedGuild publishMembershipRemote; ev after: messageCreate |
| DELETE /guilds/:guildId/members/:userId | members, 3 | 29 / 583 / 583 | audit members permissions stage voice | rights | voice_states stage_participants guild_members audit_log_entries member_roles permission_overrides child_requests | ev: userLeftGuild publishMembershipRemote voiceStateUpdate stageParticipantsUpdate; LiveKit |
| PATCH /guilds/:guildId/members/:userId | members, 3 | 84 / 1249 / 1249 | audit channels members permissions roles stage voice | rights users | guild_members audit_log_entries stage_participants voice_states member_roles | ev: guildMemberUpdate applyMemberRoleChange evictWhoMayNotConnect stageParticipantsUpdate refreshUserViewableChannels; LiveKit; limit: member-roles; row lock |
| POST /guilds/:guildId/leave | members, 3 | 19 / 426 / 426 | audit guilds members stage voice | channels guilds | voice_states stage_participants guild_members audit_log_entries member_roles permission_overrides child_requests | ev: userLeftGuild publishMembershipRemote voiceStateUpdate stageParticipantsUpdate; LiveKit |
| POST /guilds/:guildId/transfer | members, 3 | 16 / 1045 / 1045 | audit channels guilds permissions stage voice | rights child_blocked_guilds parent_child_links | stage_participants voice_states guilds audit_log_entries and what leaving a server writes | ev: applyGuildPermissionChange evictWhoMayNotConnect stageParticipantsUpdate applyGuildPermissionChangeLocal refreshUserViewableChannels and those of leaving; LiveKit; lock: somebody in a server |
| DELETE /channels/:channelId/messages/:messageId/reactions/:emoji/@me | reactions, 1 | 52 / 1212 / 1212 | audit channels dms members messages permissions reactionRoles reactions stage voice | rights reaction_roles messages | stage_participants voice_states member_roles audit_log_entries reactions | ev: applyMemberRoleChange evictWhoMayNotConnect stageParticipantsUpdate refreshUserViewableChannels reactionRemove; LiveKit |
| PUT /channels/:channelId/messages/:messageId/reactions/:emoji/@me | reactions, 1 | 116 / 1382 / 3279 | audit botOwner channels dms instanceMutes members messageGates messages permissions reactionRoles reactions stage supervision voice + achievements apns embeds fcm notifications push pushBudget streaks | rights dropped_push_endpoints notification_overrides webauthn_credentials parent_child_links messages user_voice_stats poke_tallies dm_pets dm_streaks reaction_roles polls poll_votes relationships child_restrictions | stage_participants voice_states member_roles audit_log_entries reactions apns_device_tokens* push_subscriptions* user_achievements* users* | ev: applyMemberRoleChange evictWhoMayNotConnect stageParticipantsUpdate refreshUserViewableChannels reactionAdd; ev after: achievementUnlock; push (after); LiveKit; badges (after); limit: reaction-notify; row lock |
| PATCH /guilds/:guildId/reports/:reportId | reports, 3 | 97 / 1011 / 1011 | audit bans members messages permissions reports stage voice | rights | audit_log_entries reports messages channels voice_states stage_participants guild_members bans member_roles permission_overrides | ev: messageDelete userLeftGuild publishMembershipRemote voiceStateUpdate stageParticipantsUpdate; LiveKit; row lock |
| DELETE /guilds/:guildId/members/@me/roles/:roleId | roles, 3 | 27 / 1118 / 1118 | audit channels members permissions roles stage voice | rights users | stage_participants voice_states member_roles audit_log_entries | ev: guildMemberUpdate applyMemberRoleChange evictWhoMayNotConnect stageParticipantsUpdate refreshUserViewableChannels; LiveKit |
| DELETE /guilds/:guildId/reaction-roles | roles, 3 | 18 / 145 / 145 | permissions reactionRoles | guilds guild_members member_roles roles | reaction_roles | - |
| DELETE /guilds/:guildId/roles/:roleId | roles, 3 | 17 / 1066 / 1066 | audit channels permissions roles stage voice | rights | stage_participants voice_states permission_overrides reaction_roles roles audit_log_entries | ev: applyGuildPermissionChange evictWhoMayNotConnect stageParticipantsUpdate applyGuildPermissionChangeLocal refreshUserViewableChannels; LiveKit |
| PATCH /guilds/:guildId/roles | roles, 3 | 45 / 253 / 253 | audit permissions roles | guilds member_roles guild_members | roles audit_log_entries | limit: role-reorder |
| PATCH /guilds/:guildId/roles/:roleId | roles, 3 | 46 / 1288 / 1288 | audit channels members permissions roles stage voice | rights users | stage_participants voice_states roles audit_log_entries | ev: applyGuildPermissionChange evictWhoMayNotConnect stageParticipantsUpdate applyGuildPermissionChangeLocal refreshUserViewableChannels guildRoleUpdate; LiveKit |
| POST /guilds/:guildId/roles | roles, 3 | 27 / 270 / 270 | audit permissions roles | guilds guild_members member_roles | roles audit_log_entries | - |
| PUT /guilds/:guildId/members/@me/roles/:roleId | roles, 3 | 27 / 1152 / 1152 | audit channels members permissions roles stage voice | rights users | stage_participants voice_states member_roles audit_log_entries | ev: guildMemberUpdate applyMemberRoleChange evictWhoMayNotConnect stageParticipantsUpdate refreshUserViewableChannels; LiveKit; row lock |
| PUT /guilds/:guildId/reaction-roles | roles, 3 | 57 / 184 / 184 | permissions reactionRoles | channels roles messages guilds guild_members member_roles | reaction_roles | - |
| DELETE /guilds/:guildId | servers, 3 | 45 / 474 / 474 | guilds purge security stage uploads voice | guild_members attachments messages channels guild_emojis stickers webhooks | reports security_events guilds voice_states stage_participants | ev: guildDeletedBroadcast publishMembershipRemote voiceStateUpdate stageParticipantsUpdate; LiveKit |
| PATCH /guilds/:guildId | servers, 3 | 99 / 430 / 502 | audit guilds permissions uploads + members | channels users member_roles roles | guilds guild_members audit_log_entries | ev after: guildMemberUpdate; row lock |
| POST /guilds | servers, 3 | 34 / 655 / 655 | audit guilds members permissions supervision | rights users child_restrictions parent_child_links | guilds roles guild_members channels audit_log_entries | ev: userJoinedGuild publishMembershipRemote; limit: guild-create |
| DELETE /channels/:channelId/stage/hand | stage, 6 | 12 / 95 / 95 | stage | channels | stage_participants | ev: stageParticipantsUpdate; no JSON |
| PATCH /channels/:channelId/stage/topic | stage, 6 | 20 / 370 / 370 | permissions stage | rights | channels | ev: channelUpdate |
| POST /channels/:channelId/stage/hand | stage, 6 | 12 / 95 / 95 | stage | channels | stage_participants | ev: stageParticipantsUpdate; no JSON |
| POST /channels/:channelId/stage/join | stage, 6 | 29 / 593 / 593 | botOwner instanceMutes members permissions stage supervision voice | rights users child_restrictions parent_child_links | stage_participants | ev: stageParticipantsUpdate |
| POST /channels/:channelId/stage/leave | stage, 6 | 12 / 76 / 76 | stage | channels | stage_participants | ev: stageParticipantsUpdate; no JSON |
| POST /channels/:channelId/stage/speakers | stage, 6 | 19 / 669 / 669 | botOwner instanceMutes permissions stage supervision voice | rights users child_restrictions parent_child_links | stage_participants | ev: stageParticipantsUpdate; LiveKit |
| POST /channels/:channelId/archive | threads, 2 | 5 / 417 / 417 | permissions threads | rights messages | channels | ev: channelUpdate |
| POST /channels/:channelId/resolve | threads, 2 | 5 / 416 / 416 | permissions threads | rights messages | channels | ev: channelUpdate |
| POST /channels/:channelId/unarchive | threads, 2 | 5 / 417 / 417 | permissions threads | rights messages | channels | ev: channelUpdate |
| POST /channels/:channelId/unresolve | threads, 2 | 5 / 416 / 416 | permissions threads | rights messages | channels | ev: channelUpdate |
| DELETE /channels/:channelId/voice | voice, 6 | 34 / 697 / 2565 | dms messages readStates voice + achievements apns embeds fcm push pushBudget streaks | dm_recipients dropped_push_endpoints webauthn_credentials audit_log_entries parent_child_links poke_tallies dm_pets dm_streaks reactions reaction_roles polls poll_votes relationships guild_members guilds | voice_states channels messages message_user_mentions read_states user_achievements* users* apns_device_tokens* push_subscriptions* user_voice_stats* | ev: channelAck messageCreate voiceStateUpdateToUser voiceStateUpdate; ev after: achievementUnlock; push (after); LiveKit; badges (after) |
| POST /call-decline | voice, 6 | 14 / 794 / 2662 | channels dms messages readStates voice + achievements apns embeds fcm push pushBudget streaks | dropped_push_endpoints webauthn_credentials dm_recipients audit_log_entries parent_child_links poke_tallies dm_pets dm_streaks reactions reaction_roles polls poll_votes relationships guild_members guilds | voice_states channels messages message_user_mentions read_states user_achievements* users* apns_device_tokens* push_subscriptions* user_voice_stats* | no sign-in; ev: channelAck messageCreate voiceStateUpdate; ev after: achievementUnlock; push (after); LiveKit; badges (after) |
| POST /channels/:channelId/voice/decline | voice, 6 | 13 / 770 / 2638 | channels dms messages readStates voice + achievements apns embeds fcm push pushBudget streaks | dropped_push_endpoints webauthn_credentials dm_recipients audit_log_entries parent_child_links poke_tallies dm_pets dm_streaks reactions reaction_roles polls poll_votes relationships guild_members guilds | voice_states channels messages message_user_mentions read_states user_achievements* users* apns_device_tokens* push_subscriptions* user_voice_stats* | ev: channelAck messageCreate voiceStateUpdate; ev after: achievementUnlock; push (after); LiveKit; badges (after) |
| POST /channels/:channelId/voice/join | voice, 6 | 111 / 1229 / 3222 | botOwner channels dms instanceMutes members messages permissions readStates relationships supervision voice + achievements apns embeds fcm push pushBudget streaks | rights dropped_push_endpoints webauthn_credentials audit_log_entries parent_child_links poke_tallies dm_pets dm_streaks reactions reaction_roles polls poll_votes relationships child_restrictions | voice_states channels messages message_user_mentions read_states apns_device_tokens* push_subscriptions* user_achievements* users* user_voice_stats* | ev: channelAck messageCreate voiceStateUpdate; ev after: voiceStateUpdateToUser achievementUnlock; push (after); badges (after) |
| POST /channels/:channelId/voice/state | voice, 6 | 22 / 78 / 78 | voice | - | voice_states | ev: voiceStateUpdate |
| POST /channels/move | voice, 6 | 15 / 568 / 568 | channels permissions voice | rights | voice_states | ev: voiceStateMoved voiceStateUpdate; LiveKit |

### Step 6: Pictures and files (17 routes)

| Route | Area, plan's wave | Lines | Services | Reads | Writes | Events, outside, limits, locks |
|---|---|---|---|---|---|---|
| DELETE /guilds/:guildId/stickers/:stickerId | emoji + stickers, 3 | 17 / 224 / 224 | audit permissions stickers uploads | guilds guild_members member_roles roles | stickers audit_log_entries | ev: guildStickersUpdate |
| POST /guilds/:guildId/emojis | emoji + stickers, 3 | 26 / 737 / 737 | audit emojis instanceSettings monetization permissions subscriptions supervision uploads | instance_settings parent_child_links users subscriptions guilds guild_members member_roles roles | guild_emojis audit_log_entries | ev: guildEmojisUpdate; form upload; memory: perk cache |
| POST /guilds/:guildId/stickers | emoji + stickers, 3 | 31 / 771 / 771 | audit instanceSettings monetization permissions stickers subscriptions supervision uploads | instance_settings parent_child_links users subscriptions guilds guild_members member_roles roles | stickers audit_log_entries | ev: guildStickersUpdate; form upload; memory: perk cache |
| POST /guilds/:guildId/event-image-uploads | events, 3 | 20 / 632 / 632 | instanceSettings monetization permissions subscriptions supervision uploads | instance_settings parent_child_links users subscriptions guilds guild_members member_roles roles | - | form upload; memory: perk cache |
| POST /guilds/:guildId/events/:eventId/image | events, 3 | 68 / 991 / 991 | audit events instanceSettings monetization permissions subscriptions supervision uploads | rights users event_rsvps instance_settings parent_child_links subscriptions | scheduled_events audit_log_entries | form upload; row lock; memory: perk cache |
| GET /cdn/:attachmentId/:filename | files (cdn), 2 | 18 / 175 / 175 | emojis stickers uploads | attachments messages channels users guilds stickers guild_emojis | - | no sign-in; streams a file |
| GET /cdn/:attachmentId/:key/:filename | files (cdn), 2 | 15 / 175 / 175 | emojis stickers uploads | attachments messages channels users guilds stickers guild_emojis | - | no sign-in; streams a file |
| POST /users/@me/avatar | profile, 5 | 33 / 726 / 726 | dms instanceSettings monetization profileUpdates spotPictures subscriptions supervision uploads | guild_members dm_recipients instance_settings parent_child_links subscriptions | users | ev: userUpdate; form upload; limit: spot-picture; row lock; memory: perk cache |
| POST /users/@me/banner | profile, 5 | 33 / 726 / 726 | dms instanceSettings monetization profileUpdates spotPictures subscriptions supervision uploads | guild_members dm_recipients instance_settings parent_child_links subscriptions | users | ev: userUpdate; form upload; limit: spot-picture; row lock; memory: perk cache |
| GET /guilds/:guildId/export | servers, 3 | 11 / 308 / 308 | guildBackup permissions uploads | rights | - | - |
| POST /guilds/:guildId/banner | servers, 3 | 48 / 742 / 742 | audit instanceSettings monetization permissions spotPictures subscriptions supervision uploads | instance_settings parent_child_links users subscriptions guild_members member_roles roles | guilds audit_log_entries | ev: guildUpdate; form upload; limit: spot-picture; row lock; memory: perk cache |
| POST /guilds/:guildId/icon | servers, 3 | 48 / 742 / 742 | audit instanceSettings monetization permissions spotPictures subscriptions supervision uploads | instance_settings parent_child_links users subscriptions guild_members member_roles roles | guilds audit_log_entries | ev: guildUpdate; form upload; limit: spot-picture; row lock; memory: perk cache |
| POST /guilds/import | servers, 3 | 38 / 1261 / 1261 | audit guildBackup guilds instanceSettings members monetization permissions subscriptions supervision uploads | rights users instance_settings parent_child_links subscriptions child_restrictions | guilds roles guild_members channels permission_overrides audit_log_entries | ev: userJoinedGuild publishMembershipRemote; limit: guild-create; memory: perk cache |
| DELETE /webhooks/:webhookId | webhooks, 6 | 11 / 322 / 322 | audit permissions uploads webhooks | rights | webhooks audit_log_entries | no JSON |
| PATCH /webhooks/:webhookId | webhooks, 6 | 18 / 415 / 415 | audit permissions uploads webhooks | rights | webhooks audit_log_entries | - |
| POST /webhooks/:webhookId/avatar | webhooks, 6 | 23 / 948 / 948 | audit instanceSettings monetization permissions spotPictures subscriptions supervision uploads webhooks | rights instance_settings parent_child_links users subscriptions | webhooks audit_log_entries | form upload; limit: spot-picture; memory: perk cache |
| POST /channels/:channelId/messages/purge | write messages, 2 | 46 / 452 / 452 | audit channels dms messages permissions uploads | rights | audit_log_entries messages attachments channels | ev: channelUpdate messageDeleteBulk; memory: storage scan |

### Step 7: Sending (8 routes)

| Route | Area, plan's wave | Lines | Services | Reads | Writes | Events, outside, limits, locks |
|---|---|---|---|---|---|---|
| POST /guilds/:guildId/commands/invoke | bots, 6 | 46 / 1857 / 1881 | audit automod automodBudget automodLinks botOwner bots embeds instanceMutes members messageGates messages permissions security supervision | rights bot_commands users automod_rules messages security_banned_words security_config child_restrictions parent_child_links | audit_log_entries guild_members security_events* | ev: guildMemberUpdate; web; memory: spam window, AutoMod cache |
| GET /media-proxy | link previews, 2 | 28 / 686 / 690 | embeds mediaProxy | - | - | no sign-in; web; no JSON; limit: media-proxy-ip |
| GET /unfurl | link previews, 2 | 10 / 889 / 893 | embedCache embeds htmlMeta | - | - | web; redis: embed; limit: unfurl-user |
| POST /channels/:channelId/messages/:messageId/threads | threads, 2 | 51 / 2204 / 2224 | audit automod automodBudget automodLinks botOwner channels dms instanceMutes members messageGates messages permissions security stage supervision threads voice | rights messages users automod_rules security_banned_words security_config child_restrictions parent_child_links | stage_participants voice_states channels audit_log_entries guild_members security_events* | ev: applyGuildPermissionChange evictWhoMayNotConnect stageParticipantsUpdate applyGuildPermissionChangeLocal refreshUserViewableChannels guildMemberUpdate; LiveKit; memory: spam window, AutoMod cache |
| POST /channels/:channelId/posts | threads, 2 | 79 / 2709 / 2729 | audit automod automodBudget automodLinks botOwner channels dms instanceMutes members mentions messageGates messages permissions polls security stage supervision threads voice | rights users dm_settings automod_rules security_banned_words security_config child_restrictions parent_child_links | stage_participants voice_states channels messages attachments read_states message_user_mentions message_role_mentions polls poll_options audit_log_entries guild_members security_events* | ev: messageCreate applyGuildPermissionChange evictWhoMayNotConnect stageParticipantsUpdate applyGuildPermissionChangeLocal refreshUserViewableChannels guildMemberUpdate; LiveKit; lock: slow mode; memory: spam window, AutoMod cache |
| POST /api/webhooks/:webhookId/:token | webhooks, 6 | 56 / 1865 / 1885 | audit automod automodBudget automodLinks botOwner instanceBans instanceMutes members mentions messageGates messages permissions polls security webhooks | rights webhooks users child_blocked_guilds parent_child_links dm_settings automod_rules security_banned_words security_config | messages attachments channels read_states message_user_mentions message_role_mentions polls poll_options audit_log_entries guild_members security_events* | no sign-in; ev: messageCreate guildMemberUpdate; no JSON; limit: webhook-sustained webhook-burst; lock: slow mode; memory: AutoMod cache |
| PATCH /channels/:channelId/messages/:messageId | write messages, 2 | 130 / 1932 / 3065 | audit automod automodBudget automodLinks botOwner channels dms instanceMutes members mentions messageGates messages permissions polls reactions security stickers supervision + embedCache embeds htmlMeta | rights users reactions stickers attachments polls poll_options poll_votes parent_child_links child_watch_words automod_rules security_banned_words security_config child_restrictions | messages message_user_mentions message_role_mentions audit_log_entries guild_members flagged_messages* security_events* | ev: messageUpdate guildMemberUpdate; ev after: familyFlagCreate; web (after); redis: embed; limit: message-edit; memory: AutoMod cache, child cache |
| POST /channels/:channelId/messages | write messages, 2 | 681 / 3372 / 7514 | audit automod automodBudget automodLinks botOwner channels dms instanceMutes instanceSettings members mentions messageGates messages monetization permissions polls readStates relationships security stickers subscriptions supervision uploads + achievements apns bots embedCache embeds fcm htmlMeta messagePush notifications pets pokes push pushBudget streaks threads | rights dropped_push_endpoints webauthn_credentials parent_child_links user_voice_stats poke_tallies reactions reaction_roles poll_votes relationships child_restrictions dm_notification_prefs notification_overrides stickers child_watch_words dm_settings instance_settings subscriptions automod_rules security_banned_words security_config | messages attachments channels read_states message_user_mentions message_role_mentions polls poll_options audit_log_entries guild_members dm_pets* user_achievements* users* apns_device_tokens* push_subscriptions* dm_streaks* pokes* flagged_messages* security_events* | ev: channelAck messageCreate dmSubscribeRecipients publishMembershipRemote messageExpiry messageDelete guildMemberUpdate; ev after: achievementUnlock dmPetUpdate dmStreakUpdate pokeState messageUpdate dmDelivery noteDelivered messageDelivered familyFlagCreate; push (after); web (after); badges (after); form upload; redis: embed; limit: dm-send; lock: pet streak slow mode; row lock; memory: spam window, AutoMod cache, perk cache, child cache |

### Step 8: Accounts and family (66 routes)

| Route | Area, plan's wave | Lines | Services | Reads | Writes | Events, outside, limits, locks |
|---|---|---|---|---|---|---|
| POST /auth/device-login/approve | device sign-in, 5 | 31 / 13 / 13 | - | - | - | people only; limit: devicelogin-decide-user |
| POST /auth/device-login/deny | device sign-in, 5 | 22 / 13 / 13 | - | - | - | people only; limit: devicelogin-decide-user |
| POST /auth/device-login/lookup | device sign-in, 5 | 28 / 55 / 55 | - | - | - | people only; limit: devicelogin-lookup-user |
| POST /auth/device-login/poll | device sign-in, 5 | 45 / 119 / 119 | instanceBans | users | sessions | no sign-in; cookie; limit: devicelogin-poll-ip |
| POST /auth/device-login/start | device sign-in, 5 | 30 / 46 / 46 | - | - | - | no sign-in; limit: devicelogin-start-ip |
| POST /auth/quick-login/cancel | device sign-in, 5 | 5 / 2 / 2 | - | - | - | people only |
| POST /auth/quick-login/create | device sign-in, 5 | 8 / 3 / 3 | - | - | - | people only; limit: quicklogin-create |
| POST /auth/quick-login/redeem | device sign-in, 5 | 36 / 119 / 119 | instanceBans | users | sessions | no sign-in; cookie; limit: quicklogin-redeem-ip |
| DELETE /family/children/:childId/blocked-guilds/:guildId | family, 5 | 11 / 181 / 181 | supervision | users parent_child_links child_restrictions | child_blocked_guilds | people only; ev: familySupervisionUpdate |
| DELETE /family/children/:childId/blocked-users/:userId | family, 5 | 13 / 42 / 42 | relationships supervision | parent_child_links users | relationships | people only |
| DELETE /family/children/:childId/guardians/:userId | family, 5 | 5 / about 190 / 190 | supervision | users child_blocked_guilds child_restrictions | parent_child_links | people only; ev: familySupervisionUpdate; new since 2026-12-26 |
| DELETE /family/children/:childId/watch-words | family, 5 | 12 / 53 / 53 | supervision | parent_child_links users | child_watch_words | people only |
| DELETE /family/links/:otherId | family, 5 | 11 / 225 / 225 | supervision | users child_blocked_guilds child_restrictions | parent_child_links | people only; ev: familySupervisionUpdate; row lock |
| GET /family/children/:childId/channels | family, 5 | 34 / 93 / 93 | dms supervision | dm_recipients users channels parent_child_links | - | people only |
| GET /family/children/:childId/channels/:channelId/messages | family, 5 | 66 / 123 / 123 | dms messages supervision | users attachments messages dm_recipients parent_child_links | - | people only |
| GET /family/children/:childId/flags | family, 5 | 10 / 68 / 68 | supervision | flagged_messages messages parent_child_links users | - | people only |
| GET /family/children/:childId/friends | family, 5 | 25 / 58 / 58 | relationships supervision | relationships users parent_child_links | - | people only |
| GET /family/children/:childId/guilds | family, 5 | 23 / 52 / 52 | guilds supervision | child_blocked_guilds guilds guild_members parent_child_links users | - | people only |
| GET /family/children/:childId/restrictions | family, 5 | 14 / 73 / 73 | supervision | child_blocked_guilds child_restrictions parent_child_links users | - | people only |
| GET /family/children/:childId/watch-words | family, 5 | 10 / 41 / 41 | supervision | child_watch_words parent_child_links users | - | people only |
| GET /family/requests | family, 5 | 4 / 79 / 79 | supervision | child_requests users guilds parent_child_links | - | people only |
| PATCH /family/children/:childId/restrictions | family, 5 | 13 / 190 / 190 | supervision | users child_blocked_guilds parent_child_links | child_restrictions | people only; ev: familySupervisionUpdate |
| POST /family/child-requests/:childId/accept | family, 5 | 18 / 227 / 227 | email supervision | users child_blocked_guilds | parent_child_links child_restrictions | people only; ev: familySupervisionUpdate familyRequestCreate; lock: family |
| POST /family/children/:childId/blocked-guilds | family, 5 | 13 / 182 / 182 | supervision | users parent_child_links child_restrictions | child_blocked_guilds and what leaving a server writes | people only; ev: familySupervisionUpdate and those of leaving; lock: somebody in a server |
| POST /family/children/:childId/blocked-users | family, 5 | 14 / 299 / 299 | pokes relationships supervision | users dm_recipients child_restrictions parent_child_links | relationships pokes | people only; ev: pokeState |
| POST /family/children/:childId/guardians/:userId/accept | family, 5 | 5 / about 210 / 210 | supervision | users child_blocked_guilds | parent_child_links child_restrictions | people only; ev: familySupervisionUpdate; lock: family; row lock; new since 2026-12-26 |
| POST /family/children/:childId/watch-words | family, 5 | 12 / 69 / 69 | supervision | parent_child_links users | child_watch_words | people only; lock: watched words |
| POST /family/flags/:id/reviewed | family, 5 | 10 / 44 / 44 | supervision | parent_child_links users | flagged_messages | people only |
| POST /family/links | family, 5 | 13 / 114 / 114 | supervision | users | parent_child_links | people only; limit: family-link; lock: two people |
| POST /family/links/:parentId/accept | family, 5 | 11 / 206 / 206 | supervision | users child_blocked_guilds | parent_child_links child_restrictions | people only; ev: familySupervisionUpdate familyRequestCreate; limit: family-request; lock: family |
| POST /family/request-parent | family, 5 | 13 / 754 / 863 | email instanceBans supervision + emailVerification | users | parent_child_links email_verifications* | people only; mail; limit: family-parent-invite-mail family-parent-invite-request family-parent-invite-child family-link; lock: two people; row lock |
| POST /family/requests/:id/approve | family, 5 | 10 / 1931 / 2243 | apns audit embeds fcm guilds invites joins members permissions push pushBudget raidProtection readStates relationships supervision + messages welcome | rights users bans child_blocked_guilds parent_child_links child_restrictions dropped_push_endpoints | child_requests invites guild_members read_states audit_log_entries guilds apns_device_tokens push_subscriptions relationships messages* message_user_mentions* channels* | people only; ev: userJoinedGuild publishMembershipRemote; ev after: messageCreate; push; limit: friend-request guild-join; lock: somebody in a server |
| POST /family/requests/:id/deny | family, 5 | 10 / 44 / 44 | supervision | parent_child_links users | child_requests | people only |
| POST /family/requests/friend | family, 5 | 11 / 142 / 142 | supervision | parent_child_links users child_restrictions | child_requests | people only; ev: familyRequestCreate; limit: family-request |
| POST /family/requests/guild | family, 5 | 21 / 89 / 89 | supervision | invites guilds parent_child_links users child_restrictions | child_requests | people only; ev: familyRequestCreate; limit: family-request |
| DELETE /auth/passkey/:id | passkeys, 5 | 16 / 58 / 58 | - | users | webauthn_credentials | limit: step-up-verify |
| GET /auth/passkey | passkeys, 5 | 23 / 0 / 0 | - | webauthn_credentials | - | people only |
| POST /auth/passkey/login/options | passkeys, 5 | 11 / 18 / 18 | - | - | - | no sign-in; limit: passkey-options-ip |
| POST /auth/passkey/login/verify | passkeys, 5 | 40 / 353 / 353 | instanceBans | users | webauthn_credentials sessions | no sign-in; cookie; limit: passkey-login-ip |
| POST /auth/passkey/register/options | passkeys, 5 | 17 / 49 / 49 | - | users webauthn_credentials | - | people only |
| POST /auth/passkey/register/verify | passkeys, 5 | 33 / 314 / 2150 | - + achievements apns embeds fcm push pushBudget streaks | dropped_push_endpoints channels dm_recipients audit_log_entries parent_child_links messages user_voice_stats poke_tallies dm_pets dm_streaks reactions reaction_roles polls poll_votes relationships guild_members guilds | webauthn_credentials user_achievements* users* apns_device_tokens* push_subscriptions* | people only; ev after: achievementUnlock; push (after); badges (after); limit: step-up-verify |
| DELETE /users/@me | profile, 5 | 64 / 1379 / 1379 | accountChanges dms messages pets purge push readStates security stage twoFactor uploads voice | attachments guild_emojis stickers webhooks dm_recipients | security_events voice_states stage_participants sessions email_change_requests reports guilds reactions poll_votes relationships guild_members member_roles apns_device_tokens push_subscriptions dropped_push_endpoints webauthn_credentials user_recovery_codes email_verifications password_resets read_states saved_messages notification_overrides dm_notification_prefs dm_nicknames user_achievements user_voice_stats pokes poke_tallies message_user_mentions subscriptions scheduled_messages parent_child_links child_restrictions child_watch_words child_blocked_guilds child_requests flagged_messages event_rsvps users dm_pets messages channels | people only; ev: voiceStateUpdate stageParticipantsUpdate forceDisconnectUser forceDisconnectUserLocal channelAck messageCreate dmSubscribeRecipients publishMembershipRemote dmPetUpdate; LiveKit; cookie; redis: revoked; limit: step-up-verify; lock: pet; row lock |
| GET /users/@me/username-change-eligibility | profile, 5 | 21 / 8 / 8 | accountChanges | users | - | - |
| PATCH /users/@me | profile, 5 | 163 / 466 / 2299 | dms profileUpdates security subscriptions supervision uploads + achievements apns embeds fcm push pushBudget streaks | dropped_push_endpoints webauthn_credentials channels dm_recipients audit_log_entries parent_child_links messages user_voice_stats poke_tallies dm_pets dm_streaks reactions reaction_roles polls poll_votes relationships guild_members guilds subscriptions security_banned_words security_config | users user_achievements* apns_device_tokens* push_subscriptions* | ev: userUpdate; ev after: achievementUnlock; push (after); badges (after); row lock; memory: AutoMod cache |
| PATCH /users/@me/date-of-birth | profile, 5 | 32 / 278 / 278 | subscriptions supervision | parent_child_links subscriptions child_blocked_guilds child_restrictions | users | ev: familySupervisionUpdate |
| PATCH /users/@me/username | profile, 5 | 28 / 277 / 277 | accountChanges dms profileUpdates | guild_members dm_recipients | users | ev: userUpdate; limit: step-up-verify |
| POST /users/@me/password | profile, 5 | 50 / 177 / 177 | accountChanges push | push_subscriptions apns_device_tokens dropped_push_endpoints | users sessions email_change_requests | ev: forceDisconnectUser forceDisconnectUserLocal; redis: revoked; limit: step-up-verify; row lock |
| DELETE /users/@me/sessions | sessions, 5 | 9 / 120 / 120 | accountChanges push | push_subscriptions apns_device_tokens dropped_push_endpoints users | sessions email_change_requests | ev: forceDisconnectUser forceDisconnectUserLocal; redis: revoked; row lock |
| DELETE /users/@me/sessions/:id | sessions, 5 | 18 / 122 / 122 | accountChanges push | users push_subscriptions dropped_push_endpoints | email_change_requests sessions apns_device_tokens | ev: forceDisconnectUser forceDisconnectUserLocal; redis: revoked; row lock |
| GET /users/@me/sessions | sessions, 5 | 8 / 24 / 24 | - | sessions | - | - |
| POST /auth/disconnect-beacon | sessions, 5 | 16 / 39 / 39 | - | sessions | - | no sign-in; ev: sessionDisconnect sessionDisconnectLocal; cookie; no JSON |
| POST /auth/intent-token | sessions, 5 | 12 / 1 / 1 | - | - | - | people only; limit: intent-token-user |
| POST /auth/login | sessions, 5 | 58 / 393 / 393 | instanceBans twoFactor | - | sessions users user_recovery_codes | no sign-in; cookie; limit: login-2fa-user login-email login-ip |
| POST /auth/logout | sessions, 5 | 10 / 118 / 118 | push | push_subscriptions dropped_push_endpoints users | sessions apns_device_tokens | no sign-in; cookie; redis: revoked; row lock |
| POST /auth/refresh | sessions, 5 | 88 / 429 / 476 | accountChanges instanceBans push + security | users push_subscriptions dropped_push_endpoints | sessions email_change_requests apns_device_tokens security_events* | no sign-in; cookie; redis: refreshreplay revoked; row lock |
| GET /auth/email-verification-required | sign-up + mail, 5 | 4 / 3 / 3 | email | - | - | no sign-in |
| POST /auth/change-unverified-email | sign-up + mail, 5 | 72 / 860 / 957 | accountChanges email emailVerification supervision twoFactor | - | users email_verifications parent_child_links password_resets email_change_requests user_recovery_codes | mail; limit: step-up-verify change-unverified-email; row lock |
| POST /auth/confirm-email-change | sign-up + mail, 5 | 22 / 220 / 755 | accountChanges dms profileUpdates supervision + email | guild_members dm_recipients | email_change_requests users parent_child_links password_resets email_verifications | no sign-in; ev: userUpdate; mail (after); limit: confirm-email-change-ip; row lock |
| POST /auth/forgot-password | sign-up + mail, 5 | 45 / 12 / 597 | email + instanceBans passwordReset | users | password_resets* | no sign-in; mail (after); limit: forgot-email forgot-ip; row lock |
| POST /auth/register | sign-up + mail, 5 | 87 / 422 / 1006 | achievements email security + emailVerification | security_banned_words security_config | users signup_codes sessions email_verifications* | no sign-in; mail (after); cookie; limit: register-ip; row lock; memory: AutoMod cache |
| POST /auth/resend-verification | sign-up + mail, 5 | 28 / 535 / 606 | email emailVerification | users | email_verifications | people only; mail; limit: resend-verification; row lock |
| POST /auth/reset-password | sign-up + mail, 5 | 91 / 286 / 832 | accountChanges passwordReset push + email | push_subscriptions dropped_push_endpoints | password_resets users apns_device_tokens sessions email_change_requests webauthn_credentials user_recovery_codes parent_child_links child_requests | no sign-in; ev: forceDisconnectUser forceDisconnectUserLocal; mail (after); redis: revoked; limit: reset-ip; row lock |
| POST /auth/verify-email | sign-up + mail, 5 | 72 / 35 / 35 | - | - | email_verifications users | no sign-in; limit: verify-email-ip; row lock |
| POST /users/@me/email/change-request | sign-up + mail, 5 | 24 / 99 / 709 | accountChanges email | users sessions | email_change_requests* | mail (after); limit: step-up-verify; lock: email; row lock |
| GET /users/@me/totp | two factor, 5 | 18 / 12 / 12 | twoFactor | users user_recovery_codes | - | - |
| POST /users/@me/totp/begin | two factor, 5 | 16 / 118 / 118 | twoFactor | - | users | - |
| POST /users/@me/totp/confirm | two factor, 5 | 19 / 281 / 2117 | twoFactor + achievements apns embeds fcm push pushBudget streaks | dropped_push_endpoints webauthn_credentials channels dm_recipients audit_log_entries parent_child_links messages user_voice_stats poke_tallies dm_pets dm_streaks reactions reaction_roles polls poll_votes relationships guild_members guilds | users user_recovery_codes user_achievements* apns_device_tokens* push_subscriptions* | ev after: achievementUnlock; push (after); badges (after); limit: step-up-verify |
| POST /users/@me/totp/disable | two factor, 5 | 13 / 220 / 220 | twoFactor | - | users user_recovery_codes | limit: step-up-verify |

### Step 9: Admin and the jobs (52 routes)

In Rust: all of `/admin/users` (`zk-admin/src/areas/people.rs`), all below
`/admin/storage` (`storage.rs`), `/admin/backup` and its restore (`backups.rs`), and
`/admin/backups`, `/admin/maintenance`, `/admin/voice-diagnostic` and
`/admin/voice-live` (`upkeep.rs`). The gate and the log are there for the others as
well (`zk-app/src/staff.rs`).

And also: `/admin/guilds` and the look into a channel (`servers.rs`), `/admin/stats`,
`/admin/activity` and `/admin/metrics` (`overview.rs`), `/admin/security`
(`security.rs`), `/admin/monetization` (`perks.rs`) and `/admin/embed-test` (`links.rs`).
`/metrics`, the same numbers as text for Prometheus, is no part of `/admin` and stays
with Node.

| Route | Area, plan's wave | Lines | Services | Reads | Writes | Events, outside, limits, locks |
|---|---|---|---|---|---|---|
| DELETE /admin/guilds/:id | admin, 7 | 41 / 483 / 483 | guilds purge security stage uploads voice | guild_members attachments messages channels guild_emojis stickers webhooks | reports security_events guilds voice_states stage_participants | staff; ev: guildDeletedBroadcast publishMembershipRemote voiceStateUpdate stageParticipantsUpdate; LiveKit |
| DELETE /admin/security/words/:word | admin, 7 | 6 / 14 / 14 | security | - | security_banned_words | staff |
| DELETE /admin/storage/items/:id | admin, 7 | 6 / 17 / 17 | uploads | - | - | staff; memory: storage scan |
| DELETE /admin/users/:id | admin, 7 | 41 / 1112 / 1112 | accountChanges dms messages pets purge push readStates security stage uploads voice | attachments guild_emojis stickers webhooks dm_recipients | security_events voice_states stage_participants sessions email_change_requests reports guilds reactions poll_votes relationships guild_members member_roles apns_device_tokens push_subscriptions dropped_push_endpoints webauthn_credentials user_recovery_codes email_verifications password_resets read_states saved_messages notification_overrides dm_notification_prefs dm_nicknames user_achievements user_voice_stats pokes poke_tallies message_user_mentions subscriptions scheduled_messages parent_child_links child_restrictions child_watch_words child_blocked_guilds child_requests flagged_messages event_rsvps users dm_pets messages channels | staff; ev: voiceStateUpdate stageParticipantsUpdate forceDisconnectUser forceDisconnectUserLocal channelAck messageCreate dmSubscribeRecipients publishMembershipRemote dmPetUpdate; LiveKit; redis: revoked; lock: pet; row lock |
| DELETE /admin/users/:id/notes/:noteId | admin, 7 | 18 / 55 / 55 | security | users | staff_notes security_events | staff |
| DELETE /admin/users/:id/subscription | admin, 7 | 9 / 43 / 43 | security subscriptions | - | security_events subscriptions | staff |
| GET /admin/activity | admin, 7 | 46 / 0 / 0 | - | users guilds | - | staff |
| GET /admin/backup | admin, 7 | 9 / 208 / 208 | guildBackup instanceBackup uploads | guilds roles channels permission_overrides | - | staff |
| GET /admin/backups | admin, 7 | 22 / 143 / 143 | backupSnapshots livekitHealth | - | - | staff |
| GET /admin/channels/:id/peek/messages | admin, 7 | 93 / 83 / 83 | messages | channels users reactions attachments messages | - | staff |
| GET /admin/embed-test | admin, 7 | 37 / 795 / 799 | embeds htmlMeta | - | - | staff; web |
| GET /admin/guilds | admin, 7 | 35 / 4 / 4 | - | guilds guild_members | - | staff |
| GET /admin/guilds/:id/peek | admin, 7 | 57 / 40 / 40 | security | guilds guild_members channels | security_events | staff |
| GET /admin/metrics | admin, 7 | 4 / 140 / 140 | gatewayJobs metrics | users guilds channels messages sessions voice_states scheduled_messages | - | staff; redis: gateway:stats |
| GET /admin/security/config | admin, 7 | 4 / 29 / 29 | security | security_config | - | staff; memory: AutoMod cache |
| GET /admin/security/events | admin, 7 | 10 / 58 / 58 | security | users security_events | - | staff |
| GET /admin/security/words | admin, 7 | 4 / 7 / 7 | security | security_banned_words | - | staff |
| GET /admin/security/words/preset | admin, 7 | 4 / 23 / 23 | - | - | - | staff |
| GET /admin/stats | admin, 7 | 54 / 0 / 0 | - | users guilds channels messages sessions | - | staff |
| GET /admin/storage | admin, 7 | 49 / 254 / 254 | uploads | attachments users guild_emojis stickers channels messages guilds guild_members scheduled_events webhooks | - | staff; memory: storage scan |
| GET /admin/storage/items | admin, 7 | 13 / 254 / 254 | uploads | attachments channels messages guilds guild_emojis stickers guild_members scheduled_events users webhooks | - | staff; memory: storage scan |
| GET /admin/users | admin, 7 | 89 / 7 / 7 | - | users sessions subscriptions | - | staff |
| GET /admin/users/:id | admin, 7 | 64 / 41 / 41 | instanceBans instanceMutes | sessions guild_members relationships subscriptions users | - | staff |
| GET /admin/users/:id/contacts | admin, 7 | 54 / 49 / 49 | security | users relationships dm_recipients channels | security_events | staff |
| GET /admin/users/:id/dm-peers | admin, 7 | 71 / 41 / 41 | security | dm_recipients channels users messages relationships | security_events | staff |
| GET /admin/users/:id/notes | admin, 7 | 33 / 13 / 13 | - | users staff_notes | - | staff |
| GET /admin/voice-diagnostic | admin, 7 | 4 / 367 / 367 | livekitDiagnostic voice | - | - | staff; LiveKit |
| GET /admin/voice-live | admin, 7 | 8 / 742 / 742 | livekitDiagnostic livekitLive security voice | voice_states users channels guilds | security_events | staff; LiveKit |
| PATCH /admin/security/config | admin, 7 | 4 / 44 / 44 | security | - | security_config | staff; memory: AutoMod cache |
| PATCH /admin/users/:id/date-of-birth | admin, 7 | 18 / 208 / 208 | security supervision | child_blocked_guilds parent_child_links child_restrictions | users security_events | staff; ev: familySupervisionUpdate |
| PATCH /admin/users/:id/email | admin, 7 | 41 / 566 / 637 | accountChanges email security supervision | - | users security_events parent_child_links password_resets email_verifications email_change_requests | staff; mail |
| PATCH /admin/users/:id/username | admin, 7 | 28 / 155 / 155 | dms profileUpdates security | guild_members dm_recipients | users security_events | staff; ev: userUpdate |
| POST /admin/backup/restore | admin, 7 | 12 / 698 / 698 | audit guildBackup instanceBackup instanceSettings monetization subscriptions supervision uploads | instance_settings parent_child_links users subscriptions | guilds roles guild_members channels permission_overrides audit_log_entries | staff; memory: perk cache |
| POST /admin/maintenance | admin, 7 | 19 / 87 / 87 | backupSnapshots security | - | security_events | staff |
| POST /admin/security/words | admin, 7 | 17 / 22 / 22 | security | - | security_banned_words | staff |
| POST /admin/security/words/preset | admin, 7 | 6 / 44 / 44 | security | - | security_banned_words | staff |
| POST /admin/storage/gc | admin, 7 | 4 / 93 / 93 | uploads | attachments messages channels users guilds guild_members scheduled_events guild_emojis stickers webhooks | - | staff; memory: storage scan |
| POST /admin/storage/items/:id/compress | admin, 7 | 10 / 215 / 215 | uploads | - | attachments users guilds guild_members scheduled_events guild_emojis stickers webhooks channels | staff; lock: file; memory: storage scan |
| POST /admin/users/:id/ban | admin, 7 | 38 / 518 / 518 | accountChanges instanceBans push security stage voice | channels apns_device_tokens dropped_push_endpoints | users push_subscriptions voice_states stage_participants sessions email_change_requests security_events | staff; ev: forceDisconnectUser forceDisconnectUserLocal voiceStateUpdate stageParticipantsUpdate; LiveKit; redis: revoked; row lock |
| POST /admin/users/:id/logout | admin, 7 | 8 / 172 / 172 | accountChanges push security | push_subscriptions apns_device_tokens dropped_push_endpoints users | security_events sessions email_change_requests | staff; ev: forceDisconnectUser forceDisconnectUserLocal; redis: revoked; row lock |
| POST /admin/users/:id/mute | admin, 7 | 23 / 413 / 413 | instanceMutes security stage voice | channels | users security_events voice_states stage_participants | staff; ev: voiceStateUpdate stageParticipantsUpdate; LiveKit |
| POST /admin/users/:id/notes | admin, 7 | 19 / 62 / 62 | security | users | staff_notes security_events | staff |
| POST /admin/users/:id/password-reset | admin, 7 | 25 / 669 / 740 | accountChanges email passwordReset push security | push_subscriptions apns_device_tokens dropped_push_endpoints users | security_events sessions email_change_requests password_resets | staff; ev: forceDisconnectUser forceDisconnectUserLocal; mail; redis: revoked; row lock |
| POST /admin/users/:id/reset-dob-lock | admin, 7 | 12 / 52 / 52 | security | - | users security_events | staff |
| POST /admin/users/:id/role | admin, 7 | 25 / 41 / 41 | security | - | users security_events | staff |
| POST /admin/users/:id/subscription | admin, 7 | 20 / 100 / 100 | security subscriptions | users | security_events subscriptions | staff |
| POST /admin/users/:id/unban | admin, 7 | 10 / 52 / 52 | security | - | users security_events | staff |
| POST /admin/users/:id/unmute | admin, 7 | 10 / 52 / 52 | security | - | users security_events | staff |
| PUT /admin/monetization | admin, 7 | 12 / 166 / 166 | instanceSettings monetization security | - | security_events instance_settings | staff; memory: perk cache |
| GET /health | health, 7 | 7 / 0 / 0 | - | - | - | no sign-in |
| GET /health/ready | health, 7 | 9 / 0 / 0 | - | - | - | no sign-in |
| GET /metrics | health, 7 | 14 / 169 / 169 | gatewayJobs metrics | users guilds channels messages sessions voice_states scheduled_messages | - | no sign-in; redis: gateway:stats |
