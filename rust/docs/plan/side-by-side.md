# Node and Rust side by side: what lives in one process

What the API (`apps/api/src`) keeps in its own memory or does only within one process, and what
that means while some requests are answered by `zk-server` (Rust) and the rest by Node.

Read on 2026-12-22, working tree with uncommitted changes. Line numbers are of that day; search by
name if they are off. Paths without a folder are below `apps/api/src`. Routes are written without
`/api/v1`. Which routes reach what was worked out from the source by a script (322 routes, calls
followed through imports, dynamic imports included): "reaches" means "can get there", not "does
every time". Nothing was run. What comes from another project's documentation and not from a test
here is marked (doc). The routes behind each number are in section Q.

**How to read a row**

| Mark | Meaning |
|---|---|
| **same** | Already in Redis or Postgres. Works with two programs if both write exactly the same key, format and expiry |
| **split** | In memory. Each program has its own. Goes wrong as described |
| **harmless** | In memory, and two copies do no damage |
| **order** | Works because one process does things one after the other |
| **once** | Must happen in one program only |

## In short

Node was built to run several times over: ended sessions, limits, sign-in states, ids, events and jobs
already go through Redis or Postgres. **Almost nothing breaks because a request is answered by another
program.** Of the caches in memory none is dangerous; the worst is 30 seconds late. What does break:

1. **Events, if Node holds the live connections.** As a listener Node drops what follows a change of
   rights. The Rust gateway has to be live first (B).
2. **The jobs, if Rust ever takes the leader key.** Then Node runs none, silently (A, K).
3. **What a route sets off after its answer** (C). The plan hands over notifications; the send route
   alone starts eight more things, most of them in later waves.
4. **Values that must agree to the byte, where a wrong one gives no error:** 12 locks (I), the sealed
   refresh token (F), encrypted fields and keys made from the secrets (A).
5. **The twin run doesn't see these.** It plays a story to Node alone and to Rust alone. The same route in both
   programs, on one database, is never tested (P).
6. **Start, stop, update, restore:** the scripts know one program (A).

---

## A. The process itself: ids, leader, start, stop

| What | Where | Mark | Who touches it | Before anything moves | Simplest way |
|---|---|---|---|---|---|
| Worker number of the id generator, leased in Redis (`zekktris:cluster:worker:<n>`, 30 s) | `cluster.ts:89-104`, `snowflake.ts:32,57,79` | same | every route that inserts a row (`nextSnowflake`) | Two programs never mint with the same number, also when Redis is away at the start (then both fall back to a hash of the host name, `cluster.ts:82-85`) and when `WORKER_ID` is pinned in `.env` (compose hands the same value to every service that lists it, `docker-compose.yml:202`) | Split the range: Node takes 0-511, Rust 512-1023. One number in Node (`MAX_WORKERS`, `cluster.ts:34`), no coordination between the programs needed. A pinned number is Node's; Rust ignores it, and avoids it if it is 512 or more |
| A lost lease is only logged; the process goes on with the number | `cluster.ts:108-130` | split | same | The bundled Redis keeps nothing over a restart (`--save ""`), so every Redis restart loses all leases at once. With one API that was harmless | With the split range: nothing to do. Otherwise take the lease again with `SET NX` when it is free |
| Order of ids: later message = higher id, and one process never goes back | `snowflake.ts:83-103` | order | messages, read markers (`GREATEST`), pokes (`ORDER BY id`) | Both programs run on one host clock. Two ids of the same millisecond are in the order of the worker number, not of the insert | Fine as it is. Don't add tests that expect the insert order within one millisecond |
| Leadership over all timers: one key `zekktris:cluster:leader`, one holder for everything | `cluster.ts:173-223`, `lib/leaderTimers.ts:23-42` | once | 19 jobs (section K) | **Rust must not take this key as long as a single job is still in Node.** If Rust holds it, Node runs no job at all, and nobody notices for days | See K. Until the jobs move, `zk-server` has no leader code |
| Migrations, run by Node at every start, before it answers | `startup-checks.ts:150-160`, `packages/db/src/migrate.ts` | once | – | `zk-server` never serves on a schema it was not built for. `update.sh:285` starts the new api first: from then until the new `zk-server` starts, the **old** one runs on the new schema | In `update.sh`: stop `zk-server`, start the api, wait until it is healthy, start `zk-server`. Meanwhile Caddy sends everything to Node. `zk-server` compares the newest row of `drizzle.__drizzle_migrations` with the one `tables.rs` was made from; if they differ it passes everything to Node and says so in the log |
| Work at every start: first admin, default word list, fitting old pictures (after 3 min), re-key of old files (after 30 s), probe file in the upload folder, listing people in voice | `index.ts:54,65,671,741`, `bootstrap-admin.ts:60`, `services/gatewayJobs.ts:284`, `startup-checks.ts:226` | once | – | Rust does none of it | Stays in Node to the last wave. Write it down there: the plan's wave 7 names only "the jobs" |
| Settings read once at start | `env.ts:616` | split | all | Both programs run with the same `.env`. If only one container was recreated after a change, tokens, signatures and encrypted fields don't fit each other | One shared block of variables in `docker-compose.yml` for both services. Both write a hash of the settings they share to Redis at start; `scripts/doctor.sh` compares |
| Secrets turned into keys once: access and intent tokens, refresh hash, media-proxy signature, call-decline token, handle of a guardian invite, field encryption | `auth/tokens.ts:30-37,196`, `lib/mediaProxyUrl.ts:42-51`, `auth/callDeclineToken.ts:37-57`, `services/supervision.ts:122-128`, `lib/fieldCrypto.ts:51-55` | same | sign-in on every route; `GET /media-proxy`, `/unfurl` and every message with a preview; `POST /call-decline`; `/family/me` | What one signs the other accepts. A message list from Rust carries media-proxy addresses that Node answers | Test vectors made by Node, checked by Rust, before wave 1 (tokens, media-proxy) and before the others move |
| Stop: Node gives itself 10 s, then exits; work after an answer is not waited for | `index.ts:746-836` | split | – | Requests passed on by Rust end when Node goes, as they do today | Stop order: `zk-server` first (Caddy goes to Node), then Node. `scripts/restore.sh:236` stops only `api`: it has to stop `zk-server` too, or Rust writes into the database that is being replaced, and its open transactions hold up `pg_restore --clean` |
| `isUniqueViolation`, error texts, access log: no state | `db.ts:46`, `middleware/index.ts` | harmless | – | A passed-on request appears in two logs | `zk-server` sets `X-Request-Id` if there is none; Node takes it over (`middleware/index.ts:46`) |

**The address of the caller.** Node believes `X-Real-IP` from whoever connects to it
(`lib/request.ts:34-56`, `TRUST_PROXY`). Behind `zk-server` that is a new program in between. If the
header gets lost or overwritten, every passed-on request comes from one address: five sign-ups an
hour for the whole server (`routes/auth.ts:92`), wrong addresses in the session list. So: pass
`X-Real-IP` on unchanged, and check in the twin run what Node saw.

---

## B. Events and their order

| What | Where | Mark | Who touches it | Before anything moves | Simplest way |
|---|---|---|---|---|---|
| Node's built-in gateway as a **listener**. On a "who may see what has changed" signal from another process it starts a database read and goes on delivering. Events that follow are dropped for everyone who doesn't have the new channel yet; two reads can overtake each other; a failed one is not repeated | `gateway/dispatch.ts:1531-1539` (`void applyGuildPermissionChangeLocal`) (tried out) | order | 16 routes send that signal: channel create, move, overrides (6), roles and transfer (3), member roles (3), own reaction add/remove (2, reaction roles), new thread, new forum post | Today the process that makes the change also holds the connections and waits for the read. **As soon as Rust answers one of these routes while Node holds the connections (`GATEWAY=node`, the default):** the first message of a new forum post never arrives live (`routes/messages.ts:3401`, `messageCreate` follows at once); and after "show, then hide" the older read can finish last, and the hidden channel stays open to people until they reconnect. Node's own route answers only when the read is done, so one person clicking twice can't cause that today | The Rust gateway holds the connections before wave 1. It waits as it should (`rust/docs/gateway.md`). Then Node is never a listener. If the built-in gateway is to stay possible, its handler needs a queue that stands still during the read |
| Number and tick of a publisher (`n`, `_zk.internal.tick` every 5 s) | `gateway/redis-bus.ts:213,262-309`; checked in `rust/crates/zk-gateway/src/feed.rs:54-108` | same | every event | `zk-server` is a publisher of its own: own id, own counter from 1, counts also what it had to drop, ticks. Without `n` the gateway reloads everyone after each break of its line; with a wrong `n` it does so at once | One publisher object in `zk-core`, used by gateway and server, tested against `feed.rs` |
| Order of one process's events | `gateway/redis-bus.ts:244-308` (one connection, call order) | order | every route that sends more than one event: join, leave, DM opened, DM message, channel moved, role edited | Rust hands events to **one** queue and one connection. A pool of Redis connections, or one task per event, breaks the order | `cx.publish()` only puts into the queue, at the moment of the call. It never waits and never spawns |
| Event before answer | all routes: `dispatch.*` stands before `c.json` | order | all writing routes | An app that has the answer may ask the other program next. The event must be on its way by then | `publish()` is called before the answer is built, not in `later()` |
| "The last event is the truth", sent right after the commit with nothing awaited in between | `services/pets.ts:520-545` (says so), same pattern: `userUpdate`, `guildUpdate`, `channelUpdate`, `pokeState`, `channelAck`, `voiceStateUpdate` | order | one family each, see below | Two programs that change the same thing at the same moment can publish in the other order than they committed; the apps then keep the older state. In one process the gap is microseconds, between two it is as long as a pause of either | Routes and jobs of one family move together. In Rust: recipients are read inside the transaction, `publish()` is the next line after the commit |
| Signals only after the commit | `rust/docs/gateway.md` | order | same 16, plus joins, leaves, bans, DM open/close (23 routes reach `publishMembershipRemote`, `gateway/dispatch.ts:1460`) | The gateway reads the database when it hears the signal | `tx.commit()` first; a transaction object that can't publish |
| Who takes people out of a voice channel they no longer see: the process that made the change, right after the signal | `gateway/dispatch.ts:1243-1303,1550-1594` | once | the same 16 routes | Rust can talk to LiveKit, or hands this over (see C) | Hand-over `voice.recheck {guildId, userId?}` until wave 6 |
| Bus not ready yet: what is published is lost | `index.ts:82-107` waits for it before the first request | split | all | Same in Rust: Redis ready, then listen | – |
| Everything the built-in gateway keeps: who is connected, what they may see, replay buffers, timers after a lost connection, status queues | `gateway/registry.ts:39-81`, `connection.ts:142-205`, `resume.ts:70`, `server.ts:97-100,196`, `presence.ts:277-316` | split | 49 routes reach the registry, all through `dispatch.ts`, `presence.ts`, `services/metrics.ts` and `services/gatewayJobs.ts` | Other programs change it only through the five signals (`membership`, `viewability_invalidate`, `force_disconnect`, `session_disconnect`, `dm_delivery`) | Gone with the Rust gateway |
| Redis away: Node's own connections still get Node's events (`GATEWAY=node`) | `gateway/redis-bus.ts:244-249` | split | all | Events from Rust need Redis. With every wave a short Redis outage costs more. The plan's "Redis is only needed by who runs several servers" is true after wave 8, not before | Accept, write it down. No `zk-server` without `REDIS_URL` |

**Families that share a "last event wins" object and so have to move together**

| Event | Written by |
|---|---|
| `DM_PET_UPDATE` | `POST …/messages`, `POST …/poke`, 4 pet routes, DM close, account deletion (2), pet job (every 10 min) |
| `USER_UPDATE` | `PATCH /users/@me`, avatar, banner, username, `POST /auth/confirm-email-change`, `PATCH /admin/users/:id/username`, old pictures at start |
| `GUILD_UPDATE` | server icon, banner, `PATCH …/discovery`, old pictures at start |
| `CHANNEL_UPDATE` | `PATCH /channels/:id`, positions, archive/unarchive, resolve/unresolve, purge, stage topic, thread job (every minute) |
| `POKE_STATE` | poke, dismiss, `POST …/messages`, block |
| `CHANNEL_ACK` + `MESSAGE_EXPIRY` | ack, `POST …/messages`, DM timer setting, `POST /guilds/:id/read`, pet and streak notices, disappearing-messages job (every 10 s) |

A family that has to be split for a while is no disaster: the wrong state lasts until the next event
or the next load. It is a reason not to split without need.

---

## C. Work that goes on after the answer

All of it is marked `void` in the source; a check of the syntax tree found no other place. If Node
stops, it is lost, today as well. This is the complete list, and it is what makes an "area" larger
than its routes.

| After | Where | What it does | Needs |
|---|---|---|---|
| **A message is sent** `POST /channels/:id/messages` | `routes/messages.ts:1319` | thread stays open longer | SQL |
| | `:1478` | watch words of supervised children; stores a flag, tells the parents | family (wave 5) |
| | `:1491` | achievements of the sender, once a minute | wave 4 |
| | `:1504` | "delivered" | signal to the gateway |
| | `:1533` | link previews, then `MESSAGE_UPDATE` | outside world |
| | `:1551` | event to every bot in the server | bots (wave 6) |
| | `:1573-1734` | notifications. **Not only that:** `:1609` raises the mention badge of everyone for `@everyone` (`readStates.bumpMentions`), a row the apps show | push (wave 6), read states |
| | `:1745` | answers a waiting poke, `POKE_STATE` | pokes (wave 4) |
| | `:1763-1807` | streak, achievements of both, pet with notices in the chat | wave 4 |
| A poke `POST …/poke` | `routes/messages.ts:405,413` | `POKE_STATE`, pet. The push itself is sent **before** the answer (`:427-461`) | push, pets |
| A message is edited | `routes/messages.ts:2369,2392` | watch words, link previews | as above |
| Reaction added | `routes/messages.ts:2615,2619` | achievements of the author, push. And before the answer: a role, if the reaction gives one, with voice eviction | push, roles, LiveKit |
| Messages listed, message acknowledged (DM) | `routes/messages.ts:1894,2977` | "read" stamps, `MESSAGE_VIEWED` | publisher |
| Vote in a poll | `routes/messages.ts:3546` | achievements of the author | |
| Timer of a DM changed | `routes/dms.ts:393` | achievements, not throttled | |
| Friends: request, accept | `routes/users.ts:1915`, `services/supervision.ts:1303`, `services/relationships.ts:311` | push; achievements of both | |
| Profile saved, 2FA or passkey added | `routes/users.ts:506`, `services/twoFactor.ts:364`, `routes/auth.ts:1931` | achievements, not throttled | |
| Voice joined, left | `routes/voice.ts:201`, `services/voice.ts:187,189,699,701` | ring (VoIP, push), `VOICE_STATE_UPDATE` straight to the other person, time counters, achievements | |
| Sign-up, password forgotten or reset, address changed, guardian invited | `routes/auth.ts:232,1235`, `services/passwordReset.ts:216`, `services/accountChanges.ts:188,464`, `services/supervision.ts:467` | mail. For "forgotten" the delay is on purpose: the time of the answer must not tell whether the account exists | mail |
| Token renewed after a lost answer | `routes/auth.ts:913` | counts, maybe a security event | Redis |
| Picture replaced | `routes/users.ts:449,455,2100,2154`, `routes/guilds.ts:850,906,2982`, `services/guilds.ts:296,302`, `services/webhooks.ts:239,288` | deletes the old file | upload folder |
| Server rules removed | `services/guilds.ts:321` | `GUILD_MEMBER_UPDATE` per member | |
| Someone joined a server | `services/joins.ts:35` | welcome message | creates a message |
| Pet renamed, pet badge | `services/pets.ts:875,1014` | watch words, achievements of both, not throttled | |
| Spam, banned word, watched word | `services/security.ts:440,491,508` | security event | |
| Push sent | `services/push.ts:672,681`, `services/fcm.ts:278,295`, `services/apns.ts:488,501` | last use; removes dead registrations | |

**What has to be true.** The plan hands over notifications only. Wave 2 as planned needs six more
kinds of work from areas that move later (watch words, achievements, bot events, pokes, streaks, pets),
wave 1 needs three (push, achievements, voice eviction for reaction roles).

**Simplest way: one hand-over list, worked off by Node.** Node has the pattern already:
`services/gatewayJobs.ts` takes `zekktris:gateway:achievements` (a set) every second.

- One Redis list, `zekktris:handover`, entries `{"k":"message.sent","at":…,"id":"501"}`. An entry says
  **what happened**, not what to do. Node does everything that is still its own, in the order it has
  today: the part of `POST …/messages` after `dispatch.messageCreate` becomes a function
  `afterMessageSent(messageId)`, called by Node's own route and by the list. It can load the rest from
  the database: voice, thumbnails, the poll and the nonce are in rows. One flag has to travel along:
  `finishedFromStored` (`routes/messages.ts:1138,1643`).
- Kinds: `message.sent`, `message.edited`, `reaction.added`, `poked`, `voice.recheck`,
  `achievements.now`, `push` (user id and finished payload, for all others). When an area moves, its
  part leaves the function.
- **Same Redis connection as the events**, after them. Over two connections Redis may run the
  hand-over first, and the streak or pet event overtakes the message.
- At most once, as today. Not more than 10,000 entries; what notifies someone is dropped after five
  minutes. `redis-cli LLEN` goes on the admin page.
- `achievements`: throttled ones go to the set that exists (`SADD zekktris:gateway:achievements <id>`,
  no change in Node). The unthrottled ones (streak, pet, DM timer, profile, 2FA, passkey) must not: the drain runs the
  throttled version (`services/gatewayJobs.ts:254`), which the send a moment earlier has already used up
  (`routes/messages.ts:1778-1783` explains it). They need `achievements.now`.

---

## D. Limits

All 51 limiters (49 in routes, 2 in the gateway) are the same class with a name of their own
(`lib/rateLimit.ts:106`), counted in Redis
under `zekktris:ratelimit:<name>:<key>` by one small script (`:57`). Mark: **same**.

| What | Where | Before one moves | Simplest way |
|---|---|---|---|
| Name, count, window, key | `lib/rateLimit.ts:57-64,118-140` | Rust uses the same name and window, or both count separately and a person gets twice as much | List the names once: a test reads them out of the TypeScript and compares with the Rust table |
| Key of an address: IPv6 counts by /64 | `lib/request.ts:90-104` | The gateway's version (`zk-gateway/src/limits.rs:40-52`) also unwraps IPv4 written as IPv6. For the shared limiters both must write the same key | One function in `zk-core`, the test cases from Node |
| Shared by routes of different areas | `spot-picture` (avatar, banner, server icon and banner, webhook avatar: waves 3, 5, 6), `step-up-verify` (9 routes in `auth.ts` and `users.ts`), `friend-request` and `guild-join` (a guardian's yes counts for the child) | nothing: Redis holds it | – |
| Redis away: everything is allowed | `lib/rateLimit.ts:128-134` | same in Rust; a timeout of 1 s | – |
| Reset after a sign-in | `lib/rateLimit.ts:160` (`login-email`) | `DEL` of the same key | – |

Limits that are **not** in Redis: spam throttle, AutoMod time, slow push endpoints (E, H), picture
lanes (G), number of preview images fetched at once (E). Slowmode is in Postgres
(`services/messages.ts:565-592`) and works with two programs if the lock is the same (I).

---

## E. Messages

| What | Where | Mark | Who touches it | Before one moves | Simplest way |
|---|---|---|---|---|---|
| Spam throttle per person: times of the last messages, cool-down of 10 min | `services/security.ts:369,395-464` | split | `POST …/messages`, `POST …/threads`, `POST …/posts`, `POST /guilds/:id/commands/invoke`; also scheduled messages when they fire | A cool-down given by one program is unknown to the other. Someone limited in Rust writes on through a route that is still in Node | Move the four routes in the same wave. The job in Node counts by itself: accept. No Redis version needed. A crash of `zk-server` forgets cool-downs, as a restart does today |
| Security settings, 15 s | `services/security.ts:36-42` | split | read: the send and edit routes, webhook post, register, profile, DM nickname (9). Written: `PATCH /admin/security/config` | Whoever writes empties only its own copy (`:79`). The other goes on with the old one for up to 15 s | Accept for sending. For the admin page: `GET` and `PATCH` in the same program |
| Banned words, compiled, 15 s | `services/security.ts:39-41,97-115`, emptied at `:139,146,168` | split | same readers; written by 3 admin routes | as above | as above |
| AutoMod's time budget: 500 ms a minute per person, 1 s per 5 s for the process | `services/automodBudget.ts:138-178`, `services/automod.ts:634` | split, harmless | send, edit, thread, post, invoke, webhook post, scheduled messages | Up to twice the budget while split. It protects Node's one thread; Rust has several and is faster, so the 429 comes at another point | Own budget in Rust. On the list of intended differences of the twin run |
| Compiled word lists of AutoMod; owner of a bot | `services/automod.ts:416,525,527` | harmless | same | – ("neither ever changes", `:415`) | Rust: compile per rule, keep by `rule id + updated_at`, or not at all |
| Who can see a channel, 30 s | `services/permissions.ts:553-598` | harmless | `POST …/messages`, only for notifications | – | Goes with push |
| Upload limits by perk tier, 30 s | `services/monetization.ts:124-160`, emptied at `:188` | split | read by 12 upload routes and `GET /instance/monetization`; written by `PUT /admin/monetization` | After a change the other program allows the old size for 30 s, and the admin page can show the old value back | Rust reads the eleven rows each time (one query by key). `GET /instance/monetization` stays with the program that has `PUT /admin/monetization` |
| Children under supervision, 15 s | `services/supervision.ts:1418-1440` | harmless | send, edit, pet rename | A new link is scanned up to 15 s late, as today | – |
| Achievements at most once a minute per person | `services/achievements.ts:1377-1394` | harmless | 9 routes, the drain | One more computation a minute, same result (primary key) | Leave it to Node through the set (C) |
| "Say it once" for the log: muted webhook, AutoMod out of time, Redis away, missing key | `services/webhooks.ts:342`, `services/automod.ts:638`, `gateway/presence.ts:317`, `lib/fieldCrypto.ts:56` | harmless | – | – | – |
| Link previews: cache in Redis `zekktris:embed:v1:<sha256>`, 6 h / 10 min; and "being fetched now" in memory | `services/embedCache.ts:33-72,99-150` | same / harmless | send, edit, `GET /unfurl` | Same JSON in the cache, same key. Two programs may fetch a page twice | – |
| Preview pictures: 48 MB in memory, 16 at once | `services/mediaProxy.ts:37-40,226-228` | harmless | `GET /media-proxy` | A copy in each program. **48 MB does not fit the plan's target of 60 MB for everything** | In Rust: 16 MB. Each app keeps them for a week |
| Sending twice is one message (nonce) | `services/messages.ts:649-669`, `routes/messages.ts:741-812` | same | `POST …/messages` | Unique index in Postgres, nothing in memory. If Rust dies after the commit and the app tries again at Node, Node finds the row | Rust stores the nonce and follows the same steps, `withdrawUnsent` included (`routes/messages.ts:1128`) |
| Two functions insert messages. `createMessage`: send, forum post, webhook post, scheduled messages. `createSystemMessage`: 14 routes (calls, joins, pets, DM timer) and the streak and pet jobs | `services/messages.ts:538,615,857` | – | five areas | Once one of them is in Rust it exists twice for months: number, read marker, mention badges, expiry. Every fix has to be made twice | Accept. A note at the top of both |

---

## F. Sign-in and sessions

Everything here is in Redis or Postgres when `REDIS_URL` is set, so it can be split, **if the bytes
agree**. All of it moves in one wave. What makes it touchy is not the split but going back and Caddy's
fallback: a value written by Rust is read by Node a second later.

| What | Where | Mark | Routes | Before it moves | Simplest way |
|---|---|---|---|---|---|
| Ended sessions, `zekktris:revoked:session:<id>`, as long as an access token lives (900 s) | `auth/session-blacklist.ts:40,103-120` | same | **every** signed-in route (`auth/middleware.ts:91`) | Rust asks before wave 1, and lets everyone in when Redis is away, after 1 s at most | – |
| Keeping the new refresh token for a lost answer: `zekktris:refreshreplay:<hash>`, a hash with `v` and `n`, 120 s | `auth/refresh-replay.ts:64,299,313,419-452,483` | same | `POST /auth/refresh` | **The most dangerous format in the server.** Rust swaps the token and crashes before the answer is out; the app asks again, and Caddy sends it to Node. If Node can't open what Rust sealed, the app gets 409 and keeps the old token; after 120 s the server takes the same token for a stolen one and ends the session (`routes/auth.ts:856-875`, `auth/sessions.ts:295,338`). So a crash of `zk-server` signs people out, and only then does anybody see the mistake. Key: SHA-256 of `zekktris.refresh-replay.v1` + old token. Additional data: SHA-256 of the User-Agent, cut to 512 UTF-16 units first (`lib/request.ts:110`). Content: base64 of nonce (12), tag (16), text | Vectors both ways: Rust seals, Node opens, and the reverse. A story in the twin run where the retry goes to the other program |
| How often a session needed that: `zekktris:refreshreplaycount:<session>` | `auth/refresh-replay.ts:67,332,538` | same | same | Same script, same threshold | – |
| Two tabs renew at the same instant: the loser waits 50 ms for the winner's token | `routes/auth.ts:1003-1007` | order | same | Works over two programs, because the token is in Redis | – |
| Sign-in with another device: four key families, the request as JSON | `auth/device-login-store.ts:91-94,551,565,650` | same | 5 device-login routes | Same field names; a field left out must read as Node expects it | JSON written by Node as a test case |
| Sign-in by code, passkey challenge | `auth/quick-login-store.ts:26-27,105-133`, `auth/webauthn-challenges.ts:24-65` | same | 2 and 4 routes | `GETDEL`; challenge fails closed | – |
| Hash for unknown addresses, computed once at start | `routes/auth.ts:766-774` | harmless | `POST /auth/login` | Rust needs one too, with the same cost, or the time of the answer tells who has an account | At start, not at the first request |
| Status after a change: `presence().recompute`, a queue per person in memory, compare-and-set in the row | `gateway/presence.ts:277,404-412,927` | split | `PATCH /users/@me` with `status`, `POST /auth/disconnect-beacon` | A program without connections must not conclude "offline" when Redis fails (`holdsConnections: false`), and must have Redis ready first | The Rust gateway has the whole computation (`presence.rs`, `status.rs`): put it in `zk-core`. Until then `PATCH /users/@me` stays in Node |
| Closing connections: ban, password, sessions, deletion | `gateway/dispatch.ts:1354,1383` | same | 9 routes | One signal each. Nothing local to do in Rust | – |

---

## G. Files and pictures

| What | Where | Mark | Who touches it | Before one moves | Simplest way |
|---|---|---|---|---|---|
| The upload folder: `<id>/<key>/<name>`, key of 22 characters | `services/uploads.ts:43,76,335-373` | same | 12 routes that store, 17 that delete | Rust writes as the same user as Node. That is 1000, but **root** if handing the folder over failed (`ops/api-entrypoint.sh:64-70`): then a container that always runs as 1000 can neither write nor delete there. On the first start after an old version the handover can take up to an hour | Same entrypoint script for both containers. `zk-server` starts after the api is healthy |
| File first, row later. The job that removes unused files leaves alone what is younger than an hour, by the time stamp of `<id>/`, and looks only at names made of digits | `services/uploads.ts:1141-1183` | order | same | A temporary file directly in the folder would stay for ever | Temporary files go into `<id>/` |
| Moving or rewriting a stored file: lock `cdnfile:<id>` | `services/uploads.ts:131-142` | same | `POST /admin/storage/items/:id/compress`, compression job, re-key at start | Same lock (I) | The route is in Rust (`zk-admin/src/areas/storage/smaller.rs`), the two jobs are in Node |
| At most 2 pictures and 1 animation at a time (`zk-media`) | `lib/media.ts:82-101` | split | 13 routes, 2 jobs | "A 100-megapixel photo takes most of a gigabyte" (`:98`). With two programs up to 6 at once | Done: while both store pictures, one of each kind per program |
| Whether `zk-media` is there: looked up once | `lib/media.ts:42-47` | harmless | same | `zk-server`'s image needs the program too | – |
| Time for an upload to arrive: 15 min | `index.ts:37,124` | – | the 10 upload routes in `server.ts:50-56`, `POST /admin/backup/restore` | A passed-on upload gets the same 15 min, and is not collected in memory on the way. Node may answer 413 while the app is still sending: that answer has to get through | – |
| What the stored files weigh, good for 15 min | `services/storageWeights.ts` | harmless | the storage pages of the admin; told by whatever stores or deletes a file | Each program measures for itself. What the other one changes is seen with the next measurement | – |
| Backup requests and results: files in `control/requests`, `control/status`, `backups` | `services/backupSnapshots.ts:52,174-238`, `services/livekitHealth.ts:228`, `routes/admin.ts:404` | same | admin | Same mounts, `backups` read-only | Wave 7 |

---

## H. Connections to the outside

| What | Where | Mark | Who touches it | Before it moves | Simplest way |
|---|---|---|---|---|---|
| Apple: one HTTP/2 connection, a signed token for 45 min; Google: access token for an hour | `services/apns.ts:41-44`, `services/fcm.ts:39` | harmless | 16 routes reach a push, plus the event and streak jobs | Each program has its own | – |
| Slow Web Push endpoints are left alone for 5 min | `services/push.ts:617-657` | harmless | same | Each program learns by itself | – |
| Apple's key file: readable for `node` only after the entrypoint has copied it | `ops/api-entrypoint.sh:76-96` | split | – | `zk-server` as user 1000 can't read a root-owned key in `/keys` | Same entrypoint |
| Mail: 3 connections, up to 1,000 waiting in memory | `lib/smtp.ts:48-50,400-412`, `services/email.ts:32` | harmless | 10 routes | Mails that wait are lost when the program ends, as today | – |
| Kept connections for link previews, name servers read once | `lib/publicHttp.ts:284-339`, `lib/resolveHost.ts:33` | harmless | send, edit, unfurl, media-proxy, push, bot events | – | – |
| LiveKit: no state of ours; the server signs tokens and removes people | `lib/livekit.ts:243` | – | 35 routes can get there: 11 of servers, 7 of channels, 6 admin, 4 of messages, voice, stage, DM close, account deletion | Kick, ban, role and override routes (wave 3) take people out of voice, although "voice" is wave 6 | The LiveKit client (one Twirp call, `removeParticipant`) belongs into `zk-core` before wave 3 |
| Live picture of all calls for the admin, 2 s, one build at a time; one audit row per admin in 10 min | `services/livekitLive.ts:117,380-407`, `routes/admin.ts:146-160` | harmless | `GET /admin/voice-live` | – | – |

---

## I. Locks

Both programs must take **the same** lock: same function, same text, same order. A different one gives
no error. It simply stops protecting, and only when both work on the same thing at the same moment.

| Protects | Lock (`pg_advisory_xact_lock`) | Where |
|---|---|---|
| One DM per pair | `hashtext('dm:<lower id>:<higher id>')` | `services/dms.ts:131,147` |
| Slowmode | two numbers: the lowest 32 bits of channel id and author id, with sign | `services/messages.ts:573-575` |
| Streak of a DM | `hashtextextended('<channel id>', 0)`, without a prefix | `services/streaks.ts:57` |
| Pet of a DM | `hashtextextended('pet:<channel id>', 0)` | `services/pets.ts:577` |
| Vote | `hashtextextended('<poll id>:<user id>', 0)` | `services/polls.ts:281` |
| Order of channels | `hashtextextended('channel-layout:<guild id>', 0)` | `services/channels.ts:214` |
| Number of AutoMod rules | `hashtextextended('automod-rules:<guild id>', 0)` | `services/automod.ts:115` |
| Scheduled messages of a person | `hashtextextended('scheduled-messages:<user id>', 0)` | `services/scheduledMessages.ts:99` |
| Number of watched words of a child | `hashtextextended('watch-words:<child>', 0)` | `services/supervision.ts:1405` |
| Change of address | `hashtextextended('email-change:<user id>', 0)` | `services/accountChanges.ts:228` |
| Guardians, children | `hashtext('supchild:<id>')`, **then** `hashtext('supparent:<id>')` | `services/supervision.ts:281-282,513-514` |
| Asking to be somebody's guardian, or for one | `hashtextextended('suplink:<lower id>:<higher id>', 0)`, before the guardian's row | `services/supervision.ts:261` |
| Stored file | `hashtextextended('cdnfile:<id>', 0)` | `services/uploads.ts:138` |
| Re-key job | `pg_try_…(hashtextextended('zekktris:cdn-attachment-rekey', 0))` | `services/cdnRekey.ts:84,414` |

Row locks whose order matters: account before its sessions, tokens, addresses and what it asks its
guardians for (`routes/auth.ts:1609`, `services/purge.ts:370-445`); relationships, memberships and roles
before the account when it is deleted (`services/purge.ts:353-359`), but after it with a bot, whose row
really goes (`services/bots.ts:187`); pet lock before the two `users` rows
(`services/pets.ts:654-662`); member row before its roles (`services/members.ts:328-343,435`); channel
row `FOR NO KEY UPDATE`, not `FOR UPDATE`, before the newest message is worked out
(`services/messages.ts:1295-1320`); read markers with `SKIP LOCKED` (`services/readStates.ts:275`).

A row that names an account waits for the deletion of that account, and would then stay with someone who
is gone: a new member, a friend request, a link to a guardian. Whoever writes one looks right after it,
in the same transaction, whether the account is still there (`services/tombstones.ts`,
`must_still_be_there` in `zk-app`). Not before it: that would be a new order of locks.

Two friends whose accounts go at the same moment each have a row that the other one waits for. Another
order would clash with somebody who blocks the account, so the deletion is done again when Postgres
takes it back (`despiteDeadlocks`).

Simplest way: `zk-core` has one file `locks.rs` with a function per row of this table and nobody writes
`pg_advisory` anywhere else. A test reads the expressions out of the TypeScript and compares the
numbers Postgres makes of them.

---

## J. Direct messages, voice, stages

No memory of its own in `services/dms.ts`, `voice.ts`, `stage.ts`, `pokes.ts`, `polls.ts`: everything is
in Postgres, claimed with `UPDATE … RETURNING`. What remains:

| What | Where | Mark | Who touches it | Before one moves | Simplest way |
|---|---|---|---|---|---|
| Someone's last connection is gone: after 45 s LiveKit is asked, then they are taken out of the call | `services/gatewayJobs.ts:170-249`, list `zekktris:gateway:gone` | once | the gateway writes, the leader works it off every 2 s | Stays in Node until voice **and** the jobs are in Rust | – |
| With the built-in gateway: a timer per person in memory instead | `gateway/server.ts:196-275` | once | – | Another reason for the Rust gateway first | – |
| A streak and a pet count the UTC day of `messages.created_at` | `routes/messages.ts:1759-1762` | order | send, poke | Hand the message id over, not "now": the list may be worked off after midnight | – |
| Time of the last pet sweep, to find moods that change with the clock | `services/pets.ts:1022` | harmless | job | A new leader misses one change of mood, as after a restart | – |
| Ring: `VOICE_STATE_UPDATE` straight to the other person, sent after the answer | `routes/voice.ts:201-230` | order | `POST …/voice/join` | Same publisher as the event before it | Voice moves as one |

---

## K. Jobs

All hang on the one leader key, except where noted. "Twice" says what happens if two programs run the job
at the same time.

| Job | Every | Where | Twice |
|---|---|---|---|
| Disappearing messages | 10 s | `index.ts:205`, `services/dms.ts:1438` | fine (`SKIP LOCKED`) |
| AFK move | 30 s | `:483`, `services/voice.ts:1306` | fine (guarded update) |
| Events start and end, with pushes | 1 min | `:393`, `services/events.ts:689` | fine |
| Polls end | 1 min | `:425`, `services/polls.ts:487` | fine |
| Scheduled messages (counts "server busy" tries in memory, `services/scheduledMessages.ts:282`) | 1 min | `:521` | fine (claimed) |
| Threads go to the archive | 1 min | `:609`, `services/threads.ts:387` | fine |
| Pets | 10 min | `:251`, `services/pets.ts` | fine (lock per DM) |
| Member counts for discovery | 10 min | `:383` | fine |
| Streak warnings | 30 min | `:236`, `services/streaks.ts:187` | fine (claimed) |
| Unused files | 1 h | `:668`, `services/uploads.ts:1141` | fine |
| Perk tiers and timed bans run out | 1 h | `:367` | fine |
| Dead invites | 6 h | `:314` | fine |
| Old sessions, dropped push endpoints | 24 h | `:171` | fine |
| Inactive accounts are deleted | 24 h | `:187`, `services/inactivitySweep.ts:61` | fine |
| Guardian links at 18 | 24 h | `:337` | fine |
| What a child has asked for, or what waits for a guardian, 30 days without an answer | 24 h | `services/supervisionAgeSweep.ts` | fine (`SKIP LOCKED`) |
| Links in which a bot is the guardian, from before there could be none | once, 5 min after the start | `:368`, `services/supervisionAgeSweep.ts` | fine; can go after a release |
| Compression of old pictures | 24 h | `:289` | fine (lock per file) |
| Old files expire | 24 h | `:723`, `services/uploads.ts:1245` | twice the work |
| Old pictures are fitted | once, 3 min after the start | `:671` | twice the work |
| Who left the gateway | 2 s | `services/gatewayJobs.ts:360` | calls LiveKit twice |
| Status sweep (built-in gateway only) | 30 s | `gateway/server.ts:150` | fine |
| **No leader:** achievements from the gateway's list | 1 s | `services/gatewayJobs.ts:360` | fine (`SPOP`) |
| **No leader:** re-key of old files | 30 s after the start | `services/cdnRekey.ts:502` | fine (own lock) |

So running a job twice is harmless. **Running it nowhere is the danger**, and with one leader key for all
that is what happens as soon as a Rust program becomes the leader.

Simplest way for wave 7: one setting names the jobs that Rust runs. Node skips those, Rust runs those and
no others, without a leader key (there is one
`zk-server`). One lease for both programs, as order.md 8 E has it, would be wrong: whoever holds it runs only
the jobs it has, and the other one's jobs stand still. Both write the time of the last run to a Redis
hash `zekktris:jobs`; the admin page and `doctor.sh` complain about a job nobody has run for three times its
interval (that part is not built: nothing reads the hash yet). A job moves only when everything it calls is in Rust: events need push, AFK needs LiveKit,
scheduled messages need the whole of wave 2.

---

## L. Numbers and health

| What | Where | Mark | Who touches it | Before one moves | Simplest way |
|---|---|---|---|---|---|
| Memory, running time, connections of **this** process | `services/metrics.ts:140-207` | split | `GET /admin/metrics`, `/metrics` | The admin page shows Node only | Both programs write theirs to Redis every 15 s, as the gateway does (`zekktris:gateway:stats`); the page adds them up |
| `GET /health` | `routes/health.ts:17-26` | – | Android's server picker accepts a server only if the answer has `status` "ok" and `uptimeSeconds` (`ServerPicker.kt:219-228`); `doctor.sh`, `update.sh` ask inside the api container | Same keys if `zk-server` answers. "ok" from Rust says nothing about Node | `/health/ready` of `zk-server` asks the database and reports Node's state as well, without failing because of it |

---

## M. What is in Redis

Rust has to match all of it (`rust/crates/zk-gateway` does already for the lines marked G).

| Key | Kind, expiry | Written by |
|---|---|---|
| `zekktris:gateway` | channel | every program that publishes (G) |
| `zekktris:presence:u:<user>` | hash: program id → JSON, 90 s | who holds connections (G) |
| `zekktris:gateway:gone` | hash: user → ms, none | gateway; Node's own at start (G) |
| `zekktris:gateway:achievements` | set, none | gateway (G); from now on Rust areas too |
| `zekktris:gateway:stats` | hash, 90 s | gateway (G) |
| `zekktris:ratelimit:<name>:<key>` | counter, the window | 51 limiters (G: two) |
| `zekktris:cluster:worker:<n>` | string, 30 s | each program that makes ids |
| `zekktris:cluster:leader` | string, 30 s | **Node only** |
| `zekktris:revoked:session:<id>` | "1", 900 s | sign-outs, bans, password changes |
| `zekktris:refreshreplay:<hash>` | hash `v`, `n`, 120 s | `POST /auth/refresh` |
| `zekktris:refreshreplaycount:<session>` | set, 6 h | same |
| `zekktris:devicelogin:req:` / `uc:` / `term:` / `poll:` | JSON 300 s / hash 300 s / text 60 s / `<ms>:<seconds>`, rest of the request | device sign-in |
| `zekktris:quicklogin:code:` / `user:` | `<user>:<session>` / the code, 90 s | sign-in by code |
| `zekktris:webauthn:challenge:<id>` | text, 120 s | passkeys |
| `zekktris:embed:v1:<sha256 of the address, base64url>` | JSON or `null`, 6 h / 10 min | link previews |

---

## N. What assumes that `REDIS_URL` is not set

Eleven places have a version in memory for that case: the bus (`index.ts:82`), worker number 0 and
"always leader" (`cluster.ts:148,191`), limits (`lib/rateLimit.ts:76`), ended sessions
(`auth/session-blacklist.ts:130`), refresh replay (`auth/refresh-replay.ts:400`), device, code and passkey
sign-in (`auth/device-login-store.ts:651`, `quick-login-store.ts:140`, `webauthn-challenges.ts:68`), link
previews (`services/embedCache.ts:61`), presence (`gateway/presence.ts:911`), the jobs for the gateway
(`services/gatewayJobs.ts:323`).

With two programs every one of them would be wrong, without an error: a sign-out in Rust would not count
in Node. Compose always sets the variable (`docker-compose.yml:133`), so this concerns only servers run from source. Node
refuses to start without it for the external gateway (`env.ts:609`); the same line has to cover
`zk-server`. Rust needs no version in memory at all.

---

## O. What has to be true before each step

| Before | Has to be true |
|---|---|
| **Anything** | Rust gateway live by itself for some weeks (B). Ranges for ids (A). One publisher with number and tick (B). `REDIS_URL` required (N). `X-Real-IP` passed on. Start, stop, update and restore scripts know `zk-server` (A). Tokens, ended sessions, limits and media-proxy signatures tested against Node's. `zk-core` contains no leader code (A, K). `locks.rs` (I). The twin run can play *mixed* (P, 1) |
| Lists (reading) | "Read" stamps and `MESSAGE_VIEWED` after the answer (C) |
| Read markers | `MESSAGE_EXPIRY` before the answer, order with `CHANNEL_ACK` |
| Own reactions | Push, achievements, roles, LiveKit; or the hand-over (C). The plan has them in wave 1 |
| Sending, threads, forum posts, bot commands | These four together (spam throttle, E). All of C's first table, or the hand-over. The nonce steps. Upload folder with the same user (G). Slowmode lock |
| Servers, channels, roles, members | LiveKit client. The signals and their order, one family at a time (B). `createSystemMessage` for welcome messages |
| Pets, streaks, pokes | Not harmful if sending is still in Node: rows are safe through the locks, a wrong last `DM_PET_UPDATE` is possible for the moment |
| Accounts | All formats of F, in both directions. All of it in one step |
| Status (`PATCH /users/@me`) | Presence computation in `zk-core` |
| Push | Same entrypoint for Apple's key. Node keeps its own copy as long as it has jobs that push |
| Jobs | Setting with names, time of the last run (K) |
| Admin | Last: it writes what everyone else caches (E) |
| Node goes | Migrations, first admin, word list, picture and file jobs at start, the six `zekktris` commands in `ops/zekktris.sh` (install.sh calls `create-admin`, `ops/livekit-guard.sh:713` calls `voice-health`), probe of the settings |

If the order of [order.md](order.md) is taken (what a route sets off moves before the route), nothing has to be
handed over and section C is only the list of what each step must contain. With the plan's order the
hand-over list is needed from wave 1 to wave 6.

If both programs live in one container (order.md, 6), the rows about settings, the user of the upload
folder, Apple's key, migrations and the scripts are settled by that. What remains is a `zk-server` that takes
connections and doesn't answer: something has to notice, and send people to Node.

---

## P. The plan itself

What is right and stays: areas that move one by one; Postgres and Redis as the only meeting place; SQL
written out; locks in Node's order; jobs in Node until late; `later()`; nothing from an error in a log.

### Wrong or missing

1. **The twin run doesn't test "side by side"** (plan, "The twin run"). Each side has its own database and its
   own Redis. It compares rows, events and Redis keys, so a limit counted under another name is found. But
   suppose Rust locks a DM pair with `hashtextextended` where Node uses `hashtext`, or seals the refresh token
   with another prefix, or encrypts a 2FA secret a little differently. Every story passes: locks leave no trace,
   what is encrypted is random and only checked by its form, and Rust agrees with itself. In use one pair gets
   two DMs, people are signed out, and 2FA codes are refused after the way back. A story that crosses areas
   helps a little, but none ever has the *same* route or lock in both programs, and exactly that happens at every
   crash, every way back and every update.
   **Instead**, a third kind of run, *mixed*: one database, one Redis, both programs, and each request of a
   story goes to one of them, chosen by the seed. The result has to equal Node alone. Two requests "at the same
   instant" go to one each. `zk-server` needs one switch for it, a header that says who shall answer,
   accepted only when a test variable is set. It costs little, since the Rust side has a Node behind it anyway.
   Stories that must exist: token renewed at A, repeated at B; device sign-in started at A, approved at B, asked at
   A; passkey options at A, answer at B; 2FA set up at A, used at B; picture address signed by A, fetched from B;
   both open the same DM; both vote; both send in slow mode; file stored by A, deleted by B.

2. **It doesn't say who holds the live connections meanwhile.** Today Node does, everywhere
   (`rust/README.md`: the gateway is "Not in use yet"). See B, first row: that breaks rule 1 of the plan with the
   first forum post, and it can leave a hidden channel readable.

3. **"Until wave 6, notifications … are sent by Node: Rust hands them over through Redis"** is one of about ten
   things, and the badge for `@everyone` hides in it. Either the order of order.md, or the list of section C.
   Decide before wave 1.

4. **"Until the jobs move, they stay in Node"** needs the sentence "and `zk-server` never takes
   `zekktris:cluster:leader`". Reaching for it is the obvious thing to do, because `cluster.ts` is one of the
   first files somebody ports for `zk-core`.

5. **"Without the Rust server Node answers everything, by itself, at once"** isn't true for the jobs that have
   moved by then, nor for what is still in the hand-over list, nor when `zk-server` hangs instead of
   crashing. Caddy's `lb_policy first` alone doesn't switch over either: that needs health checks or
   `fail_duration`, and `lb_try_duration` for the request that finds the door closed (doc; more in order.md, 6).
   And it holds only as long as Node is kept in step: **every change in an area that has moved must
   be made twice.** The plan needs a day on which Node's copy of an area goes.

6. **Rust before the migrations, or on another schema.** The plan generates `tables.rs` from the migrated
   database but says nothing about the minutes in an update when the two programs disagree about it (A).

7. **"Redis is only needed by who runs several servers"** is the state after wave 8. Before it Redis becomes more
   important with every wave: without it there are no events from Rust, no jobs, no hand-over. Today a
   single Node goes on delivering events without it.

8. **60 MB for API and gateway together** and the 48 MB of preview pictures that Node keeps in memory
   (`services/mediaProxy.ts:39`) don't go together. It is 16 MB in Rust.

9. **What only Node does and no wave names:** migrations, the first admin, the default word list, two
   one-time picture jobs, the checks at start, six commands for the owner, of which `install.sh` and
   `ops/livekit-guard.sh` call two. Without them wave 8 can't happen.

### Too complicated

- **Nothing needs a cache signal between the programs.** No cache in the list is worth it: 15 or 30 seconds, or
  read afresh in Rust. Don't build one.
- **No spam throttle or AutoMod budget in Redis.** Move the four routes together and accept the job.
- **No lease for ids**, if the two programs have a range each.

### Faults of Node found on the way (read, not run)

- `PATCH /guilds/:guildId` (name, description, rules, welcome channel …) sends no `GUILD_UPDATE`
  (`routes/guilds.ts:567-672`, `services/guilds.ts:updateGuild`); icon, banner and discovery do
  (`:854,910`, `routes/discovery.ts:149`). Others see a new server name after the next load. A port that
  "does the obvious" would differ here.
- A worker number whose lease is lost is never taken again (`cluster.ts:108-130`). After a restart of
  Redis no process holds a number until it is restarted itself, so the next one to start may take the same.
- Node as a listener loses the first message of a new forum post (`gateway/dispatch.ts:1531-1539`). This matters
  only with several programs, so not today.
- The comment in `auth/sessions.ts:267-280` says that iPhone and Android sign out on a 409. They don't any
  more (`APIClient.swift:227`, `ApiClient.kt:374`): they try again.

---

## Q. The routes behind the numbers

From the script, in the shortened form `/guilds/:g`, `/channels/:c`, `:m` a message, `:u` a person, `/@me` for
`/users/@me`. "Can get there" through any branch.

| What | Routes |
|---|---|
| Change of rights, signal and voice check (B): 16 | `PATCH /channels/:c`, `PUT/DELETE /channels/:c/permissions/:u`, `DELETE /channels/:c/permissions`, `POST /guilds/:g/channels`, `PATCH /guilds/:g/channels/positions`, `POST /guilds/:g/transfer`, `PATCH /guilds/:g/members/:u`, `PATCH/DELETE /guilds/:g/roles/:roleId`, `PUT/DELETE /guilds/:g/members/@me/roles/:roleId`, `PUT/DELETE …/reactions/:emoji/@me`, `POST /channels/:c/messages/:m/threads`, `POST /channels/:c/posts` |
| Membership signals: join, leave, DM open and close (B): 23 | `DELETE /admin/users/:id`, `DELETE /admin/guilds/:id`, `POST /guilds/:g/discovery/join`, `POST /@me/channels`, `DELETE /@me/channels/:c`, `PATCH /@me/channels/:c/settings`, `POST /@me/channels/:c/pet/invite`, `POST /@me/channels/:c/pet/accept`, `POST /@me/channels/:c/pet/decline`, `PATCH /@me/channels/:c/pet`, `POST /family/requests/:id/approve`, `POST /guilds`, `POST /guilds/import`, `POST /guilds/:g/bots`, `DELETE /guilds/:g`, `POST /guilds/:g/leave`, `DELETE /guilds/:g/members/:u`, `PUT /guilds/:g/bans/:u`, `PATCH /guilds/:g/reports/:reportId`, `POST /invites/:code`, `POST /channels/:c/poke`, `POST /channels/:c/messages`, `DELETE /@me` |
| Connections closed by force (F): 9 | `POST /admin/users/:id/ban`, `DELETE /admin/users/:id`, `POST /admin/users/:id/password-reset`, `POST /admin/users/:id/logout`, `POST /auth/reset-password`, `POST /@me/password`, `DELETE /@me/sessions`, `DELETE /@me/sessions/:id`, `DELETE /@me` |
| Profile event `USER_UPDATE` (B): 6 | `PATCH /admin/users/:id/username`, `POST /auth/confirm-email-change`, `PATCH /@me`, `POST /@me/avatar`, `POST /@me/banner`, `PATCH /@me/username` |
| Pet event `DM_PET_UPDATE` (B): 9 | `DELETE /admin/users/:id`, `DELETE /@me/channels/:c`, `POST /@me/channels/:c/pet/invite`, `POST /@me/channels/:c/pet/accept`, `POST /@me/channels/:c/pet/decline`, `PATCH /@me/channels/:c/pet`, `POST /channels/:c/poke`, `POST /channels/:c/messages`, `DELETE /@me` |
| A notification (C, H): 16 | `POST /auth/passkey/register/verify`, `POST /call-decline`, `DELETE /@me/channels/:c`, `PATCH /@me/channels/:c/settings`, `POST /family/requests/:id/approve`, `POST /channels/:c/poke`, `POST /channels/:c/messages`, `PUT …/reactions/:emoji/@me`, `POST /channels/:c/polls/:pollId/options/:optionId/vote`, `PATCH /@me`, `POST /@me/totp/confirm`, `POST /@me/relationships/friends`, `PUT /@me/relationships/friends/:u/accept`, `POST /channels/:c/voice/join`, `DELETE /channels/:c/voice`, `POST /channels/:c/voice/decline` |
| Achievements, throttled (E): 9 | `POST /call-decline`, `DELETE /@me/channels/:c`, `POST /channels/:c/messages`, `PUT …/reactions/:emoji/@me`, `POST /channels/:c/polls/:pollId/options/:optionId/vote`, `PUT /@me/relationships/friends/:u/accept`, `POST /channels/:c/voice/join`, `DELETE /channels/:c/voice`, `POST /channels/:c/voice/decline` |
| Achievements at all (C): 14 | `POST /auth/passkey/register/verify`, `POST /call-decline`, `DELETE /@me/channels/:c`, `PATCH /@me/channels/:c/settings`, `POST /channels/:c/poke`, `POST /channels/:c/messages`, `PUT …/reactions/:emoji/@me`, `POST /channels/:c/polls/:pollId/options/:optionId/vote`, `PATCH /@me`, `POST /@me/totp/confirm`, `PUT /@me/relationships/friends/:u/accept`, `POST /channels/:c/voice/join`, `DELETE /channels/:c/voice`, `POST /channels/:c/voice/decline` |
| LiveKit (H): 35 | `GET /admin/voice-diagnostic`, `GET /admin/voice-live`, `POST /admin/users/:id/ban`, `DELETE /admin/users/:id`, `POST /admin/users/:id/mute`, `DELETE /admin/guilds/:id`, `POST /call-decline`, `PATCH/DELETE /channels/:c`, `PUT/DELETE /channels/:c/permissions/:u`, `DELETE /channels/:c/permissions`, `POST /guilds/:g/channels`, `PATCH /guilds/:g/channels/positions`, `DELETE /@me/channels/:c`, `DELETE /guilds/:g`, `POST /guilds/:g/transfer`, `POST /guilds/:g/leave`, `PATCH/DELETE /guilds/:g/members/:u`, `PATCH/DELETE /guilds/:g/roles/:roleId`, `PUT /guilds/:g/bans/:u`, `PATCH /guilds/:g/reports/:reportId`, `PUT/DELETE /guilds/:g/members/@me/roles/:roleId`, `PUT/DELETE …/reactions/:emoji/@me`, `POST /channels/:c/messages/:m/threads`, `POST /channels/:c/posts`, `POST /channels/:c/stage/speakers`, `DELETE /@me`, `DELETE /channels/:c/voice`, `POST /channels/:c/voice/decline`, `POST /channels/move` |
| Mail (H): 10 | `PATCH /admin/users/:id/email`, `POST /admin/users/:id/password-reset`, `POST /auth/register`, `POST /auth/forgot-password`, `POST /auth/reset-password`, `POST /auth/confirm-email-change`, `POST /auth/resend-verification`, `POST /auth/change-unverified-email`, `POST /family/request-parent`, `POST /@me/email/change-request` |
| Spam throttle (E): 4 | `POST /guilds/:g/commands/invoke`, `POST /channels/:c/messages`, `POST /channels/:c/messages/:m/threads`, `POST /channels/:c/posts` |
| AutoMod budget and caches (E): 6 | `POST /guilds/:g/commands/invoke`, `POST /channels/:c/messages`, `PATCH /channels/:c/messages/:m`, `POST /channels/:c/messages/:m/threads`, `POST /channels/:c/posts`, `POST /api/webhooks/:webhookId/:token` |
| Security settings (E): 11 | `GET/PATCH /admin/security/config`, `POST /auth/register`, `POST /guilds/:g/commands/invoke`, `POST /channels/:c/messages`, `PATCH /channels/:c/messages/:m`, `POST /channels/:c/messages/:m/threads`, `POST /channels/:c/posts`, `PATCH /@me`, `PUT /@me/dm-nicknames/:u`, `POST /api/webhooks/:webhookId/:token` |
| Banned words (E): 12 | `POST /admin/security/words`, `POST /admin/security/words/preset`, `DELETE /admin/security/words/:word`, `POST /auth/register`, `POST /guilds/:g/commands/invoke`, `POST /channels/:c/messages`, `PATCH /channels/:c/messages/:m`, `POST /channels/:c/messages/:m/threads`, `POST /channels/:c/posts`, `PATCH /@me`, `PUT /@me/dm-nicknames/:u`, `POST /api/webhooks/:webhookId/:token` |
| Upload limits by tier (E): 14 | `POST /admin/backup/restore`, `PUT /admin/monetization`, `POST /guilds/:g/emojis`, `POST /guilds/import`, `POST /guilds/:g/icon`, `POST /guilds/:g/banner`, `POST /guilds/:g/event-image-uploads`, `POST /guilds/:g/events/:eventId/image`, `GET /instance/monetization`, `POST /channels/:c/messages`, `POST /guilds/:g/stickers`, `POST /@me/avatar`, `POST /@me/banner`, `POST /webhooks/:webhookId/avatar` |
| Files stored (G): 12 | `POST /admin/backup/restore`, `POST /guilds/:g/emojis`, `POST /guilds/import`, `POST /guilds/:g/icon`, `POST /guilds/:g/banner`, `POST /guilds/:g/event-image-uploads`, `POST /guilds/:g/events/:eventId/image`, `POST /channels/:c/messages`, `POST /guilds/:g/stickers`, `POST /@me/avatar`, `POST /@me/banner`, `POST /webhooks/:webhookId/avatar` |
| Files deleted (G): 17 | `DELETE /admin/users/:id`, `DELETE /admin/guilds/:id`, `PATCH/DELETE /guilds/:g`, `POST /guilds/:g/icon`, `POST /guilds/:g/banner`, `POST /guilds/:g/events/:eventId/image`, `POST /channels/:c/messages`, `POST /guilds/:g/stickers`, `DELETE /guilds/:g/stickers/:stickerId`, `PATCH/DELETE /@me`, `POST /@me/avatar`, `POST /@me/banner`, `PATCH/DELETE /webhooks/:webhookId`, `POST /webhooks/:webhookId/avatar` |
| `zk-media` (G): 13 | `POST /admin/backup/restore`, `POST /admin/storage/items/:id/compress`, `POST /guilds/:g/emojis`, `POST /guilds/import`, `POST /guilds/:g/icon`, `POST /guilds/:g/banner`, `POST /guilds/:g/event-image-uploads`, `POST /guilds/:g/events/:eventId/image`, `POST /channels/:c/messages`, `POST /guilds/:g/stickers`, `POST /@me/avatar`, `POST /@me/banner`, `POST /webhooks/:webhookId/avatar` |
| System messages (E): 14 | `POST /call-decline`, `POST /guilds/:g/discovery/join`, `DELETE /@me/channels/:c`, `PATCH /@me/channels/:c/settings`, `POST /@me/channels/:c/pet/invite`, `POST /@me/channels/:c/pet/accept`, `PATCH /@me/channels/:c/pet`, `POST /family/requests/:id/approve`, `POST /invites/:code`, `POST /channels/:c/poke`, `POST /channels/:c/messages`, `POST /channels/:c/voice/join`, `DELETE /channels/:c/voice`, `POST /channels/:c/voice/decline` |
| Presence computation (F): 2 | `POST /auth/disconnect-beacon`, `PATCH /@me` |
