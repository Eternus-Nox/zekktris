# 07. What the review of specs 01 to 06 found

Written on 2026-12-22 between 08:40 and 09:20, against the working tree of that morning. I read
the six specs, every file of `apps/api/src/gateway`, `cluster.ts`, `docs/SHARDING.md`, the
services and routes they lean on, and the gateway parts of the web, iOS and Android apps. 73
statements were checked against the code (section 7).

**The six specs are good.** Nearly everything they say about what Node does today is right:
67 of the 73 hold, six were wrong. The mistakes sit where two specs meet, and in the parts
that are new design and not a port. Corrections are in the specs themselves, marked
`[critic]`. This file lists them, what no spec had, and what is still undecided.

`G/` = `apps/api/src/gateway/`, `S/` = `apps/api/src/services/`, `R/` = `apps/api/src/routes/`.
Probes are in `rust/probes/07-critic/` (section 8). `services/` and `routes/` are being edited
right now, so line numbers there move by a few lines.

---

## 1. The ones that would hurt, worst first

| # | What would have happened | Evidence | Now in |
|---|---|---|---|
| 1 | **A channel that was just hidden stays open to someone, for good.** Spec 02 dates every view with the number of the last bus message; spec 03 builds the view from guild rows read up to 10 s earlier. Each is right alone. Together a view from before a change can be dated after it, and nobody ever looks again | random runs of spec 02's own model with spec 03's copy added: 2,116 of 100,000 went wrong, 121 of them for good. With the corrected rule 0 of 200,000 | 03, 7.4; 02, 7.2 |
| 2 | **Someone is kicked, rejoins within 10 s, and has the private channel back** that an override had opened for them. Node deletes such overrides with the membership (S/members.ts:27-54, written against exactly this) but sends no signal that would refresh the copy | 589 of 100,000 runs | 03, 7.4; 02, 7.1 |
| 3 | **A private channel left behind in a deleted category opens for everybody** at the next role edit. It takes a channel that was created in the category, or moved there, while someone deleted it. Spec 02 (7.2, appendix A) had the rule of the last commit; spec 03 has the one of the working tree, where Node is fixed | spec 02's text against the 47 vectors of the real resolver: shows channel 1101 to someone who must not see it. Corrected: 58 of 58 guilds right | 02, 7.2, app. A |
| 4 | **Wrong status dots that stay.** Spec 02, 6 said: pass on messages about people who aren't connected here, and leave out what others were already told. Spec 04 had tried both rules and thrown them out, but saved no number for the two together | spec 04's random test, real presence engine: 98 of 2,855 dots wrong with spec 02's rules (75 of 2,685 with two gateways), 0 of 2,820 (0 of 2,740) with 8.5. Mostly people who had left and still showed as there. **The Rust code has this today**, see section 6 | 02, 2.4, 6, 6.1 |
| 5 | **After a crash of the gateway, people read online though nobody is there.** Spec 04, 16.5 lets the sweep skip everyone who has a device here. But a dead gateway's entry counts for 45 s, and only the sweep looks again when it goes stale | real engine: `online` for good with the shortcut, `idle` with Node's sweep | 04, 16.5 |
| 6 | **A status change whose message got lost is never noticed.** The beat was to compare with "the row as last read". Any recompute in between has read it, without telling anyone | 13,221 of 200,000 runs left others with a wrong dot; 0 when the memory is what people were *told* | 04, 2.3, 16.5 |
| 7 | **A ghost in voice after a clean stop.** While the gateway writes its hand-over, sign-ins still finish, delete their person from the `gone` list and overwrite the hand-over entry with a live one. The API then believes them connected | read | 05, 11.2 |
| 8 | **The first status change after every API restart says "offline".** `attachGateway()` is what creates the API's presence engine today. Without it the first PATCH does, and its Redis client refuses commands until it is connected | ran, real engine and database: everyone is told `offline`, then the right status. If connecting to Redis takes 40 ms, it stays at `offline` until the gateway hears of it and corrects it. Created and waited for at the start: right at once | 02, 11; 04, 13.3 |
| 9 | **An iPhone hangs up on the person who just picked up.** A `VOICE_STATE_UPDATE` between reading `voice_states` and READY is lost, and iOS ends a 1:1 call whose other side READY doesn't list. In Node the gap is one query. With a queue in front of READY it could have been seconds | read (AppStore.swift, `applyReadyVoiceStates`) | 03, 4.2, 8; 02, 7.5 |
| 10 | **An app opened during a restart misses unread marks and dots.** Web and iOS load their lists while they connect and don't load them again on their *first* READY. If that READY waits 30 s in the queue, those 30 s are gone | read | 04, 16.4 a and d |

---

## 2. Where two specs contradicted each other

| Subject | One said | Another said | Right | Fixed in |
|---|---|---|---|---|
| Overrides of a deleted category | 02: don't count | 03: count | 03 (S/permissions.ts:563-565) | 02 |
| Which number a view gets | 02: the one noted at the handshake | 03: rows may be older than that | both, if signals count against the copy when *received* | 02, 03 |
| A `PRESENCE_UPDATE` from the bus | 02: pass it on if the person isn't connected here | 04: never pass it on, recompute | 04 | 02 |
| Repeated status | 02: compare with what others were last told | 04: compare with what this recompute wrote and what the message asks for | 04 | 02 |
| How Rust asks Node for work | 02: HTTP call with a secret | 05: two lists in Redis | 05 | 02 |
| The 15 s IDENTIFY timer after a refused RESUME | 03: start it again | 01, 06: it runs on | 01. Started again, a client could hold a socket open for ever with empty RESUMEs, which cost no budget | 03 |
| Kept signals, READY, index | 03: READY, index, then the signals | 02: signals first | 02 | 03 |
| Presence entry and voice states | 03, 8: voice states, then the entry | 05, 6: entry earlier | the entry first, or a Redis round trip widens the gap of row 9 | 03 |
| A socket that dies just before READY | 01: forget it | 04: treat it like any device that closes | no session is kept, but its end counts, because its entry is in Redis already | 01, 04 |
| `session_disconnect` during a handshake | 02: close the socket | Node never does | Node. The web app sends that beacon on every page reload, and the new page may be the one waiting | 02 |
| The ghost of a refused RESUME | 01, 15: drop it | 01, 8.2; 06, G6: a stranger's request changes nothing | drop it only when its owner asked and too much was missing | 01 |
| Numbers after a RESUME | 06: no gaps in `s` | 01, 02, 04: replays have holes | 01 | 06 |
| Presence fields after a stop | 06: gone | 04, 05: a settled hold for everyone | 04, 05 | 06 |
| First sweep | 06: offline within 80 s of a kill | 04: no sweep in the first 60 s | 04 | 06 |
| READY while Redis hangs | 06: presence is written after READY | 02, 03, 04: before | before, with a limit of 1 s; the 3 s of the test still hold | 04, 06 |
| Wrong path, no upgrade, old version | 06: as Node | 01, 05: 404, 426, may refuse | 01, 05 | 06 |
| Who removes people from voice | 06: the gateway | 05: the API | 05 | 06 |
| Worker number | 06, O8: Rust holds one | 05: it creates no ids | 05 | 06 |
| READY within 500 ms at the ramp | 06, 9.2 and 9.5: 500 connects a second | 04: at most 300 READYs a second | can't both hold: raise the rate for that run | 06 |
| Entry key `c` | 04: not in its table | 05: written | 05 | 04, 06 |
| Pool setting | 03: `DB_POOL_MAX` | 05: `GATEWAY_DB_POOL_MAX` | 05 | 03 |

---

## 3. In no spec at all, now added

- `guild_remove` and `guild_drop` end the life of a shared guild copy (section 1, row 2).
- Which DM messages come **without** a `dm_add` before them: scheduled messages, streak
  warnings, call records. Spec 02 said "before every DM message". A connection that lacks a DM
  misses those, as today.
- The presence engine at the API's start (row 8), and who may wait where in the queue (rows 9
  and 10).
- The order at a stop (row 7).
- Header lines: the upgrade that reaches us has passed two or three proxies. A parser with few
  slots would refuse honest clients (01, 16).
- Twelve test cases, 06, 6.S. Seven of them fail on the specs as they were first written; the
  other five come from reading.
- Nine log texts that no spec quotes. Nothing reads them by machine, so this is for people who
  search their logs: `gateway redis bus: cross-replica publish recovered`,
  `gateway: boot presence reset failed`, `gateway: presence sweep failed`,
  `gateway: cluster presence reset skipped (Redis unreachable); the sweep will catch up`,
  `gateway: presence offline on disconnect failed`, `gateway: stage cleanup on disconnect failed`,
  `gateway: voice cleanup on disconnect failed`, `presence: heartbeat heal failed`,
  `presence: re-arming automatic-away re-checks failed`.

Checked by script and complete: all 49 functions of the `dispatch` object, all 52 event names
and all 16 close reasons appear in the specs, and so does the value of each constant of the
gateway folder that I looked up (28). Spec 02's list of who sends which signal matches a fresh
search.

---

## 4. Still open

### 4.1 For whoever writes the Rust service

1. **The repair after lost messages hangs up iPhones that are ringing.** Spec 02, 12.3 B sends
   everyone a second READY. iOS leaves a 1:1 call when READY lists the caller but not the other
   side, and doesn't ask whether the other side had answered yet. A caller waiting for an
   answer is cut off. The same happens on every IDENTIFY today. The cure is one condition in
   the iOS app (`applyReadyVoiceStates`); until then it is the price of a repair.
2. **One server's permission change holds up everybody**, by at most half a second (02, 7.2).
   The routes that change channel overrides and role permissions have no rate limit, so the
   owner of a large server can add that delay again and again. Tolerable, but measure it with a
   server of 500 channels, and know the alternative named there (queue per connection of that
   server).
3. **The API's counters come first.** Without `n` and `tick` (02, 12.3) every lost connection to
   Redis means a READY for everyone, because nothing says whether something was missed.
4. **One gateway or several?** Everything new was tested with one. With two, spec 05's rules
   evicted 12 of 50,391 people too early.
5. **Never run, only read**: that ioredis sends an unanswered PUBLISH again (02, 2.8); a second
   READY on a live socket in the iOS and Android apps (I read both, they do reload); connection
   tracking numbers and buffer sizes (05, marked there); every race of 06, 6.H on Node; the
   test rig of 06 itself, which isn't built.

### 4.2 Decisions for the owner

Those with a star are already in the code though the spec calls them open.

| | Question | Spec |
|---|---|---|
| ★ | May `CHANNEL_DELETE` after a permission change carry `type`? Android needs it to take the channel off the screen. Test F5 still asks for Node's bytes | 02, 13 |
| ★ | Leave the read markers out of READY for iPhones when it would pass 1 MB? | 01, question 1 |
| ★ | At most 50 open connections and 10 waiting sessions per person? | 01, question 4 |
| ★ | Close the socket on sign-out and after a stolen refresh token, within a minute? | 02, question 5 |
| | The web app stops for good on an expired token. Fix it in the web client, or help from the gateway? | 01, question 2 |
| | 75 s instead of 40 s of patience for browser tabs? | 01, question 3 |
| | May others learn of Away 10 s late in large servers? May the API report what each app has shown? | 04, questions 2, 3 |
| | Someone who leaves during a restart reads online for another minute. Fine? | 04, question 4 |
| | Should bots read online? | 04, question 5 |
| | Fall back to Node by itself after a failed update? Build on the server or ship an image? Ask LiveKit about people on a stage? | 05, questions 3 to 5 |
| | Two test databases of its own for the comparison suite | 06, 2.5 |

---

## 5. Everything the API has to change, in one list

Spread over four specs until now. "First" = before anybody uses the Rust gateway. **None of it
was in the working tree at 09:05**: no job that works off the two lists, no setting that turns
Node's own gateway off, no new signals, no index. The Rust service alone is not enough to switch.

| | What | Where it is described | When |
|---|---|---|---|
| 1 | A mode without sockets: no `attachGateway()`, publish only, needs `REDIS_URL` | 02, 11; 05, 9.4 | first |
| 2 | Start: publisher ready, **presence engine created and ready**, then the HTTP server | 02, 11 (4, 6) | first |
| 3 | Stop: close the bus after the last request, not before | 02, 11 (5) | first |
| 4 | Take people out of voice from the database when a channel is hidden, signal first | 02, 8.3 item 1 | first |
| 5 | Account deletion (two places): `forceDisconnectUser` instead of the local loop | 02, 8.3 item 3 | first |
| 6 | Send `dm_delivery` after a 1:1 message | 02, 8.3 item 4 | first |
| 7 | Send `session_disconnect` from the page-hide beacon | 02, 8.3 item 5; 04, 13.3 | first |
| 8 | Connection counts from Redis | 02, 8.3 item 6; 05, 13 | first |
| 9 | Never write a status from a partial view, except Invisible | 04, 13.3 (2) | first |
| 10 | Work off the two lists: `gone` and achievements | 05, 3.6 and 5 | first |
| 11 | Compose, Caddy, update, restore and doctor scripts | 05, 9 | first |
| 12 | The counter `n` in each message, a tick every 5 s | 02, 12.3 | before real users |
| 13 | Index `messages_system_join_idx` | 05, 5 | now, with or without Rust |
| 14 | Tell others only when the visible status changed | 04, 13.3 (6) | later |
| 15 | Report which people an app shows | 04, 16.4 step 2 | above some 5,000 online in one server |
| 16 | Ask Redis too before evicting someone (G/server.ts:257) | 05, 3.6 | only to run both side by side |

Three older faults in Node that I passed on the way:

- The leak of section 1, row 3 is in the last commit (20 December). Its fix, `withParents` in
  S/permissions.ts, is in the working tree only. It should go out with or without Rust.
- Deleting a category takes nobody out of its voice channels: R/channels.ts:275 clears only the
  category's own id, though the channels in it are deleted too.
- `POST /voice/move` tells only those who can see the *new* channel (R/voice.ts:598). Whoever
  sees just the old one keeps seeing the person there.

---

## 6. The Rust code at 09:00

I only read it (each row again at 09:05), and it is still being written: go by the function
names. I did not build or run it. Much of the list in
section 1 is handled well there already (one step from the last signal to READY, voice states
read last, queue before loading, signals counted when received). These points differ from the
specs:

| Where | What | Spec |
|---|---|---|
| `Shard::announce`, `status_from_elsewhere` (presence.rs) | follow the two rules spec 04 threw out: skip what was already `told`, relay messages about people who aren't here. That was spec 02's text until today. I put exactly this rule into spec 04's random test: **151 of 2,735 dots wrong**, 120 of 2,770 with two gateways, against 0 and 0 for 8.5. The beat doesn't repair them, because the row it compares is known. Fix this one first | 04, 8.5 and 13.2 |
| `Signal::GuildRemove`, `GuildDrop` (shard.rs) | don't touch the shared copy. `guilds.forget` does it, or better a `changed`, so that a read under way doesn't count either | 03, 7.4 |
| `Feed::message` (feed.rs) | `position.advance()` first, `guilds.changed()` after it. In between, `held()` can date the old copy with the new number. Tiny, but it is the leak of section 1, row 1: record first, then let the number be seen | 03, 7.4 |
| voice lists: `hand_over_people`, `device_arrived` (presence.rs), `list_everyone_in_voice` (start.rs) | the rules of spec 05 **before 08:35**: `HSETNX`, `HDEL` only for people known to be in voice, no `c`, no waiting entry in memory after a start. Their author tried them against random trouble, found them wrong and rewrote 3.5, 3.6 and 3.9 | 05, 3.5 |
| `beat_for` (presence.rs) | compares with `row`, which every recompute overwrites | 04, 2.3 |
| `sweep_statuses` (presence.rs) | skips everyone with a session here | 04, 16.5 |
| `Shard::stop` (shard.rs) | writes the hand-over while sign-ins go on | 05, 11.2 |
| `keep_for_sign_ins`, `bring_up_to_date`, `resume` (signin.rs) | a `session_disconnect` ends a sign-in, with the text `account disabled` | 02, 7.5 |
| `after_ready` (signin.rs), `Gate` (common.rs) | status changes of the last 10 s are counted from READY; everybody waits in one queue | 04, 16.4 a and d |
| `identify` (signin.rs) | a `VOICE_STATE_UPDATE` that arrives while the voice states are being read is in neither the list nor the events (section 1, row 9). Node has the same gap; 03, 4.2 says how to close it | 03, 4.2 |
| `load_again` (signin.rs) | takes "is a phone" for "is an iPhone": an Android phone with a READY over 1 MB would lose its read markers, which it does use | 01, 14.1 |

The likely reason for the fourth row: the copy in `spec-read/` is from 08:08. Specs 01, 03, 04
and 05 changed after that, 05 the most (`diff spec-read spec`). **Read the specs again before going
on**, 05 sections 3 and 11 first.

---

## 7. The 73 statements

"Fixed" = the spec was wrong or misleading and has been corrected. Everything else holds.

**Who may see an event**

| | Statement | Code | |
|---|---|---|---|
| 1 | `channel` in a server: member **and** channel in the view | G/registry.ts:790, 824 | |
| 2 | `channel` without a server: connections that hold the DM | G/registry.ts:783, 818 | |
| 3 | `dmRecipient`: the person, and the DM still held | G/registry.ts:805 | |
| 4 | `multiUser`: one frame per connection | G/registry.ts:754-774 | |
| 5 | `users`: Node repeats a repeated id | G/registry.ts:743-752 | |
| 6 | `chosen_status` reaches only the person's own connections | G/registry.ts:701-716 | |
| 7 | Names with `_zk.internal.` never reach a client | G/registry.ts:588 | |
| 8 | A refresh changes the view first, then sends all DELETEs, then all CREATEs | G/dispatch.ts:1187-1188, 1263-1281 | |
| 9 | Overrides of a deleted category don't count (02) | S/permissions.ts:563-565, 658, 872 | fixed |
| 10 | The ten view rules of 03, 6.2 | S/permissions.ts:817-1009; shared permissions.ts:196-279 | |
| 11 | No member row: no entry, even for the owner | S/permissions.ts:924, 940 | |
| 12 | Whoever reads after a signal sees the change: nothing is published before the commit | 149 publishing calls, 77 transactions, none inside (script) | |
| 13 | Guild rows may be used again for 10 s (03) next to 02's numbers | model | fixed |
| 14 | READY leaves out voice states of hidden channels | S/voice.ts:1194-1228; G/server.ts:716 | |
| 15 | Signals change ghosts too | G/registry.ts:412-454 | |
| 16 | A forced close hits live sockets; the session stays resumable, and RESUME checks sign-in and ban again | G/dispatch.ts:1315-1325; G/connection.ts:578; G/server.ts:917-945 | |
| 17 | Account deletion reaches only its own process's sockets | R/admin.ts:783; R/users.ts:2955 | |
| 18 | Sign-out and token theft leave the socket open | R/auth.ts:954, 999, 1067 | |
| 19 | Someone else's session id changes nothing | G/registry.ts:245-252; G/server.ts:973-981 | |
| 20 | Phones' 30-day tokens are refused by their audience | auth/tokens.ts:68-72, 115 | |
| 21 | Of the sign-in session only existence and `revoked_at` count | G/server.ts:608-617 | |
| 22 | A timed ban that is over is no ban | S/instanceBans.ts:36-42 | |
| 23 | The first entry of X-Forwarded-For is never used | lib/request.ts:38-55 | |

**Losing messages**

| | Statement | Code | |
|---|---|---|---|
| 24 | Number, then buffer, then socket; the same for ghosts | G/connection.ts:431-446, 488-504 | |
| 25 | 1,024 frames, 3 minutes, 256 K characters, never the newest | G/resume.ts:29-41, 73-100 | |
| 26 | When a RESUME is possible | G/resume.ts:124-131 | |
| 27 | The gap is checked before a live session is taken over | G/server.ts:962-972 | |
| 28 | Replay, RESUMED, index, in this order | G/server.ts:994-999 | |
| 29 | Every app's heartbeat carries its last `s`, and its RESUME never asks for less | client gateway.ts:431-448, 492, 583; Gateway.swift:239, 262-265, 407; Gateway.kt:196, 205-208, 336, 345 | |
| 30 | READY is number 1 and first; index after it | G/server.ts:723-758 | |
| 31 | Without Redis events are dropped, not queued | G/redis-bus.ts:245-248, 330-335 | |
| 32 | Our own messages are dropped by `i` | G/redis-bus.ts:214-217 | |
| 33 | Join: signal, GUILD_CREATE, MEMBER_ADD. Leave: the signal last | G/dispatch.ts:599-613, 628-649 | |
| 34 | `dm_add` before every DM message | R/messages.ts:1435, but not S/scheduledMessages.ts:346, S/streaks.ts:256, R/voice.ts:67 | fixed |
| 35 | No signal follows a channel delete | R/channels.ts:266-321 | |
| 36 | A repeated READY makes all three apps reload | AppState.tsx:5822-5905; AppStore.swift, `case "READY"`; AppStore.kt, `onReady` | |
| 37 | The API serves before its bus is set, and closes the bus before the last requests end | index.ts:75, 96-104, 780, 798 | |

**Online status**

| | Statement | Code | |
|---|---|---|---|
| 38 | Status from pick and counts | G/presence.ts:121-126 | |
| 39 | Own tally; `g` only with a live or held device | G/presence.ts:362-374 | |
| 40 | `decide` equals the engine, branch by branch | G/presence.ts:400-550 | |
| 41 | Our entry is written before the others are read, and skipped when adding | G/presence.ts:623-651 | |
| 42 | Fresh up to and including 45,000 ms | G/presence.ts:642, 852 | |
| 43 | Beat: a created field means recompute; nothing is repaired while Redis fails | G/presence.ts:717-741 | |
| 44 | The sweep may skip people with a device here (04, 16.5) | G/presence.ts:849-862 looks at them when a field is stale | fixed |
| 45 | The beat finds a lost change by the row "as last read" (04, 2.3) | model | fixed |
| 46 | Close grace starts afresh with each close; hold settles after 5 s, ends after 45 s | G/server.ts:166-176, 208-224, 369 | |
| 47 | A takeover makes no hold | G/registry.ts:267-275 | |
| 48 | Op 3: window, latest value, repeats | G/connection.ts:330-357 | |
| 49 | `last_seen_at` is guarded in the SQL | S/presence.ts:48-53 | |
| 50 | The API's PATCH works through Redis unchanged (04, 13.1) | holds, but for the first one after a restart (section 1, row 8) | |
| 51 | The beacon closes one sign-in's sockets, else recomputes | R/auth.ts:1110-1130 | |
| 52 | Old apps by User-Agent | lib/legacyClients.ts:21-25 | |

**Refusing honest clients**

| | Statement | Code | |
|---|---|---|---|
| 53 | Heartbeats are answered before and during IDENTIFY | G/server.ts:549, 1055-1058 | |
| 54 | 15 s for IDENTIFY; restarted after a refused RESUME (03) | G/connection.ts:189-193; G/server.ts:887-896 | fixed |
| 55 | Heartbeat check every 10 s, more than 40 s | G/connection.ts:205-210 | |
| 56 | INVALID_SESSION never for a limit or an error | G/server.ts:462-468, 590-593, 913-916 | |
| 57 | An incomplete RESUME keeps the socket and costs nothing | G/server.ts:887-896 | |
| 58 | 120 per address, 60 per person, a failing Redis lets through | G/limits.ts:29-52; lib/rateLimit.ts:141-158 | |
| 59 | IPv6 per /64, wrapped IPv4 as given | lib/request.ts:90-104 | |
| 60 | 60 tokens a second, 120 at once, 1 plus 1 per whole KiB | G/frameBudget.ts:27-84 | |
| 61 | Cut above 4 MiB plus READY, tested before each write | G/connection.ts:550-573 | |
| 62 | One handshake per socket | G/connection.ts:221-231; G/server.ts:534-547 | |
| 63 | HS256, issuer, audience, no leeway | auth/tokens.ts:65-89 | |
| 64 | Messages to 65,536 bytes; pings answered by hand | G/server.ts:111-123 | |
| 65 | Wrong path: cut before the limit; 429 as quoted | G/server.ts:384-417 | |

**The rest**

| | Statement | Code | |
|---|---|---|---|
| 66 | `user` has 35 keys; `status` is the pick; `canChangeDob` is the opposite of `dob_locked` | lib/dto.ts:229-266 | |
| 67 | The four features | G/server.ts:748 | |
| 68 | "Not in the view, not the AFK channel" is enough to evict: a move needs VIEW and CONNECT of the moved person, only the AFK sweep asks nothing | S/voice.ts:1307-1319, 1443-1463 | |
| 69 | When LiveKit's answer is yes, no, unknown | S/voice.ts:589-621 | |
| 70 | Delivered is stamped even with receipts off, 500 at most | S/dms.ts:1390-1413, 1527-1580 | |
| 71 | What the admin page counts | S/metrics.ts:194-195; G/registry.ts:538-557 | |
| 72 | A permission change without sockets here: no query, signal still sent | G/dispatch.ts:1462-1484 | |
| 73 | The list of who sends which signal (02, appendix D) | fresh search | |

---

## 8. Probes

In `rust/probes/07-critic/`. The Python and `.mjs` files need nothing; the tests run from
`apps/api` with `pnpm exec vitest run --config <folder>/vitest.config.mjs <file>`.

| File | Shows |
|---|---|
| `guild_copy_model.py`, `.out` | section 1, rows 1 and 2: spec 02's model plus the shared guild copy, 100,000 runs per variant. Worth porting with the delivery loop |
| `appendix_a.py`, `.out` | row 3 |
| `sweep_skip.db.test.ts` | row 5. Uses the test database: run it under the test lock |
| `last_known_row.py`, `.out` | row 6 |
| `engine_first_use.test.ts`, `engine_first_use.db.test.ts` | row 8, with the Redis stand-in of spec 06: the count alone, and the whole status change. The second uses the test database |
| `announce_rules.db.test.ts`, `out/` | row 4 and the first line of section 6: spec 04's `fuzz.probe.ts` with the two rules its saved run left out, `relay if absent` (spec 02's old text) and `crate`. Uses the test database |
| `publish_in_tx.mjs`, `publish_in_tx_deep.mjs` | statement 12. The deep one also follows helpers by name; its five hits are `createSystemMessage` and the pets' `insertNotice`, which only insert a row |
| `coverage.py` | which names of the gateway folder the specs mention |
| `edit_*.py`, `before/` | the corrections as they were made, and the specs from before them. The numbers differ a little from run to run where the real engine is used, because it works against real time |

Spec 03 is put together by `probes/03-identify-data/build/build.py`. Running that again would undo
the corrections in it. After my edits `check-spec.py` (02) and `verify.py` (03) give the same
result as before.
