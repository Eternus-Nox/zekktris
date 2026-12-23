# 04. Online status (presence)

What the gateway must do so that everyone sees the right status dot. Written from the code at commit `4efeece6` plus the
working tree of 22 December 2026. Rules marked **checked** were run against the real code, not only read.

Vectors: `vectors/presence.json`, 201 of them, all produced by running the real code. Section 17 says what each group tests.

**Paths.** A bare name (`presence.ts:121`) is in `apps/api/src/gateway/`. `routes/…`, `services/…`, `lib/…`, `cluster.ts` and `index.ts`
are in `apps/api/src/`. `routes/`, `services/` and the apps are being edited, so go by the names when a line has moved. App files:
web `apps/web/src/`, iOS `ios-native/Zekktris/`, Android `android-native/app/src/main/kotlin/com/zekktris/`.

| Word | Meaning here |
|---|---|
| gateway | the new Rust service, which owns the WebSockets |
| API | the Node process, serving REST only |
| replica | any process that can hold sockets: a gateway, or an old Node API during the switch |
| status | `users.status`, the result everyone sees |
| pick | `users.chosen_status`, what the person chose in the status picker |
| others | everyone who may see a person's status, except that person's own devices |
| entry | one field of the person's Redis hash: one replica's count of their devices |
| hold | a device whose socket has closed but which still counts as connected for a while |
| announce | send a `PRESENCE_UPDATE` |
| old app | a client from before devices reported their activity |

[critic] marks what the review of 2026-12-22 changed (`07-critic.md`).

---

## 1. Summary and who runs what

No device sets a person's status. It is computed from the pick and from how many of their devices are connected and in use, on all
replicas together. `recompute` (section 4) is the only thing that writes `users.status` (presence.ts:38-49), apart from the boot reset
of a server without Redis and the creation of a bot.

| Job | Today | With the gateway |
|---|---|---|
| Recompute on connect, RESUME, op 3, close, end of the graces | the replica holding the socket | **gateway** |
| Beat every 15 s (9) | every replica | **gateway** |
| Sweep every 30 s (10.1) | the API that holds the leader lease | **gateway**, for itself; **off in the API** (13.3) |
| Boot sweep, re-arming re-checks (10.2) | every replica at boot | **gateway** |
| Removing entries at a stop (10.3) | every replica | **gateway**, better as a hand-over (16.4) |
| `last_seen_at` (11) | gateway code | **gateway** |
| `PATCH /users/@me {status}` (13.1) | API | **API** writes the pick and answers, the **gateway** announces |
| Page-hide beacon (13.3) | API closes its own sockets | **API** takes the request, the **gateway** closes the sockets |
| Reading `users.status` for REST answers, hiding the typing of invisible people | API | API |

Easiest to get wrong:

- Publish our own counts **before** reading the others' (4.5).
- A closed device stops counting as *in use* after 5 s but as *connected* only after 45 s (3, 6).
- Never take the API's leader lease (14.3), and switch the API's sweep off (13.3).
- Never deliver another process's announcement as it is; recompute the person and tell what the row says (13.2).
- Tell others about changes only (8.5). Today every connect is announced again, which costs the square of the people online.

---

## 2. Stored state

### 2.1 Postgres, table `users`

| Column | Type | Rule |
|---|---|---|
| `status` | `user_status` not null, default `'offline'` | the result |
| `chosen_status` | `user_status` not null, default `'online'` | the pick. CHECK `chosen_status <> 'offline'` (migration 0130) |
| `chosen_status_auto` | boolean not null, default false | an old app set `idle` by itself (5). CHECK `NOT chosen_status_auto OR chosen_status = 'idle'` (migration 0131) |
| `last_seen_at` | timestamptz, null | section 11 |

`user_status` is an enum: `online`, `idle`, `dnd`, `offline`, `invisible`. Rust drivers bind text, so write `$1::text::user_status`
(**checked**); with a plain `$1` the parameter has the enum type and binding a string fails.

There is no index on `status`. Don't add one: status is the most frequent write on this wide row, and with an index every change would
have to touch all indexes of the table.

### 2.2 Redis

One hash per person who has a device somewhere.

| | |
|---|---|
| Key | `zekktris:presence:u:` + user id in decimal (presence.ts:158, 172) |
| Field | the replica's instance id (14.1) |
| Value | JSON, below |
| Expiry of the whole hash | `PEXPIRE key 90000`, sent with every write of an entry (presence.ts:626, 709) |

The value (presence.ts:174-227). The writer puts the keys in this order and leaves out those marked *if > 0*:

| Key | Written | Meaning |
|---|---|---|
| `l` | always | connected devices, **held ones included** |
| `a` | always | how many of `l` are in use; settled holds are not counted here |
| `h` | if > 0 | settled holds |
| `ha` | whenever `h` is written, even as 0 | how many of `h` were in use when they left |
| `r` | if > 0 | how many of `a` still count while an automatic away stands (5) |
| `hr` | if > 0 | the same for `ha` |
| `g` | if > 0 | old apps that may have set Away by themselves, connected or in their resume window |
| `c` | [critic] by the gateway only, with `h` | when the held person's last socket closed, Unix ms (spec 05, 3.5: the API judges voice by it). Node's readers ignore it |
| `t` | always | when it was written, Unix time in ms (`Date.now()`) |

Examples: `{"l":1,"a":1,"r":1,"t":1790000000000}` one current app in use;
`{"l":1,"a":0,"h":1,"ha":1,"hr":1,"t":1790000000000}` the settled hold of a device that was in use;
`{"l":0,"a":0,"g":1,"t":1790000000000}` left by a graceful stop (10.3).

**Reading** (presence.ts:202-215, vectors `parseEntry`):

- `l`, `a` and `t` must be JSON numbers, otherwise the entry is unusable. Anything that isn't a JSON object is unusable too.
- `h`, `ha`, `r`, `hr`, `g` read as 0 when missing or not a number.
- Unknown keys are ignored (**checked**), so a later version may add some.
- JavaScript numbers are doubles, and a repeated key takes its last value. No writer produces fractions or repeats. Reading through
  `serde_json::Value` and `as_f64()` behaves the same; a derived struct with integer fields doesn't, it rejects both.

**Fresh or stale** (presence.ts:160-161, 642): fresh while `now - t <= 45000`, stale at 45001 ms, which is three missed beats. `now` is the
reader's clock, taken before the round trip. An entry from the future is fresh, so all hosts need the same time.

### 2.3 In memory, per person with a device here

- the live connections, each with its activity (7);
- detached connections in their 60 s resume window (they matter only for `g`);
- at most one hold: `{ active, reported, settled }`;
- timers: close grace, voice grace, re-check of an automatic away;
- a queue that runs this person's recomputes one at a time;
- flags: *published* (an entry of ours is in Redis), *degraded* (the last recompute ran without Redis), *remembered session* (5.4);
- new in the gateway, for the beat (16.5): [critic] the masked status and the pick that people here were last **told** about this person (at first what the row said
  when their first device connected). Not "the row as last read or written", as this said: a recompute in between reads the new row, tells nobody, and hides a change whose
  message was lost. In 200,000 random runs that left others with a wrong dot 13,221 times, this 0 times (`probes/07-critic/last_known_row.py`). Use the memory only to
  **add** an announcement, never to leave one out (8.5).

### 2.4 Constants

| | Value | Where |
|---|---|---|
| entry stale after | 45,000 ms | presence.ts:161 |
| hash expiry | 90,000 ms | presence.ts:626, 709 |
| beat / sweep | 15,000 / 30,000 ms | presence.ts:163, 165 |
| rounds per recompute | 4 | presence.ts:168 |
| sweep page; recomputes at once | 500; 8 | presence.ts:169-170 |
| block of the offline check | 1,000 | presence.ts:743 |
| close grace | 5,000 ms | server.ts:80 |
| voice grace | 45,000 ms, up to 40 repeats | server.ts:190, 195 |
| resume window, boot grace, re-check delay | 60,000 ms each | resume.ts:46, presence.ts:311-312 |
| op 3 window | 2,000 ms | types.ts:130 |
| wait for Redis at the start | 5,000 ms | presence.ts:326 |
| Redis command limit; Redis warnings | 2,000 ms; one per 60,000 ms | presence.ts:894, 670 |
| cluster lease / renewal | 30,000 / 10,000 ms | cluster.ts:39, 42 |

---

## 3. The pure functions

**Status from pick and counts** (presence.ts:121-126, vectors `effectiveStatus`):

```rust
fn effective(chosen: Chosen, live: i64, active: i64) -> Status {
    match chosen {
        Invisible => Status::Invisible,               // connected or not
        _ if live == 0 => Status::Offline,
        Online => if active > 0 { Status::Online } else { Status::Idle },
        Idle => Status::Idle, Dnd => Status::Dnd,     // device activity is ignored
    }
}
```

**Counts from a tally** (presence.ts:231-239, vectors `reduceTally`). A tally is a sum of entries: add up each letter over all replicas
first, then reduce.

```rust
let only_settled_holds = t.l == t.h;                  // also true when both are 0
View { live: t.l,
       active:   if only_settled_holds { t.ha } else { t.a },
       reported: if only_settled_holds { t.hr } else { t.r },
       legacy: t.g }
```

A settled hold keeps the person from reading offline, but its activity counts only when nothing else is connected on any replica.

**This replica's own tally** (presence.ts:362-374, vectors `ownEntry`):

1. At least one live connection: `l` = live connections, `a` = those in use, `r` = those in use that still count during an automatic
   away, `g` = old apps here, their resume-window ghosts included. A hold is ignored.
2. No live connection but a hold: `l` = 1. Not settled: `a` = 1 if it was in use, `r` = 1 if it was in use and `reported`. Settled:
   `h` = 1, `ha` and `hr` by the same two rules, `a` = `r` = 0. `g` as in 1.
3. Neither: everything 0, **`g` too**. Line 364 says that `g` counts a ghost; it does so only in cases 1 and 2 (**checked**).

The counts of the connections (registry.ts:487-511), over all connections of the person:

```
may_auto_away = !reports_activity && legacy_auto_away        // 5.1
if may_auto_away { legacy += 1 }                             // detached ghosts too
if detached { continue }
live += 1
if active { active_count += 1; if !may_auto_away { reported += 1 } }
```

**What others see** (presence.ts:582): `invisible` becomes `offline`, the rest is unchanged. Called *masked* below.

**The pick as the person's own apps are shown it** (lib/dto.ts:192-197, vectors `shownChosenStatus`): `online` when the pick is `idle` and
`chosen_status_auto` is true, otherwise the pick.

---

## 4. Recompute

`recompute(user, options)` returns the status, or nothing when it can't tell. It never passes an error to its caller
(presence.ts:387-398, 543-549).

| Option (presence.ts:135-156) | Set by | Effect |
|---|---|---|
| `always` | IDENTIFY, RESUME, status PATCH | announce even if nothing changed. The gateway replaces this: 8.5 |
| audience | IDENTIFY, RESUME | recipients already loaded, saves three queries |
| `after_server_loss` | the sweep | a server went away, not the person's devices |
| `recheck` | the re-check timer (5.4) | may end an automatic away with nothing else in use |
| `legacy_identified` | IDENTIFY of an old app that did not try RESUME first on that socket (server.ts:840) | ends an automatic away |

### 4.1 One queue per person

Recomputes of one person run one after another in the order they were asked for; different people are independent (presence.ts:390-398).
This is also the order of the announcements.

### 4.2 The steps

(presence.ts:400-550)

```rust
let new_session = o.legacy_identified || remembered_session.contains(user);       // once, before the loop
let mut wrote = None;
for _ in 0..4 {
    let view = cluster_view(user).await;                     // 4.3: publishes ours FIRST, then reads all
    let Some(row) = select_row(user).await? else { return None };
    let d = decide(&row, &view, &o, new_session, started_at.elapsed() >= 60 s);
    set_remembered_session(user, d.remember_session);
    if d.arm_recheck { arm_recheck(user) }                   // 5.4

    if !d.write {
        if o.always && wrote.is_none() { announce(user, d.status, d.shown).await }
        return Some(d.status);
    }
    if !compare_and_set(user, &row, &d).await? { continue }  // someone else wrote first: start over
    if d.stamp { stamp_last_seen(user).await }               // 11
    if d.status_changed || o.always { announce(user, d.status, d.shown).await }
    wrote = Some(d.status);                                  // go round again: read everything once more
}
warn!("presence: recompute did not settle"); return wrote;
```

A database error anywhere: log `presence: recompute failed`, return nothing.

This is Node's order. In the gateway, drop both `announce` calls and tell people once, at the end (8.5).

The decision as one pure function. The real engine, run on 6,720 combinations of row, counts, options, partial view, boot grace and
remembered session, gave the same status, pick, flag, stamp, frame, re-check and memory as this function every time (**checked**; 41 of
them are the vectors `recompute`).

```rust
fn decide(row: &Row, v: &View, o: &Options, new_session: bool, boot_grace_over: bool) -> Decision {
    let auto_away = row.chosen == Idle && row.auto;
    let over = auto_away && !v.partial && (
           (v.live == 0 && !o.after_server_loss)
        || (v.legacy == 0 && (v.reported > 0 || o.recheck) && !o.after_server_loss && boot_grace_over)
        || new_session);
    let chosen = if over { Online } else { row.chosen };
    let status = if auto_away && !over { effective(Online, v.live, v.reported) }
                 else                  { effective(chosen, v.live, v.active) };
    let status_changed = status != row.status;
    let there = |s: Status| s != Offline && s != Invisible;                     // as others see it
    Decision {
        status, chosen, status_changed,
        auto: row.auto && !over,
        write: status_changed || over,
        stamp: there(status) != there(row.status),
        shown: if auto_away { Online } else { row.chosen },
        arm_recheck: auto_away && !over && (o.after_server_loss || (o.recheck && v.partial)),
        remember_session: auto_away && v.partial && new_session,
    }
}
```

When an automatic away ends and the status stays the same, the row is written but nothing is announced unless `always` was asked for.

### 4.3 The counts over all replicas

One Redis transaction (presence.ts:616-657):

```
MULTI
HSET zekktris:presence:u:<id> <me> <entry>     when our l > 0
PEXPIRE zekktris:presence:u:<id> 90000         when our l > 0
HDEL zekktris:presence:u:<id> <me>             when our l = 0
HGETALL zekktris:presence:u:<id>
EXEC
```

Add to **our own in-memory tally** every other field that can be read and is fresh, then reduce. Our own field in the answer is skipped:
memory is newer.

An error, a timeout or an error reply inside the transaction means: use our own tally alone, mark the view `partial`, mark the person
degraded (9 repairs that), and log at most once a minute.

### 4.4 The SQL

As sent (**checked** by logging it):

```sql
-- the row
SELECT status, chosen_status, chosen_status_auto FROM users WHERE id = $1 LIMIT 1;

-- compare-and-set, status only
UPDATE users SET status = $1
 WHERE id = $2 AND status = $3 AND chosen_status = $4 AND chosen_status_auto = $5 RETURNING id;

-- compare-and-set when an automatic away ends ($2 = 'online', $3 = false)
UPDATE users SET status = $1, chosen_status = $2, chosen_status_auto = $3
 WHERE id = $4 AND status = $5 AND chosen_status = $6 AND chosen_status_auto = $7 RETURNING id;
```

No row returned means someone else was first. `updated_at` is not touched.

### 4.5 Why it ends up right with several writers

Keep all five:

1. **Publish before reading.** Our entry is in Redis before we read the others' entries and the row. Of two recomputes at the same moment,
   at least one sees both.
2. **Compare all three columns.** A status PATCH that lands in between makes the write miss, and we start over with the new pick.
3. **Read again after every write** (presence.ts:532-539). A recompute holding an older Redis answer can still win the compare-and-set after
   a newer one has written. Whoever writes last has checked inputs at least as new as anyone else's.
4. **Older counts must not overtake newer ones on the way to Redis.** Node gets this for free: one thread, one connection, and the tally is
   taken in the same step that queues the command. In Rust the beat and a recompute can run on two threads. Take the tally and hand the
   command to the Redis connection under the same per-person lock, or let one task own each person.
5. **Announce from inside the queue**, so that frames about a person leave in the order of the writes.

---

## 5. Old apps' automatic away

Before devices reported activity, old iOS builds and the old desktop app sent `PATCH /users/@me {"status":"idle"}` by themselves after some
idle minutes, and `online` again when touched. The server has to tell that from a person picking Away (presence.ts:24-36, migration 0131).

### 5.1 Which connections

`legacy_auto_away` is decided at the WebSocket upgrade from the `User-Agent` header (server.ts:433, lib/legacyClients.ts:21-25, vectors
`userAgent`). It is **false** in these two cases and true for everything else, a missing header included:

- the header starts with `ktor-client` or `okhttp/`, in any case (old Android);
- it starts with exactly `Mozilla/` and doesn't contain `Electron/` at the start or after a character other than an ASCII letter, digit or
  underscore, exact case (a web page in a browser; the desktop app has `Electron/`).

`reports_activity` becomes true with a valid `presence` in IDENTIFY or RESUME, or a valid op 3 (server.ts:697, 989-993, 1039). All current
apps report. A connection that never does is an old app: it always counts as in use, and in `g` if `legacy_auto_away` is true as well.

### 5.2 How it starts

The API sets `chosen_status = 'idle'` and `chosen_status_auto = true` when a PATCH says `idle` without `statusSource: "manual"`, its
User-Agent would give `legacy_auto_away`, and the pick was `online` or already an automatic away (routes/users.ts, `PATCH /@me`, lines
300-322). This stays in the API; the gateway only reads the result.

### 5.3 While it stands

The status is computed as if the pick were `online`, counting only `reported` devices as in use. An old phone lying on the table then
doesn't make the person Away while they type on the Mac, nor online once the Mac is idle too. Current apps are shown `online` as the pick.
The row keeps `idle`, because the old app reads its own `status` as its pick and would send Away again if told `online`.

### 5.4 When it ends

`chosen_status` goes back to `online` and the flag clears, in the same UPDATE as the status, when the view is not partial and one of these
is true:

| Case | But not when |
|---|---|
| nothing is connected anywhere | the recompute follows a lost server |
| no old app is about (`g = 0`) and another device is in use | after a lost server, or this process is younger than 60 s |
| the same with nothing in use, at the re-check | this process is younger than 60 s |
| such an old app starts a new session: an IDENTIFY that no RESUME preceded on the same socket (server.ts:840, 886) | |

A status PATCH replaces it too, except `online` with `statusSource: "manual"` and a repeated automatic `idle`, which leave it standing.

**Re-check** (presence.ts:598-608, 973-990). When the sweep keeps an automatic away, a 60 s timer is armed for that person; a later sweep
pushes it out again. When it fires: `recompute` with `recheck`. The timers live in memory, so every start arms one for each row of
`SELECT id FROM users WHERE chosen_status_auto = true`.

**Remembered session** (presence.ts:277-279, 406-464). A new session of an old app seen while Redis fails can't end the away yet, because
the view is partial. It is remembered and ends it at the next full view. It is forgotten as soon as the row shows no automatic away.

When the resume window of such an old app ends, recompute the person (server.ts:180-184, registry.ts:211-230): it may have been the last one.

---

## 6. Holds and graces

### 6.1 One of several devices closes

(registry.ts:198-209, server.ts:159-179.) Nothing happens at once, so that a page reload doesn't flicker. Arm the close grace, 5 s; when it
ends, recompute. There is one close-grace timer per person, and every closing connection starts it afresh.

### 6.2 The last device on this replica closes

(server.ts:208-224.)

| Time | Action |
|---|---|
| 0 | Set the hold: `active` = the closing connection's activity, `reported` = `reports_activity \|\| !legacy_auto_away`. Arm the close grace and the voice grace. **No recompute**; until 5 s a beat writes the same counts from the hold |
| 5 s | Settle the hold, if there still is one, and recompute. With no other device anywhere the status stays as it was; with an idle Mac on another replica it becomes idle |
| 45 s | Is the person still in their voice room (6.4)? If not: clean up voice and stage, drop the hold, recompute. Now people see offline, and `last_seen_at` is stamped |
| 60 s | The resume window ends. Recompute only if it was an old app with `legacy_auto_away` |

A socket that dies silently is noticed 40 to 50 s after its last heartbeat (connection.ts:205-210), so such a person reads offline 85 to 95 s
after vanishing.

### 6.3 The person comes back

When a connection is indexed (after READY, or at RESUME before the recompute): drop the hold and cancel the voice grace (server.ts:225-233,
registry.ts:289-296). The close-grace timer keeps running; it finds no hold and recomputes, which is harmless.

RESUME of a session whose old socket still looks alive runs none of the steps above: no hold and no timers. The old socket is closed with
4000 (registry.ts:254-275).

### 6.4 The voice check

(server.ts:235-272, services/voice.ts `isStillOnSfu`.) The socket may be down while the call goes on.

1. When the timer fires, stop if it is no longer this person's current timer.
2. No row for the person in `voice_states`: not in a call. Otherwise ask LiveKit whether the participant is in the room. "Not found" means no.
   LiveKit not configured, or any other error, means unknown.
3. Stop if the person came back meanwhile: the timer was replaced or cancelled, or a live connection exists.
4. A clear yes, and fewer than 40 repeats so far: arm another 45 s and keep the hold.
5. Otherwise remove their voice state, then their stage seats, each with its own error handling. **After both, even if they failed**, drop
   the hold and recompute.

For status only the order matters. The longest a closed device can count is 41 × 45 s.

With the gateway, spec 05, 3.5 takes the place of steps 1 to 5: the API does the voice clean-up, and the gateway drops the hold and recomputes once the person's rows in
`voice_states` and `stage_participants` are gone. Someone who isn't in voice still goes offline after 45 s.

---

## 7. A device's activity

### 7.1 IDENTIFY and RESUME

`presence` counts only as an object whose `active` is a JSON boolean. Anything else (`null`, a string, `1`, an array) is treated as absent
and must not fail the handshake (server.ts:102-105).

- IDENTIFY: `active` = `presence.active`, or **true** when absent. `reports_activity` = it was present (server.ts:695-697).
- RESUME: starts from the resumed session's `active` and `reports_activity`; a valid `presence` replaces the value and sets
  `reports_activity` (connection.ts:293-296, server.ts:988-993). `legacy_auto_away` comes from the **new** socket's User-Agent.

Order at IDENTIFY (server.ts:723-854): READY, index the connection (drops the hold), recompute with `always` and the guilds, DMs and friends
already loaded, stamp `last_seen_at`. If the socket has closed since READY, stop before the recompute; the close handling takes over.
Order at RESUME (server.ts:994-1017): replay, `RESUMED`, index, recompute with `always` and freshly loaded friends, stamp.

One change for the gateway: count the new device and write its entry to Redis **before** READY; frames still start after it. An app may PATCH its status as soon as it has
READY, and the API would otherwise find nobody connected and write `offline` (spec 02, 10). From that moment treat a close like that of any other device.
[critic] That includes a socket that dies before its READY: no session is kept for it (spec 01, 15), but it goes through 6.1 or 6.2. And give this write 1 s at most, none
while Redis is known to be away: with the 1 s of the per-user limit, READY then comes within 2 s of IDENTIFY even when Redis hangs (spec 06, N5).

READY's `user.effectiveStatus` is the row as read before this device counted, so it can say `offline`. The apps know that and rely on the
first frame about their own person.

### 7.2 Op 3: `{"op":3,"d":{"active":<bool>}}`

Ignored without closing the socket before the handshake is done, on a detached connection, and when `active` is not a boolean
(server.ts:1035-1044, **checked**). A valid one first sets `reports_activity = true`, then (connection.ts:330-351, vectors `op3`):

```
if closed: return
if a window timer is running: pending = active; return      // latest wins, also when equal to the current value
if active == current: return                                // a repeat starts no window
wait = last_applied_at + 2000 - now                         // last_applied_at starts at 0
if wait <= 0: apply(active); return
pending = active; start the timer for `wait` ms
on timer: take pending; if none, or closed, or equal to current: do nothing
          otherwise apply(pending)
apply(v): current = v; last_applied_at = now; recompute(user)   // without `always`
```

The window belongs to the socket: a resumed connection starts with a fresh one, and the value in the handshake starts none.

An app sends each change once and never repeats it (packages/client/src/gateway.ts:530-538; the phones do the same). So **never drop an op 3
silently**: apply it, now or at the end of the window, or close the socket, because the next handshake carries the current value.

---

## 8. Announcing

### 8.1 Recipients

Unless the caller supplied them (presence.ts:559-592):

```sql
SELECT target_id  FROM relationships WHERE user_id = $1 AND type = 'friend';
SELECT guild_id   FROM guild_members WHERE user_id = $1;
SELECT channel_id FROM dm_recipients WHERE user_id = $1;
```

`userIds` = the friends, then the person themself if not among them. Pending requests and blocked people are not friends. Guild members and DM
peers get frames even across a block.

### 8.2 On the bus

One message per announcement, however many guilds (dispatch.ts:432-493, redis-bus.ts:75-84, 139-149, vectors `frames`):

```json
{"i":"<instance>","t":"PRESENCE_UPDATE","d":{"user_id":"1234567890123456001","status":"idle"},
 "a":{"kind":"presence","guildIds":["1200000000000000001"],"dmChannelIds":["1300000000000000001"],
      "userIds":["1234567890123456004","1234567890123456001"],
      "self":{"userId":"1234567890123456001","chosenStatus":"online"}}}
```

All ids are decimal strings. `d.status` is masked: `online`, `idle`, `dnd` or `offline`. `self` holds the pick as shown to the person's own apps
(3). It stays out of `d` so that it can't reach anyone else, and it may be absent.

### 8.3 Frames per connection

(registry.ts:644-726.) Detached connections in their resume window are recipients too; their frames go to the replay buffer.

1. For each id in `guildIds`, in that order, every connection whose snapshot has the guild gets
   `{"op":0,"t":"PRESENCE_UPDATE","d":{"user_id":"…","status":"idle","guild_id":"1200000000000000001"},"s":1}`.
   Sharing three guilds means three frames.
2. Every connection whose snapshot has one of `dmChannelIds`, and every connection of one of `userIds`, gets **one** frame with
   `"guild_id":null`, however often it matches.
3. On that null frame, the connections of `self.userId` get `"chosen_status":"online"` after `guild_id`. Nobody else ever does.

So a person's own device gets one frame per guild and the null one. `s` is the connection's next sequence number.

### 8.4 What the apps rely on

| | Where |
|---|---|
| Every device needs a null frame about its own person, with `chosen_status`, right after READY or RESUMED: the own dot and the status picker go by it | web lib/presenceActivity.ts:220-228; iOS AppStore.swift:8482-8485, 8886-8906; Android AppStore.kt, `"PRESENCE_UPDATE" ->` |
| The web updates a member list only from a frame with that guild's id. A null frame updates friends, DMs and people it has cached | state/AppState.tsx:5569-5575, 2126-2279 |
| iOS and Android ignore `guild_id` and keep one map from person to status | AppStore.swift:8886-8906; AppStore.kt, `"PRESENCE_UPDATE" ->` |
| `s` only has to grow: the apps remember the last one and never look for gaps | packages/client/src/gateway.ts:448; Gateway.swift:239; data/Gateway.kt:196 |

### 8.5 Who the gateway tells

Today every connect, RESUME and status PATCH tells everyone again, changed or not. The gateway instead decides once, at the end of each recompute:

```rust
let now = masked(status);                      // what the recompute returned
// changed: a write of this recompute, in any round, changed the masked status,
//          even if a later round wrote the old value back
// message: the bus message that asked for this recompute (13.2), if one did
if changed || message.is_some_and(|m| m.names_others()) {
    send 8.3 with `now` to everyone here, the person's own devices included;
} else if asked by a connect or RESUME {
    send the null frame with chosen_status (8.3, step 3) to that one connection;
} else if message.is_some() {
    send it to all of the person's connections here;
}
if changed || message.is_some_and(|m| m.status != now) { publish 8.2 with `now` }
```

`names_others` = the message's audience has a guild, a DM channel or another user. If the recompute failed after a write, do this with the status it
wrote last, and mark the person degraded.

I tested this rule against today's with the real engine doing the computing and writing: an API without sockets, one or two gateways, a bus with delays, and
bursts of random picks, op 3s, connects and closes. After each burst every device's picture was compared with the database. Today's rule left 252 of 5,380
pictures wrong; this one none of 10,825 (**checked**, `probes/04-presence/fuzz.probe.ts`). Two simpler rules failed the same test, so don't fall back to
them: delivering the message as it is when the person isn't connected here, and remembering what others were last told to leave out repeats.

The parts of spec 02, 6 and 6.1 that say "what they were last told", or that pass on messages about people who aren't connected here, describe an earlier version of this rule.

It also closes a leak. Today others get another `offline` frame whenever an **invisible** person connects (**checked**), and anyone who watches the frames
learns that the person is there. The same frame for someone who picks a status while disconnected needs a change in the API (13.3).

---

## 9. The beat, every 15 s

(server.ts:146-149, presence.ts:697-760.) First beat 15 s after the start.

1. People = those with a live connection here, plus those with a hold.
2. One pipeline: `HSET key me entry` and `PEXPIRE key 90000` for each of them; `HDEL key me` for everyone published before who is no longer in
   the list.
3. If Redis failed: log and stop. **Repair nothing now.** The leader may rightly have marked our people offline because our entries went stale;
   undoing that from our own view would flip them at every sweep. (With a single gateway that sweeps for itself this can't happen; see 16.5.)
4. Recompute everyone whose `HSET` answered 1 (the field was missing, so someone computed without us) and everyone degraded, 8 at a time. Clear
   the degraded marks.
5. For people with a live connection, not the held ones, in blocks of 1,000: `SELECT id FROM users WHERE id = ANY($1) AND status = 'offline'`,
   and recompute those, 8 at a time. A failed block is logged; go on with the next.

These recomputes have no options, so they announce only a change. Node starts a beat even while the last one is still running; skip the tick
instead.

---

## 10. Sweep, start, stop

### 10.1 The sweep, every 30 s

(presence.ts:816-875.) It finds people who read as present although no replica has them.

```sql
SELECT id FROM users WHERE status IN ('online','idle','dnd') AND id > $1 ORDER BY id LIMIT 500;   -- $1 starts at 0
```

For each page, `HGETALL` for all of them in one pipeline. Then for each field of a person: fresh with `l > 0` means present; fresh with `l = 0`
(left by a stopped replica) means nothing; stale **or unreadable** gets `HDEL key field`. Send those deletes first. Then recompute with
`after_server_loss`, 8 at a time, everyone who isn't present anywhere or had a stale field. A page of fewer than 500 is the last. If Redis
can't be reached the sweep ends with an error, which is logged. `invisible` rows are never swept.

### 10.2 Start

(server.ts:140-145, presence.ts:932-990.) Wait up to 5 s for Redis, sweep once, arm the re-checks (5.4). If Redis can't be reached, change
nothing: blanking the table would mark people on other replicas offline, and they can't repair that without Redis. A server without any Redis
resets all rows with one UPDATE; the gateway always needs Redis, so leave that out.

The gateway should start differently: no sweep at first (16.4, step 1, b).

### 10.3 Stop

(server.ts:497-510, index.ts:766-793, presence.ts:770-806.) Today:

1. Stop the timers and close every socket with 1001 `server shutting down`. Each person's last socket creates a hold as usual.
2. For everyone published, live or held, read our own entry. If its `g > 0`, replace it with `{"l":0,"a":0,"g":<g>,"t":<now>}`, because those old
   apps are only reconnecting. Otherwise `HDEL`.
3. Close Redis, then the bus, then give up the cluster leases. The whole stop has 10 s.

Rows keep their last status until somebody sweeps. The gateway should do step 2 differently as well (16.4).

---

## 11. `last_seen_at`

(services/presence.ts:48-60.) Shown to friends as "last seen".

```sql
UPDATE users SET last_seen_at = $1 WHERE id = $2 AND status <> 'invisible';
```

`$1` is the current time in ms precision (Node sends `new Date().toISOString()`). It is written

- in `recompute` when `stamp` is true: to others the person came from offline or went offline. Whoever turns Invisible has gone, too;
- at the end of IDENTIFY and of RESUME, changed or not.

The condition belongs in the SQL, for the second of them. If the time moved while someone is invisible, friends could tell that they are there. If
it did not move as they turn Invisible, they could tell as well: "offline, last seen this morning" about somebody who was just online. Dropping
Invisible while disconnected is not stamped.

For the gateway, put the stamp into the compare-and-set: `last_seen_at = CASE WHEN $6 THEN $7 ELSE last_seen_at END` (**checked**). Same result, one
write instead of two, and no moment in between in which the person turns invisible. IDENTIFY then needs no second stamp. Collect the stamps of
the other IDENTIFYs and RESUMEs for up to a second and write them with `id = ANY($2)`.

Add `AND deleted_at IS NULL` to the stamp: today the offline step 45 s after an account is deleted puts a last-seen time back on the row that
`purgeAccount` has just cleared (**checked**).

---

## 12. When something is down

| What | Behaviour |
|---|---|
| Redis, at a recompute | own devices only (`partial`), write and announce as usual, never end an automatic away, mark degraded. For a single gateway its own view is the whole truth |
| Redis, at a beat | nothing is repaired until a beat gets through |
| Redis restarts empty (compose runs it without persistence) | every `HSET` of the next beat answers 1, so everyone is recomputed once, normally without a change |
| Redis, at the sweep or the start | nothing is changed |
| Redis client | no queueing while disconnected, one retry, 2 s per command (presence.ts:887-897): a command fails instead of waiting |
| Postgres, at a recompute | logged, and **not** tried again until something else happens to that person. In the gateway, mark them degraded as well |
| A replica killed | its entries stay fresh for up to 45 s and are swept within another 30 s |

---

## 13. API and gateway side by side

### 13.1 The status PATCH

Stays in the API (routes/users.ts, `PATCH /@me`, lines 282-541):

1. It writes `chosen_status`, `chosen_status_auto` and `updated_at`.
2. It calls its own `recompute` with `always`. The API has no sockets, so its tally is empty: it reads the gateway's entry and computes the right
   status from it.
3. Compare-and-set, a bus message to everyone (`always`), and an answer with `effectiveStatus`.

This works unchanged as long as the gateway keeps its entries fresh (**checked** with two engines on one database).

### 13.2 A `PRESENCE_UPDATE` from the bus

Ignore messages whose `i` is our own id. For every other one, whoever it is about and wherever they are connected: **don't deliver it.** Queue a recompute for that
person with the message as the reason (4.1). It reads the row that the other side has just written, normally finds nothing to write, and tells people by 8.5.

The reason is order. The gateway's own frames leave at once, those of the API take a trip through Redis. With the real engine and a 30 ms trip, a person picked
Online, their phone went to the background a moment later, and the devices received `idle`, then `online`, while the row said `idle`. It stays wrong until the next
change (**checked**). Node replicas have the same flaw between each other today.

The last line of 8.5 keeps several gateways in step: whoever finds that a message is out of date publishes the present status. It can't go on forever, because the
answer then agrees with the row.

### 13.3 Changes the API needs

None of these exist yet.

1. **No gateway parts in the API.** Skip `attachGateway()` (index.ts:113) by a setting; the bus stays (index.ts:96-105). That removes the API's beat,
   boot sweep and leader sweep. Leaving the sweep on is dangerous: when Redis restarts empty and the API sweeps before the gateway's next beat,
   everyone goes offline and comes back, two announcements per person. With three people that is what happened; with the gateway sweeping for itself,
   nothing did (**checked**).
   [critic] But `attachGateway()` is also what creates the API's presence engine. Create it at the start instead and wait for it: `await presence().whenReady()` before
   the HTTP server listens. Otherwise the first status PATCH after every restart creates it, its Redis client refuses commands until it is connected, and that PATCH runs
   on a partial view with nobody in it: it writes `offline` and tells everyone (**checked**, `probes/07-critic/engine_first_use.db.test.ts`).
2. **No status from a partial view.** With Redis down, the API's `recompute` sees no device at all and writes `offline` for a connected person. The
   PATCH answers `effectiveStatus: "offline"` and nobody is told (**checked**). Without sockets, a partial view must leave `status` alone and return
   the row's. One exception: when the pick is `invisible` the status is `invisible` whatever is connected, so write that.
3. **Page hide** (routes/auth.ts, `POST /disconnect-beacon`) looks for the browser's sockets in the API's own registry and will find none. Publish
   instead, to other replicas only:
   `{"t":"_zk.internal.session_disconnect","d":{"userId":"…","sessionId":"…"},"a":{"kind":"user","userId":"…"}}` (spec 02, 8.3, item 5).
   The gateway closes that person's live connections whose sign-in session is `sessionId` with 1000 `page hide beacon`, as an ordinary close with
   resume window and graces. If there are none, it recomputes the person. Old replicas ignore unknown `_zk.internal.` events (registry.ts:588,
   dispatch.ts:1403-1425).
4. **Account deletion** closes sockets through the local registry (`registry.byUserId` in routes/users.ts and in `DELETE /users/:id` of
   routes/admin.ts). Use `dispatch.forceDisconnectUser`, which goes over the bus.
5. **"Is this person connected?"** `registry.hasLiveConnection` in routes/messages.ts (delivered receipts) and the counts in services/metrics.ts ask
   the local registry. Spec 02, 8.3, items 4 and 6 replace both. Don't read it off the presence entry: that is only rewritten 5 s after a close.
6. **Tell others about changes only** (presence.ts:490-531). When the masked status stays the same, publish with empty `guildIds` and `dmChannelIds` and only the
   person in `userIds`. The gateway works without this, but others then get an `offline` frame when someone picks Invisible, or any status, while they already
   read as offline (**checked**).

### 13.4 During the switch

Old Node replicas with sockets, the API and the gateway can run together; they are replicas to each other. The gateway then has to do the whole
protocol: add up foreign entries, read again after a write, publish its announcements, recompute on those of others. Leave that code in. It costs one
Redis transaction and one SELECT more per change.

---

## 14. cluster.ts: what the gateway takes part in

### 14.1 Instance id

A random UUID (v4) made at every start (cluster.ts:45). It is the field name in every presence hash. **Never reuse one across restarts**: a process
skips its own field when adding up, so it would overlook what its predecessor left. Node's bus uses a second id for `i` (redis-bus.ts:200); one for
both is fine.

### 14.2 Worker id: only if the gateway creates ids

Ids carry a 10-bit worker number. Two processes with the same number make colliding primary keys. As long as the API does the voice clean-up (spec 05) the gateway creates
no ids and needs no number. Should that change, this is how Node does it (cluster.ts:82-169):

1. A non-empty `WORKER_ID` in the environment wins and skips the rest. An operator who has set it would give the API and the gateway the same number,
   so the gateway should read a variable of its own and ignore this one.
2. Otherwise start at `slot = first two bytes of SHA-256(hostname), big-endian, mod 1024` (vectors `hostnameWorkerSlot`) and try up to 1024 slots in
   turn: `SET zekktris:cluster:worker:<slot> <instance> PX 30000 NX`, until one answers `OK`.
3. Redis unreachable or all taken: use the hostname slot without a lease, and log it.
4. Every 10 s: `GET`; if it is still ours, `PEXPIRE … 30000`, else log an error.

Don't copy two weaknesses. Step 4 never claims a slot again once it is lost, and every Redis restart loses it. And it checks and extends in two
commands. Extend with the script of 14.3; when the lease is lost, claim again with `NX` and create no ids until that has worked. At a stop the worker
key is left to expire, despite the comment at cluster.ts:237.

### 14.3 Leader lease: never take it

`zekktris:cluster:leader` holds the instance id of the one API replica that runs the background jobs (cluster.ts:173-235): `SET … PX 30000 NX`, then
every 10 s

```lua
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else return 0 end
```

If the gateway won this lease, scheduled messages, disappearing messages, retention, poll closing and event starts would all stop without an error,
because each asks `isLeader()` first (lib/leaderTimers.ts:23-28).

The gateway's own sweep needs no lease while there is one gateway. With several, use a separate key, `zekktris:cluster:leader:gateway`, and the same
commands. Two sweeps at once do no harm, only double work.

---

## 15. Don't copy

| What | Instead |
|---|---|
| Telling everyone again on every connect and RESUME (server.ts:827-846, 1008-1015) | 8.5 |
| `offline` frames that give away an invisible person | 8.5, 13.3 |
| Delivering another process's announcement as it is | 13.2 |
| Three UPDATEs of the same row for one connect | 11 |
| Presence frames in every connection's replay buffer | 16.4 |
| Overlapping beats; one pipeline for everyone | 9, 16.5 |
| Not arming the re-checks when Redis is down at the start (presence.ts:936-948) | arm them anyway |
| Marking a new bot offline at the first sweep (**checked**). Bots are created `online` (services/bots.ts `createBot`) and never have a socket, so this looks unintended | the same as today until decided (18) |

---

## 16. Scale

### 16.1 What it costs today

N people of one server are online.

**Everyone reconnects.** Each IDENTIFY announces to every connection already there, itself included: `N × (N + 1) / 2` guild frames plus N null frames. I
counted this with the real registry for N = 100, 300, 1,000 and 2,000; the formula was exact each time. After a graceful stop the boot sweep also marks
people offline who aren't back yet, and those already back get these frames too: up to the same number again.

**Steady state.** Every change goes to all N. Apps change more often than one might think: a browser tab reports idle the moment it is hidden and
reconnects when shown (web lib/presenceActivity.ts:13, auth/AuthContext.tsx:351-354); a phone goes idle in the background, offline later, and online
when opened. The table assumes 12 changes per person and hour, so `N × 12 / 3600 × N` frames per second. Every reconnect that changes nothing costs
another N on top.

A frame is 123 to 129 bytes with today's 18-digit ids. The table uses 128 including the WebSocket header. TLS and TCP add about 70 more to a frame sent on
its own.

| N online | Restart: frames | Restart: bytes | per device, average | Changes/s | Frames/s | Bytes/s | per device and hour |
|---|---|---|---|---|---|---|---|
| 200 | 20,300 | 2.6 MB | 13 KB | 0.7 | 133 | 17 KB | 0.3 MB |
| 1,000 | 501,500 | 64 MB | 64 KB | 3.3 | 3,333 | 0.4 MB | 1.5 MB |
| 10,000 | 50 million | 6.4 GB | 640 KB | 33 | 333,000 | 43 MB (340 Mbit/s) | 15 MB |
| 50,000 | 1.25 billion | 160 GB | 3.2 MB | 167 | 8.3 million | 1.07 GB (8.5 Gbit/s) | 77 MB |

(Counted up to 2,000, calculated above.) What counts is the sum of N² over all servers: 50,000 people spread over many servers of 100 are no problem.

### 16.2 What it does to RESUME and memory

A replay buffer keeps 1,024 frames (resume.ts:29). At 33 presence frames per second it covers 31 s instead of 3 minutes; at 50,000 people, 6 s. From about
5,000 people in one server, a phone that was away for the full 60 s window can't resume any more, because status dots have pushed the messages out. In
Node a buffered presence frame takes about 190 bytes (measured), so a full buffer is 190 KB per connection, 1.9 GB for 10,000.

### 16.3 Which people each app shows

| App | Shows the status of | Gets it from | Fetches it again |
|---|---|---|---|
| Web | the member list: the first **200** members by user id | `GET /guilds/:id/members?limit=200` (state/AppState.tsx:4010) | every loaded list at a READY after a drop (AppState.tsx:5857) |
| | friends, DM list, DM header | relationships, DM list | at the same READY |
| | the profile card. It prefers the last **frame** about the person to a newer REST value (app/ProfileCard.tsx:722) | the object it was opened from | opening it calls `GET /users/:id` (ProfileCard.tsx:135) but ignores the status in the answer |
| iOS | the member list: the first **100** (APIClient.swift:1884) | one map from person to status, filled from every REST list and every frame (AppStore.swift:2679) | on selecting a server, and for the selected one at a READY after a drop (AppStore.swift:2270, 8555) |
| | **a dot on every message's author** (MessageViews.swift:2656), DMs, friends, profile, event attendees | the same map | when the page opens |
| Android | the member list: the first **50**, the API's default (data/ApiClient.kt:711, services/members.ts:73) | the same kind of map | whenever the list opens (ui/screens/GuildSheets.kt:82), at READY, on coming to the front |
| | DMs, friends, profile | the same map | the same |

No app pages on through the members (`after` is never sent). In a server of 10,000 a device needs about 260 of them: a list of at most 200 and some 60
message authors.

### 16.4 The plan

**Step 1: in the gateway alone.** Do a to c before it goes live.

a. **Tell others about changes only** (8.5). No app misses anything: a device that lost frames gets them at RESUME, and after a READY the apps fetch their lists
   again (16.3). Three gaps that today's repetition covered, by luck or by design, need care:
   - iOS doesn't fetch friends again until their page opens. So after an IDENTIFY that follows a refused RESUME, send an iOS connection (`properties.device` is
     `ios`) the current status of every friend: some 40 null frames, one SELECT.
   - An app may have read a list just before its connection was indexed. So after every IDENTIFY, also send the changes of the last 10 s in its guilds.
     [critic] Count the 10 s back from the moment the **socket opened**, not from READY. An app that is opened during a restart reads its lists at once and may then wait
     half a minute for its turn (d).
   - The web overwrites its member rows with the list answer, so a change that arrives during the fetch is lost until that person's next change
     (state/AppState.tsx:2078-2091). The phones keep the frame instead (AppStore.swift:2679, AppStore.kt, `seedPresence`); the web app should do the same.

b. **Hand over at a stop.** Instead of deleting entries, write for everyone with a device or a hold
   `{"l":1,"a":0,"h":1,"ha":<was in use>,"hr":<in use and reported>,"g":<g>,"t":<now>}`, leaving out zeros as in 2.2 (plus `c`, [critic]), with the usual `PEXPIRE`. That is a settled hold: everyone keeps
   their status through the restart, a device that comes back idle reads idle at once, and those who don't come back are swept once the entries are stale.
   Every reader understands it already, the API's PATCH included (**checked** with the real engine). **And don't sweep in the first 60 s after a start, nor while
   IDENTIFYs are still waiting (d)**: after a longer break the entries are stale before the people are back.
   When only the proxy in front restarts, everyone reconnects too; with a, that costs nothing as long as it takes less than 45 s.

c. **Keep presence out of the replay buffers.** Keep one list of recent changes for everyone, `(number, person, masked status)`, 3 minutes long. At 50,000
   people that is 30,000 items of 16 bytes. Every 30 s, note the current change number next to a connection's `s`. At RESUME send, after the replayed frames and
   before `RESUMED`, the current status of everyone this connection would have been told about who changed since the last note at or before the client's `seq`. One too many does no harm. RESUME
   is then possible as long as the client's `seq` isn't below the last real event that was thrown away; don't infer that from the first frame still kept.

d. **Pace READY.** After a restart, answer IDENTIFYs at a fixed rate, at most 300 per second. [critic] People wait *before* their snapshot is read, never with a finished one (spec 03, 4.2 and 8). And let those who did not try a RESUME on the same socket go first.
   They have just opened the app: web and iOS load their lists while they connect and do **not** load them again on their first READY (AppState.tsx `readyOnceRef`,
   AppStore.swift `didInitialReady`), so whatever is sent while they wait is missing until something else reloads it. Everyone who comes back reloads after READY and
   loses nothing by waiting. No app has a time limit for READY, and heartbeats are answered while it waits. Stop the 15 s
   IDENTIFY timer when the frame arrives, not when it is answered. Each READY after a drop makes the app fetch about 10 lists from the API, so 10,000 people mean
   100,000 requests at once. Choose the rate by what the API can take: 100 READYs per second are about 1,000 requests per second.

e. **One frame for phones.** iOS and Android ignore `guild_id`, so a connection whose IDENTIFY said `properties.device` `ios` or `android` needs one frame per
   change instead of one per shared guild. The null frame about their own person stays. Without `properties`, send all.

**Step 2: tell a device only about people it shows.** Needed beyond about 5,000 people online in one server. It takes a small change in the API, because only the
API knows what a device has loaded.

1. The API notes every person whose status goes into an answer to a signed-in session. Nearly all pass through `toPublicUser` (lib/dto.ts:269); three are built by
   hand: `GET /@me/relationships` (routes/users.ts), routes/family.ts and `summaryUser` (services/supervision.ts). After the answer it publishes, to other replicas only,
   `{"t":"_zk.internal.presence_shown","d":{"userId":"<viewer>","sessionId":"<sid of the token>","at":<ms before its first read>,"users":["…"],"lists":[{"guildId":"…","first":200}]},"a":{"kind":"user","userId":"<viewer>"}}`.
   `lists` stands for the first members by user id, so the usual 200 ids don't travel; the gateway keeps that list per guild.
2. The gateway keeps these people as a set for every connection of that sign-in session, at most 2,000, oldest out first. It survives a RESUME. A message for a session
   without a connection waits 2 minutes, because apps load lists while they connect.
3. In a guild with more than 1,000 people online, a guild frame goes only to connections whose set has the person. Smaller guilds, friends, DM peers and the
   person's own devices stay as they are.
4. When a person is **added** to a web connection's set, send their current status once, a second later: the web's profile card trusts the last frame over REST, and
   its list is overwritten when the answer arrives (state/AppState.tsx:2078-2091). For phones, and for people already in the set, do it only if they changed after `at`.
5. Before delivering a message to an iOS connection whose set lacks the author, add the author and send their status. iOS draws that dot, takes someone it knows
   nothing about for offline, and doesn't read the status in a live message. Do the same for the newcomer of a `GUILD_MEMBER_ADD` on every connection that has that
   guild's list: web and iOS add them to it.

Why every app stays right: a status on screen came from REST or from a frame. REST puts the person into the set, later changes follow while they are in it, and opening a
profile calls `GET /users/:id` in all three apps, which counts as shown.

**Step 3, for later app versions:** let an app say which people are on its screen (a new op, offered through a READY feature flag) and answer with one frame for many
people. The API message of step 2 is then needed only for older versions.

What is left, with 260 people per device and 128 bytes per frame (calculated):

| N online | Restart today | after step 1 | after steps 1 and 2 | Steady today | after step 1 | after steps 1 and 2 |
|---|---|---|---|---|---|---|
| 1,000 | 64 MB | 0.1 MB | step 2 not active | 0.4 MB/s | 0.4 MB/s | step 2 not active |
| 10,000 | 6.4 GB | 1.3 MB, plus 1.3 MB for each person who doesn't come back | up to 330 MB (rule 4, if all are on the web) | 43 MB/s | 43 MB/s, without the repetitions | 1.1 MB/s |
| 50,000 | 160 GB | 6.4 MB, plus 6.4 MB for each person who doesn't | up to 1.7 GB | 1.07 GB/s | 1.07 GB/s | 5.5 MB/s |

(Not included: the friends of iPhones after a restart, step 1 a, about 4.5 KB per device.)

Step 1 takes the square out of restarts and of reconnects that change nothing. Step 2 takes it out of real changes: N × 260 instead of N × N.

Optional, a product decision: in large servers, tell others about Away only after it has lasted 10 s. A glance at another tab then costs nothing.

### 16.5 The other costs

| | Today | At 50,000 people | In the gateway |
|---|---|---|---|
| Beat, Redis | 2 commands per person, all at once | 100,000 commands in one pipeline | blocks of 1,000 people, spread over the 15 s |
| Beat, SQL | 1 SELECT per 1,000 people | 50 every 15 s | the same number, but read `id, status, chosen_status, chosen_status_auto` for the block. Whoever differs from what people here were last told (2.3, [critic]) gets a recompute as if a bus message naming others had come. That finds a PATCH whose message got lost. A single gateway should do this **also while Redis is down**, or someone who picks Invisible during an outage stays visible until it ends |
| Sweep | every online person, one `HGETALL` each | 50,000 every 30 s | skip everyone with a device or hold here; with one gateway hardly anyone is left. [critic] **But not those whose last recompute counted another process's entry, or found a stale one.** After a gateway was killed, its entries count for 45 s. Someone whose phone was in use on it and whose idle desktop is back reads online; when the entry goes stale only the sweep looks again. Skipped, they stay online for good, and the dead field is never deleted because the beat keeps renewing the hash (**checked** with the real engine, `probes/07-critic/sweep_skip.db.test.ts`). So note `counted_others` per person and look at them again once the entry is stale |
| A change | 2 Redis transactions, 2 SELECT, 1 or 2 UPDATE, 3 SELECT, 1 PUBLISH | 1,100 SQL statements/s at 167 changes/s | guilds and DMs from the connection's snapshot, friends by query: about 670 |
| Memory for these rules | | | under 100 bytes per person; step 2 about 1 KB per device |

---

## 17. Tests to write

| Vectors | What they test |
|---|---|
| `effectiveStatus`, `reduceTally`, `serializeEntry`, `parseEntry`, `entryRoundTrip`, `shownChosenStatus`, `userAgent`, `key`, `hostnameWorkerSlot` | the plain functions |
| `ownEntry` | the own tally. `sockets` = the counts of the connections, `hold` = the hold, `expectField` = what goes to Redis (`null` = the field is deleted) |
| `clusterSum` | adding up. `otherFields` = the hash before the call |
| `recompute` | `decide`. `ctx.pendingLegacy` = a remembered session. `expect.frames` = what Node announces: `status` masked, `chosen` as `chosen_status` |
| `op3` | the window, with a fake clock; ms from the start |
| `frames` | exact bus text and exact frames per socket |

Then the cases of `apps/api/test/presence-cluster.integration.test.ts` (it needs a Redis at `PRESENCE_TEST_REDIS_URL` and is skipped without one) and of
`multi-device-presence.integration.test.ts` with their short graces, plus:

1. API and gateway writing at the same time in random order: afterwards the last frame each device got equals the row. `fuzz.probe.ts` shows how to set that up.
2. Stop and start with 1,000 people who all return within 30 s: no guild frame at all, and every device gets its own null frame.
3. The same, but 10 don't return: 10 changes to offline, 60 to 90 s after the start.
4. Redis emptied while people are connected: nobody's status changes.
5. An invisible person connects, resumes and disconnects: others receive nothing.
6. A status PATCH while Redis is down: a connected person's row must not turn `offline`, and a pick of Invisible reaches others within one beat.
7. 1,000 op 3 frames in one second: at most one recompute per 2 s, and the last value wins.
8. A beat and an op 3 at the same moment, many times over: the entry left in Redis always equals the last activity (4.5, point 4).

The probes that produced all this are in `probes/04-presence/`. `out/trace.txt` there shows every SQL statement, Redis command and bus message of each path in order;
`from_spec.py` is a second implementation written only from this text, and it passes all the vectors.

---

## 18. Open questions

1. One gateway or several? Several need the lease of 14.3 and the whole protocol of 13.4 for good.
2. Step 2 needs the API to report what it has shown. Is that acceptable before REST moves to Rust? Without it, about 5,000 people online in one server is a sensible
   limit.
3. May others learn of Away 10 s late in large servers (16.4)?
4. With the hand-over, someone who leaves during a restart reads as online for another 60 to 90 s after the gateway is back. Acceptable?
5. Should bots read online? Today they do only until the first sweep.
