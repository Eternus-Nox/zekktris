# 05. What else happens when people come and go, and deployment

Part one (sections 2 to 7): everything the Node gateway does besides sending frames, and who does it once the
sockets live in the Rust service. Part two (8 to 13): how `/gateway` is served today, how to add the Rust service
as an option, and what 10,000 to 50,000 sockets need from Docker, Caddy and Linux.

Not here: status dots (spec 04), the bus and its signals (spec 02), the frames and RESUME (spec 01), the
IDENTIFY queries and READY (spec 03). Where I touch them I say which rule I rely on.

**Sources.** `G/` = `apps/api/src/gateway/`, `S/` = `apps/api/src/services/`, `R/` = `apps/api/src/routes/`. Other server
files (`index.ts`, `cluster.ts`, `env.ts`, `lib/…`) are relative to `apps/api/src/`. Line numbers are the working tree of
2026-12-22. `R/`, some of `S/`, `scripts/` and `ops/Caddyfile` were being edited that day: search by the quoted text if a
number is off.

**Evidence.** Rules marked **ran** were tried on the real code or the real Caddy image. Appendix C lists the probes.
Everything else was read in the code. The few things I only know from elsewhere are marked **not checked**.

**Settled here** for the other specs: how Rust asks Node for work (answers spec 02, question 1, whose 8.4 proposes an HTTP call), four
upstream ports instead of a wider port range, and closing all sockets at once at a stop. **New for spec 04:** the key `c` in the
presence entry of a hold (3.5). [critic] marks what the review of 2026-12-22 changed (`07-critic.md`).

| Word | Meaning |
|---|---|
| gateway | the new Rust service |
| API | the Node process |
| replica | any process that can hold sockets |
| hold | a person whose last socket closed but who still counts as connected (spec 04, section 6) |
| SFU | the LiveKit server that carries the voice and video |

---

## 1. The short version

1. Only two jobs need Node code: cleaning up voice and stage 45 s after a person's last socket closed, and the
   achievement check at IDENTIFY. The gateway hands both over through two small lists in Redis (section 7). No
   HTTP call, no shared secret, no queue in Rust.
2. The gateway does the rest itself: the delivery receipts at connect (one UPDATE), last seen, status.
3. The gateway never inserts rows with new ids, so it needs no worker number, and it never talks to LiveKit, so it
   doesn't get LiveKit's secret.
4. Switched on against today's API, a separate gateway would break seven things people notice. Section 2.2 lists
   them with the change that fixes each. They must be in the API first.
5. One setting switches: `COMPOSE_PROFILES=rust-gateway` in `.env`. It starts the service, points Caddy at it and turns the
   API's own gateway off. Whatever is typed there, exactly one side answers (**ran**: 16 variants through Compose, Caddy and
   the API's parser).
6. **Caddy costs more memory than the gateway will.** Each proxied WebSocket takes about 125 KiB in Caddy, about
   150 KiB with HTTPS (**ran**, Caddy 2.11.4, after a 100 KB READY). That is 1.2 to 1.5 GB for 10,000 people and
   6 to 7.5 GB for 50,000, whatever the gateway does.
7. Caddy needs one local port per socket to each upstream address and has about 28,000, and a port rests for a minute after
   the person vanished. With one upstream port, when more than about 14,000 people drop at once, some can't come back for a
   minute (**ran**, scaled down). The gateway therefore listens on four ports.
8. Docker 29 starts containers with a limit of 1,024 open files (**ran**). Node and Go raise it themselves, a Rust
   program doesn't.
9. The achievement check reads the whole `messages` table at every connect (**ran**). It needs an index before a server gets
   big, with or without Rust (section 5).

---

## 2. Every side effect and its new home

### 2.1 The list

| # | What | When | Today | With the gateway | If it runs twice |
|---|---|---|---|---|---|
| A | Leave voice, end a 1:1 call, write the call record, clear stage seats | 45 s after the person's last socket closed, if LiveKit doesn't see them | G/server.ts:208-378 | gateway times it, **API does it** (3) | harmless: `DELETE … RETURNING` gives the row to one |
| B | Go offline, stamp last seen, tell people | right after A | same | gateway (spec 04, 6) | harmless |
| C | Stamp waiting DMs as delivered, tell the authors | IDENTIFY, after READY | G/server.ts:770-813 | **gateway** (4) | harmless: `delivered_at IS NULL` |
| D | Achievement check | IDENTIFY, before READY, not at RESUME | G/connection.ts:265-267 | gateway notes the person, **API does it** (5) | harmless: the ledger's primary key |
| E | Stamp `last_seen_at` | end of IDENTIFY and RESUME | G/server.ts:854, 1017 | gateway (spec 04, 11) | harmless |
| F | Remove someone from voice when the channel gets hidden from them | permission or role change | G/dispatch.ts:1206-1259, by the replica that holds the socket | API, from the database (spec 02, 8.3 item 1) | harmless |
| G | Stamp a DM as delivered while the recipient is online | sending | R/messages.ts, `registry.hasLiveConnection(other)` | signal to the gateway (spec 02, 8.3 item 4) | harmless |
| H | Close the closing browser's sockets | `POST /auth/disconnect-beacon` | R/auth.ts:1104-1125 | signal (spec 04, 13.3) | harmless |
| I | Close a deleted account's sockets | account deletion | R/users.ts, R/admin.ts, `registry.byUserId` | signal (spec 02, 8.3 item 3) | harmless |
| J | Count sockets for the admin page | `GET /admin/metrics`, `/metrics` | S/metrics.ts:194-195 | from Redis (13) | – |
| K | Sum up and sweep status rows | timers, boot | G/presence.ts | gateway (spec 04) | harmless |

Things one might expect here and that do **not** happen at connect or disconnect: pending pokes (they come with the
DM list, S/pokes.ts:28, READY only carries the flag `poke_state`), push notifications, streaks, pets, scheduled
messages, ringing. Nothing in `S/` asks the registry whether someone is connected except S/metrics.ts.

`last_seen_at` (E) is only shown to people. The job that deletes accounts after a year without use goes by
`sessions.last_used_at`, which a token refresh over REST moves (S/inactivitySweep.ts:5-9). So nothing the gateway writes or
forgets can delete an account.

### 2.2 What breaks if the gateway is switched on with today's API

| People notice | Because | Fix |
|---|---|---|
| "Delivered" no longer appears under a sent DM | G | spec 02, 8.3 item 4 |
| A deleted account keeps receiving messages on its open socket | I. Already broken with two API replicas | spec 02, 8.3 item 3 |
| Someone who loses a voice channel keeps talking in it | F | spec 02, 8.3 item 1 |
| Ghosts in voice for ever, calls that never end in the chat | A | 3.5 |
| No achievement announcement at connect | D | 5 |
| Someone who closed their browser tab can stay online for up to 50 s more | H: the API finds no socket to close | spec 04, 13.3 |
| The admin page shows 0 connections | J | 13 |

And one that needs no change of the API's behaviour but of its mode: two replicas with sockets must not judge voice by
their own sockets only (3.3, second row).

---

## 3. Voice and stage after a disconnect

### 3.1 Today, step by step

1. **Trigger.** The number of a person's *live* sockets on this replica goes from 1 to 0 (G/registry.ts:162-209,
   312-336). A socket that never identified doesn't count. A RESUME that takes over a socket still thought alive
   doesn't count either (267-275).
2. A timer of 45,000 ms starts for the person (`VOICE_EVICT_GRACE_MS`, G/server.ts:190, 250-272). Any new
   authenticated socket of theirs on this replica cancels it (225-233), both IDENTIFY and RESUME.
3. When it fires, ask `isStillOnSfu` (S/voice.ts:589-621):

   | Situation | Answer |
   |---|---|
   | no row in `voice_states` for the person | false |
   | `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` or a URL missing | unknown |
   | LiveKit's GetParticipant answers 200, whatever state it reports | true |
   | it answers 404, or `code` is `not_found` | false |
   | anything else, or nothing within 3 s | unknown, log `livekit presence check failed` |
   | the database query fails | unknown |

4. If the person came back during the question, stop (G/server.ts:257).
5. **True, and fewer than 40 repeats so far:** wait another 45 s and ask again. The hold stays, so the person keeps
   their status dot (**ran**: still `online` after five rounds). The reason: a lost socket is a signalling problem.
   The call is a separate connection and usually goes on; evicting on the socket alone cut good calls (S/voice.ts:577-583).
6. **Otherwise clean up.** At the 41st question the clean-up runs even if LiveKit says true, and then also removes the
   person from the room (**ran**: 41 GetParticipant, one RemoveParticipant). That is 41 × 45 s = 30 min 45 s after
   the socket closed.
7. Clean-up, three parts, each with its own error handling so that one failing doesn't stop the next (274-378):
   voice, stage, then release the hold and recompute the status. Appendix A has every statement.

**Voice part** (`leaveVoice`, S/voice.ts:663-728). Delete the person's voice row. No row: nothing more. Add the seconds to
`user_voice_stats` and start an achievement check, both without waiting. For a server's voice channel that is all. For a
1:1 DM (`channels.type = 'dm'`, never a group) `endDmCallBookkeeping` (745-854) follows: if nobody is left in the call,
clear the three `dm_active_call_*` columns and insert one message of type `system_call`. If this bookkeeping fails, the
leave still stands and is broadcast.

- `missed` is true when nobody ever answered. `durationMs` runs from the answer to now, at least 0 and at most 12 hours.
- The author is whoever started the call, or the person leaving if that is unknown. `content` is empty; the apps draw
  the line from `metadata`.
- Of two people leaving at once one writes the record: the UPDATE that clears the columns compares the start time, cut
  to milliseconds because JavaScript lost the microseconds when it read it (819-839).
- The message doesn't move `channels.last_message_id` and marks nothing as unread.

**The held read marker** (S/dms.ts:1328-1371). Every app moves its own read marker to its own newest message when it sees
the message arrive. The call record is authored by the caller, so the caller's apps move their marker to it. If a
disappearing message from the other side still waits to be read below it, the app would never mark that one read and it
would never disappear. So after the record, and only if such a message exists, the server sends the stored marker back
as `CHANNEL_ACK`.

**Stage part** (G/server.ts:330-354). People on a stage have rows in `stage_participants` and **no** row in
`voice_states`. Delete all of the person's stage rows and send the remaining list of each stage they were on.

### 3.2 What people see

Recorded from the real gateway (**ran**). The caller A has already hung up, B is the last one in the call and loses the
only socket; a disappearing message from B waits for A. A receives, in this order:

```json
{"op":0,"t":"VOICE_STATE_UPDATE","d":{"userId":"<B>","channelId":null,"guildId":null,"sessionId":null,"selfMute":false,"selfDeaf":false},"s":4}
{"op":0,"t":"MESSAGE_CREATE","d":{"id":"…","channelId":"<dm>","authorId":"<A>","author":{…},"type":"system_call","content":"",…,"metadata":{"kind":"call","missed":false,"durationMs":60668,"initiatorId":"<A>"},"createdAt":"…"},"s":5}
{"op":0,"t":"CHANNEL_ACK","d":{"channelId":"<dm>","lastMessageId":"<A's stored marker>","mentionCount":0},"s":6}
{"op":0,"t":"PRESENCE_UPDATE","d":{"user_id":"<B>","status":"offline","guild_id":null},"s":7}
```

For a stage: `{"t":"STAGE_PARTICIPANTS_UPDATE","d":{"guild_id":"…","channel_id":"…","participants":[…]}}`, then the
`PRESENCE_UPDATE`. All but the last go to the people who can see the channel (audience `channel`). The complete frames are in
`probes/05-side-effects/node/disconnect-out.json`.

What the apps rely on: `channelId: null` means "left" and ends the call on the other side of a 1:1 call, so an early
one hangs up a good call. The participants list replaces the old one. Order matters only in that `CHANNEL_ACK` comes
after `MESSAGE_CREATE`.

### 3.3 Weak spots of today's code

| What | Effect | New design |
|---|---|---|
| The timers live in memory | After a restart, whoever doesn't come back stays in the voice list for ever, and their call never ends | fixed (3.5, start and stop) |
| Step 4 looks only at this replica's sockets | With two replicas holding sockets: someone whose socket moved to the other one is cut from a **healthy call** after 31 minutes, and loses their stage seat after 45 s | fixed for the list. Node's own timer needs the same check before Node and Rust hold sockets side by side (3.6, last paragraph) |
| Stage people are never looked up at LiveKit (no voice row, so "false") | A speaker with a bad connection loses the seat after 45 s though they still talk | same as today; open question 5 |
| It works per person, not per device | If the phone in the call dies but the laptop is connected, nothing is cleaned up | same as today |
| The normal hang-up also sends the "left" event straight to the other side (R/voice.ts:424-427), this path doesn't | none known | same as today |

### 3.4 Who does it: the API

Three reasons to leave the clean-up in Node:

- `leaveVoice` is shared with hang-up, decline, kick, ban and move. A second copy in Rust would drift.
- It inserts a message with a new id. Ids carry a worker number, and two processes with the same number make equal ids
  (`WORKER_ID` in `.env` would do exactly that, spec 04, 14.2).
- It needs LiveKit's secret, which lets its owner join any call as anyone (startup-checks.ts:356-371). One container less
  should know it.

What the gateway keeps is the clock, because it knows when the last socket closed, and the hold, because the status
depends on it.

**How they talk.** Spec 02 (8.4) proposes an HTTP call with retries. I recommend a list in Redis instead, and spec 04 (6.4)
already builds on it:

| | List in Redis | HTTP call |
|---|---|---|
| API down or restarting | the entry waits | Rust must keep and retry |
| Gateway restarts | the entry is still there | the queue in memory is gone |
| Person comes back | delete the entry | the call may already be running |
| Two API replicas | one works the list (leader), and the SQL lets one win anyway | any, same SQL |
| Needs | the Redis client both have | an HTTP client in Rust, a route, a secret |
| Cost | the API asks Redis every 2 s | none when idle |
| Switching back to Node | the API works off what the gateway left | lost |

A pub/sub signal is not an option: it reaches every replica or none.

### 3.5 The gateway's part

`zekktris:gateway:gone` is a hash: field = user id in decimal, value = the time their last socket closed, Unix ms in
decimal. Only people with a voice or stage row are ever in it, so it is nearly always empty.

```rust
struct Away { closed_at: i64, waiting: bool }     // Unix ms. Signed: after a start it lies in the future
// away: map user → Away. One task owns it and sends every command about the list itself, in order.
// Otherwise a late HSET can follow the HDEL of someone who has just come back.

on last_socket_gone(u):   away[u] = Away { closed_at: now, waiting: false }    // hold and 5 s close grace: spec 04, 6.2
on connected(u):          away.remove(u); HDEL gone u                          // IDENTIFY and RESUME, always (m)

every second:             judge everyone not waiting with now - closed_at >= 45_000
every 2 s:                judge everyone waiting

fn judge(people) {
    let rows = probe(people)?;                    // query failed: change nothing, the next tick tries again
    for u in people {
        if !rows.contains(u)                { if away[u].waiting { HDEL gone u }; let_go(u) }
        else if live_elsewhere(u)           { let_go(u) }                      // the other replica looks after them
        else if now - closed_at > 1_905_000 { let_go(u) }                      // the entry stays in the list
        else                                { away[u].waiting = true; HSET gone u closed_at }      // every time (m)
    }
}
fn let_go(u) { away.remove(u); drop the hold; recompute(u) }                   // spec 04: offline, last seen, frames
```

```sql
-- probe; $1 is bigint[], at most 1,000 at a time
SELECT user_id FROM voice_states       WHERE user_id = ANY($1)
UNION
SELECT user_id FROM stage_participants WHERE user_id = ANY($1);
```

- **`live_elsewhere(u)`**: in `HGETALL zekktris:presence:u:<u>` (spec 04, 2.2) another instance has an entry with
  `now - t <= 45000`, `l - h > 0`, **and `t` later than this process's start** (m). Without the last condition the entries of
  a killed predecessor count as live sockets for 45 s: the start scan below is thrown away and its ghosts stay for ever.
  Redis doesn't answer: false.
- **`HSET` every time, not once:** Redis may have restarted empty.
- After a big drop thousands are judged in the same second. Recompute 8 at a time, as the beat does (spec 04, 9).
- **One more key in a settled hold's presence entry:** `"c"`, its `closed_at` (m). Also in the entries written at a stop,
  where it is the time of the stop for devices still connected. That adds to spec 04, 2.2 and 16.4 b. It tells the API of a later closing than the one in the list:
  on a second replica, or when an `HDEL` got lost in a Redis outage. Node ignores unknown keys (G/presence.ts:202-215).
- **1,905,000 ms:** the API evicts after 1,892 s at the latest. Beyond that it is down, and a dot must not stay on for ever.
  Giving up after a few seconds would be wrong in a new way: until the API is back the person still stands in everybody's voice
  list, and would now read "in voice, but offline".
- Optional: a `VOICE_STATE_UPDATE` with `channelId: null` for someone waiting, or any `STAGE_PARTICIPANTS_UPDATE`, on the bus is
  a good moment to judge at once. Then "offline" follows within milliseconds, as today.
- **Start**, once Redis and Postgres answer (m): run the probe without its `WHERE`. For everyone it finds set
  `away[u] = Away { closed_at: now + 60_000, waiting: true }` and `HSET`. `connected` takes out whoever returns; the rest are
  ghosts and go 105 s after the start. The 60 s are for a slow return. If READYs are paced so that the last person gets theirs
  later than 100 s after the start (30,000 people at 300 per second), make it longer.
- **Stop**, before closing the sockets: the same query. `HSET gone <user> <now>` for everyone in it with a live socket here,
  `HSET gone <user> <closed_at>` for everyone in it who is in `away`. This matters when no gateway comes back, as when
  switching to Node.

### 3.6 The API's part

New file `apps/api/src/services/gatewayJobs.ts`. A finished proposal is in `probes/05-side-effects/node/` (**ran**: 6 tests in
`jobs.test.ts` against the test database; it also compiles under the API's strict settings).

1. `leaderInterval(reap, 2000)`, in **both** modes whenever `REDIS_URL` is set, so that what a stopped gateway left behind is
   still worked off after switching back. Never two passes at once, at most 4 people at a time. Use a Redis client with the
   options of cluster.ts:62-67.
2. Do nothing until this process's Redis connection has been up without a break for 20 s (m). Redis may have come back empty,
   and the gateways need one beat (15 s) to say again who is connected. Otherwise connected people are evicted.
3. `HGETALL zekktris:gateway:gone`. For each entry, in this order:

   | | If | Then |
   |---|---|---|
   | a | the field isn't an id, or the value isn't 12 to 15 digits | `HDEL` |
   | b | `now - value < 45000`, also when negative | leave it. First of all, because for 45 s a killed gateway's entries still look like live sockets |
   | c | a live socket anywhere: in the own registry, or a presence entry with `now - t <= 45000` and `l - h > 0` | `HDEL` |
   | d | a fresh hold without `c` | leave it: an API holds that person and its own timer runs |
   | e | `age` = `now - max(value, largest c of the fresh holds)` is under 45,000 | leave it |
   | f | asked less than 45,000 ms ago (kept in memory; a new leader asks once more, which does no harm) | leave it |
   | g | ask `isStillOnSfu`, which takes up to 3 s, then check c again | `HDEL` if live |
   | h | LiveKit said true and `age < 1845000` | leave it |
   | i | otherwise | the voice and stage parts of today's `runDisconnectCleanup`, with `evictFromSfu` = LiveKit said true. Then `HDEL` |

4. The status part of `runDisconnectCleanup` stays out. The gateway does it when the rows are gone.

`runDisconnectCleanup` should become this exported function, so that both paths share it.

Worth adding: the same scan at the API's own start in `node` mode, `HSET` with `now + 60000` for everyone with a voice or stage
row. It repairs today's ghosts after a restart (3.3, first row).

**If Node and Rust hold sockets at the same time** (9.8, testing with a few people), G/server.ts:257 must also apply rule c, and
then release the hold and recompute instead of evicting. Without it, see 3.3. When the switch restarts the API, as in 9.7, its
timers die with it and this can wait.

### 3.7 When something is down

| | What happens |
|---|---|
| API down | the list waits. Someone who left while in voice keeps their status dot for up to 32 minutes; everyone else goes offline as usual |
| API restarts | the list is worked off from 20 s after the start. Leadership is handed over at a clean stop, otherwise within 30 s |
| Redis down | the gateway tries again every 2 s. The API isn't leader, and waits 20 s more once Redis is back. Nobody is evicted meanwhile |
| Redis restarts empty | the gateway writes its entries again within 2 s. The API touches nobody without an entry, so an empty Redis evicts nobody |
| LiveKit down | "unknown": evicted at the first question, as today |
| Gateway stops | entries written at the stop; whoever returns in time is taken off the list |
| Gateway killed | the scan at its next start |
| Two API replicas | the leader works. Even if two do, one gets the row and only that one broadcasts (**ran**) |

### 3.8 Timing

| | Today | New |
|---|---|---|
| "Left voice" when LiveKit doesn't see them | 45 s | 45 to 48 s (**ran**) |
| Offline, not in voice or on a stage | 45 s | 45 to 46 s |
| Offline after an eviction | the same moment | within 2 s, or at once with the optional step |
| Forced out though LiveKit sees them | 30 min 45 s | about 31 and a half minutes (**ran**) |

### 3.9 How far this can be trusted

3.5 and 3.6 are a new design, not a port, so I tried to break them. `node/model.test.ts` runs the gateway's part as written above
against the real code of `gatewayJobs.ts` on a virtual clock, with 20 minutes of random trouble per run: people leave and return at
any moment, also while LiveKit is being asked; gateways are killed or stopped; the API restarts or is away; Redis is away or comes
back empty.

- **One gateway**, the plan: 3,000 runs, 50,225 evictions. Nobody evicted while connected or within 45 s, no healthy call cut
  before the cap, no ghost and no entry left, every dot off in the end.
- **Two gateways**: 12 of 50,391 evictions came too early; I traced all of them. In 9 the person had just moved to the other gateway, which
  was then killed or stopped while Redis was away or restarted empty, all within about a minute. In 3 only the half-hour cap was
  counted from up to 26 s too early.
- Each rule marked (m) was taken out once, and the runs then failed.

The first version of this design failed that test in two ways: people were judged by an old closing time, and connected people were
evicted right after a Redis outage. So port the model together with the code. The same random events sent through the Rust state machine make
its best test.

## 4. Delivery receipts at connect: the gateway does it

(G/server.ts:760-813, S/dms.ts:1509-1580.) After READY is sent and the connection is indexed, in the background. Not at RESUME.

```sql
WITH pending AS (
  SELECT m.id
    FROM messages m
    JOIN dm_recipients dr ON dr.channel_id = m.channel_id AND dr.user_id = $1
    JOIN channels c       ON c.id = m.channel_id AND c.type = 'dm'
    JOIN users me         ON me.id = $1 AND me.chosen_status <> 'invisible'
   WHERE m.delivered_at IS NULL AND m.deleted_at IS NULL
     AND (m.author_id IS NULL OR m.author_id <> $1)
   ORDER BY m.id DESC LIMIT 500)
UPDATE messages SET delivered_at = now() WHERE id IN (SELECT id FROM pending)
RETURNING id, channel_id, author_id;
```

1. Rows are stamped even if the person has read receipts off. Then stop: nothing is announced. The setting is
   `users.dm_read_receipts_enabled`; the row READY was built from has it, so Node's extra SELECT isn't needed.
   Nothing is stamped, here or when a DM arrives, while the person is Invisible: "Delivered" would tell the author that they are there.
2. Drop rows without an author. Group by author and channel, groups and ids in the order the rows came back. Postgres
   promises no order here and no app needs one.
3. One event per group to the author's connections, on every replica (audience `user`):

   ```json
   {"op":0,"t":"MESSAGE_DELIVERED","d":{"channel_id":"<dm>","message_ids":["…","…"],"delivered_at":"2026-12-22T12:37:35.873Z"},"s":3}
   ```

   All groups share one `delivered_at`: the gateway's clock after the UPDATE, `toISOString` format, milliseconds. It isn't the
   value in the row (**ran**: 19 ms apart). The apps show "Delivered", not the time.
4. Errors are ignored. The next IDENTIFY tries again, and reading the DM marks the message read, which the apps show instead.

The author may get this before or after the `PRESENCE_UPDATE` that says the person is online; Node starts the two
independently.

The query uses the partial index `messages_pending_delivery_idx` (`channel_id, id` where `delivered_at IS NULL`, migration
0028). Run at most 8 of these at once and put them behind the handshakes: after a restart everybody needs one and nobody
waits for it.

**Don't copy:** nothing is stamped after a RESUME. A message sent while the phone was away for 20 s reaches it in the
replay, but its author reads "Sent" until it is opened or the phone connects anew. Run the same step after a RESUME that replayed at least one frame.

---

## 5. The achievement check

**Today** (G/connection.ts:260-267, S/achievements.ts:1273-1398). At every IDENTIFY, not at RESUME: compute all achievements of the
person, record new ones, announce them with `ACHIEVEMENT_UNLOCK` to their own devices and one push. It is the catch-all for
badges no other place checks at the right moment, such as the yearly ones. At most once a minute per person and process.

It is 10 of the 23 SQL statements of an IDENTIFY (**ran**, for an account without servers; 11 when a badge is new). Two of them read
every message the person ever wrote. One looks at every "X joined" message on the server, and **no index serves it, so Postgres reads
the whole `messages` table** (**ran**). With 200,000 messages that took 61 ms, with the index below 4 ms, and it grows with the table. The
same check runs after sending a message, at most once a minute per person. So Node needs this in any case:

```sql
CREATE INDEX IF NOT EXISTS messages_system_join_idx ON messages (channel_id, id)
 WHERE type = 'system_join' AND deleted_at IS NULL;
```

Without it, 10,000 people coming back after a restart mean 10,000 reads of the whole table.

**Decision: stays in Node.** 1,400 lines of rules that change with every new badge, and pushes. The gateway notes who came:

```
SADD    zekktris:gateway:achievements <user id>
PEXPIRE zekktris:gateway:achievements 3600000
```

at every successful IDENTIFY, sent with the other Redis commands of the handshake, result ignored.

The API (same file as 3.6, **ran**), in both modes: every second `SPOP zekktris:gateway:achievements 25`, check them 4 at a time, and
go on at once while 25 came back. Four leaves six of the API's ten database connections to everyone else. Keep the one-minute limit per person;
the proposal leaves it out, because `syncAndNotifyAchievementsThrottled` returns nothing to wait for and needs a variant that does.

| | |
|---|---|
| Two API replicas | `SPOP` gives each id to one of them |
| API down | the set waits, at most one entry per person, for an hour. Lost after that, like any connect-time check |
| Someone connects five times | one entry |
| After a mass reconnect | worked off at the API's pace instead of all at once: with the index, 10,000 people in a few minutes |
| What changes for people | after a restart a badge may be announced some minutes later. Otherwise at most a second |

---

## 6. Order at connect, with everything in place

1. checks and snapshot (specs 01, 03); 2. presence entry to Redis **before** READY (spec 02, section 10); 3. READY; 4. index the
connection, which cancels the hold and the `gone` entry; 5. status recompute (spec 04); 6. in the background and in any order:
delivery receipts, last seen, `SADD`.

---

## 7. All keys and signals between the two

Pub/sub channel `zekktris:gateway`: spec 02 describes it and its signals, including the new ones the API sends
(`session_disconnect`, `dm_delivery`, `tick`). A signal there reaches whoever listens at that moment; spec 02, 12.3 says how
losses are noticed and repaired.

From the gateway to the API, new here:

| Key | Type | Written by | Read by | Guarantee |
|---|---|---|---|---|
| `zekktris:gateway:gone` | hash, user id → ms | gateway: `HSET`, `HDEL` | API leader every 2 s: `HGETALL`, `HDEL` | done at least once: the gateway writes the entry again until the rows are gone. Running twice does no harm |
| `zekktris:gateway:achievements` | set of user ids, expires after 1 h | gateway: `SADD`, `PEXPIRE` | any API replica every second: `SPOP … 25` | at most once, best effort, as today |
| `zekktris:gateway:stats` | hash, instance id → JSON, expires after 90 s | gateway every 15 s | API on demand | spec 02, 8.3 item 6, and section 13 |

A key and a channel may share a name in Redis, so `zekktris:gateway` and `zekktris:gateway:…` don't collide.

The gateway must **never** touch `zekktris:cluster:leader`. The API's 17 background jobs, among them scheduled messages, disappearing
messages and retention, run only on whoever holds it (index.ts:149-704, lib/leaderTimers.ts), and all would stop without an error. It has
no use for `zekktris:cluster:worker:<n>` either.

---

## 8. How `/gateway` is served today

| | |
|---|---|
| Route | ops/Caddyfile, `handle @gateway`: `reverse_proxy api:3000`, path exactly `/gateway`, sets `X-Real-IP` from Caddy's `{client_ip}`. Everything Caddy doesn't know goes to the web app, so other paths of the API are not public |
| Where the file is | copied into the proxy image (ops/Dockerfile.web:61-62). Changing it means building `proxy` again |
| Caddy | 2.11.4, pinned (ops/Dockerfile.web:45). Speaks HTTP/1.1 to the upstream. Does not offer WebSockets over HTTP/2 (**ran**), so every socket is its own TCP connection |
| What the upstream gets | the usual upgrade request plus `X-Real-IP`, `X-Forwarded-For`, `-Host`, `-Proto`, `Via`; also `Sec-WebSocket-Extensions: permessage-deflate…` from browsers, which Node doesn't accept (**ran**) |
| Upstream gone | 502 at once (**ran**); apps retry after 1 s, doubling to 30 s |
| Caddy reloads a changed config, or stops | every WebSocket is closed at once with 1001 and no reason, on both sides (**ran**) |
| Service | docker-compose.yml `api`, container `zekktris-api`, port 3000 on the network `zekktris`, not published |
| Start order | `db`, `cache` healthy, then `api`; `proxy` waits for `api` healthy |
| Health | `GET /health` = alive, `GET /health/ready` = Postgres answers (R/health.ts). Docker asks the second every 30 s (ops/Dockerfile.api). Docker never restarts an unhealthy container; only `depends_on` and the scripts look |
| Logs | json-file, 5 files of 10 MB per container (`x-logging`) |
| Limits | none set, neither memory nor open files |
| scripts/update.sh | backup, `git merge`, `$COMPOSE build api proxy`, `up -d api`, wait for healthy, `up -d`; on failure the previous code is built and started. **Names the two services** in three places |
| scripts/agent.sh `restart_stack`, install.sh | `$COMPOSE build` without names: everything that is enabled |
| scripts/restore.sh | `$COMPOSE stop api` before `pg_restore --clean`, because open connections hold locks |
| scripts/doctor.sh | checks `api db cache proxy livekit` by name, then `/health` |
| Environment | the `api` block lists every variable; there is no `env_file`. apps/api/test/compose-env.test.ts fails when env.ts and that block disagree |

Today a restart of the API, so every update, drops every socket and forgets every session: everyone has to IDENTIFY.

---

## 9. The Rust service as an option

### 9.1 One setting

`.env`: `COMPOSE_PROFILES=rust-gateway`. Without it, or with a typo in it, everything is as today.

It is Compose's own variable for optional services, and that is why it is a good single switch: the same value starts the
container, tells Caddy where to send `/gateway`, and tells the API not to hold sockets. Three settings that could disagree
would be three ways to lose all live connections.

### 9.2 docker-compose.yml

Checked with `docker-compose config` against a copy of the real file, and the parts that matter for starting, switching and
limits run with small containers (**ran**, Compose 5.1.4, Docker 29.5.2).

New service, between `api` and `db`:

```yaml
  gateway:
    profiles: ["rust-gateway", "rust-canary"]
    build:
      context: .
      dockerfile: ops/Dockerfile.gateway
    image: zekktris-gateway:latest
    logging: *default-logging
    container_name: zekktris-gateway
    restart: unless-stopped
    stop_grace_period: 30s
    read_only: true
    cap_drop: ["ALL"]
    security_opt: ["no-new-privileges:true"]
    ulimits:
      nofile:
        soft: ${GATEWAY_NOFILE:-262144}
        hard: ${GATEWAY_NOFILE:-262144}
    mem_limit: ${GATEWAY_MEM_LIMIT:-0}          # 0 = none
    environment:
      DATABASE_URL: ${DATABASE_URL:-postgres://commune:${DB_PASSWORD:?DB_PASSWORD must be set in .env}@db:5432/commune}
      DB_PREPARED: ${DB_PREPARED:-false}
      GATEWAY_DB_POOL_MAX: ${GATEWAY_DB_POOL_MAX:-10}
      REDIS_URL: redis://cache:6379
      JWT_SECRET: ${JWT_SECRET:?JWT_SECRET must be set in .env (>=32 chars)}
      LOG_LEVEL: ${LOG_LEVEL:-info}
      TRUST_PROXY: "true"
      GATEWAY_CONNECTS_PER_MINUTE_PER_IP: ${GATEWAY_CONNECTS_PER_MINUTE_PER_IP:-120}
      GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER: ${GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER:-60}
      GATEWAY_MAX_CONNECTIONS: ${GATEWAY_MAX_CONNECTIONS:-0}
      METRICS_TOKEN: ${METRICS_TOKEN:-}
    depends_on:
      api: { condition: service_healthy }       # the API applies the migrations
      db: { condition: service_healthy }
      cache: { condition: service_healthy }
    networks:
      - zekktris
```

In `api.environment`: `GATEWAY: ${COMPOSE_PROFILES:-}`. In `proxy.environment`: `GATEWAY_PROFILE: ${COMPOSE_PROFILES:-}` and
`GATEWAY_CANARY_IPS: ${GATEWAY_CANARY_IPS:-}`.

Don't:

- **give `proxy` a `depends_on: gateway`.** With the profile off, that is an invalid project (**ran**); the form that allows it
  (`required: false`) breaks Compose before 2.20 and the old `docker-compose`, which the scripts still accept. Caddy
  answers 502 until the gateway is up and the apps retry.
- **use `include:` with the setting in its path**, or `deploy.replicas`. The first needs Compose 2.20, the second makes every
  `docker compose build` compile Rust for people who don't use it (**ran**).
- **ask people to set `COMPOSE_FILE`.** It switches off `docker-compose.override.yml`, which some servers need to be
  reachable at all (docs/server-upgrade-guide.md, item 9).
- **publish the gateway's ports.** Whoever reaches them directly writes their own `X-Real-IP` and is past the per-address limit.
- **set `net.core.somaxconn`** as a sysctl: rootless Docker refuses to start the container (**not checked**), and 4096 is the
  default since Linux 5.4.

### 9.3 Caddy

Replaces the present `handle @gateway` block. **Ran** inside the real Caddyfile on Caddy 2.11.4, with stand-ins for both upstreams, for 12
combinations of the two variables, broken values among them (`verify-spec.py`).

```caddyfile
	@gateway path /gateway
	handle @gateway {
		@rust expression `("," + {env.GATEWAY_PROFILE} + ",").contains(",rust-gateway,")`
		@canary expression `("," + {env.GATEWAY_PROFILE} + ",").contains(",rust-canary,") && (" " + {env.GATEWAY_CANARY_IPS} + " ").contains(" " + {client_ip} + " ")`
		reverse_proxy @rust gateway:4000 gateway:4001 gateway:4002 gateway:4003 {
			lb_policy round_robin
			header_up X-Real-IP {client_ip}
		}
		reverse_proxy @canary gateway:4000 gateway:4001 gateway:4002 gateway:4003 {
			lb_policy round_robin
			header_up X-Real-IP {client_ip}
		}
		reverse_proxy api:3000 {
			transport http {
				keepalive 5m
				keepalive_idle_conns 100
			}
			header_up X-Real-IP {client_ip}
		}
	}
```

- **Use `{env.NAME}`, not the `{$NAME}` of the rest of the file.** `{$NAME}` is pasted into the file when Caddy starts. A stray quote in the
  value then stops Caddy, and so does a misspelt address in a `client_ip` rule, **even while the option is switched off**: the whole site is
  down (**ran**). The file's `import …{$X}…` trick fails the same way for an unknown value. `{env.NAME}` is looked up for each
  request and compared as text, so a bad value simply doesn't match.
- Caddy's environment is fixed when its container is made. A changed value needs `up -d proxy`; `caddy reload` doesn't see it.
- The part for `api:3000` is today's, unchanged.
- No automatic fallback from `gateway` to `api` in Caddy. After every restart of the gateway half the people would land in
  Node and stay there, and with 10,000 people Node, which also serves REST, would get them all at once.

### 9.4 The API's mode

In env.ts:

```ts
GATEWAY: z.string().default('').transform((v) => (v.split(',').includes('rust-gateway') ? 'external' : 'node')),
```

**Don't trim, don't be lenient.** Caddy compares exactly. With a forgiving parser here, `COMPOSE_PROFILES="a, rust-gateway"` switched the API's
gateway off while Caddy went on sending everyone to the API, and nobody had a connection (**ran**). Compose ignores the space and starts the
container; that alone does no harm.

compose-env.test.ts expects each variable to come from `.env` under its own name: add `GATEWAY` to its `FIXED` set (**ran** with that change).
Outside compose, set `GATEWAY=rust-gateway`.

What `external` changes in the API is spec 02, section 11 (needs `REDIS_URL`, no `attachGateway`, no subscriber, bus ready before the HTTP
server, bus closed after it) and spec 04, 13.3. Whatever the mode, start the two jobs of 3.6 and 5 when `REDIS_URL` is set.

An upgrade that still reaches the API in `external` mode is answered 404 like any unknown path (**ran**); the apps retry.

### 9.5 The image

`ops/Dockerfile.gateway`, two stages: build with a pinned `rust:<version>-alpine`, run from `alpine` with only the binary and an
unprivileged user. Not built here, so treat this as a description.

- **Don't bake in a commit id.** The image must stay byte-identical when the gateway's sources didn't change. Then an update
  doesn't replace the container and nobody loses their socket. `/health` reports the crate version instead.
- `cargo build --locked`, dependencies in their own layer.
- musl's memory allocator is slow and wasteful with tens of thousands of small tasks. Link mimalloc or jemalloc, and measure memory
  again after everybody left.
- alpine rather than `scratch`: `sh`, `wget` and `ulimit` are what doctor.sh needs inside.
- `ENV NODE_ENV=production HOST=0.0.0.0 PORT=4000 GATEWAY_EXTRA_PORTS=4001,4002,4003`. The first is what makes the binary refuse the test settings of
  spec 06, 2.4.
- `HEALTHCHECK --interval=10s --timeout=3s --start-period=60s --retries=3 CMD ["zekktris-gateway","healthcheck"]`: the binary asks its own
  `/health/ready` on 127.0.0.1.
- Add `**/target` to .dockerignore and .gitignore. Note that .gitignore ignores `/src/` at the top of the repository, and .dockerignore
  every folder called `build` or `dist`.
- PID 1 gets no default signal handling: the program must handle SIGTERM itself. It starts no children, so it needs no tini.

Compiling needs roughly 2 GB of memory and some minutes (**not checked**). Only people who switch pay that.

### 9.6 Environment

An empty string counts as not set, everywhere (compose passes `''` for what `.env` doesn't have; env.ts:24-36). A bad value stops the
start with one line per problem on stderr, in Node's words: `✗ Invalid environment configuration:` and `  - NAME: reason`, exit 1.

| Variable | From | Rule |
|---|---|---|
| `DATABASE_URL` | compose, from `DB_PASSWORD` | required |
| `REDIS_URL` | compose, fixed | required, unlike in the API |
| `JWT_SECRET` | `.env` | required, 32 characters or more. Checks tokens. Must be the API's |
| `DB_PREPARED` | `.env`, default false | `true` or `1`: named prepared statements. Otherwise unnamed ones, because of pgBouncer |
| `GATEWAY_DB_POOL_MAX` | `.env`, default 10 | Postgres allows 100 connections by default; the API takes 10 |
| `LOG_LEVEL` | `.env`, default info | trace, debug, info, warn, error |
| `TRUST_PROXY` | compose, `"true"` | `true` or `1`. Caddy is always in front |
| `GATEWAY_CONNECTS_PER_MINUTE_PER_IP`, `GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER` | `.env`, 120 and 60 | whole numbers from 0, 0 = off (G/limits.ts) |
| `GATEWAY_MAX_CONNECTIONS` | `.env`, default 0 | 0 = as many as the open-files limit minus 512 |
| `METRICS_TOKEN` | `.env` | unset: `/metrics` answers 404. Otherwise 16 characters or more |
| `HOST`, `PORT`, `GATEWAY_EXTRA_PORTS` | the image | not for operators |
| `GATEWAY_NOFILE`, `GATEWAY_MEM_LIMIT`, `GATEWAY_CANARY_IPS` | `.env` | read by compose only |

**Nothing new has to be generated**: every secret is one the API already has. Not given to the gateway, because it doesn't need them:
`LIVEKIT_*`, `JWT_REFRESH_SECRET`, `FIELD_ENCRYPTION_KEY`, `WORKER_ID`, `PUBLIC_URL`, SMTP and push keys.

**What the gateway's secrets can do.** Tokens are HS256, so the key that checks them also signs them: whoever takes over the gateway can sign in as anyone. The
database login owns every table. Both are true of the API today, but now a second process that faces the internet has them. Hence the read-only container
without capabilities or published ports, and no secret it doesn't need. A next step would be a Postgres role of its own, with SELECT on the tables it reads
and UPDATE only on `users (status, chosen_status, chosen_status_auto, last_seen_at)` and `messages (delivered_at)`. I left it out because every
existing `.env` would need another password.

Redis has no password and trusts whoever reaches it: an entry in the two lists can take someone out of voice, and a message on the channel can reach or
disconnect anyone (spec 02, 2.1). It must stay on the internal network, as it is now.

HTTP on every port:

| Request | Answer |
|---|---|
| `/gateway` with an upgrade | spec 01 |
| `/gateway` without one | 426, `Upgrade: websocket`, empty. Node says 404. That tells doctor.sh who is answering |
| `GET /health` | 200 `{"status":"ok","uptimeSeconds":12,"version":"1.0.0"}` |
| `GET /health/ready` | 200 `{"status":"ready"}`, or 503 `{"status":"not-ready","reason":"…"}` with `database-unreachable`, `redis-unreachable`, `schema`, `starting` or `draining`. Ready needs a live `SUBSCRIBE`: without it the sockets are deaf |
| `GET /metrics` | 13 |
| anything else | 404 |

### 9.7 Switching

New script `scripts/gateway.sh rust|node|status`. The order below was run with stand-in containers: each step replaces only what it
names, and a final `up -d` changes nothing more.

**To Rust**

1. `docker compose exec -T proxy grep -q GATEWAY_PROFILE /etc/caddy/Caddyfile`. Failed: this proxy was built before the option existed and would go on
   sending everyone to the API. Run update.sh first. Then `COMPOSE_PROFILES=rust-gateway docker compose build gateway`. Failed: nothing has
   changed, stop.
2. Write `rust-gateway` into `COMPOSE_PROFILES` in `.env`, no spaces, keeping other profiles.
3. `docker compose up -d --no-deps gateway`; wait up to 90 s until `docker inspect -f '{{.State.Health.Status}}' zekktris-gateway` says
   `healthy`. Failed: undo step 2, remove the container.
4. `docker compose up -d --no-deps proxy`. Everyone's socket closes and comes back on the gateway, 2 to 4 s.
5. `docker compose up -d api`. The API restarts without a gateway of its own. **Do it right away**, within 45 s of step 4: until
   then Node believes that everyone has gone (3.3).
6. Check from inside the proxy container, which works whatever the site's address and certificate are: `printenv GATEWAY_PROFILE`, and
   `wget -qO- http://gateway:4000/health/ready`. Otherwise go back.

**Back to Node**

1. Take `rust-gateway` and `rust-canary` out of `COMPOSE_PROFILES`.
2. `docker compose up -d --no-deps api`, wait for healthy. Sockets stay on the gateway meanwhile.
3. `docker compose up -d --no-deps proxy`.
4. `docker compose rm -sf gateway`. **`up -d` does not stop it**, not even with `--remove-orphans`, and `docker compose down` then fails to
   remove the network because the container still runs (**ran**). Left running it does no harm but holds memory.

Editing `.env` and running `docker compose up -d` works too. The gap in live updates is then as long as the API's restart, because Compose
replaces the proxy only after the API is healthy.

**What is lost: nothing that is stored.** Messages, read markers, calls and accounts are in Postgres, and calls themselves run over
LiveKit. The replay buffers go, so every app does one full reload. Typing indicators and toasts of those seconds are gone.

**After an update** (update.sh) the gateway may be new too. If it isn't healthy within 90 s after the final `up -d`, the script should
switch back to Node by itself and say so. An update must not end with a site that looks fine and is silent.

If update.sh goes back to a version from before the gateway, the old compose file and Caddyfile come back with it and everyone is on Node.
Only the container is left over: `docker rm -f zekktris-gateway`.

| What restarts | Sockets on Node | Sockets on Rust |
|---|---|---|
| API (every update) | all lost, everyone IDENTIFYs | **nobody notices**, REST pauses |
| Proxy (every update that changes the web app) | all lost | dropped, back with a RESUME, which costs a fraction of an IDENTIFY |
| Gateway (only when its own code changed) | – | dropped, everyone IDENTIFYs |

For the second row to hold, the gateway must keep a dropped session for everyone. Node keeps 20,000 at most (G/resume.ts:51). Make the limit
follow `GATEWAY_MAX_CONNECTIONS` and cap the bytes instead.

### 9.8 Trying it with a few people first

`COMPOSE_PROFILES=rust-canary` and `GATEWAY_CANARY_IPS="203.0.113.5 2001:db8::7"`: the container runs, only those addresses use it, everyone
else stays on Node, and the API keeps its own gateway. Single addresses with one space between them, no ranges, written as Caddy's log shows
them in `client_ip`. An address that is misspelt matches nobody.

Caddy can't pick by account, because the token comes in the first frame and not in the request. Both sides hold sockets then, so the
rules of spec 04, 13.4 apply and the last paragraph of 3.6 must be in the API.

### 9.9 Scripts and texts to change

| File | Change |
|---|---|
| scripts/update.sh | in the three `build api proxy`: add `gateway` when `$COMPOSE config --services` lists it (it does only with the profile on, **ran**). After the last `up -d`: wait for the gateway, fall back as in 9.7 |
| scripts/restore.sh | next to `stop api`: `$COMPOSE stop gateway`, output ignored. It writes to `users` and `messages` and holds connections that block `pg_restore --clean`. The command succeeds when there is no such container (**ran**) |
| scripts/doctor.sh | service list: add `gateway` when enabled. Then: does the gateway's `/health/ready` answer; do Caddy (`printenv GATEWAY_PROFILE`), the API (`printenv GATEWAY`) and the containers that run fit together, because `.env` may have changed with only one of them restarted; its open-files limit; `net.netfilter.nf_conntrack_max` against 10.4 when more than 10,000 are online |
| scripts/agent.sh | optional: two more fixed words, `gateway-rust` and `gateway-node`, so the admin page can switch. Fixed words only, never anything from the request (agent.sh:29-32) |
| .env.example | `COMPOSE_PROFILES`, `GATEWAY_MAX_CONNECTIONS`, `GATEWAY_MEM_LIMIT`, each commented out with one sentence |
| docs/SHARDING.md, docs/SELF-HOSTING.md, README.md (service table), ARCHITECTURE.md section 6 | describe the option |
| apps/api/test/compose-env.test.ts | 9.4 |
| apps/web/vite.config.ts | `/gateway` target from a variable, for local work |

backup.sh needs nothing: the gateway stores nothing.

---

## 10. Limits for 10,000 people and more

### 10.1 Memory in Caddy

Measured on Caddy 2.11.4 with 1,000 sockets (**ran**; the Caddyfile's other directives make no difference):

| Per proxied WebSocket | http | https |
|---|---|---|
| quiet, small frames only | 103 KiB | 126 KiB |
| after one 100 KB message, like a READY | 122 KiB | 147 KiB |
| kernel, on top | 6 KiB | 6 KiB |
| goroutines, open files | 4, 2 | 4, 2 |

| Online | Caddy, https | Gateway (goal of spec 06, 9.5, after traffic) |
|---|---|---|
| 1,000 | 150 MB | 100 MB |
| 10,000 | 1.5 GB | 600 MB |
| 25,000 | 3.8 GB | 1.3 GB |
| 50,000 | 7.5 GB | 2.5 GB (extrapolated) |

No option of `reverse_proxy` I tried changes it. Ways out, none needed for 10,000:

- **Cloudflare Tunnel** (zekktris.com): the tunnel can send the path `/gateway` straight to a port of the gateway published on 127.0.0.1, past
  Caddy. Then nobody overwrites `X-Real-IP`, which the code trusts first (lib/request.ts:38-45), so visitors could choose their address.
  The gateway would need a setting for which header to believe.
- A leaner proxy in front of Caddy for this one path, or TLS in the gateway itself. Both are projects of their own.

For comparison, today's Node gateway: 22 to 39 KiB of heap per quiet identified socket with 5 servers of 20 channels each (**ran**), plus
up to 256 K characters of replay.

### 10.2 Open files

One per socket in the gateway, two per socket in Caddy. Docker 29.5.2 gives a container 1,024 soft and 524,288 hard (**ran**).

- Go raises its own limit at start: Caddy reported 524,287 (**ran**). So does Node (**ran**). **The gateway must do it too**: set soft to hard
  with `setrlimit(RLIMIT_NOFILE)` before listening, and log both numbers.
- Compose sets 262,144 for the gateway. If a container won't start because of that (rootless Docker with a lower hard limit),
  `GATEWAY_NOFILE` lowers it.
- At `GATEWAY_MAX_CONNECTIONS`: accept, answer `503` with `Retry-After` between 5 and 30 at random, close. Count sockets that haven't
  identified. If `accept` itself fails for lack of files, wait 100 ms; don't spin.
- Nothing to set for Caddy up to 260,000 sockets.

### 10.3 Ports between Caddy and the gateway

Each socket takes a local port of the proxy container, one per upstream address and port. Linux hands out 32768 to 60999: 28,232. A port rests for
60 s after Caddy closed its side, which happens when *people* disappear, not when the gateway restarts.

Run with a range of 200 ports: the 201st socket gets 502 (`cannot assign requested address`). After all 200 dropped at once, **none** of 150 could come
back. With four upstream ports, 600 sockets fit into the same 200.

So the gateway listens on 4000 to 4003 and Caddy lists all four: 112,928 sockets, or 56,000 who can all drop and return within a minute. No kernel
setting needed, which is why I prefer this to a wider port range. (`net.ipv4.tcp_tw_reuse=1` on the proxy container also cured the second case, **ran**, but older kernels, as on some NAS
boxes, may refuse it and then the site doesn't start.)

### 10.4 The rest

| | Need | Default |
|---|---|---|
| Connection tracking on the host (`net.netfilter.nf_conntrack_max`) | about 2 entries per person (**not checked**), double after a mass return | 65,536 on the 2 GB test machine. Enough for 10,000; set 262,144 or more for 50,000. When full, Linux drops packets at random |
| Postgres connections | 10 for the gateway | 100 allowed |
| Redis output buffer for subscribers | the gateway must read faster than events come | 32 MB, or 8 MB for 60 s, then Redis hangs up (spec 02, 2.1) |
| Requests to the API after a mass return | 8 to 15 per person | pace the READYs, spec 04, 16.4 d |
| `GATEWAY_MEM_LIMIT` | if set: 1 GB for 10,000, 3 GB for 50,000 | none. Reaching it kills the process and with it every socket; `GATEWAY_MAX_CONNECTIONS` is the kinder limit |

WebSocket libraries for Rust may reserve large buffers per socket (128 KiB for reading in recent `tungstenite`, **not checked**). Set read
and write buffer sizes by hand, 4 KiB, and measure.

---

## 11. Start and stop

### 11.1 Start

1. Read the environment, raise the open-files limit, start the log.
2. Listen. `/health/ready` says `starting`, and `/gateway` answers 503 until step 7.
3. Postgres: try every second for 60 s, then exit 1 and let Docker start it again. After a reboot Docker starts containers in any order.
4. **Check the schema**: prepare every statement the gateway uses once. If one fails because a table or column is missing, the API hasn't
   migrated yet: wait and try every 2 s for 5 minutes, then exit 1.
5. Redis: connect and `SUBSCRIBE`; try for ever, never exit.
6. The `gone` scan (3.5). Presence start as in spec 04, 10.2 and 16.4 (no sweep in the first 60 s).
7. Only now accept `/gateway` and say `ready`.

A rule for the future: the gateway may be older than the database for some minutes during every update, because the API migrates first and
the old container goes on. So name every column (never `SELECT *`), and a migration may not drop, rename or change the type of a column
the gateway reads in the same release that stops reading it.

### 11.2 Stop

Today (index.ts:727-813): stop the timers, close all sockets with 1001 `server shutting down`, take back the presence entries, close the bus,
release the leases, finish running requests, close Postgres, exit 0. After 10 s at the latest exit 1.

The gateway, on SIGTERM or SIGINT:

1. `/health/ready` says `draining`; stop accepting. Caddy answers 502, the apps retry.
2. [critic] First end what would overwrite the hand-over: stop the beat, the grace timers and all recomputes, and close the sockets that are still in a handshake (1001,
   without READY). A sign-in that finished after this step would delete its person from `gone` and put a live entry in the place of the hand-over, and the API would then
   leave that person in voice as a ghost (3.6, rule c). Closing the sockets in step 3 must not start holds or recomputes either.
   Then write the `gone` entries (3.5) and the presence hand-over (spec 04, 16.4 b, plus `c` from 3.5), in blocks of 1,000. At most 5 s; if Redis doesn't answer, go on.
3. Close every socket with 1001 `server shutting down`, all at once. Spreading the closes over some seconds helps only when another gateway
   takes over. With one, the first people sent away come straight back to a service that is leaving, get a 502 and wait longer for the next
   try. What a restart costs is the handshakes, and those are paced after it.
4. Wait up to 5 s for the closing handshakes, then drop the rest.
5. Remove its field from `zekktris:gateway:stats`. Close Redis and Postgres. Log `shutdown complete`, exit 0.

A hard limit of 25 s from step 1, then log `shutdown drain deadline exceeded — forcing exit` and exit 1. Compose waits 30 s. With a handful of
sockets the whole stop takes well under a second (spec 06 expects under 10 s).

**What follows.** All three apps come back 1.0 to 1.5 s after the close, then 2, 4, 8 up to 30 s, each plus up to 0.5 s
(packages/client/src/gateway.ts `scheduleReconnect`, Gateway.swift `scheduleReconnect`, Gateway.kt `runLoop`). Everyone arrives within half a second.
The gateway must take the sockets, send HELLO and answer heartbeats at once, and let IDENTIFYs wait their turn. The 15 s limit for IDENTIFY must
stop when the frame **arrives**. In Node it runs until the handshake is done (G/connection.ts:189-193), so a queue longer than 15 s would throw
people out again and again.

---

## 12. Logs

Same shape as the API's (log.ts:48-66), so one tool reads both. One JSON object per line, `debug`, `info` and `trace` to stdout, `warn` and
`error` to stderr:

```json
{"ts":"2026-12-22T12:36:45.782Z","level":"info","msg":"gateway: identified","sessionId":"1lCVYF_A8B0LNCiQzwkAl","userId":"393743667224907776"}
```

`ts`, `level`, `msg` first, then the fields. `ts` is UTC with milliseconds. Ids are strings. A missing value is left out, not `null`. Below
`LOG_LEVEL` nothing is written. No colours, no other format.

**Keep these texts**, people search for them:

| Level | Text | Fields |
|---|---|---|
| info | `gateway: identified` | sessionId, userId |
| info | `gateway: resumed` | sessionId, userId, replayed |
| warn | `gateway: closing a socket over its frame budget` | sessionId, userId |
| warn | `gateway: dropping a socket that stopped reading` | sessionId, userId, buffered |
| warn | `gateway: client frame handling failed`, `gateway: ws error`, `gateway: upgrade failed` | sessionId, err |
| warn | `presence: recompute failed`, `presence: recompute did not settle`, `presence: redis unavailable, using this replica only` | userId, err |
| info | `gateway: reset stale presence on boot` | count, mode |
| debug | `gateway: new connection`, `gateway: connection closed` | sessionId, userId |

**New**: `gateway build` (version) and `server listening` (ports, openFiles, maxConnections) at start; `gateway: subscribed`; `gateway: redis lost` and
`gateway: redis back` (seconds, gap yes or no); `gateway: at capacity` (once a minute); `gateway: gone list written` (count) at start and stop;
`received SIGTERM, shutting down` and `shutdown complete`, as the API writes them; and one line a minute at info with sockets, users,
events in, frames out, MB, so the log alone shows how a bad evening went.

After a restart 10,000 people make 10,000 `identified` lines, about 1.5 MB of the 50 MB kept. Above 100 a second, write one line per second with a count
instead.

**Never in a log, at any level:**

- anything from a client frame: IDENTIFY and RESUME hold the access token, which is good for 15 minutes as that person;
- payloads `d` of events, and READY (message texts, email, date of birth);
- `JWT_SECRET`, `METRICS_TOKEN`, the passwords in `DATABASE_URL` and `REDIS_URL`. Log host and database name only, as db.ts:21-33 does;
- request headers. Phones may send cookies on the upgrade;
- full client addresses above `debug`. Node logs none; its debug line shows Caddy's.

Errors from the database driver can contain values: log the SQLSTATE code and the statement's name, not the text. A panic in one
connection's task closes that socket with 4000 `internal error` and writes one `error` line; it must not end the process (G/server.ts:457-468).

Caddy logs one line per socket, when it closes, with `status` 101 and the duration in seconds. The token isn't in the address, so nothing leaks there.

---

## 13. Metrics

**The admin page** (apps/web AdminPanel.tsx, iOS MainView.swift, Android AdminScreen.kt) shows "Gateway connections" with "N users online", next to voice,
scheduled messages, uptime, database and Redis. It comes from `GET /api/v1/admin/metrics` → `metrics.gateway = { connections, onlineUsers }` (S/metrics.ts:31-36).
iOS needs both as whole numbers and shows nothing if one is missing; extra fields are fine in all three.

Meaning today: `connections` = open sockets, including those that haven't identified, without the ones kept for RESUME; `onlineUsers` = accounts with at least
one open identified socket.

The API reads `HGETALL zekktris:gateway:stats` (spec 02, 8.3 item 6), adds its own registry's numbers, and sums the entries younger than 45 s. The gateway writes
`{"c":<connections>,"u":<users>,"t":<ms>}` every 15 s and may add for doctor.sh and later use: `"v"` version, `"s"` start time in ms, `"m"` memory in MB, `"f"`
open-files limit. Redis not answering: the API reports its own numbers and `redis.healthy: false`; it must not fail the request.

**`GET /metrics` of the gateway**, Prometheus text 0.0.4, same guard as the API's (server.ts:132-146): 404 without `METRICS_TOKEN`; `Authorization: Bearer <token>` compared in
constant time; otherwise 401 `unauthorized`. Caddy doesn't forward it. The API goes on exporting `zekktris_gateway_connections` and `zekktris_gateway_online_users` from
the Redis numbers, so existing dashboards keep working. The gateway's own names start with `zekktris_gw_`:

| Name | Type | |
|---|---|---|
| `connections`, `identified`, `users`, `resumable_sessions` | gauge | |
| `events_in_total{kind="event\|signal"}`, `frames_out_total`, `bytes_out_total` | counter | |
| `event_delivery_seconds` | histogram | bus message read → last socket written |
| `identify_total{result="ok\|invalid\|limited\|error"}`, `resume_total{result=…}` | counter | |
| `identify_waiting`, `identify_seconds` | gauge, histogram | the queue after a restart |
| `closed_total{code}` | counter | 1001, 4000, 4004, 4008, 4009, dropped for not reading |
| `gone_waiting` | gauge | above 0 for minutes: the API isn't working the list |
| `redis_up`, `bus_gaps_total`, `db_pool_busy`, `db_errors_total` | | |
| `memory_bytes`, `open_files`, `open_files_max`, `replay_bytes` | gauge | |

No user, channel or address as a label.

---

## 14. Don't copy

| What | Instead |
|---|---|
| Voice timers that die with the process (G/server.ts:196) | the list in Redis (3.5) |
| Judging "gone" by one replica's sockets (G/server.ts:257) | ask Redis too |
| No delivery stamp after RESUME (G/server.ts:881) | section 4 |
| The achievement check for everyone at the moment of a mass return, and its reading of the whole `messages` table | section 5 |
| An extra SELECT for the receipts setting, three UPDATEs of the same `users` row per connect | section 4; spec 04, 11 |
| 20,000 resumable sessions at most | 9.7 |
| The IDENTIFY limit running until the handshake is done | 11.2 |
| One listening port | 10.3 |

---

## 15. Tests

On top of spec 06 (K1 to K6, L1 to L4, O1 to O5). K2 to K5 and L3 need both processes now, and `LIVEKIT_*` goes to the API, not to the
gateway. For short graces the API needs the seam `ZK_GW_TEST_VOICE_GRACE_MS` of spec 06, 2.4 as well, and one for the 20 s of 3.6. "Rust + API"
means both processes on one database and one Redis.

| # | Do | Expect |
|---|---|---|
| 1 | Rust + API, 1:1 call, last person drops for good, LiveKit says 404 | the four frames of 3.2 in that order, once; `gone` empty afterwards |
| 2 | the same, API stopped at second 40, started at second 120 | the frames about 20 s after the API is up. Nothing twice |
| 3 | the same, two API processes | nothing twice |
| 4 | LiveKit says 200 | row stays, status stays, one question per 45 s; after about 31 and a half minutes RemoveParticipant and the frames |
| 5 | Kill the gateway while someone is in voice who doesn't return | gone from voice about 105 s after the next start; someone who does return stays |
| 6 | SIGTERM the gateway, switch to Node | who doesn't return is out of voice after 45 to 48 s |
| 7 | Empty Redis while someone waits on the list, and while 100 people are in calls | the first is still cleaned up, none of the 100 is touched |
| 8 | In voice on the gateway, `gone` entry planted by hand | the API removes the entry, not the person |
| 9 | 3 DMs from one author, one own message, one group message, one deleted | one MESSAGE_DELIVERED with 3 ids; receipts off: rows stamped, no event |
| 10 | 501 waiting messages | the newest 500 stamped |
| 11 | 1,000 IDENTIFYs in a second | READY for all; the API never runs more than 4 achievement checks at once |
| 12 | Start the gateway on a database one migration behind | not ready, reason `schema`; ready within 2 s of the migration |
| 13 | `ulimit -Sn 1024` before the start, 2,000 sockets | all accepted; `server listening` shows the raised limit |
| 14 | 2,000 clients through the real Caddy vanish without a FIN and return at once, port range cut to 1,000 | all return |
| 15 | The 16 `.env` lines of `one-setting/agree.mjs` through Compose, Caddy and env.ts | exactly one side answers each time |
| 16 | Search every log line of a full test run for the test tokens, message texts and the database password | none |
| 17 | Every statement of the gateway prepared against the freshly migrated test database, as part of the API's tests | no error. Catches a migration that breaks the gateway |
| 18 | The random runs of 3.9 against the Rust state machine | no violation with one gateway; every rule marked (m) that is taken out makes them fail |
| 19 | `EXPLAIN` of the achievement statements on a filled database | no `Seq Scan on messages` |
| 20 | RESUME after 20 s away, a DM having arrived meanwhile | its author gets MESSAGE_DELIVERED (section 4) |

---

## Appendix A. The clean-up, statement by statement

As sent by Node (**ran**), names shortened. For a later port, and to know what a test database should show.

```sql
-- is there a voice row? (isStillOnSfu)
SELECT user_id, channel_id, guild_id, session_id, self_mute, self_mute_at, self_deaf, joined_at, moved_from_channel_id
  FROM voice_states WHERE user_id = $1 LIMIT 1;                                     -- none: "false"
-- → LiveKit GetParticipant, appendix B

-- leaveVoice
DELETE FROM voice_states WHERE user_id = $1 RETURNING …the same columns;            -- none: go to the stage part
-- not waited for, only if secs = floor((now - joined_at) / 1000) > 0:
INSERT INTO user_voice_stats (user_id, joins, total_seconds) VALUES ($1, 0, $secs)
  ON CONFLICT (user_id) DO UPDATE SET total_seconds = user_voice_stats.total_seconds + $secs, updated_at = $now;
-- not waited for: achievement check, at most once a minute per person
-- if LiveKit said true (41st time): LiveKit RemoveParticipant, errors ignored

-- only if guild_id IS NULL
SELECT id, type, dm_active_call_started_at, dm_active_call_answered_at, dm_active_call_initiator_id
  FROM channels WHERE id = $channel LIMIT 1;
--   type is not 'dm': no record.
--   started_at is null: no record. If one of the other two is set:
UPDATE channels SET dm_active_call_answered_at = NULL, dm_active_call_initiator_id = NULL
 WHERE id = $channel AND dm_active_call_started_at IS NULL;

SELECT user_id FROM voice_states WHERE channel_id = $channel LIMIT 1;               -- somebody there: no record

-- missed     = answered_at is null
-- durationMs = missed ? 0 : min(43200000, max(0, now - max(answered_at, started_at)))
-- initiator  = initiator_id ?? the person leaving
UPDATE channels SET dm_active_call_started_at = NULL, dm_active_call_answered_at = NULL, dm_active_call_initiator_id = NULL
 WHERE id = $channel
   AND date_trunc('milliseconds', dm_active_call_started_at) = date_trunc('milliseconds', $started_at_iso_ms::timestamptz)
RETURNING id;                                                                       -- none: no record

BEGIN;
INSERT INTO messages (id, channel_id, author_id, type, content, mentions_everyone, mentions_here, metadata)
VALUES ($new_id, $channel, $initiator, 'system_call', '', false, false,
        '{"kind":"call","missed":false,"durationMs":60981,"initiatorId":"<initiator>"}') RETURNING …;
COMMIT;

-- → VOICE_STATE_UPDATE (audience channel; guildId null for a DM)
SELECT … FROM users WHERE id = $initiator LIMIT 1;                                  -- for "author"
-- → MESSAGE_CREATE (audience channel, guildId null)

-- held read marker
SELECT last_message_id FROM read_states WHERE user_id = $initiator AND channel_id = $channel LIMIT 1;    -- none: 0
SELECT count(*)::int FROM messages
 WHERE channel_id = $channel AND id < $new_id AND id > $last
   AND expire_after_seconds IS NOT NULL AND expires_at IS NULL AND deleted_at IS NULL
   AND author_id IS DISTINCT FROM $initiator;                                       -- 0: done
SELECT channel_id, last_message_id, mention_count FROM read_states WHERE user_id = $initiator AND channel_id = $channel LIMIT 1;
-- → CHANNEL_ACK (audience user)

-- stage
DELETE FROM stage_participants WHERE user_id = $1 RETURNING channel_id;             -- none: done
SELECT id, guild_id FROM channels WHERE id IN (…);
-- for each channel with a guild:
SELECT channel_id, user_id, is_speaker, hand_raised, joined_at FROM stage_participants WHERE channel_id = $1;
-- → STAGE_PARTICIPANTS_UPDATE (audience channel):
--   participants: [{"channelId","userId","isSpeaker","handRaised","joinedAt"}], joinedAt as toISOString
```

## Appendix B. The LiveKit requests

Only if this ever moves to Rust. Recorded from livekit-server-sdk (**ran**).

```
POST <base>/twirp/livekit.RoomService/GetParticipant            also: …/RemoveParticipant
Content-Type: application/json;charset=UTF-8
Authorization: Bearer <JWT>

{"room":"dm-c393743797827145728","identity":"393743797810368512"}
```

- Base: `LIVEKIT_HTTP_URL`, else `LIVEKIT_WS_URL` with `ws:` → `http:` and `wss:` → `https:`. Compose sets `http://host.docker.internal:7880`.
- Room: `dm-c<channel>` without a guild, else `g<guild>-c<channel>` (S/voice.ts:497-501). Identity: the user id.
- JWT: header `{"alg":"HS256"}`, signed with `LIVEKIT_API_SECRET`; claims `{"video":{"roomAdmin":true,"room":"<room>"},"iss":"<LIVEKIT_API_KEY>","nbf":<now>,"exp":<now + 600>}`, in seconds.
- Give up after 3 s.
- 200: there. 404, or a JSON body with `"code":"not_found"`: not there. 401, 5xx, refused, timeout: unknown.

## Appendix C. Probes

In `rust/probes/05-side-effects/`:

| Folder, file | Shows |
|---|---|
| `node/disconnect.test.ts` → `disconnect-out.json` | the real gateway with a fake LiveKit: call end, 41 questions, stage, delivery receipts, return within the grace |
| `node/sql.test.ts` → `sql-out.json` | the SQL of connect and disconnect, in order |
| `node/gatewayJobs.ts`, `jobs.test.ts` | the API's part of sections 3 and 5, proposed code and its tests |
| `node/model.test.ts`, `model.sh`, `trace.sh` | the random runs of 3.9, with every rule taken out once, and the trace of a failing run |
| `node/timing.test.ts` | the times of 3.8 |
| `node/joinscan.sh` | the achievement check that reads the whole `messages` table, with and without the index (temporary tables only) |
| `node/nodemem.test.ts` → `nodemem-out.json` | memory per socket in Node |
| `livekit/capture.mjs` | appendix B |
| `caddy/` | the real Caddyfile with the block of 9.3 (`handle.txt`, `run2.sh`) |
| `one-setting/agree.mjs` | what Compose, Caddy and the API make of the same `.env` line (9.1, 9.4) |
| `verify-spec.py`, `verify-spec-db.py` | take the YAML, the Caddy block, the `GATEWAY` line and the SQL out of this file and run them against the real files and the test database. Run them again after editing |
| `caddy-ws/probe.mjs`, `probe-ready.mjs` | memory, files and goroutines per socket; what a reload and a stop send |
| `caddy-ws/ports.mjs`, `fourports.mjs`, `h2ws.mjs` | port exhaustion and its cure; no WebSocket over HTTP/2 |
| `compose/` | the profile switch, both orders of 9.7, limits, leftovers, `replicas: 0`, `depends_on` a service whose profile is off; `proposed.yml` is the real compose file with the new service |
| `noupgrade.mjs` | an API without a gateway answers an upgrade with 404 |

The Node probes used the shared test database under the shared lock and removed their rows.

## Open questions

1. **When do the API changes land, and who makes them?** Before the first switch: section 2.2, `gatewayJobs.ts` (3.6, 5), the mode (9.4), the counts (13) and what
   specs 02 and 04 ask for. The index of section 5 is worth having now. All of it works in both modes, so none of it has to wait for Rust.
2. **Caddy's memory** (10.1). 1.5 GB for 10,000 people is acceptable on most servers, 7.5 GB for 50,000 may not be. Accept it for now, or plan a way past
   Caddy? For zekktris.com the tunnel is the cheapest.
3. **Fall back to Node automatically after a failed update** (9.7)? I recommend yes: it is the only unattended moment, and the old way is known to work.
4. **Build on the server or ship an image?** Building fits how everything else works here, but a small machine may not manage to compile Rust. If
   that turns out so, publish images for amd64 and arm64.
5. **Should people on a stage be looked up at LiveKit before they lose their seat** (3.3)? Today they aren't. It would be a few lines in the API: ask with the stage's
   room name. A change in behaviour, for the better.
6. **Where does the Rust code live?** `apps/gateway` works with pnpm as long as it has no package.json.
