# 02 — The event bus and who gets what

Scope: the Redis channel between the Node API and the gateway, every audience
kind and its recipient rule, the internal signals that change a connection's
snapshot, what Node stops doing when it holds no sockets, and what is lost when
Redis or the Rust service is away.

Not here: the socket protocol, sequence numbers and RESUME (spec 01), the
IDENTIFY queries and the READY payload (spec 03), the presence recompute
(spec 04), what happens at connect and disconnect besides that (spec 05). The
scenarios to test are in spec 06; section 14 only adds to them.

[critic] marks what the review of 2026-12-22 changed (`07-critic.md`).

**Sources.** `G/` = `apps/api/src/gateway/`, `R/` = `apps/api/src/routes/`,
`S/` = `apps/api/src/services/`. The gateway files are quoted from the working
tree of 2026-12-22, which has uncommitted changes. `R/` and `S/` were being
edited while this was written: their line numbers are those of 07:45 that day
and drift, so search by the name given.

**Evidence.** Rules marked [P1]..[P11], [V] and [W] were run, not only read.
The probes are in `rust/probes/02-bus-and-fanout/`:

| Mark | File | What it is |
| --- | --- | --- |
| [W] | `wire.out` | the exact Redis message of every dispatch function |
| [V] | `fanout-vectors.json` | 22 cases: Redis messages in, frames per socket out, snapshot after. Use it as a test fixture for the Rust service |
| [P1]..[P9] | `peer.test.ts`, `peer.out` | a replica that holds the sockets, fed by one that holds none |
| [P10] | `second-ready.out` | the shipped web gateway client, given a second READY on a live socket |
| [P11] | `barrier_model.py`, `barrier_model.out` | a model of the refresh and handshake rules of 7.2 and 7.5, which are new and not Node's: random interleavings of permission changes, joins, kicks, connecting devices and slow queries |
| | `sql.out` | the SQL of the refresh helpers, as the driver sends it |

**Words.** *Connection*: one authenticated session, live or ghost. *Ghost*: a
session whose socket closed less than 60 s ago and which is kept for RESUME
(Node: `detached`). *Snapshot*: the guild ids, DM channel ids and viewable
channel ids a connection was given at IDENTIFY and that signals change.
*View*: the viewable part of the snapshot for one guild.

---

## 1. The short version

1. Node publishes every event as one JSON text on the Redis pub/sub channel
   `zekktris:gateway`. The Rust service subscribes, works out the recipients
   from its own indexes and writes one frame to each.
2. The bus is one ordered stream. Order is part of the contract: snapshot
   signals travel on the same channel as events and take effect at their place
   in it.
3. The service never parses the payload `d` of a client event. It copies the
   bytes into the frame.
4. Names that start with `_zk.internal.` are signals. They are never sent to a
   client.
5. Most of `dispatch.ts` keeps working in Node unchanged, because it already
   publishes. Some things in Node work only when the socket is in the same
   process. Section 8.3 lists them all, with the change each needs.
6. Until now a Redis outage cost a single server nothing: Node delivered to its
   own sockets first. After the split every event crosses Redis, so a lost
   message is a message nobody gets, and a lost signal can leave a kicked or
   banned person reading. Section 12 says what to add.

---

## 2. The bus

### 2.1 Channel and connections

| Item | Value | Source |
| --- | --- | --- |
| Channel | `zekktris:gateway` (exact, no pattern, not per database index) | G/redis-bus.ts:38 |
| Subscriber | its own connection, one `SUBSCRIBE` | G/redis-bus.ts:204, 336 |
| Publisher | a second connection | G/redis-bus.ts:330-335 |
| Publisher timeout | 1000 ms per command | G/redis-bus.ts:333 |
| Publisher while disconnected | events are dropped, not queued | G/redis-bus.ts:239-248 |
| Subscriber retries | forever; Node's client re-subscribes by itself after a reconnect, waiting `min(attempt * 50, 2000)` ms | G/redis-bus.ts:336, ioredis 5.11 defaults |

A Redis client library in Rust usually does **not** re-subscribe by itself.
The service must send `SUBSCRIBE` again after every reconnect.

The bundled Redis runs without persistence (`--save "" --appendonly no`,
docker-compose.yml `cache`), so a Redis restart also empties every key.
Redis drops a subscriber that lets 32 MB pile up, or 8 MB for 60 s (Redis
defaults, not changed here). So the task that reads the subscriber socket must
never wait for deliveries: read into memory, deliver elsewhere, log the lag.

Nothing on the channel is signed. Whoever can publish to this Redis can send any
frame to anyone and close anyone's socket. It must stay reachable from the
server's own containers only, as it is today.

### 2.2 The message

```json
{"i":"5f0c…","t":"MESSAGE_CREATE","d":{…},"a":{"kind":"channel","channelId":"301","guildId":"201"}}
```

| Key | Type | Meaning |
| --- | --- | --- |
| `i` | string | id of the publishing process: a random UUID made when its bus is created (G/redis-bus.ts:200). In Node it differs from the cluster instance id used in the presence hash and the leases (cluster.ts:45). One id for both is fine |
| `t` | string | event name |
| `d` | any JSON | payload, already in client form. The key is **absent** when the payload was `undefined` |
| `a` | object | audience, section 2.3 |

Node writes the keys in the order `i, t, d, a` with no spaces
(G/redis-bus.ts:131-149). Readers go by name. Unknown extra keys are ignored on
both sides, so keys can be added.

### 2.3 Audience on the wire

All ids are decimal strings (they are 64-bit and would lose digits as JSON
numbers). G/redis-bus.ts:44-129.

```text
{"kind":"user","userId":"101"}
{"kind":"dmRecipient","userId":"101","channelId":"401"}
{"kind":"users","userIds":["101","102"]}
{"kind":"guild","guildId":"201"}
{"kind":"channel","channelId":"301","guildId":"201"}
{"kind":"channel","channelId":"401","guildId":null}          a DM channel
{"kind":"multiUser","guildIds":["201"],"userIds":["101"]}
{"kind":"presence","guildIds":["201"],"dmChannelIds":["401"],"userIds":["102","101"],
 "self":{"userId":"101","chosenStatus":"invisible"}}         "self" may be absent
```

### 2.4 Receiving

In this order, for each message (G/redis-bus.ts:205-218, G/registry.ts:584-598):

1. Not on our channel: ignore.
2. Not parseable, no audience, or an unknown audience `kind`: log an error,
   drop it, go on. One bad message must never stop the reader. [V "own echo,
   malformed, unknown"]
3. `i` equals our own id: drop. Redis sends a publisher its own messages back,
   and the service has already delivered them. Writing `i` first, as Node does,
   lets the service spot its own messages from their first bytes without
   parsing them.
4. `t` starts with `_zk.internal.`: a signal (section 7). An unknown signal
   name is dropped silently.
5. Anything else goes to the recipients of its audience, whatever its name. A
   name this spec does not list is still delivered: Node may add events without
   a gateway release. [V] [critic] One exception: a `PRESENCE_UPDATE` of another
   process is never passed on (section 6).

### 2.5 Publishing (events the service makes itself)

`publish` = deliver to our own connections first, then `PUBLISH` with our own
`i` (G/redis-bus.ts:221-226). Signals that we have already applied ourselves go
to Redis only (G/redis-bus.ts:234-236).

The service publishes: `PRESENCE_UPDATE` (spec 04), and whatever the disconnect
and delivery work sends if it is done in Rust (section 8.3).

Publishing to Redis is needed as long as any other process holds sockets: a
second gateway, or a Node replica during the move. With one gateway and no
sockets in Node, nobody needs these copies. Make it a setting, default on.

### 2.6 Payload bytes

Copy `d` as raw text. Do not go through a generic JSON value. A Node replica
does `JSON.parse` then `JSON.stringify`, and for text that `JSON.stringify`
wrote, that round trip gives back the same bytes [P9], so a raw copy equals
what Node sends. A generic value would not:

- **Half emoji.** A client may send `"nonce":"\ud83d"` (a lone UTF-16
  surrogate). Node keeps it as the escape `\ud83d`. `serde_json::Value` and
  `String` refuse it, and the event would be lost for the whole channel.
  `serde_json::value::RawValue` skips over it without decoding.
- **Key order.** Clients don't depend on it, the test vectors do. A sorted map
  reorders keys.
- **Numbers.** `1e+21` and `0.1` must come out as they went in.
- Node does not escape U+2028, U+2029, `/` or non-ASCII. Neither must we.

`RawValue` does not work below `#[serde(flatten)]` or inside tagged or untagged
enums. Keep the envelope a plain struct:

```rust
struct Envelope<'a> {
    i: Cow<'a, str>,
    t: Cow<'a, str>,
    #[serde(borrow)] d: Option<&'a RawValue>,   // None: key absent
    a: Audience,                                 // #[serde(tag = "kind")]
    n: Option<u64>,                              // section 12.3
}
```

Serde reads `"d":null` as `None` too, so the two would look alike. No event
sends a null or a missing `d` today.

What this section says about serde comes from knowing the library. There was no
Rust toolchain here to run it, so make the half emoji and the envelope your first
unit tests.

### 2.7 Order

- Node writes publishes to one Redis connection in call order, and Redis hands
  a channel's messages to every subscriber in that order.
- For any one connection, frames must leave in bus order, **across audiences**.
  Node's code relies on it: a `CHANNEL_ACK` (audience `user`) that puts a read
  marker back has to arrive after the `MESSAGE_CREATE` (audience `channel`)
  that moved it (S/dms.ts `notifyHeldReadMarker`: "one bus, so it arrives after
  the echo"); a `VOICE_STATE_UPDATE` that says "left" in one server has to
  arrive before the one that says "joined" in another, or the app removes the
  person from the call they are in.
- Events the service makes itself enter the same queue at the moment they are
  made.

### 2.8 Failures on Node's side

- Redis not ready: the event is skipped. Node logs once per outage
  `gateway redis bus: cross-replica publish failing, dropping events until Redis recovers`,
  then `… publish recovered` with the count (G/redis-bus.ts:238-279).
- A publish that Redis ran but whose reply was lost is sent **again** when the
  connection comes back: ioredis resends unanswered commands
  (`autoResendUnfulfilledCommands`, on by default; the retry limit of 1 is only
  reached on the second reconnect). Read from the library, not reproduced. So
  a duplicate is possible. Section 12.3 removes it.

---

## 3. What the recipient rules look at

Per connection (G/connection.ts:71-114):

| Field | Content |
| --- | --- |
| `user_id` | the account |
| `auth_session_id` | `sessions.id` behind the access token of this socket (IDENTIFY or RESUME) |
| `guild_ids` | servers the account is in |
| `dm_channel_ids` | DMs the account is a recipient of |
| views | per guild, the ids of the channels the account can view |

Three indexes over connections, **ghosts included** (G/registry.ts:39-81):
by user, by guild (`guild_ids`), by DM channel (`dm_channel_ids`). They change
together with the snapshots, never on their own.

Connections that have not finished IDENTIFY are in no index and get nothing.

*Ghosts are recipients.* A frame for a ghost takes the next sequence number and
goes into its replay buffer, with no socket write. Every signal in section 7
changes ghosts too. If it did not, a person kicked while their phone was
reconnecting would RESUME with the old snapshot and keep reading. [V: `u-ghost`
in every case]

*Storage is free to differ.* All connections of one account normally hold equal
snapshots, and most members of a guild with the same roles have equal views, so
snapshots can be shared per user and views interned. One rule comes with that:
when a new IDENTIFY loads a view that differs from what the account's older
connections hold, those must get the difference as in a refresh (7.2), or their
apps never hear about the channel.

---

## 4. Audience kinds

G/registry.ts:735-830. "All connections" always means live and ghost.

| Kind | Recipients | Repeats |
| --- | --- | --- |
| `user` | all connections of `userId` | none possible |
| `users` | all connections of each id in `userIds` | Node does not check: an id listed twice gets the frame twice [P7]. No caller passes one. Rust may drop repeats |
| `dmRecipient` | connections of `userId` whose `dm_channel_ids` holds `channelId` | none possible |
| `guild` | connections whose `guild_ids` holds `guildId` | none possible |
| `channel`, `guildId` null | connections whose `dm_channel_ids` holds `channelId` | none possible |
| `channel`, `guildId` set | connections whose `guild_ids` holds `guildId` **and** whose view holds `channelId` | none possible |
| `multiUser` | union of the `guild` recipients of every `guildIds` entry and all connections of every `userIds` entry | **must** be removed: one frame per connection [V] |
| `presence` | section 6 | per frame kind |

Notes.

- `dmRecipient` exists because a DM's channel object differs per person (its
  `recipients` are the others). Someone who has closed the DM must not get it
  back, hence the second condition (G/types.ts:31-36).
- `channel` needs both conditions. The view alone is not enough: a view can
  outlive the membership for a moment (7.2, step 4).
- The author gets their own events. Apps match them to what they sent by
  `nonce`.
- An audience nobody matches costs nothing: build no frame.

## 5. The frame

```text
{"op":0,"t":<t>,"d":<d>,"s":<n>}
```

Keys in this order, no spaces, `"d"` left out when it was absent. `t` is
JSON-encoded, `d` is the raw text, `n` is this connection's next sequence
number, a plain integer starting at 1 (G/registry.ts:612-622,
G/connection.ts:488-504). Everything up to `"s":` is the same for all
recipients, so build it once per event.

Each recipient's counter goes up and the frame enters its replay buffer whether
or not a socket is attached (spec 01).

---

## 6. Presence

This section is what Node does, what the vectors pin and what a frame must look
like. **Whom to tell is decided by spec 04, 8.5 and 13.2, and nowhere else.**
[critic] The gateway never passes a `PRESENCE_UPDATE` from the bus on, whether or
not the person is connected here. It reads it as "the row may have changed",
recomputes that person, and tells people what the row says. (This text used to
pass on messages about people who aren't connected here. Spec 04 tested that and
found wrong dots.)

One `PRESENCE_UPDATE` message stands for a whole set of frames. Its `d` is only
`{"user_id":"101","status":"idle"}` (G/dispatch.ts:432-493).

Delivery (G/registry.ts:644-726), in this order:

1. For each id `g` in `guildIds`: to every connection in guild `g`, the frame
   with `d` = `{"user_id":…,"status":…,"guild_id":"<g>"}`. A connection that
   shares three guilds with the subject gets three frames.
2. Then, once per connection, to the union of (connections holding any of
   `dmChannelIds`) and (all connections of any of `userIds`): `d` =
   `{"user_id":…,"status":…,"guild_id":null}`.
3. In step 2, if `self` is set and the connection belongs to `self.userId`,
   its frame is instead `{"user_id":…,"status":…,"guild_id":null,"chosen_status":"<self.chosenStatus>"}`.

`guild_id` goes after the keys of `d`, `chosen_status` after that: splice them in
before the closing brace of the raw text. The subject's own connections also get
the step 1 frames. [V, P6]

**Privacy.** `chosen_status` may only ever be written to a connection of
`self.userId`. It says "invisible" when everyone else is told "offline". It
travels in the audience rather than in `d` so that a reader that does not know
it drops it. Keep that property: never merge it into the shared bytes, never
log it.

**What apps use.**

- Web keeps a member list per server, and only a frame with that `guild_id`
  updates its row. Any frame updates the dots of DMs and friends
  (apps/web/src/state/AppState.tsx, `PRESENCE_PATCH`).
- iOS and Android ignore `guild_id` and keep the last status per user.
- The user's own dot and status picker follow the frame with `chosen_status`. On
  web and iOS no other frame moves them. So that frame must always be sent,
  repeats included.
- A repeat of the status already shown changes nothing on screen.

### 6.1 Do not copy the cost

Every status change, and today every connect and RESUME even without a change
(G/server.ts:827-847, 1008), is written to every connection of every shared
guild and into its replay buffer. In one server that grows with the square of
the people online. The numbers and the plan are in spec 04, section 16. For the
delivery code it means:

- [critic] Others get a frame when a recompute here changed the masked status, or
  when the bus message that asked for the recompute names others (spec 04, 8.5).
  **Never leave a frame out because others were already told the same.** That was
  the rule here before. Together with passing messages on (above) it left 98 of
  2,855 dots wrong in spec 04's random test, the rule of 8.5 none
  (`probes/07-critic/announce_rules.db.test.ts`).
- The person's own connections always get their frame with `chosen_status`,
  repeats included.
- Presence frames stay out of the replay buffers, so buffered numbers have
  holes. Apps only remember the last `s` and do not check for holes [P10]. The
  "gap too large" test of RESUME (spec 01) must then compare with the number of
  the newest frame that was really thrown away, not with the oldest one kept.
- A connection that said it is a phone needs one frame per change, not one per
  shared guild.

---

## 7. Signals

Published with `publishRemote` (Redis only). Read only `d`: the audience on a
signal is never used for delivery. Appendix D lists every sender.

**Always after the commit.** Every caller has committed its database change
before it publishes the signal. So a query the service starts after it has
received a signal sees the change. This holds for one primary database; do not
point the service at a read replica.

### 7.1 `_zk.internal.membership`

G/dispatch.ts:1355-1396, G/registry.ts:412-454, G/connection.ts:361-424.
Apply at once, no queries. Users without a connection: nothing to do. Applying
one twice changes nothing.

| `d` | Effect, on every connection (live and ghost) of the user(s) | Sent by |
| --- | --- | --- |
| `{"op":"guild_add","userId":"101","guildId":"201","viewableChannelIds":["301"]}` | add the guild, with the listed channels as its view. A connection that already holds the guild ignores the signal (Node adds the ids to its view) | server created, imported, joined by invite or discovery, bot added |
| the same without `viewableChannelIds` | add the guild only. Channel events then miss this user until a refresh or reconnect [V]. No caller does this today | |
| `{"op":"guild_remove","userId":"101","guildId":"201"}` | remove the guild and its whole view. [critic] Also forget the shared copy of that guild's rows (spec 03, 7.4): Node deletes the leaver's own channel overrides and sends no other signal | left, kicked, banned |
| `{"op":"guild_drop","guildId":"201"}` | the same for every connection that holds the guild. Use the guild index: there is no member list | server deleted |
| `{"op":"dm_add","userIds":["101","102"],"channelId":"401"}` | add the DM channel | DM opened. [critic] Also before a message sent by a person, a timer notice and a pet notice, but **not** before a scheduled message, a streak warning or a call record (S/scheduledMessages.ts:346, S/streaks.ts:256, R/voice.ts:67) |
| `{"op":"dm_remove","userId":"101","channelId":"401"}` | remove the DM channel for this user only | DM closed on one side |

`dm_add` before each DM message is deliberate: a snapshot can drift (a RESUME
inherits the old one), and without it an open conversation silently stops
getting live messages (R/messages.ts, before `dispatch.messageCreate`).

### 7.2 `_zk.internal.viewability_invalidate`

```text
{"scope":"guild","guildId":"201"}                    channel, role or override changed
{"scope":"user","guildId":"201","userId":"101"}      one member's roles changed
```

G/dispatch.ts:1120-1283, 1434-1527. Node on its own does this recompute before
it answers the REST call. On receipt the service must:

1. **Pick the connections.** Scope `guild`: all in the guild. Scope `user`: all
   of that user. None: stop, no query.
2. **Read** from the database, starting after the signal was received:

   ```sql
   SELECT owner_id FROM guilds WHERE id = $1;
   SELECT id, type, parent_id, name, topic, position, nsfw, rate_limit_per_user,
          voice_disabled, last_message_id, parent_message_id, thread_archived_at,
          thread_last_activity_at, thread_auto_archive_minutes, thread_resolved_at,
          link_url, created_at
     FROM channels WHERE guild_id = $1 AND deleted_at IS NULL
     ORDER BY position ASC, id ASC;
   SELECT id, permissions FROM roles WHERE guild_id = $1;
   SELECT user_id, role_id FROM member_roles WHERE guild_id = $1 AND user_id = ANY($2);
   SELECT user_id FROM guild_members WHERE guild_id = $1 AND user_id = ANY($2);
   SELECT o.channel_id, o.target_type, o.target_id, o.allow, o.deny   -- [critic] was: only of the ids just read
     FROM channels c JOIN permission_overrides o ON o.channel_id = c.id
    WHERE c.guild_id = $1;   -- no deleted_at test: a deleted category still counts (spec 03, 6.2 rule 6)
   ```

   Use `= ANY(array)`. Node builds `IN ($2, $3, …)`, which breaks past 65,535
   ids.
3. **Compute** the new view per user (appendix A). No guild row: the empty
   view, and the `guild_drop` on its way does the rest. A guild row but no
   `guild_members` row: they have left, so take the guild out of their sessions
   as on `guild_remove`, ghosts included. [review, 2026-12-23] With an empty view
   instead, a join and a leave that overlap (rule 3) left a seat for good: Node
   sends `guild_add` after the leave has already been handled.
4. **Apply**, per connection that still holds the guild when the result is there:
   `added = new - current`, `removed = current - new`. Both empty: nothing.
   Otherwise change the view first, then send to that connection only:
   - for each removed channel
     `CHANNEL_DELETE` with `d` = `{"id":"302","guildId":"201"}` (Node's bytes;
     section 13 proposes to add `type`)
   - then for each added channel whose row was read
     `CHANNEL_CREATE` with the full channel object (appendix B).

   These are ordinary dispatch frames: sequence number, replay buffer, ghosts
   included. Order within the removed or the added ones does not matter to any
   app; use position order. Nothing is published on the bus for them.

Node does not check "still holds the guild". If the member leaves while the
recompute runs, it sends `CHANNEL_CREATE` for a server the app has just dropped
[P3].

Do not evict anyone from voice here. Node does that (8.3, item 1).

#### The barrier (the most important rule in this file)

> Every event that comes after a viewability signal on the bus must be filtered
> with a view that is at least as new as that signal.

Why: Node publishes the signal and, milliseconds later, the first event of the
new channel. Creating a forum post does exactly that (R/messages.ts, `POST
/:channelId/posts`: `applyGuildPermissionChange`, then `messageCreate` in the
new channel). In one process the recompute is awaited in between. A replica
that starts the recompute and keeps reading drops the message, because its view
does not hold the channel yet. Node's own peers have this bug [P2]: the socket
gets `CHANNEL_CREATE` and never the message. After the split **every** socket is
on such a peer. The same rule stops a message meant for the smaller audience
from reaching someone who just lost the channel.

Recommended: let the one loop that delivers events wait for the refresh.

- It keeps rule 2.7 with no further work, for every connection and across
  guilds. Holding back only the events of the one guild does not: the "left"
  and "joined" voice events of 2.7 would swap.
- Cost: two short database round trips per permission change, in which nobody
  gets live events. Reading from Redis goes on meanwhile.

**Which connections are behind.** Node starts one recompute per signal and lets
them race: after "show, then hide" the older read can finish last, and the
channel stays visible. Instead, number the messages as they are read from Redis
and keep two numbers with every view:

- `read_at`: the number of the last message read when the queries for this view
  started;
- `needs`: the number this view has to reach. The connection is *behind* while
  `read_at < needs`.

The rules:

1. Viewability signal number *p* sets `needs = p` on the connections it names
   (scope `guild`: all in the guild, scope `user`: that user's).
2. **Refresh, and repeat until nobody in the guild is behind.** Note `q`, the
   number of the last message read. Run the queries for the users who are behind.
   Apply the result to every connection of these users that still holds the guild
   and has `read_at < q`, and set its `read_at = q`. Then look again. Nobody
   behind: no query, so ten role edits in a row cost one or two refreshes.
3. `guild_add` number *n* brings a view that Node read before it sent the signal:
   `read_at = n - 1`. If a viewability signal, a `guild_remove` or a `guild_drop`
   about this guild was received in the last 60 s, Node may have read the list
   before that change, or for somebody who has left again meanwhile: set
   `needs = n`. Otherwise `needs = 0`.

[critic] **These numbers assume that each view is read from the database after its
number was noted.** Spec 03, 7.4 reuses guild rows read up to 10 s earlier. That is
safe only if a signal counts against such a copy from the moment it is *received*
from Redis, not from the moment this loop handles it. Done the other way, 2,116 of
100,000 random runs filtered an event with a view older than a signal in front of
it, and in 121 the view stayed wrong for good
(`probes/07-critic/guild_copy_model.py`). The rule is written out in spec 03, 7.4.

Each rule is there for a reason [P11]. With all of them, 700,000 random runs with
a waiting loop, and as many with every refresh overdue, ended with every view
equal to the database; while the loop waited, no event was filtered with too old
a view. The model has one guild and four users. It has no DMs, no RESUME and no
forced disconnects. With any one of these shortcuts, some runs ended with a wrong
view for good:

| Shortcut | What goes wrong |
| --- | --- |
| skip a signal because it had already arrived when the refresh started | someone whose `guild_add` stood between two signals keeps the view from before the second |
| let a refresh end after the people it started with | whoever fell behind meanwhile is forgotten |
| leave out rule 3 | a joiner keeps channels that were hidden while they joined. Node has this hole (read, not run) |
| mark a joiner's view as "infinitely old" instead of `n - 1` | a refresh from before the join overwrites it with an empty view |

**When the database is slow.**

- **Deadline 500 ms.** After that go on delivering with the old view and log it.
  The refresh runs on by itself under the same rules, and later signals only
  raise `needs`; they don't stop delivery again. Until it ends, someone may still
  get messages of a channel that was just hidden, as in Node today.
- **Its own database connections.** Two are enough. In a reconnect storm the
  IDENTIFY queries would otherwise fill the pool and every refresh would miss
  its deadline.
- **A failed query**: treat as past the deadline and retry after 250 ms,
  doubling to 5 s, until it works or nobody is left in the guild. Node's peers
  log an unhandled rejection and keep the old view for good
  (G/dispatch.ts:1420-1423). Do not copy that.

If measurements later show the pause is too long for a very large guild, the
alternative with the same guarantee is to queue, per connection of that guild,
all its events until its refresh is applied.

With several delivery threads, give every message to every thread in bus order.
A refresh is then one item in each thread's queue, and each thread waits there.

### 7.3 `_zk.internal.force_disconnect`

`{"userId":"101"}`. Close every live connection of the user with code **4004**,
reason `account disabled` (G/dispatch.ts:1315-1325).

- Senders: ban, staff sign-out, password reset, password change, "log out other
  devices", revoking one session, account deletion (after change 3 of 8.3).
- **The sessions stay resumable.** The close is an ordinary close: the
  connection becomes a ghost for 60 s [P5]. This matters, because signing out
  one device closes all of the user's sockets, and the innocent ones come back
  with RESUME and miss nothing. RESUME checks the token, the session row and
  the ban again, so the signed-out device is refused there.
- Ghosts are left as they are. [P5]
- Apps treat every close code alike: they reconnect. Neither the code nor the
  reason text is shown.

### 7.4 What each sequence relies on

[W] shows each of these as sent.

| Action | Order on the bus | Why |
| --- | --- | --- |
| join | `guild_add`, `GUILD_CREATE` (user), `GUILD_MEMBER_ADD` (guild) | the joiner must be in the guild to get the third |
| leave, kick, ban | (`VOICE_STATE_UPDATE`), `GUILD_MEMBER_REMOVE` (guild), `GUILD_DELETE` (user), `guild_remove` | the leaver still gets the first two |
| server deleted | (`VOICE_STATE_UPDATE`s), `GUILD_DELETE` (guild), `guild_drop` | the members are found through the index that `guild_drop` clears |
| DM opened | `dm_add`, `CHANNEL_CREATE` per person (user) | messages that follow must be routed |
| DM closed | `dm_remove`, `CHANNEL_DELETE` (user) | |
| DM message | `dm_add`, `MESSAGE_CREATE`, then maybe `MESSAGE_EXPIRY`, `CHANNEL_ACK` (user) | see 2.7 |
| channel moved | `CHANNEL_UPDATE` (channel), signal `guild` | the update goes to those who could see it before |
| channel created, thread or forum post created | signal `guild`, then the channel's first events | the barrier |
| role edited | `GUILD_ROLE_UPDATE` (guild), signal `guild` | |
| member's roles changed | signal `user`, `GUILD_MEMBER_UPDATE` (guild) | |
| channel deleted | `CHANNEL_DELETE` (channel) for it and each child, then `VOICE_STATE_UPDATE` (channel, **the deleted one**) per person who was in it | next paragraph |
| event moved to another channel | `SCHEDULED_EVENT_DELETE` (old audience), `SCHEDULED_EVENT_UPDATE` (new) | people in both must end with the event present |

**Do not tidy up on `CHANNEL_DELETE`.** No signal follows a channel delete, so
the dead id stays in every view until the next refresh or reconnect. It looks
like a leak. It is what lets the `VOICE_STATE_UPDATE`s that follow reach people
[P4]; drop the id early and everyone keeps seeing ghosts in voice. The next
refresh finds the id gone and sends a second `CHANNEL_DELETE`. Apps don't mind.

### 7.5 Signals that arrive during IDENTIFY or RESUME

A connection is indexed only after its queries ran and READY was sent. A signal
that comes in between finds no connection and is lost: the new connection keeps
a server it was just kicked from, or survives a ban, until it reconnects. Node
has this hole; there it is a few milliseconds wide. After a restart of the Rust
service everybody identifies at once and it is seconds wide. **Close it:**

1. As soon as the token names the user, and before the session query, register the
   handshake under that user.
2. Right before the first snapshot query, note the number of the last message
   read. It is the `read_at` of all its views (7.2).
3. Every signal that names the user, and every `guild_drop`, is also kept on that
   user's registered handshakes. Of the viewability signals with scope `guild`
   only remember, per guild, the number of the last one handled. Five minutes are
   enough; a handshake older than that starts over.
4. When the handshake has its snapshot, the delivery loop decides:
   - a `force_disconnect` was kept: close the socket. Don't index it.
   - [critic] a `session_disconnect` is **not** kept for handshakes. In Node it
     never touches one. The web app sends that beacon on every page *reload* too
     (`pagehide`, apps/web/src/auth/AuthContext.tsx), and the new page, with the
     same sign-in, may be the one waiting for its READY.
   - apply the kept membership signals to the new snapshot, in order.
   - for each guild it holds, `needs` is the highest of: the last signal of scope
     `guild`, the kept ones of scope `user`, and rule 3 of 7.2. Behind in any
     guild: not ready yet. The handshake reads those views again **in its own
     task** and comes back. Not in the loop: after a restart thousands of
     handshakes can be in this state because of one new thread. After three
     rounds, index it although it is behind and let the guild's refresh do it.
   - otherwise: build READY from the corrected snapshot, put it in the socket's
     queue and index the connection, all in this step. Then no event falls
     between the two. (Node leaves a small hole there, G/server.ts:752-758.)
   - [critic] The voice states in READY must have been read after the last round of
     views, with nothing to wait for in between (spec 03, 4.2).
5. No frames are owed for what changed meanwhile: the app loads its lists over
   REST after READY.

Leaving out the comparison in step 4 also failed in the model [P11].

RESUME inherits a snapshot that was indexed all along, so only the first point
of step 4 applies to it. It does apply: a ban that lands after RESUME checked
the session and before it takes the ghost over would otherwise end in a live
socket for a banned person.

### 7.6 New signals this split needs

Node replicas ignore unknown signal names, so adding these is safe
(G/registry.ts:588, G/dispatch.ts:1415).

| `t` | `d` | `a` | Rust on receipt |
| --- | --- | --- | --- |
| `_zk.internal.session_disconnect` | `{"userId":"101","sessionId":"9001"}` | `{"kind":"user","userId":"101"}` | close the user's live connections whose `auth_session_id` is `sessionId` with 1000 `page hide beacon`; if there are none, recompute the user's presence (spec 04, 13.3) |
| `_zk.internal.dm_delivery` | `{"messageId":"501","channelId":"401","authorId":"101","recipientId":"102"}` | `{"kind":"user","userId":"102"}` | if `recipientId` has a live socket: stamp and tell the author (8.3, item 4) |
| `_zk.internal.tick` | `{}`, the last one `{"last":true}` | `{"kind":"user","userId":"0"}` | nothing but the counter check of 12.3 |

They need an audience although nobody reads it: a message without one is
rejected as broken (2.4).

### 7.7 The loop, put together

```text
one item at a time:
  a message from Redis (numbered when it was read)
    ours (i)?                       drop
    counter check (12.3)
    a signal?
      membership                    change snapshots and indexes, keep it for handshakes (7.5);
                                    a guild_add can call for a refresh too (7.2, rule 3)
      force_disconnect              close sockets, keep it for handshakes
      session_disconnect            close sockets
      viewability_invalidate        raise `needs`; refresh, wait for it (7.2)
      dm_delivery                   start the stamp in the background (8.3)
      other                         drop
    an event?                       deliver (4, 5; PRESENCE_UPDATE: 6)
  an event of our own               deliver, then PUBLISH
  a handshake has its snapshot      correct it, send READY, index it (7.5)
  a connection closed or resumed    spec 01
```

Failing to write to one connection must not stop the delivery to the others.

---

## 8. `dispatch.ts`, function by function

### 8.1 Plain publishers

These only publish. Nothing changes in Node, nothing special in Rust. Section 9
has their shapes.

`messageCreate`, `messageUpdate`, `messageDelete`, `messageDeleteBulk`,
`messagePollUpdate`, `channelPinsUpdate`, `reactionAdd`, `reactionRemove`,
`reactionRemoveAll`, `channelUpdate`, `channelDelete`, `guildUpdate`,
`guildMemberUpdate`, `guildRoleCreate`, `guildRoleUpdate`, `guildRoleDelete`,
`guildEmojisUpdate`, `guildStickersUpdate`, `stageParticipantsUpdate`,
`typingStart`, `poke`, `pokeState`, `presenceUpdate`, `userUpdate`,
`dmStreakUpdate`, `dmPetUpdate`, `achievementUnlock`, `dmSettingsUpdated`,
`dmChannelUpdated`, `channelAck`, `familyRequestCreate`, `familyFlagCreate`,
`familySupervisionUpdate`, `messageDelivered`, `messageViewed`,
`messageExpiry`, `voiceStateUpdate`, `voiceStateUpdateToUser`. So does
`S/events.ts` (`publishEventCreate/Update/Delete`), which calls the bus itself.

### 8.2 Functions that read or change the registry

| Function (G/dispatch.ts) | Node without sockets | Rust on receipt |
| --- | --- | --- |
| `userJoinedGuild` :582 | registry call does nothing; the three publishes are unchanged. The route still computes `viewableChannelIds` | `guild_add` |
| `userLeftGuild` :624 | same | `guild_remove` |
| `guildDeletedBroadcast` :838 | same; the loop over `memberIds` does nothing | `guild_drop` |
| `dmSubscribeRecipients` :708, `dmChannelCreated` :691 | same | `dm_add` |
| `dmChannelClosedForUser` :782 | same | `dm_remove` |
| `forceDisconnectUser` :1333 | same | 7.3 |
| `applyGuildPermissionChange` :1462, `applyMemberRoleChange` :1434 | **returns early** when nobody is connected here: publishes the signal, runs no query [P1], and **skips the voice eviction** | 7.2 |
| `refreshUserViewableChannels` :1120, `applyGuildPermissionChangeLocal` :1480 | never get past their first check | 7.2 |
| `initInternalDispatchBus` :1403, `shutdownInternalDispatchBus` | not needed: no signal concerns a process without sockets | |

### 8.3 Work Node does only for people connected to it

With no sockets in Node, each of these silently stops. This is the complete
list for `dispatch.ts`, the routes and the services. The gateway's own work at
connect and disconnect is in 8.4. The changes work in both modes, so they can go
in before the split.

| # | Where | What stops | Smallest change |
| --- | --- | --- | --- |
| 1 | G/dispatch.ts:1206-1259 | someone who loses a channel they are in voice in is no longer removed from voice (row, LiveKit, broadcast) | do it in Node, from the database (below) |
| 2 | G/dispatch.ts:1261-1281 | `CHANNEL_DELETE` / `CHANNEL_CREATE` after a permission change | none, Rust does it (7.2) |
| 3 | R/admin.ts:783 `DELETE /users/:id`; R/users.ts:2955 `DELETE /@me` | the deleted account's sockets are **not closed** and keep getting every message: the snapshot still holds all its servers. Both loop over the local registry only, so this is already broken with two Node replicas | replace the loop by `dispatch.forceDisconnectUser(id)` |
| 4 | R/messages.ts:1518 `registry.hasLiveConnection(other)` | "Delivered" never appears live in 1:1 DMs; only the recipient's next reconnect stamps it | publish `_zk.internal.dm_delivery` right after `messageCreate` (below) |
| 5 | R/auth.ts:1109-1130 `POST /disconnect-beacon` | a closed tab whose socket the browser leaves open stays online until the heartbeat check (over 40 s) | publish `_zk.internal.session_disconnect` instead of everything after the session lookup |
| 6 | S/metrics.ts:194-195 `connections`, `onlineUsers` | both read 0 on the admin page and in `/metrics` | read them from Redis (below) |
| 7 | R/users.ts:476 `PATCH /@me` with `status` | works through Redis, except when Redis fails | section 10 |

**Item 1, eviction in Node.** Publish the signal first, so that a failure here
cannot hold it back. Then:

```text
in_voice = SELECT user_id, channel_id FROM voice_states WHERE guild_id = $1
           (for a single member: AND user_id = $2)
nobody: done                                   -- the usual case, one query
view = listViewableGuildChannelIdsForUsers(guild, users in in_voice)
for each (user, channel): if channel is not in view(user)
                          and channel is not guilds.afk_channel_id:
    the existing eviction block, unchanged:
      evictFromVoiceInGuild(user, guild)       -- DELETE … RETURNING, LiveKit removeParticipant
      if it returned a row:
        delete stage_participants (channel, user)
        VOICE_STATE_UPDATE, audience guild, leftVoiceStateDTO
        STAGE_PARTICIPANTS_UPDATE if a stage row was deleted
```

- The audience is `guild` on purpose: the person has just lost the channel, so
  a `channel` audience would not reach them.
- The AFK channel is left out because the AFK sweep parks people there without
  asking whether they can see it. Today such a person is not evicted either.
- This is better than today. Today someone whose app is offline but who is still
  talking is missed [P8].
- Stage listeners have no `voice_states` row, so they are not evicted, today or
  with this change. Existing gap.

**Item 4, delivery stamp in Rust.** On `dm_delivery`, if `recipientId` has at
least one live socket (a ghost does not count: it may never read the frame):

```sql
SELECT dm_read_receipts_enabled FROM users WHERE id = $recipient LIMIT 1;  -- no row: true
UPDATE messages SET delivered_at = $now
 WHERE id = $message AND delivered_at IS NULL
   AND (author_id <> $recipient OR author_id IS NULL)
RETURNING id;
```

If a row came back and receipts are on, publish `MESSAGE_DELIVERED` to
`authorId` (shape in section 9). The stamp is written even when receipts are
off (S/dms.ts `markMessageDelivered`). Node sends the signal only for channels
of type `dm`, never `group_dm`, and only when there is another recipient. It
works with several gateways too: `delivered_at IS NULL` lets one win. A lost
signal costs nothing: the recipient's next IDENTIFY stamps it.

Spec 04 (13.3, point 5) offers another way: a count of live sockets in the
Redis presence entry, read by Node. That keeps the SQL in Node, but an entry is
only rewritten 5 s after a socket closed, so a message sent in that time would
be marked delivered although nobody got it. The gateway would have to rewrite
the entry at every close.

**Item 6, counts.** Every 15 s the service writes

```text
HSET zekktris:gateway:stats <instance id> {"c":<sockets>,"u":<users>,"t":<epoch ms>}
PEXPIRE zekktris:gateway:stats 90000
```

Node adds up the fields with `t` younger than 45 s. `c` counts open sockets,
those still before IDENTIFY included, ghosts excluded. `u` counts accounts with
at least one open authenticated socket (G/registry.ts:538-557). On a clean stop
the service deletes its field. `redis.healthy` keeps working: it pings the
publisher.

### 8.4 Work the gateway folder does at connect and disconnect

Listed so that nobody loses them. They belong to specs 04 and 05.

| Where | What |
| --- | --- |
| G/connection.ts:265 | at every IDENTIFY (not RESUME): `syncAndNotifyAchievementsThrottled(userId)`. Large Node code. Rust has to ask Node (open question 1) |
| G/server.ts:770-813 | at IDENTIFY: stamp pending DM deliveries and send `MESSAGE_DELIVERED` per author and channel |
| G/server.ts:208-378 | 45 s after a user's last socket closed: ask LiveKit whether they are still in the call; if not, leave voice, write the call record, clear stage rows, broadcast |
| G/presence.ts, G/server.ts:129-157 | heartbeat every 15 s, sweep every 30 s, reset at boot, presence recompute at connect, close and activity change |

[critic] **Settled by spec 05 (3.4 to 3.6, 5, 7): no HTTP call.** The gateway notes
the work in `zekktris:gateway:gone` and `zekktris:gateway:achievements`, and the API
works both off. The rest of this section is the older proposal.

The first and the third need Node code (achievements, the call record, LiveKit).
The bus is the wrong way to ask for it: a pub/sub message reaches every Node
replica or none, and these jobs must run once and survive a Node restart. The
smallest thing that does is an HTTP call from Rust to the API with a shared
secret, answered when the job is done, retried by Rust when it matters (the
voice cleanup) and not when it doesn't (achievements). Caddy forwards only
`/api/*`, `/cdn/*`, `/health` and `/gateway` to the API (ops/Caddyfile), and
only Caddy's ports are published (docker-compose.yml). So a path outside those
is not reachable from the internet. Check the secret all the same.

---

## 9. Every event

Audience ids come from the publisher; the gateway never derives them from `d`.
"DTO" = an object built by a function in `apps/api/src/lib/dto.ts`, camelCase,
opaque to the gateway. Everything else is spelled out with its keys in order.
In the spelled-out shapes ids are strings and numbers are integers. Times are
`Date.toISOString()`: UTC, always three decimals, always `Z`, microseconds cut
off, not rounded. "Source" is a line of G/dispatch.ts unless it names a file.

| Event | Audience | `d` | Source |
| --- | --- | --- | --- |
| `MESSAGE_CREATE` | channel | MessageDTO; a person's own send adds `nonce` and maybe `attemptId` at the end | 42 |
| `MESSAGE_UPDATE` | channel | MessageDTO (edit, pin, poll vote, link preview) | 50 |
| `MESSAGE_DELETE` | channel | `id, channel_id, guild_id` | 58 |
| `MESSAGE_DELETE_BULK` | channel | `ids[], channel_id, guild_id` (up to 1000 ids) | 105 |
| `MESSAGE_POLL_UPDATE` | channel | `poll_id, message_id, channel_id, guild_id, closed_at` | 77 |
| `MESSAGE_REACTION_ADD`, `_REMOVE` | channel | `message_id, channel_id, guild_id, user_id, emoji` | 147, 167 |
| `MESSAGE_REACTION_REMOVE_ALL` | channel | `message_id, channel_id, guild_id`, plus `emoji` when only one emoji was cleared | 187 |
| `CHANNEL_PINS_UPDATE` | channel | `channel_id, guild_id, last_pin_timestamp` | 127 |
| `CHANNEL_CREATE` | user (DM opened) | ChannelDTO of that person | 691 |
| | *made by the gateway*, one connection | 7.2, guild channels | 1279 |
| `CHANNEL_UPDATE` | channel (guild), dmRecipient (DM) | ChannelDTO | 219, 828 |
| `CHANNEL_DELETE` | channel (guild) | ChannelDTO; for the children of a deleted channel `id, guild_id, type` with type `public_thread` | 234 |
| | user (DM closed) | ChannelDTO | 792 |
| | *made by the gateway*, one connection | `id, guildId` | 1264 |
| `GUILD_CREATE` | user | GuildDTO | 612 |
| `GUILD_UPDATE` | guild | GuildDTO | 254 |
| `GUILD_DELETE` | user (left), guild (deleted) | `id` | 636, 839 |
| `GUILD_MEMBER_ADD`, `_UPDATE` | guild | GuildMemberDTO | 613, 260 |
| `GUILD_MEMBER_REMOVE` | guild | `guild_id, user_id` | 628 |
| `GUILD_ROLE_UPDATE` | guild | RoleDTO | 270 |
| `GUILD_EMOJIS_UPDATE` | guild | `guild_id, emojis[]` | 293 |
| `GUILD_STICKERS_UPDATE` | guild | `guild_id, stickers[]` | 304 |
| `STAGE_PARTICIPANTS_UPDATE` | channel | `guild_id, channel_id, participants[]` | 321 |
| `SCHEDULED_EVENT_CREATE`, `_UPDATE` | channel if the event is held in one, else guild | ScheduledEventDTO | S/events.ts:149, 164 |
| `SCHEDULED_EVENT_DELETE` | same | `event_id, guild_id` | S/events.ts:179 |
| `TYPING_START` | channel | `channel_id, guild_id, user_id, timestamp` (whole seconds, a number) | 353 |
| `PRESENCE_UPDATE` | presence | `user_id, status`, completed at delivery (section 6) | 432 |
| `USER_UPDATE` | multiUser (the person's guilds; themselves and DM peers) | `user: {id, username, display_name, avatar_url, bio, custom_status, status}` | 506 |
| `CHANNEL_ACK` | user | `channelId, lastMessageId, mentionCount` | 864 |
| `VOICE_STATE_UPDATE` | channel; user (straight to the other side of a 1:1 call); guild (eviction, 8.3) | `userId, channelId, guildId, sessionId, selfMute, selfDeaf`, plus `moved: true` when the server moved them. `channelId: null` = left | 1028, 1071, 1235 |
| `POKE` | channel (DM) | `channel_id, poke_type, emoji, initiator_id, initiator_name, id, created_at` | 378 |
| `POKE_STATE` | user | `channel_id, pending` (object or null) | 420 |
| `DM_SETTINGS_UPDATE` | channel (DM) | `channelId, ttlSecondsAfterRead` | 807 |
| `DM_STREAK_UPDATE` | users (both) | `channel_id, streak` | 724 |
| `DM_PET_UPDATE` | users (both) | `channelId, pet` | 741 |
| `ACHIEVEMENT_UNLOCK` | user | `id, name, description, marker` | 756 |
| `MESSAGE_DELIVERED` | user (the author) | `channel_id, message_ids[], delivered_at` | 947 |
| `MESSAGE_VIEWED` | user (the author) | `channel_id, message_ids[], viewed_at` | 965 |
| `MESSAGE_EXPIRY` | user | `channel_id, expiries: [{id, expires_at}], server_now` | 995 |
| `FAMILY_REQUEST_CREATE` | users (parents) | `childId, childName, kind, label` | 875 |
| `FAMILY_FLAG_CREATE` | users (parents) | `childId, childName, matchedWord, direction` | 897 |
| `FAMILY_SUPERVISION_UPDATE` | user (the child) | `restrictions, supervised, isMinor, restrictedHeavily, blockedGuildIds` | 929 |
| `READY`, `RESUMED` | never on Redis: written to one connection | specs 03 and 01 | G/server.ts:723, 995 |

`guild_id` is `null` for DM channels wherever it appears next to a channel.

Defined but never published by any code: `GUILD_MEMBERS_CHUNK`, `GUILD_BAN_ADD`,
`GUILD_BAN_REMOVE`, `GUILD_ROLE_CREATE`, `GUILD_ROLE_DELETE`,
`RELATIONSHIP_ADD`, `RELATIONSHIP_UPDATE`, `RELATIONSHIP_REMOVE`.

The naming is mixed for historical reasons (snake_case and camelCase, sometimes
in one family). Installed apps decode exactly these keys. Never normalise.

The callee of a 1:1 call gets each `VOICE_STATE_UPDATE` twice, once through the
DM channel and once directly. Keep both. The direct one is the ring that
arrives even if the DM is missing from the snapshot (G/dispatch.ts:1059-1073).

---

## 10. Everything outside the gateway folder that asks about connections

| Where | Asks | With the sockets elsewhere |
| --- | --- | --- |
| R/admin.ts `DELETE /users/:id` | `registry.byUserId` | 8.3 item 3. Close reason becomes `account disabled`; apps don't show it |
| R/users.ts `DELETE /@me` | `registry.byUserId` | same |
| R/messages.ts, DM send | `registry.hasLiveConnection` | 8.3 item 4 |
| R/auth.ts `/disconnect-beacon` | `registry.byUserId` by `authSessionId`; `presence().recompute` | 8.3 item 5 |
| S/metrics.ts | counts; `eventBus().health()` | 8.3 item 6 |
| R/users.ts `PATCH /@me {status}` | `presence().recompute(userId, {broadcast:'always'})` | works unchanged while Redis answers: Node has nothing to add and sums the Rust service's entries (spec 04, 13.1). Two conditions, next paragraphs |
| index.ts:113, 766 | `attachGateway`, `detachGateway` | not called in the new mode |
| index.ts:772 | `shutdownPresence` | does nothing without entries of its own; leave it |
| startup-checks.ts:300-311 | publishes a `READY` probe on the bus for user 0 | harmless: it runs on the in-memory bus, before the Redis one is set |
| S/events.ts:150-185 | publishes on the bus itself | works unchanged |
| R/admin.ts (ban, sign-out, password reset), R/auth.ts (reset), R/users.ts (password change, session revokes) | `forceDisconnectUser` | works unchanged |

Nothing else in `routes/`, `services/`, `lib/` or `middleware/` asks who is
connected. Push, bots and the voice monitor decide from the database.

**`presence()` when Redis fails.** Node then falls back to its own view
(G/presence.ts:652-656), which without sockets is "nobody connected". A status
change during a Redis hiccup would write `offline` for someone who is online
and tell everyone. Change: when Node holds no sockets, a recompute that could
not read Redis must leave the row alone and return its status (spec 04, 13.3).

**`presence()` right after a connect.** An app may change its status as soon as
it has READY. The service must have written its presence entry to Redis
**before** it sends READY, or Node's recompute sees nobody and writes `offline`
for a moment. In one process this window did not exist.

---

## 11. Node's start and stop in the new mode

The mode needs a switch (a setting such as `GATEWAY=external`) that:

1. refuses to start without `REDIS_URL`;
2. skips `attachGateway()`. That also stops Node's presence beat, sweep and boot
   reset, which must not run there any more (spec 04, 13.3);
3. makes the bus publish-only. Today `createRedisEventBus` also subscribes, and
   Node would parse every presence message the gateway sends, for nobody;
4. **creates the bus and waits until its publisher is ready before `serve()`.**
   Today the HTTP server starts first (index.ts:75, bus at :96). Requests
   answered in between publish into the in-memory bus, where after the split
   nobody listens;
5. **closes the bus after the HTTP server has drained.** Today `shutdown()`
   closes the bus first (index.ts:780) and then waits for running requests
   (:799). That was harmless while the sockets had just been closed. After the
   split the sockets stay open, and the last requests of every deploy would
   change data without telling anyone;
6. [critic] **creates the presence engine at the start and waits for it**:
   `await presence().whenReady()` before `serve()`. Today only `attachGateway()`
   creates it early. Otherwise the first status change after every API restart
   does; its Redis client refuses commands until it is connected, so the API sees
   nobody connected, writes `offline` for someone who is online and tells
   everyone. A moment later it corrects itself, unless connecting to Redis takes
   longer than that write (`probes/07-critic/engine_first_use.db.test.ts`);
7. [critic] starts the two jobs of spec 05 (3.6 and 5), in both modes.

Caddy must send `/gateway` to the Rust service instead of `api:3000`
(ops/Caddyfile, `handle @gateway`).

---

## 12. When messages are lost

Redis pub/sub keeps nothing. A message published while nobody is subscribed is
gone.

### 12.1 The Rust service restarts

All sockets close. Node stays up, so REST calls go on and their events vanish.

- Apps reconnect after 1 to 1.5 s, doubling to 30 s. Their RESUME is refused
  (the buffers died with the process), they IDENTIFY on the same socket and get
  READY. On any READY after their first, web (`readyOnceRef`) and iOS
  (`didInitialReady`) reload servers, DMs, read markers, the open conversation
  and its members over REST; Android does it on every READY (`onReady`). Read in
  the clients' code. So events about stored state heal.
- Lost for good are only moments: typing, the toast of an achievement, a poke
  or a family request. Pokes and achievements also went out as pushes, and the
  stored state shows them.
- Signals lose nothing: there was no snapshot to change, and IDENTIFY checks
  the session, the ban and the membership again.
- **Subscribe first, listen second.** Accept sockets only after Redis has
  confirmed the `SUBSCRIBE`. Otherwise an app loads its snapshot, misses what
  follows and has no way to know.
- Pending 45 s voice evictions are forgotten, as in Node today. People who
  closed their app during the restart stay listed in voice. Better: at boot,
  start that timer for every user in `voice_states` and `stage_participants`,
  and let their reconnect cancel it (spec 05).

This is no worse than a Node restart is today.

### 12.2 Redis goes away, or drops one of the two, while sockets are open

This is new. Today a single Node server delivers from memory and does not
notice. After the split:

- nobody gets live events. The open conversation heals within 3 s, because all
  three apps poll it. Unread marks, lists and everything else stay wrong, with
  no reconnect to repair them;
- a kick, a role change or a ban made in that time never reaches the sockets.
  The person keeps reading until their app happens to reconnect.

Two connections can fail independently: Redis to Rust (we see it) and Node to
Redis (we don't).

### 12.3 What needs more than fire-and-forget

Events themselves don't: they are hints about stored state. Three things do.

**A. Noticing a gap.** Add two small things to Node's bus:

- a key `n` in the message: a counter per process, starting at 1, raised for
  every event handed to the bus, **also for those it drops** while Redis is
  away. Old readers ignore it.
- `_zk.internal.tick` every 5 s, so that a quiet server is checked too. A tick
  carries the `n` of the last event (0 before the first) and does **not** raise
  it. Otherwise every lost tick would look like a lost event and make everyone
  reload.
- one more tick when the process stops, with `d` = `{"last":true}`: its goodbye.
  It comes after everything the process had under way, and nothing follows it.

The service keeps the last `n` per `i`:

| Seen | Meaning |
| --- | --- |
| an event with last + 1, or a tick with last | fine |
| an event with last or lower | a duplicate (2.8): drop it |
| an event above last + 1, or a tick above last | gap |
| an unknown `i`, first heard within 15 s of our first `SUBSCRIBE` | a process that was there before us: start counting from this `n` |
| an unknown `i` later than that: an event with 1, or a tick with 0 | a new process, fine |
| an unknown `i` later than that, with any higher number | gap: its first events did not reach Redis |
| after our own reconnect: every known `i` is heard within 15 s without a gap | nothing was missed, do nothing |
| after our own reconnect: a known `i` stays silent for 15 s | assume a gap |
| a goodbye | check its number like any tick, then forget this `i` |
| a known `i` is silent for 30 s without a goodbye | assume a gap, and forget it |
| no `n` at all | an old Node: assume a gap after each reconnect of ours, notice nothing else |

Why silence is a gap [review, 2026-12-23]: a process that is killed between the
commit of a ban and its announcement leaves someone reading, and no number is
missing. An update of a Node from before the goodbye costs one reload.

The service counts and ticks its own publishes in the same way, and says goodbye,
for other gateways.

**B. Repairing after a gap.** In this order (handshakes in flight read their
snapshot again before they are indexed):

1. drop all ghosts, so nobody resumes across the hole;
2. check every live connection's session and ban (query below), close the bad
   ones with 4004;
3. reload guilds, DMs and views for all connected users, in batches, and swap
   them in. A signal that arrives while a user's snapshot is being read has to be
   applied after it: treat the user like a handshake in flight (7.5);
4. send every live connection a fresh `READY` (spec 03, with the connection's own
   `session_id`) as an ordinary dispatch frame, at the pace of a restart (spec
   04, 16.4 d), because each one makes the app reload over REST. All three apps
   treat a second READY as "reload everything", whether or not the socket
   changed: run for the web client [P10], read in the code of the iOS and
   Android apps. Test those two before relying on it. No app reacts to op 5
   except Android, so this is the only way to ask for a reload without closing
   the socket. The fallback is to close with 4000 and refuse the RESUME.

**C. A safety net for sign-outs and bans.** Every 60 s, in batches of 1000:

```sql
SELECT x.id FROM unnest($1::bigint[]) AS x(id)          -- auth_session_id of live connections
  LEFT JOIN sessions s ON s.id = x.id
  LEFT JOIN users u ON u.id = s.user_id
 WHERE s.id IS NULL OR s.revoked_at IS NOT NULL OR u.deleted_at IS NOT NULL
    OR (u.banned_at IS NOT NULL AND (u.banned_until IS NULL OR u.banned_until > now()));
```

Close those with 4004. This is the rule IDENTIFY uses (G/server.ts:608-657; it
doesn't look at `sessions.expires_at` either). It does not depend on any message
arriving. It also closes a hole Node has today: `/auth/logout` and the
stolen-refresh-token revoke end the session without closing its socket (open
question 5).

A, B and C are needed before real users move over. An optional step after that:
Redis Streams instead of pub/sub (`XADD … MAXLEN ~`, `XREAD` from the last id).
Then a lost connection between Redis and Rust loses nothing and B becomes rare.
It is a small change in `fanToRedis`, but Node replicas that still hold sockets
could not listen any more.

---

## 13. Do not copy

| Node today | Do instead | What apps depend on |
| --- | --- | --- |
| peers keep delivering while a refresh runs [P2] | the barrier, 7.2 | the first message of a new channel arrives |
| refresh results applied to someone who left meanwhile [P3] | check the guild first | nothing |
| a failed refresh leaves the old view for good | retry | nothing |
| two refreshes of one guild race, the older read can win | the two numbers of 7.2 | nothing |
| a joiner keeps the channel list Node read before a change that ran at the same time | rule 3 of 7.2 | nothing |
| signals during IDENTIFY are lost | 7.5 | nothing |
| presence repeats to whole guilds, and in replay buffers | 6.1 | the newest status; web needs the frame of the guild whose list is open |
| view computed per user, per channel, per override | users with the same roles and no override of their own have the same view: compute it once per role set | nothing |
| `CHANNEL_DELETE` of a refresh has no `type` | **proposed, not decided** (open question 3): `{"id":"302","type":"guild_text","guildId":"201"}`. Android's channel model requires `type`, fails to decode Node's frame and leaves a channel that was just made private on screen (`Channel` in data/model/Models.kt, `"CHANNEL_DELETE"` in AppStore.kt; read, not run). Web reads only `id` and `guildId`, and in iOS `type` is optional. For a channel whose row is gone use `guild_text`. Until decided, send Node's bytes | Android needs `type` |
| `users` audience checked with a linear search per connection | not needed: the candidates are exact | nothing |

Costs that grow with the size of a guild but not with its square: `TYPING_START`,
`GUILD_MEMBER_ADD` and `_UPDATE`, `USER_UPDATE`, and the `CHANNEL_CREATE` of each
new thread. Keep them.

Copy although it looks wrong:

- the dead channel id that stays in views (7.4);
- sessions that stay resumable after a forced close (7.3);
- `dm_add` before every message (7.1);
- the double `VOICE_STATE_UPDATE` (9);
- the child `CHANNEL_DELETE` with `guild_id` instead of `guildId`. All three apps
  look for `guildId`, so none takes the thread off its list; web and iOS only
  drop its cached messages. It is Node's payload: pass it on, fix it in Node
  (R/channels.ts, `DELETE /:channelId`).

Node paths that change membership and send **no** signal. The Rust service
cannot repair these; they behave as today:

- a parent approves a child's request to join a server (S/supervision.ts
  `approveRequest`): the child's open apps see nothing of the server until they
  reconnect. Node should call `userJoinedGuild` as the invite route does;
- deleting an account or a bot, and the inactivity sweep: members are removed
  without `GUILD_MEMBER_REMOVE`.

---

## 14. Tests on top of spec 06

Spec 06 covers delivery (6.E), signals (6.F), races (6.H) and Redis trouble
(6.N). These come from this file and are not there:

1. **The fixture.** Run all 22 cases of `fanout-vectors.json`: same population,
   feed `redis`, compare `frames` byte for byte, `closed` and `after`. (The
   messages have no `n`, so they also cover an old Node.) The two
   presence cases pin the shape of the frames; whom to tell follows spec 04.
2. **First message of a new channel.** Publish a guild signal and, right behind
   it, `MESSAGE_CREATE` in a channel created just before, with the database
   slowed by 100 ms. Expect `CHANNEL_CREATE`, then `MESSAGE_CREATE`. Node fails
   this.
3. **Role change, then kick**, back to back. Expect no `CHANNEL_CREATE` after
   `GUILD_DELETE`. Node fails this.
4. **Channel deleted with two people in voice.** Everyone who saw the channel
   gets `CHANNEL_DELETE` and both `VOICE_STATE_UPDATE`s.
5. **Voice move between two servers**, seen by a member of both, while a refresh
   of the first is running. "Left" arrives before "joined".
6. **Overdue refresh.** The database hangs for 3 s during a role change. Other
   guilds are quiet for at most 500 ms, and the change is applied afterwards.
7. **Duplicate.** The same Redis message twice with the same `n`: one frame.
8. **Gap.** Cut Redis for 5 s with sockets open, ban one person meanwhile,
   restore it. Their socket closes, the others get a READY, nobody resumes
   across the hole.
9. **No gap.** Cut Redis for 12 s, so that two ticks are lost, with no event
   meanwhile. No READY is sent.
10. **Eviction without a gateway.** Stop the gateway, hide a voice channel from
    someone who is in it. Node removes them.
11. **Port the model** (`barrier_model.py`) as a property test against the real
    delivery loop with a fake database whose answers can be delayed. Keep the
    switched-off variants: they show that the test can fail.
12. **Node deploy.** Stop Node while a slow request is running that will send a
    message. The message still reaches the sockets.

---

## Appendix A. Who can view a channel

Used by the refresh and by IDENTIFY; spec 03 has the same rules. Source:
S/permissions.ts `listViewableGuildChannelIdsForUsers`,
packages/shared/src/permissions.ts.

Permission bits are 64-bit integers. Needed here: `ADMINISTRATOR` = bit 0,
`VIEW_CHANNEL` = bit 1, `MANAGE_CHANNELS` = bit 10.
`has(p, bit) = p has ADMINISTRATOR, or p has bit`.

```text
roles = rows of roles for the guild; everyone = the role whose id is the guild id (missing: 0)

view(user):
  no guild row or no guild_members row        -> empty
  base = everyone.permissions | OR of the permissions of the user's roles
  owner, or base has ADMINISTRATOR            -> every channel read (categories and threads too)

  for each channel c, except public_thread with a parent:
    p = base
    if c.parent_id is set: tier(p, overrides of the parent)     -- [critic] deleted parents too
    tier(p, overrides of c)
    c is visible if has(p, VIEW_CHANNEL)
  each public_thread with a parent is visible if its parent is

  -- categories
  for each visible channel that is not a category: its parent, if it was read, becomes visible
  unless has(base, MANAGE_CHANNELS):
    a category with no visible child is not visible

tier(p, overrides):                            -- in this order
  the override of role = guild id:  p = (p & ~deny) | allow
  all overrides of the user's roles, folded:   p = (p & ~(OR of deny)) | (OR of allow)
  the override of member = user id:  p = (p & ~deny) | allow
```

- An override can grant `ADMINISTRATOR`, and `has` then says yes to everything.
  Keep the bit in `p`.
- [critic] Overrides of a deleted parent category **do** count (`withParents`,
  S/permissions.ts:563-565). This text said the opposite, and that rule shows a
  private channel left behind in a deleted category to everyone: vector
  `child_of_a_deleted_category` (`probes/07-critic/appendix_a.out`). Use the code of
  spec 03, 6.3 for both the refresh and IDENTIFY.
- `target_type` is `role` or `member`.
- The result depends only on the owner flag, the set of role ids and the user's
  own member overrides.

## Appendix B. The channel object in `CHANNEL_CREATE`

For guild channels, keys in this order (lib/dto.ts `toChannel`). No other keys:
`restricted`, `recipients` and the `e2ee…` keys are for REST lists and DMs.

```json
{"id":"301","type":"guild_text","guildId":"201","parentId":null,"name":"general","topic":null,"position":0,"nsfw":false,"rateLimitPerUser":0,"voiceDisabled":false,"lastMessageId":"501","parentMessageId":null,"threadArchivedAt":null,"threadLastActivityAt":null,"threadAutoArchiveMinutes":null,"threadResolvedAt":null,"linkUrl":null,"createdAt":"2026-12-22T07:05:09.040Z"}
```

Ids are strings or null; `position`, `rateLimitPerUser` and
`threadAutoArchiveMinutes` are numbers (the last may be null). `type` is one of
`guild_text`, `guild_category`, `guild_voice`, `guild_stage`, `guild_forum`,
`guild_link`, `public_thread`.

## Appendix C. Numbers

| Value | Meaning | Source |
| --- | --- | --- |
| `zekktris:gateway` | bus channel | G/redis-bus.ts:38 |
| `_zk.internal.` | prefix of signals | G/registry.ts:588 |
| 1000 ms | publish timeout | G/redis-bus.ts:333 |
| 4004 `account disabled` | forced disconnect | G/dispatch.ts:1320 |
| 1000 `page hide beacon` | closed tab | R/auth.ts |
| 60 s | life of a ghost | G/resume.ts:46 |
| 1024 frames, 3 min, 256 KiB | replay buffer | G/resume.ts:29-41 |
| 45 s | age at which a Redis presence entry is stale | G/presence.ts:161 |
| 500 ms, 250 ms to 5 s | **new**: refresh deadline, refresh retry | 7.2 |
| 5 s, 15 s, 30 s, 60 s | **new**: tick, silence after a reconnect, silence without a goodbye, session check | 12.3 |
| 60 s | **new**: how recent a change makes the list of a `guild_add` doubtful | 7.2 |
| 5 min | **new**: how long the last viewability signal of a guild is remembered | 7.5 |
| 15 s, 45 s, 90 s | **new**: stats written, stale, expired | 8.3 |

## Appendix D. Who sends the signals

Every call outside the gateway folder, listed by a script on 2026-12-22 at 08:02. The
lines drift, the routes don't.

| Function | Signal | Called from |
| --- | --- | --- |
| `userJoinedGuild` | `guild_add` | R/discovery.ts: 138 `POST /guilds/:guildId/discovery/join`; R/guilds.ts: 247 `POST /`, 404 `POST /import`, 459 `POST /:guildId/bots`; R/invites.ts: 89 `POST /:code` |
| `userLeftGuild` | `guild_remove` | R/guilds.ts: 975 `POST /:guildId/leave`, 1262 `DELETE /:guildId/members/:userId`, 1565 `PUT /:guildId/bans/:userId`, 2225 `PATCH /:guildId/reports/:reportId` |
| `guildDeletedBroadcast` | `guild_drop` | R/admin.ts: 1818 `DELETE /guilds/:id`; R/guilds.ts: 779 `DELETE /:guildId` |
| `dmChannelCreated` | `dm_add` | R/dms.ts: 84 `POST /` |
| `dmSubscribeRecipients` | `dm_add` | R/dms.ts: 358 `PATCH /:channelId/settings`; R/messages.ts: 1435 `POST /:channelId/messages`; S/pets.ts: 547 `announce` |
| `dmChannelClosedForUser` | `dm_remove` | R/dms.ts: 222 `DELETE /:channelId` |
| `applyGuildPermissionChange` | viewability, scope `guild` | R/channels.ts: 229 `PATCH /:channelId`, 455 `PUT /:channelId/permissions/:targetId`, 500 `DELETE /:channelId/permissions/:targetId`, 536 `DELETE /:channelId/permissions`, 672 `POST /:guildId/channels`, 837 `PATCH /:guildId/channels/positions`; R/guilds.ts: 947 `POST /:guildId/transfer`, 1407 `PATCH /:guildId/roles/:roleId`, 1432 `DELETE /:guildId/roles/:roleId`; R/messages.ts: 3299 `POST /:channelId/messages/:messageId/threads`, 3420 `POST /:channelId/posts` |
| `applyMemberRoleChange` | viewability, scope `user` | R/guilds.ts: 1170 `PATCH /:guildId/members/:userId`, 2470 `PUT /:guildId/members/@me/roles/:roleId`, 2503 `DELETE /:guildId/members/@me/roles/:roleId`; R/messages.ts: 2709 `PUT /:channelId/messages/:messageId/reactions/:emoji/@me`, 2770 `DELETE /:channelId/messages/:messageId/reactions/:emoji/@me` |
| `forceDisconnectUser` | `force_disconnect` | R/admin.ts: 705 `POST /users/:id/ban`, 1180 `POST /users/:id/password-reset`, 1741 `POST /users/:id/logout`; R/auth.ts: 1444 `POST /reset-password`; R/users.ts: 987 `POST /@me/password`, 1247 `DELETE /@me/sessions`, 1278 `DELETE /@me/sessions/:id` |

## Open questions

1. **How does Rust ask Node to do work** (achievements at IDENTIFY, the voice
   cleanup 45 s after the last socket)? [critic] Answered by spec 05, 3.4: through
   Redis. The older recommendation: the internal HTTP call of 8.4. The alternative is to port both. Spec 04 asks the same about the voice
   cleanup.
2. **Pub/sub with gap detection (12.3), or Redis Streams from the start?**
   Recommended: pub/sub first, because it also works while Node replicas still
   hold sockets.
3. **May a refresh's `CHANNEL_DELETE` carry `type`** (section 13)? It fixes
   Android and would be the only frame that differs from Node on purpose.
4. **Will Node and Rust hold sockets at the same time during the move?** If
   yes: the Rust service must publish its own events to Redis and Node must keep
   its subscriber (spec 04, 13.4).
5. **May signing out also close the socket** (`/auth/logout`, stolen refresh
   token)? The check in 12.3 C does it within a minute; Node leaves such sockets
   open. Recommended: yes. REST already refuses a revoked session at once (Redis
   blacklist, auth/session-blacklist.ts), and that is what brings an app back to
   its sign-in page. Only the socket goes on working today, so whoever stole a
   session keeps receiving messages.
