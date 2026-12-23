# Area 6. How we will know the Rust gateway is right

This file covers what is tested today, a rig that runs the same scenarios against the Node and the Rust gateway over real sockets, the scenario list, and the load plan. If you build only the gateway, read sections 5 to 8. If you build the rig, read all of it.

[critic] marks what the review of 2026-12-22 changed (`07-critic.md`). Most of it is one thing: the other specs decided that Rust should differ from Node in some places, and these tests still asked for Node's behaviour.

## 0. Conventions

Paths are relative to `/Users/adamrpowell94/Desktop/zekktris`. `gw/` means `apps/api/src/gateway/`.

How each rule is known:

- **ran**: seen by running the Node code for this spec (Node 26.2.0, ws 8.20.0, ioredis 5.11.0).
- **test**: an existing test pins it.
- **read**: taken from the source, not run. Every race in 6.H is **read**.

Words:

- *target*: the gateway under test, Node or Rust.
- *REST node*: a normal Node API process that no test client opens a socket to.
- *world*: one target with its own database, Redis stand-in and REST node.
- *bus*: the Redis channel `zekktris:gateway`.

## 1. What is tested today

### 1.1 The short version

- 26 files in `apps/api/test` import from `src/gateway`. 19 use a WebSocket or an object standing in for one.
- Only three open a real socket: `gateway-frame-limits`, `gateway-identify`, `multi-device-presence` (36 cases). All three start the gateway inside the test process.
- No test feeds a gateway through a Redis connection and then watches a socket.
- `presence-cluster` (25 cases) needs Redis, so it is skipped on this machine. Against the stand-in in section 3 it passes, 25 of 25 (**ran**). Point `PRESENCE_TEST_REDIS_URL` at the stand-in and run it in the normal suite.

### 1.2 File by file

Appendix A lists every case with its line. "Outside" means: can it run against a separate process?

| File | Cases | What it pins | Outside |
|---|---|---|---|
| gateway-frame-limits.integration | 5 | A second IDENTIFY, or a RESUME, right behind an IDENTIFY closes with 4005 and registers nothing. 1,000 heartbeats or pings close with 4008 `rate limited`. 50 heartbeats are fine | Yes. Lines 104, 105 and 117 read `registry`: replace them with "a `user` event reaches nobody" |
| gateway-identify.integration | 5 | An expired timed ban is no ban. Active and permanent bans get INVALID_SESSION then 4004. A refused RESUME leaves the socket open. IDENTIFY and RESUME share one budget and end with 4008, without INVALID_SESSION. The per-IP limit answers HTTP 429 | Yes, as it is. Start the target with limits 5 and 3 and `TRUST_PROXY=true` |
| multi-device-presence.integration | 26 | The status follows the device in use, the close and voice graces, chosen status, automatic away of old clients, `chosen_status` only to yourself, the page-hide beacon, op 3 spacing, activity on RESUME | Yes, with a REST node on the same database and the short graces 300, 700, 1500 and 0 ms. The case at line 843 calls `resetPresenceOnBoot` directly: replace it with a real restart (O2) |
| permission-change-fanout.integration | 4 | Hidden channels give CHANNEL_DELETE, voice and stage eviction, one `voice_states` read whatever the member count | Swap the fake socket. Count statements at the database proxy (2.6) |
| dm-channel-update-fanout.integration | 7 | Each DM recipient gets their own DTO, a closed DM does not come back | Swap the fake socket |
| channel-overrides-sync.integration | 7 | One case (159) watches CHANNEL_CREATE after overrides go | Swap the fake socket |
| pokes-pending, disappearing-settings, disappearing-sweep, disappearing-timer, dm-gating, achievements-pet, zekk-pet (all .integration) | App. A | REST features seen through a fake socket put straight into the registry | Swap the fake socket. They then prove REST to Redis to target to client |
| gateway-resume | 5 | Gap events are buffered already filtered and replayed with their old seq, takeover of a live session, the disconnect hook fires once, eviction after the window | No. Re-expressed as G1, G4, G5, G11, J2 |
| resume-buffer | 5 | Replay buffer arithmetic | No. Carry over as Rust unit tests (6.R) |
| gateway-frame-budget | 16 | Token bucket numbers, one handshake at a time, shared acks and pongs, the 4 MiB outbound cap plus READY | No. Numbers in 6.R, the rest in 6.M |
| gateway-limits-env | 3 | Defaults 120 and 60, empty keeps the default, 0 disables, negative refused | Start the target with those values (A12) |
| ip-rate-limit-key | 7 | IPv6 counts per /64 | Vectors in 6.R, one end-to-end case in A10 |
| presence-fanout | 5 | One publish per status flip, one frame per shared guild plus one `guild_id: null` frame | Inject on the bus (E8). "One publish" is a count on the stand-in |
| user-update-fanout | 6 | One frame per recipient however many guilds are shared | Inject on the bus (E7) |
| redis-bus | 9 | Audience encoding, own echo ignored, bad messages ignored, no queueing in an outage | Encoding vectors in 4.2, the rest in 6.N |
| membership-fanout | 7 | Join, leave, guild delete, DM open and close handled on another replica | Inject the same messages (6.F) |
| presence-cluster.integration | 25 | Two replicas agree through Redis, dead replicas age out, outages heal | It drives `PresenceEngine` objects. Keep it for Node. 6.J, 6.N and 6.O reach the same rules from outside |
| events-visibility.integration, guild-visibility-helpers | 3, 10 | Which audience Node publishes to | Stays on Node |
| metrics.integration | 5 | `gateway.connections` exists | Stays on Node. The numbers drop to 0 once sockets move (`services/metrics.ts:194-195`) |
| achievements-notify, message-nonce-idempotency (.integration) | App. A | Replace or spy on `dispatch` | Stays on Node |

The last group of Appendix A lists suites that never touch the gateway but pin rules it applies itself: permissions, bans, tokens, sessions, the self user. I read only their case names.

### 1.3 What nothing covers

I found no test for any of these:

- READY beyond `features` and the self user's status.
- Protocol errors, the 64 KiB cap, refused upgrades.
- The 15 s IDENTIFY timeout and the heartbeat watchdog.
- Takeover, two RESUMEs at once, or RESUME while events flow, over real sockets.
- A real slow reader.
- A permission change, kick or ban while a client is connecting.
- A ban or forced sign-out while connected.
- SIGTERM, SIGKILL, a cut Redis connection, a failing database.
- Voice and stage clean-up after a disconnect, the delivery backfill at connect, the achievement check at connect.

## 2. The rig

### 2.1 Layout

```
harness (vitest process)
  FakeRedis    real TCP, RESP2                      section 3
  PgProxy      TCP relay in front of Postgres       2.6
  FakeLiveKit  one HTTP endpoint                    2.7
  REST node    apps/api/src/index.ts, own port      only for scenarios marked REST
  target       node or rust, own port               every test client connects here
  clients      real sockets                         2.8
```

Give each target its own world. Two gateways on one database and one bus both act on the same disconnect, so share a world only where a scenario says so.

Suggested home: `apps/api/test/conformance/`, with files named `*.conf.ts` and their own vitest config. The normal suite only picks up `test/**/*.test.ts`.

### 2.2 Two ways to drive a scenario

- **Bus**: the harness publishes on FakeRedis exactly what another replica would publish. No REST node. Use this for everything about delivery.
- **REST**: the harness calls the REST node, which writes the database and publishes. Use this for cut-over checks (6.I, 6.L, 6.O).

### 2.3 Target contract

Both targets read the environment names Node already uses: `HOST`, `PORT`, `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `TRUST_PROXY`, `GATEWAY_CONNECTS_PER_MINUTE_PER_IP`, `GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_WS_URL`, `LIVEKIT_HTTP_URL`, `LOG_LEVEL`.

A target is ready when its port accepts and FakeRedis has seen `SUBSCRIBE zekktris:gateway`. That check works for any language. [critic] For Rust wait for `GET /health/ready` to answer 200 instead: it listens before it is ready and answers 503 on `/gateway` until then (spec 05, 11.1).

`stop('SIGTERM')` must end the process with code 0 within 10 s (Node's own drain limit, `apps/api/src/index.ts:736-739`).

The Node target is a small runner, because `index.ts` cannot shorten the graces:

```ts
// targets/node.mts. The bus must be set before attachGateway (index.ts:91-113).
const ms = (k: string) => (process.env[k] === undefined ? undefined : Number(process.env[k]));
setEventBus(createRedisEventBus(process.env.REDIS_URL!, () => {}));
const server = createServer((_q, s) => { s.statusCode = 404; s.end(); });
attachGateway(server, {
  presenceCloseGraceMs: ms('ZK_GW_TEST_CLOSE_GRACE_MS'),
  voiceEvictGraceMs: ms('ZK_GW_TEST_VOICE_GRACE_MS'),
  resumeWindowMs: ms('ZK_GW_TEST_RESUME_WINDOW_MS'),
  presenceBootGraceMs: ms('ZK_GW_TEST_BOOT_GRACE_MS'),
  resetPresenceOnBoot: process.env.ZK_GW_TEST_BOOT_RESET !== '0',
});
server.listen(Number(process.env.PORT), '127.0.0.1');
process.on('SIGTERM', async () => { detachGateway(); await shutdownPresence(); await closeEventBus(); process.exit(0); });
```

Use the full `index.ts` as the Node target for 6.O, where process start and stop are the subject.

### 2.4 Time seams

The Rust binary takes the same variables. It must honour them only when `ZK_GW_TEST=1`, and refuse to start if that is set together with `NODE_ENV=production`.

| Variable | Default ms | Node source |
|---|---|---|
| `ZK_GW_TEST_CLOSE_GRACE_MS` | 5000 | gw/server.ts:80, 165 |
| `ZK_GW_TEST_VOICE_GRACE_MS` | 45000 | gw/server.ts:190 |
| `ZK_GW_TEST_RESUME_WINDOW_MS` | 60000 | gw/resume.ts:46, gw/server.ts:185 |
| `ZK_GW_TEST_BOOT_GRACE_MS` | 60000 | gw/server.ts:186, gw/presence.ts:287 |
| `ZK_GW_TEST_RECHECK_MS` | 60000 | gw/presence.ts:295 (set on the engine object in the Node runner) |
| `ZK_GW_TEST_BOOT_RESET` | on | gw/server.ts:90, 141 |

Node has no seam for these, so they run at real speed in the slow lane (2.12): heartbeat 30 s plus 10 s grace, IDENTIFY 15 s, op 3 spacing 2 s, presence entry stale after 45 s, presence beat 15 s, presence sweep 30 s.

### 2.5 Database

Each world needs a database of its own. The gateway's boot sweep touches every user row (gw/presence.ts:821-873, 953-962), so on the shared `zekktris_test` it would offline other suites' users.

- Create `zk_conform_node` and `zk_conform_rust` in the `zekktris-test-db` container and drop them at the end. Never use a name starting with `zk_perf` or `zk_repro`.
- Starting a REST node once migrates an empty database (its startup check 6).
- Until separate databases are agreed (open question), run in-process with `resetPresenceOnBoot: false` on `zekktris_test`, under the shared lock.

Seed with `apps/api/test/seed.ts`: `createUser`, `createGuild(owner, everyonePermissions)`, `addMember`, `createRole`, `assignRole`, `createChannel`, `addOverride`, `createDmChannel`, `addRelationship`, `createMessage`. The @everyone role has the same id as its guild. Pin `WORKER_ID` to 900 for the harness and 901 for the REST node, so ids never collide.

Tokens: HS256 with `JWT_SECRET`, header `{"alg":"HS256","typ":"JWT"}`, claims `sub` (user id string), `sid` (session id string), `iat`, `exp`, `iss: "zekktris"`, `aud: "zekktris-web"` (`auth/tokens.ts:42-63`). Each needs a live `sessions` row.

Standard cast, reused by most scenarios:

- Guild G1: owner O, members A (roles R1 and R2), B (no roles), C (has a member override).
- G1 channels: general; secret (denied to @everyone, allowed to R1); a thread under secret; a category denied to @everyone and allowed to R2, with a text channel in it; a voice channel; a stage; one soft-deleted channel.
- Guild G2: A and B only.
- D is A's friend and shares nothing else. E shares only a 1:1 DM with A. A, B and E share a group DM. X is a stranger.

### 2.6 PgProxy

A TCP relay between the target and Postgres. It can cut connections, hold bytes, and count statements (frontend messages `Q` and `E`). It exists because the test container is shared: a scenario must never restart it.

### 2.7 FakeLiveKit

Before evicting a disconnected user from voice, Node asks LiveKit whether they are still in the room (`isStillOnSfu` in `services/voice.ts`, gw/server.ts:250-272). The fake answers GetParticipant in one of three ways: found, 404 with `{"code":"not_found"}`, or never.

### 2.8 Clients

- **Raw**: own framing over TCP, so it can send broken frames, stop reading, or vanish without a FIN. Working copy: `probes/06-tests/rawws.mjs`.
- **ws**: the ordinary library, for everything polite.
- **The real web client**: `packages/client/src/gateway.ts`. It accepts a WebSocket constructor (line 41), so it runs in Node.

Every client keeps an ordered list of raw text, arrival time, and the close code and reason.

### 2.9 Proving that nothing was sent

Do not sleep. Publish the event that must not arrive, then publish a *fence*: a `user` event for the same person with a unique id. The bus keeps order, so once the fence arrives anything still missing was not sent. For paths that read the database first (viewability changes), poll for up to 1 s and then fence.

### 2.10 Stopping a target in the middle of IDENTIFY

A *gate* works on any gateway without touching its code:

1. In a harness transaction, run `LOCK TABLE voice_states IN ACCESS EXCLUSIVE MODE`.
2. The client sends IDENTIFY. Wait until `pg_locks` shows a request on that table with `granted = false`.
3. Change the database on another connection and publish the signal.
4. Commit. The target continues with whatever it read before the change.

Run each race once per table the target reads. In Node, IDENTIFY reads in this order: `sessions`; then `users`, `guild_members`, `dm_recipients`, `read_states`, `relationships`; then `guilds`, `channels`, `roles`, `guild_members`, `member_roles`; then `permission_overrides`; then `voice_states` (gw/server.ts:608-718, `services/permissions.ts:810`). RESUME reads `sessions`, then `users` (gw/server.ts:917-935). If a target never waits on a table, skip that gate, but at least one gate must hold it. If the change is to the locked table itself, make it in the locking transaction.

The code is in `probes/06-tests/lib.ts`. It is written but not yet run.

### 2.11 Comparing

Run the scenario in both worlds with the same seed, normalise both transcripts (section 5), compare. Each scenario also states its expected result, so it can fail even when both targets are wrong in the same way. A scenario may carry `node: known-bug`; it must then pass on Rust, and the run reports it if Node starts passing.

### 2.12 Lanes

- **Fast**: seams on, bus scenarios. Target under 3 minutes, runs on every change.
- **Slow**: real constants, scenarios side by side in one world of many users.
- **Load**: section 9, started by hand.

## 3. Standing in for Redis

### 3.1 Every command the code sends

Found by reading all twelve `new Redis(` sites. The option columns are ioredis settings.

| Client | Offline queue, timeout | Commands |
|---|---|---|
| gw/redis-bus.ts:330 publisher | off, 1000 ms | `PUBLISH` (256), `PING` (301, metrics only), `QUIT` (287) |
| gw/redis-bus.ts:336 subscriber | on, none | `SUBSCRIBE` (204), sent again after a reconnect; `QUIT` (288) |
| gw/presence.ts:891 | off, 2000 ms | `MULTI` (623), `HSET` (625, 708, 796), `PEXPIRE` (626, 709), `HDEL` (628, 713, 798, 859), `HGETALL` (630, 838), `EXEC` (631), `HGET` (788), `QUIT` (662) |
| lib/rateLimit.ts:84 | off, 1000 ms | `EVAL` window script (146), `DEL` (169) |
| cluster.ts:62 | off, 2000 ms | `SET k id PX 30000 NX` (96, 213), `GET` (116), `PEXPIRE` (118), `EVAL` renew (201), `EVAL` release (246), `QUIT` (256) |
| auth/session-blacklist.ts:138 | off, 1000 ms | `SET k 1 EX n` (106), `EXISTS` (116) |
| auth/refresh-replay.ts:404 | off, 1000 ms | `EVAL` put (344), `HGET` (352), `EVAL` spend (359), `EVAL` note (375) |
| auth/webauthn-challenges.ts:69 | off | `SET EX` (59), `GETDEL` (63) |
| auth/quick-login-store.ts:126 | off | `GET` (91, 114), `DEL` (92, 115, 120), `SET EX NX` (99), `SET EX` (106), `GETDEL` (111, 119) |
| auth/device-login-store.ts:652 | off | `SET EX NX` (534, 596), `SET EX` (551, 640), `GET` (561, 575, 581, 589, 627), `DEL` (609, 620), `GETDEL` (618) |
| services/embedCache.ts:62 | off, 1000 ms | `GET` (107), `SET EX` (145) |
| startup-checks.ts:266 | off | `PING` (276), one-shot connection |

ioredis itself adds `CLIENT SETINFO` twice and `INFO` once per connection (**ran**), `SELECT` when the URL names a database, and `AUTH` when it has a password.

Inside the six Lua scripts: `INCR`, `PEXPIRE`, `PTTL`, `GET`, `DEL`, `HSET`, `EXPIRE`, `EXISTS`, `HINCRBY`, `SCARD`, `SADD`, `TTL`. `HEXISTS` appears only in a test.

The gateway itself needs only: `PUBLISH`, `SUBSCRIBE`, `MULTI`, `EXEC`, `HSET`, `HDEL`, `HGET`, `HGETALL`, `PEXPIRE`, `EVAL` of the window script, `QUIT`, plus `SET PX NX`, `GET` and `PEXPIRE` if it leases a worker id.

A Rust Redis library may send others: `HELLO`, or `EVALSHA` with `SCRIPT LOAD` instead of `EVAL`. Add them to the stand-in on purpose when they show up, and never as a silent success.

### 3.2 What the stand-in must get right

- Real TCP and RESP2, several connections sharing one keyspace.
- `SUBSCRIBE` and `PUBLISH` in publish order. A publisher that also subscribes gets its own message back, which is what the echo rule needs.
- `MULTI` replies `QUEUED` and `EXEC` returns one reply per command, in order. Node reads the last one as the `HGETALL` (gw/presence.ts:637).
- `HSET` returns how many fields it created. Node's heartbeat treats 1 as "my entry had vanished" (gw/presence.ts:717-720).
- `HDEL` of the last field removes the key. Expiry in milliseconds.
- `INFO` must contain `loading:0`, or ioredis never becomes ready.
- `EVAL` matched by script text, whitespace folded. An unknown command or script is an error reply and is recorded. A run passes only if that record is empty.

### 3.3 Faults it must offer

`cut()` drops all connections and accepts new ones. `stop()` and `start()` refuse and return. `pause()` and `resume()` accept bytes and answer nothing. `dropPublish(filter)` loses chosen messages. It also counts commands and keeps every published message.

### 3.4 Proof

Appendix B is the stand-in as run: 175 lines. The 25 cases of `presence-cluster.integration.test.ts` passed against it, with these commands and nothing unknown:

```json
{"CLIENT SETINFO":84,"DEL":1,"EXEC":134,"HDEL":36,"HEXISTS":1,"HGET":6,"HGETALL":148,"HSET":112,"INFO":42,"MULTI":134,"PEXPIRE":109,"PING":1,"SELECT":42}
```

The pub/sub half and the scripts have not been exercised by a suite yet. It is not a performance stand-in: sign off load on a real Redis 7.

## 4. Putting events on the bus

### 4.1 Envelope

One JSON object per message (gw/redis-bus.ts:131-149):

```json
{"i":"harness","t":"MESSAGE_CREATE","d":{"id":"1"},"a":{"kind":"channel","channelId":"5","guildId":"7"}}
```

`i` is the publisher's instance id. A target ignores messages carrying its own `i` (216). Learn a target's id from its first publish, for example the PRESENCE_UPDATE after a connect.

### 4.2 Audiences

All ids are decimal strings (gw/redis-bus.ts:44-57):

```json
{"kind":"user","userId":"12"}
{"kind":"dmRecipient","userId":"12","channelId":"9"}
{"kind":"guild","guildId":"7"}
{"kind":"channel","channelId":"5","guildId":"7"}
{"kind":"channel","channelId":"9","guildId":null}
{"kind":"users","userIds":["12","13"]}
{"kind":"presence","guildIds":["7"],"dmChannelIds":["9"],"userIds":["12"],"self":{"userId":"12","chosenStatus":"invisible"}}
{"kind":"multiUser","guildIds":["7"],"userIds":["12"]}
```

`self` is absent when there is none.

### 4.3 Internal signals

Never forwarded to a client (gw/registry.ts:588). Shapes from gw/dispatch.ts:603-611, 646-649, 712-719, 788-791, 849-852, 1335-1339, 1441-1445, 1471-1475:

```json
{"i":"harness","t":"_zk.internal.force_disconnect","d":{"userId":"12"},"a":{"kind":"user","userId":"12"}}
{"i":"harness","t":"_zk.internal.viewability_invalidate","d":{"scope":"guild","guildId":"7"},"a":{"kind":"guild","guildId":"7"}}
{"i":"harness","t":"_zk.internal.viewability_invalidate","d":{"scope":"user","guildId":"7","userId":"12"},"a":{"kind":"guild","guildId":"7"}}
{"i":"harness","t":"_zk.internal.membership","d":{"op":"guild_add","userId":"12","guildId":"7","viewableChannelIds":["5"]},"a":{"kind":"user","userId":"12"}}
{"i":"harness","t":"_zk.internal.membership","d":{"op":"guild_remove","userId":"12","guildId":"7"},"a":{"kind":"user","userId":"12"}}
{"i":"harness","t":"_zk.internal.membership","d":{"op":"guild_drop","guildId":"7"},"a":{"kind":"guild","guildId":"7"}}
{"i":"harness","t":"_zk.internal.membership","d":{"op":"dm_add","userIds":["12","13"],"channelId":"9"},"a":{"kind":"users","userIds":["12","13"]}}
{"i":"harness","t":"_zk.internal.membership","d":{"op":"dm_remove","userId":"12","channelId":"9"},"a":{"kind":"user","userId":"12"}}
```

`viewableChannelIds` is missing from the JSON when the publisher had none.

### 4.4 Rules for injecting

- Build messages with `JSON.stringify`, never by hand. Node parses and re-serialises `d`; a gateway that forwards the bytes untouched gives the same text only if the input was already compact.
- Publish on one connection when order matters.
- Commit the database change before publishing its signal, as the services do.

## 5. What counts as equal

### 5.1 Compared exactly

- `op`, `t`, whether a key is present, null or missing, whether an id is a string or a number.
- `s`: starts at 1 with READY and rises by exactly 1 per DISPATCH on that session, across resumes. No other op carries `s`. [critic] For Rust that holds for what goes to a live socket. The frames a RESUME *replays* rise too, but may skip numbers: status changes and RESUMED are not kept for replay (spec 01, 10.3; spec 04, 16.4 c). No app looks for holes. A skipped number of any other event is a failure.
- The raw text of forwarded events: `{"op":0,"t":"…","d":…,"s":N}` (gw/connection.ts:488-504).
- Fixed frames: `{"op":7,"d":{"heartbeat_interval":30000}}`, `{"op":8}`, `{"op":6,"d":{"resumable":false}}`.
- Close code and reason.

### 5.2 Replaced before comparing

- `session_id`, and any id minted during the run: first one seen becomes `<id1>`, and so on.
- ISO times, after checking they match `YYYY-MM-DDTHH:MM:SS.mmmZ`.
- TYPING_START `timestamp`, a whole number of seconds.
- Key order inside objects the gateway builds itself (READY, CHANNEL_CREATE) is reported, not failed.

### 5.3 Order

May differ:

- The items of `guilds`, `private_channels`, `read_state` and `voice_states` in READY. The queries have no ORDER BY.
- Frames that follow READY from independent work: your own and others' PRESENCE_UPDATE, MESSAGE_DELIVERED, ACHIEVEMENT_UNLOCK.
- Channels within one visibility change, but all CHANNEL_DELETEs come before the CHANNEL_CREATEs (gw/dispatch.ts:1263-1281).
- Presence: compare the last frame per recipient, subject and `guild_id`, not the count.

Must not differ: the order of events injected on the bus, READY first, replayed frames before RESUMED.

### 5.4 What the apps depend on

| Fact | Where |
|---|---|
| Android drops anything but text frames. Never send binary | Gateway.kt:174 |
| All three give up on a socket if a heartbeat ack takes over 10 s | packages/client/src/gateway.ts:64, Gateway.swift:78, Gateway.kt:363 |
| The web app sends its first heartbeat within 2 s of HELLO, so often before READY. iOS and Android may wait up to 30 s | gateway.ts:72, 556; Gateway.swift:444; Gateway.kt:241 |
| INVALID_SESSION after a RESUME means "IDENTIFY on this same socket" | gateway.ts:424-434, Gateway.swift:253-266, Gateway.kt:204-211 |
| INVALID_SESSION after an IDENTIFY makes the web client stop for good. Never send it for a passing fault such as a database error, a rate limit or a shutdown | gateway.ts:436-442 |
| iOS takes `s` from any frame that has one | Gateway.swift:239 |
| None of the three acts on the close code. They only need the close to happen | gateway.ts:339-350, Gateway.swift:206-212, Gateway.kt:149-163 |
| RESUMED carries no `features`; clients keep those of the last READY | gateway.ts:457-461 |
| Op 5 is never sent by Node. Only Android would react | Gateway.kt:226-229 |
| After a drop every client returns 1.0 to 1.5 s later, then backs off to 30 s | gateway.ts:380-390, Gateway.swift:514-534, Gateway.kt:162-163 |

`Gateway.swift` is in `ios-native/Zekktris/`, `Gateway.kt` in `android-native/app/src/main/kotlin/com/zekktris/data/`.

## 6. Scenarios

A star marks a security scenario. "Node" says how Node does today: **ran**, **test** or **read** as in section 0, **bug** if Rust must do better, **split** if it fails as soon as sockets leave the REST process.

### 6.A Upgrade

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| A1 | `GET /gateway`, version 13 | 101 with `Upgrade: websocket`, `Connection: Upgrade`, `Sec-WebSocket-Accept`, nothing else. Then one unmasked text frame: HELLO | No app connects | ran |
| A2 | `/gateway?x=1`; version 8 | As A1. [critic] Rust may refuse version 8 (spec 01, 2.1) | | ran |
| A3 | `/gateway/`, `/`, `/Gateway`, `/gateway%20`, `//gateway`, absolute-form URI | TCP closed without a byte (gw/server.ts:385-394). [critic] Rust: 404 (spec 05, 9.6) | | ran |
| A4 | POST with upgrade headers | 405, body `Invalid HTTP method` | | ran |
| A5 | `Upgrade: h2c`; key missing or short; version 12 or missing | 400 with `Invalid Upgrade header`; `Missing or invalid Sec-WebSocket-Key header`; `Missing or invalid Sec-WebSocket-Version header` plus the header `Sec-WebSocket-Version: 13, 8` | | ran |
| A6 | No Upgrade header | An ordinary HTTP answer, never a socket. [critic] Rust: 426 (spec 05, 9.6) | | ran |
| A7 | `Sec-WebSocket-Protocol: a, b`; then `a, a` | `a` is echoed; 400 `Invalid Sec-WebSocket-Protocol header` | A browser drops a socket whose offer is not echoed | ran |
| A8 | permessage-deflate offered; a rubbish extensions header | No extension in the reply | Compressed frames nobody can read | ran |
| A9 | `Origin: https://evil.example` | Accepted. Identity comes from the token in IDENTIFY, not from a cookie | | ran |
| A10★ | 121 upgrades in a minute from one address, `TRUST_PROXY=true` | The 121st gets the 429 below. Another address is fine. Two addresses in one IPv6 /64 share a budget. The leftmost X-Forwarded-For is never used. With `TRUST_PROXY=false` both headers are ignored (`lib/request.ts:34-56`) | Connect floods, or everyone behind Caddy sharing one budget | test |
| A11 | Broken upgrades to `/gateway`; upgrades to other paths | The first count against the limit, the second do not (gw/server.ts:388-401) | | read |
| A12 | Limits set to `0`, empty, `-1` | Off; the defaults 120 and 60; refuses to start | A blank line in `.env` switches limits off | test |
| A13 | Redis down, then hung | 101 anyway, within 1 s when hung | A cache fault locks everyone out | read |
| A14★ | Open TCP and send half a request | Cut. Node's http default is 60 s | Idle sockets pile up | read |

The 429, exactly (gw/server.ts:411-415):

```
HTTP/1.1 429 Too Many Requests
Retry-After: <seconds, rounded up, at least 1>
Connection: close
Content-Length: 0
```

### 6.B Frames before IDENTIFY

Payload of one text frame, all **ran**:

| Sent | Result |
|---|---|
| `{"op":1}`, `{"op":1,"d":null}`, `{"op":1.0}`, `{"op":1e0}`, `{"op":1}` plus newline, `{"op":9,"op":1}`, `{"op":1}`, `{"op":1,"d":"\ud800"}`, `d` nested 200 or 30,000 arrays deep | `{"op":8}` |
| `{"op":3,"d":{"active":false}}` | Nothing, socket stays |
| `{"op":"1"}`, `{"op":null}`, `{}`, `[]`, `null`, `true`, `1`, `"x"`, empty, two spaces, `{op:1}`, `{"op":1} x`, a BOM before the JSON, a raw control character in a string, `{"__proto__":{"op":1}}`, `{"op":NaN}` | 4000 `malformed frame` |
| op 0, 5, 6, 7, 8, 9, -1, 1.5 | 4000 `unsupported op 0`, and so on |
| `{"op":-0}`, `1e400`, `1e21`, `123456789012345678901`, `0.1e-7`, `{"op":1,"op":9}` | 4000 `unsupported op` followed by `0`, `Infinity`, `1e+21`, `123456789012345680000`, `1e-8`, `9` |

Rust may differ here in two ways, because no app sends such frames. It may answer 4000 `malformed frame` for JSON nested deeper than 128 or with a repeated key, and it may print odd numbers its own way in the reason. It must never crash: the 30,000-deep case is a stack test.

WebSocket level, all **ran**:

| Sent | Result |
|---|---|
| Binary frame holding `{"op":1}`, also with invalid UTF-8 inside a string | `{"op":8}` |
| Text split over three frames; a ping between the parts | Ack; the pong comes first |
| Ping with 125 bytes | Pong with the same bytes |
| Unsolicited pong | Nothing |
| Text with invalid UTF-8; close with an invalid UTF-8 reason | Close 1007, empty reason, FIN |
| Unmasked frame, RSV1 set, opcode 3 or 11, continuation without a start, new text inside a split message, split ping, 126-byte ping, close code 1005 or 999, one-byte close | Close 1002, empty reason, FIN |
| 65,536 bytes | Accepted |
| 65,537 bytes, in one frame or two; a header claiming 1 GiB with no body | Close 1009, empty reason, FIN. The header alone is enough |
| Close 1000 `bye`; 4000; no code | Echoed as it came, FIN |
| Two bad frames back to back | One close |

After a close the server starts itself (4000 to 4009), the TCP connection stays open until the client answers. Drop it after 30 s at the latest (the ws library's default, **read**), and ignore anything that arrives meanwhile.

### 6.C IDENTIFY and timers

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| C1 | Valid token | READY is the first DISPATCH, `s` = 1 | | test |
| C2 | `d` missing, null, a string or an array; token missing, empty or a number | `{"op":6,"d":{"resumable":false}}`, then 4004 `missing token` (gw/server.ts:568-571) | | read |
| C3★ | Rubbish token, other secret, `alg: none`, HS512, wrong `iss`, wrong `aud`, an intent token (`aud` `zekktris-intents`), expired 5 s ago, `nbf` in the future, no `sid`, `sid` not a number | INVALID_SESSION, 4004 `invalid token` | Accounts taken over. Rust's `jsonwebtoken` allows 60 s past expiry and skips `nbf` unless told otherwise; Node allows 0 | read |
| C4★ | Session row missing or `revoked_at` set | INVALID_SESSION, 4004 `session revoked`. A row whose `expires_at` has passed is still accepted: only `revoked_at` is read (608-617) | A signed-out device comes back | read |
| C5★ | Permanent ban, running timed ban, `deleted_at` set | INVALID_SESSION, 4004 `account unavailable`. An expired timed ban gives READY | | test |
| C6★ | 61 IDENTIFY or RESUME attempts for one user in a minute | 4008 `rate limited`, with no INVALID_SESSION. Counted after the token verifies and before any database read (587-593) | With INVALID_SESSION the web app stops for good | test |
| C7 | IDENTIFY after READY | 4005 `already authenticated`. The session can still be resumed | | read |
| C8★ | Two IDENTIFYs back to back, also for two users | 4005, no READY, nothing left registered | Socket registered under two people | test |
| C9 | Heartbeat while IDENTIFY is loading | Ack before READY (gw/server.ts:1048-1058) | Reconnect loop on slow databases | read |
| C10 | Say nothing | 4009 `IDENTIFY not received in time` after 15 s. A refused RESUME does not restart the clock | | read |
| C11 | Stop heartbeats | 4009 `heartbeat lapsed` 40 to 50 s after the last one (gw/connection.ts:205-210) | Dead phones look online | read |
| C12 | Database fails during IDENTIFY | 4000 `internal error`, process lives, next IDENTIFY works | | read |

### 6.D READY

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| D1 | A connects | Keys `session_id`, `user`, `guilds`, `private_channels`, `read_state`, `voice_states`, `features`. Same content as Node for the same user (gw/server.ts:723-750) | Missing chats, wrong unread counts | read |
| D2 | Same | `features` is `{"presence_activity":true,"zekk_pet":true,"poke_state":true,"send_attempts":true}` | Apps fall back to old behaviour | test |
| D3★ | Someone is in a voice channel hidden from B | B's `voice_states` leaves them out. DM calls B belongs to are in | Who is in a private room | read |
| D4 | New account | Empty arrays, not null | iOS and Android decode errors | read |
| D5 | 200 guilds, 5,000 channels, 5,000 read states | READY arrives. At most 14 statements before it, whatever the guild count (**read**: 1, 5, 6, 2) | Time and query count grow with guilds | read |

### 6.E Delivery

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| E1 | `user` event, two devices | Both get it once | | test |
| E2 | `dmRecipient`, one socket holds the DM and one does not | Only the holder | A closed DM comes back | test |
| E3 | `guild` event | Every member connection, no one else | | test |
| E4★ | `channel` event on secret | A gets it. B, C, D, E and X do not | Private messages | test |
| E5★ | `channel` event with `guildId` null | Holders of that DM only | Private messages | test |
| E6 | `users` with a repeated id | One copy each. Node sends two (gw/registry.ts:743-752); do not copy | | bug |
| E7 | `multiUser`, recipient in two guilds and in the list | One frame | Doubled updates | test |
| E8★ | `presence` with `self`, recipient shares two guilds and a DM | One frame per guild with that `guild_id`, then one with `guild_id` null. Only the subject's own null frame has `chosen_status`. [critic] Rust doesn't pass the message on, it recomputes the person (spec 04, 13.2): give the `users` row the same status and pick first, or the frames say what the row says. A connection that said it is a phone gets one frame per change (spec 04, 16.4 e) | Invisible people exposed | test |
| E9★ | Event for a stranger's guild or DM | Nothing, proved by a fence | | test |
| E10 | Payload with `\ud800` in a string, emoji, 40 KB of text, `1e21`, nested objects | Same bytes as published | A Rust `Value` rejects the lone surrogate and the message vanishes | read |
| E11★ | Unknown `t` starting `_zk.internal.` | Never reaches a client | Internal ids | test |
| E12 | Message without `d` | Frame has no `d` key | | read |

### 6.F Changes to what a connection may see

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| F1 | `guild_add`, then GUILD_CREATE, GUILD_MEMBER_ADD | Both arrive in that order. Afterwards events of the listed channels only | New member sees nothing until reconnect | test |
| F2★ | GUILD_MEMBER_REMOVE, GUILD_DELETE, then `guild_remove` | Both frames arrive, then nothing more from the guild | A kicked member keeps reading | test |
| F3★ | `guild_drop` | Same for every member, without a member list | | test |
| F4★ | `dm_add`; `dm_remove` | Events start; events stop | | test |
| F5★ | Deny VIEW on general for @everyone, signal `guild` | B gets CHANNEL_DELETE `{"id":"…","guildId":"…"}` and nothing more from it. A keeps what a role still allows | Private channel leak | test |
| F6 | Allow it again; create a channel | CHANNEL_CREATE with the full DTO, only to people who can now see it | | test |
| F7★ | Hide a voice channel or stage someone is in | Their `voice_states` row goes, VOICE_STATE_UPDATE to the guild, STAGE_PARTICIPANTS_UPDATE without them (gw/dispatch.ts:1206-1258). [critic] With Rust the API does this (spec 02, 8.3 item 1): needs the REST node | They keep listening | test |
| F8★ | Show, then hide, 1 ms apart, 200 times | Ends hidden. Node runs both recomputes at once and the older read can finish last | Leak until reconnect | bug |
| F9★ | Messages at 500 per second while the channel is hidden | None after the client has CHANNEL_DELETE. That frame arrives within 1 s of the signal | | read |
| F10 | Signal without any change | No frames | | read |
| F11 | Signal while a device is detached | Its frames are replayed on RESUME | | read |
| F12 | 300 members online, one signal | Constant number of statements | Database overload on a role edit | test |

### 6.G RESUME

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| G1 | Drop, publish 5 events, RESUME with the last seq | The 5 frames byte for byte with their old `s`, then `{"op":0,"t":"RESUMED","d":{"session_id":"…"},"s":N}`, then new events | Lost or doubled messages | test |
| G2 | RESUME fully caught up | RESUMED only | | read |
| G3 | `seq` ahead of the server | INVALID_SESSION, socket open, IDENTIFY on it works | | test |
| G4 | Unknown session id | Same | | test |
| G5 | After the window | Same | | test |
| G6★ | Another user's session id | Same, and the owner's session is untouched (gw/registry.ts:245-252, gw/server.ts:975) | Reading someone's missed messages | read |
| G7 | 1,024 events in the gap; then 1,025 | All replayed; refused | A silent hole in the chat | read |
| G8 | Frames of 1,000 ASCII characters | 262 fit, 263 do not (cap 262,144; the newest frame is always kept, gw/resume.ts:92) | | read |
| G9 | `d` null, `session_id` missing, `seq` a string | INVALID_SESSION, socket open, no budget used (gw/server.ts:887-896) | | read |
| G10 | RESUME while the old socket still looks alive | Old one closes with 4000 `resumed on a new connection`. Nobody sees the user go offline | Presence flicker, dropped calls | test |
| G11 | Same with too large a gap | INVALID_SESSION, old socket untouched | | read |
| G12★ | RESUME after a ban, a deletion, a revoked session | INVALID_SESSION and 4004, as for IDENTIFY | A banned person keeps reading | test |
| G13 | Same user, token of another sign-in | Works, and the socket now belongs to that sign-in | | read |
| G14 | Channel hidden during the gap | Frames sent before the change are replayed, none after it | Leak through replay | test |
| G15 | Ten drops and resumes in a row | `s` without a gap or repeat ([critic] gaps in replayed frames: 5.1) | | read |
| G16 | RESUME on a resumed socket | 4005 | | read |

Counting note: the cap in G8 is in UTF-16 units in Node (`json.length`). Bytes are fine in Rust. With non-Latin text the client then falls back to IDENTIFY a little sooner.

### 6.H Races

Each runs once per gate (2.10) and 200 times without one.

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| H1 | Client closes during IDENTIFY | No event is ever sent for that session, no presence entry is left after the graces, the user ends offline | Ghosts that stay online | read |
| H2★ | Channel hidden during IDENTIFY | After READY, no event from it. If it was made visible instead, events arrive | Private messages until reconnect | bug |
| H3★ | Kicked during IDENTIFY | After READY, no event of that guild | Same | bug |
| H4 | Joined during IDENTIFY | Later guild events arrive | Dead server until reconnect | bug |
| H5 | DM opened during IDENTIFY | Its messages arrive. Node heals itself, since every DM send repeats `dm_add` (gw/dispatch.ts:703-720) | Lost first message | read |
| H6★ | Banned during IDENTIFY, signal sent | Socket closed with 4004 within 1 s, with or without READY first | A banned person stays connected | bug |
| H7★ | Sessions revoked during RESUME (gate on `users`) | Same | "Sign out everywhere" misses a device | bug |
| H8 | 20 RESUMEs of one session at once | Exactly one socket ends up open and resumed. The rest are closed with 4000 or got INVALID_SESSION. The next event arrives once, with the next `s` | Two sockets on one session, seq mixed up | read |
| H9 | RESUME while 1,000 events per second arrive | `s` runs on without gap, repeat or swap, RESUMED in its place ([critic] gaps in replayed frames: 5.1) | Lost messages | read |
| H10 | Old socket's close arrives after the takeover | No offline flip, new socket unaffected | | test |
| H11 | Events during IDENTIFY | None before READY | Apps handle events with no state | read |
| H12 | Heartbeats while RESUME waits on the database | Acked | | read |
| H13 | Status PATCH and op 3 at the same moment, 200 times | Row and last frame agree with the inputs | Stuck status | test |

Why Node fails H2, H3, H4 and H6: a connection enters the lookup tables only after READY (gw/server.ts:688-758), and the signal handlers look only there (gw/dispatch.ts:1315-1396, 1480-1484). One way to pass: register the user as "connecting" before the first read, note which signals arrive, and re-check or re-read before going live.

### 6.I Revocation while connected

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| I1★ | `force_disconnect` for a user with three devices | All close with 4004 `account disabled` within 500 ms. No INVALID_SESSION. Others unaffected (gw/dispatch.ts:1315-1324) | A banned person keeps reading | read |
| I2★ | REST: ban (admin.ts:705), staff sign-out (1741), password reset (auth.ts:1440), password change with "sign out others" (users.ts:988), revoke sessions (1248, 1279) | As I1, end to end | | read |
| I3 | After a password change, the kept device returns | RESUME works | | read |
| I4★ | Delete an account, by its owner (users.ts:2935) or by staff (admin.ts:783) | All its sockets close with 4004. These two loops only reach sockets in the REST process | A deleted account keeps reading | split |
| I5★ | Page-hide beacon (auth.ts:1104-1124) | Only that sign-in's sockets close, 1000 `page hide beacon` | Closed tabs look online for 40 s | split |
| I6 | `POST /auth/logout` (auth.ts:1063), refresh-token theft (954, 999) | Node leaves the socket open. Match it unless the open question is decided | | read |
| I7 | Access token expires while connected | Nothing happens | | read |

### 6.J Presence

Run the 26 cases of `multi-device-presence` first. Then:

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| J1 | Connect | Redis hash `zekktris:presence:u:<id>`, field = the target's instance id, value such as `{"l":1,"a":1,"r":1,"t":<ms>}`, key expiry 90,000 ms. `t` within 2 s of now | Node reads the user as gone | test |
| J2 | Last device leaves | Still shown until the voice grace ends, then offline | Flicker on every network change | test |
| J3 | Idle updated device; active old device; settled hold of an active updated device | `{"l":1,"a":0,"t":…}`; `{"l":1,"a":1,"g":1,"t":…}`; `{"l":1,"a":0,"h":1,"ha":1,"hr":1,"t":…}` (gw/presence.ts:217-227). [critic] In the last one Rust also writes `c` (spec 05, 3.5) | Replicas disagree | read |
| J4 | Status PATCH on the REST node | It sums the target's entry and broadcasts; the devices get `chosen_status` | Picking Online shows offline | test |
| J5★ | Invisible user connects, idles, leaves | Everyone else sees only `offline`. `last_seen_at` does not move | Invisible exposed | test |
| J6 | Reconnect with an unchanged status | Peers end on the right status. The number of frames may differ (section 7) | | test |
| J7 | Op 3: before IDENTIFY, repeated, malformed, ten flips in 2 s | Ignored, ignored, ignored, one change with the last value. Never closes the socket | | test |

### 6.K Voice and stage

[critic] K2 to K6 need the API as well: it does the clean-up, the gateway only keeps the time (spec 05, 3.5 and 3.6). LiveKit's settings go to the API. Expect 45 to 48 s, not 45.

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| K1 | In voice, drop, return within the grace | Nothing happens | Calls end on a WiFi switch | read |
| K2 | Do not return, LiveKit says gone or is not set up | After 45 s: row deleted, VOICE_STATE_UPDATE to people who can see the channel | Ghost in the call | read |
| K3 | Do not return, LiveKit says still there | Row stays. Asked again every grace, 40 times at most | Audio works but every control fails | read |
| K4 | 1:1 call | MESSAGE_CREATE with the call record, once | Doubled or missing records | read |
| K5 | On a stage roster | STAGE_PARTICIPANTS_UPDATE without them | Ghost speaker | read |
| K6 | REST node and target both running | Each of the above exactly once | | read |

### 6.L Side effects of connecting

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| L1 | Messages waited in 1:1 DMs | MESSAGE_DELIVERED to each author, one per author and channel, at most 500 messages. Rows are stamped even when receipts are off, but then nothing is sent (gw/server.ts:770-813) | "Sent" never turns to "Delivered" | read |
| L2 | DM to someone who is online | Author gets MESSAGE_DELIVERED at once. `routes/messages.ts:1518` asks the local registry, which is empty in the REST node | Same | split |
| L3 | Earned achievement not yet announced | ACHIEVEMENT_UNLOCK after connecting (gw/connection.ts:265-267) | Unlock never announced | split |
| L4 | Connect, not invisible | `last_seen_at` stamped at the start as well as at the end | Wrong "last seen" after a crash | read |

### 6.M Slow and hostile clients

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| M1★ | Stop reading, keep events coming | Dropped without a close frame once more than 4,194,304 bytes plus the READY size are queued (gw/connection.ts:564-573). The target grows by at most 5 MiB per such client | One client fills server memory | test |
| M2 | Read slowly but steadily | Never dropped | Phones on bad links kicked | read |
| M3 | READY of 6 MB on a slow link | Delivered | Big accounts cannot connect | test |
| M4 | 100 stalled and 100 healthy clients in one guild | Healthy p99 stays under 100 ms | One bad reader slows everyone | read |
| M5★ | 1,000 heartbeats at once; 1,000 pings | 4008 `rate limited`. The 121st small frame in one instant is over | CPU burned | test |
| M6★ | Two 60 KB frames in one instant | The second is over: each costs 61 of 120 tokens | | read |
| M7 | 20 op 3 frames a second for a minute | Fine: a real desktop app does this in calls (gw/frameBudget.ts:15-23) | Calls drop | test |
| M8 | Heartbeats without reading | One ack may answer several. No pile-up | | test |
| M9★ | 10,000 sockets that never IDENTIFY | Gone after 15 s, memory back | | read |
| M10 | Never answer our close | Socket gone within 30 s | Leaked sockets | read |

### 6.N Bus and Redis trouble

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| N1★ | Not JSON, `{}`, unknown `kind`, id `abc`, no `a`, 5 MB of rubbish | Ignored and logged. The next event arrives | One bad message stops the server | test |
| N2 | Message with the target's own `i` | Ignored | Everything doubled | test |
| N3 | `cut()` | Subscribed again within 5 s. Events in between may be lost, none doubled. [critic] If one was lost and the API sends counters (spec 02, 12.3), everyone also gets a second READY | Chat silently dead | read |
| N4 | `stop()` for 60 s, then `start()` | Sockets stay. IDENTIFY works. Presence right within one 15 s beat of the return | | test |
| N5 | `pause()` | READY within 3 s: limits give up after 1 s each, and presence comes after READY. [critic] Rust writes its presence entry *before* READY (spec 04, 7.1), with a limit of 1 s, so the same 3 s hold | Nobody can connect | read |
| N6 | 10,000 numbered events | In order on every connection | Edits before messages | read |
| N7 | Redis down, target publishes | Its own clients still get the event (gw/redis-bus.ts:221-226) | | test |

### 6.O Restarts

| Id | Do | Expect | If wrong | Node |
|---|---|---|---|---|
| O1 | SIGTERM the target | Every client closes with 1001 `server shutting down`. Its presence fields are gone, or `{"l":0,"a":0,"g":1,"t":…}` for old clients. [critic] Rust leaves a settled hold for everyone instead, `{"l":1,"a":0,"h":1,"ha":…,"t":…}` plus `c` (spec 04, 16.4 b; spec 05, 3.5). Exit 0 within 10 s | | read |
| O2 | Clients come back | RESUME refused, IDENTIFY on the same socket, READY | | test |
| O3 | SIGKILL the target, one of two users returns | The other reads offline within 80 s: 45 s stale plus a 30 s sweep. [critic] Rust doesn't sweep in its first 60 s (spec 04, 16.4 b): offline about 60 s after the restart, and not before | People online for ever | test |
| O4 | SIGTERM and SIGKILL the REST node with people online | Clients see no frame at all. No status row changes. Its boot sweep must accept the target's entries (gw/presence.ts:845-863). [critic] In `external` mode the API has no sweep at all (spec 04, 13.3) | Everyone flips offline on each API deploy | read |
| O5 | REST node down for 35 s | `zekktris:cluster:leader` is not held by the Rust process | Clean-up, scheduled messages and disappearing messages stop: `isLeader()` gates them all (`lib/leaderTimers.ts`) | read |
| O6 | The presence sweep after the split | Someone runs it. Node starts it only in `attachGateway` (gw/server.ts:146-157) | O3 never heals | split |
| O7★ | PgProxy cuts the database for 20 s during a hide signal | Clients stay connected. The hide is applied once the database is back. Node drops it: no retry (gw/dispatch.ts:1419-1422) | Leak until reconnect | bug |
| O8 | Rust mints ids | It holds `zekktris:cluster:worker:<n>` (`SET … PX 30000 NX`, renewed every 10 s). No other process has that number. [critic] Not needed: the Rust gateway creates no ids (spec 05, 3.4) | Colliding message ids | read |

### 6.S [critic] Added by the review

These were in no spec. S1 to S6 and S12 fail when the specs are built as they were first written. That was shown with models, the permission vectors or the real presence engine, not yet with a running gateway (numbers in `07-critic.md`). S7 to S11 come from reading only.

| Id | Do | Expect | If wrong |
|---|---|---|---|
| S1★ | Let someone connect, so that the guild's rows are held. Hide secret, commit, publish the signal while the delivery loop is busy (a slow refresh of another guild) and let B connect at that moment. 200 times | After READY, no event from secret reaches B | A private channel stays open to B until the next change |
| S2★ | A member override shows secret to C. Kick C, let C rejoin by invite within 10 s and connect a second device | No event from secret reaches either device | A kick doesn't take the private channel away |
| S3★ | A text channel left behind in a deleted category that was hidden from @everyone (vector `child_of_a_deleted_category`). Send the signal `guild` | B gets no CHANNEL_CREATE and no event of it, from the refresh as from IDENTIFY | A private channel opens on the next role edit |
| S4 | Phone in use and idle desktop on one gateway. SIGKILL it, start it again, only the desktop returns | The person reads idle within 80 s, and the dead gateway's field is gone from the hash | Online for good though nobody is there |
| S5 | Restart the API, then PATCH `status: dnd` for someone connected, as the first request | Nobody sees `offline`. The answer says `effectiveStatus: "dnd"` | Everyone flashes offline once per deploy |
| S6 | PATCH a status and drop its bus message (`dropPublish`), then an op 3 from the same person that changes nothing visible, then wait 15 s | Others have the new status | A wrong dot until the person's next change |
| S7 | Hold an IDENTIFY (2.10) and publish `session_disconnect` for its sign-in | READY comes | A page that is reloaded waits a second longer, or loses its place in the queue after a restart |
| S8 | A calls B on an iPhone's connection. Hold A's IDENTIFY after it has read `voice_states`, let B join, release it | READY lists B, or `voice_states` was read again before it | A's iPhone hangs up on B |
| S9 | SIGTERM while 50 sign-ins are under way and some of these people are in voice | Every person in voice stays in `zekktris:gateway:gone`; no entry says `l - h > 0` | Ghosts in voice when no gateway comes back |
| S10 | On one socket: `{"op":4,"d":{}}` every 10 s, nothing else | Closed with 4009 after 15 s all the same | Sockets held open without a sign-in |
| S11 | 3,000 sockets whose RESUME is refused are waiting for their turn. One more IDENTIFYs without having tried a RESUME, and a status changes 20 s before its READY would have come | The new one is served within 1 s, and knows the new status | An app opened during a restart misses unread marks and dots |
| S12 | Someone without a connection here whose row says `offline`. Publish a PRESENCE_UPDATE for them that says `idle` and names a guild, as if it had been on its way for a while | Others get `offline`, never `idle` | Someone who left, or picked Invisible, is shown as there until their next change |

### 6.P The real apps

- P1: run `GatewayClient` through connect, drop, RESUME, server restart, expired token.
- P2: replay the exact frames iOS and Android send: heartbeat `{"op":1,"d":{"seq":null}}` before any event, IDENTIFY with `properties`, with and without `presence`.
- P3: a build of each app against the Rust gateway, by hand, before release.

### 6.Q★ Random permission worlds

Generate 200 guilds: random roles, positions, permission bits, overrides for @everyone, roles and members, categories, threads, soft-deleted channels, owners and administrators. Connect 30 people. For every channel publish one message and note who gets it. The set must equal Node's `listViewableGuildChannelIdsByGuild` (`services/permissions.ts:810`). Then change three things at random, signal, and check again. Print the seed on failure.

### 6.R Numbers to carry over as unit tests

Token bucket (rate per second, burst): cost is 1 plus 1 per whole 1,024 bytes.

- (10, 20): 20 frames at t=0 pass, the 21st fails; at 100 ms one passes, the next fails.
- (10, 5): at t=60 s exactly 5 pass.
- (10, 10): two 4,096-byte frames pass, then a 1-byte frame fails.
- (10, 2) started at 1000 ms: two pass, then one at 500 ms fails. A clock going back earns nothing.
- (60, 120): one 60-byte frame every 50 ms plus one every 30 s, for a minute: all pass.

Replay buffer: with seqs 5, 6, 7 kept and the server at 7, resuming from 7, 6 or 4 works, from 3 or 8 does not. Empty buffer: 0 of 0 works, 0 of 5 does not. Size 3 after five frames keeps 3, 4, 5. Age 100 ms: frames at 1000 and 1050 go when one arrives at 1200.

Address keys: `2001:db8:1:2::1` and `2001:0DB8:0001:0002:FFFF:FFFF:FFFF:FFFF` give `2001:db8:1:2::/64`. `2001:db8::5` gives `2001:db8:0:0::/64`. `::1` gives `0:0:0:0::/64`. `203.0.113.7`, `::ffff:203.0.113.7` and `::ffff:cb00:7107` stay as they are.

## 7. Do not copy

| Node today | Why not | What clients need |
|---|---|---|
| Signals that arrive while a client is connecting are missed (H2 to H4, H6, H7) | Private channels and bans leak | The right view once READY is out |
| Two visibility recomputes can finish in the wrong order (F8) | Leak | Final state equals the database |
| A failed recompute is not retried (O7) | Leak | Same |
| Every connect re-announces the user to all co-members, changed or not (gw/server.ts:827-846) | Frames grow with the square of the people online: 10,000 people in one guild reconnecting is up to 100 million frames | A peer's dot that was wrong gets corrected. Changes must still go out |
| Each connection stores its own copy of up to 256 K characters of replay (gw/connection.ts:495-496) | 25,000 people would need about 6 GB | Replay itself. Share one body per event and keep only the seq per connection |
| One Redis pipeline for everyone online every 15 s, two commands per user (gw/presence.ts:705-715) | 50,000 commands at 25,000 people, under a 2 s timeout | Entries never older than 45 s. Send them in small batches |
| CHANNEL_CREATE and CHANNEL_DELETE can go to the old connection object when a RESUME lands during a recompute (gw/dispatch.ts:1170-1281) | The frame is lost | The frame on the live socket |

## 8. Node changes the suite will demand

These fail with any separate gateway, Rust or Node:

1. Account deletion must use `forceDisconnectUser` instead of the local loop (`routes/users.ts:2935`, `routes/admin.ts:783`).
2. The page-hide beacon needs a signal that names the sign-in session (`routes/auth.ts:1104-1124`).
3. "Is the recipient online" for delivery receipts needs another source than the local registry (`routes/messages.ts:1518`).
4. Something must run the achievement check at connect (gw/connection.ts:265-267).
5. Something must run the presence sweep and the boot reset when `attachGateway` is not called (gw/server.ts:141-157).
6. The admin page and Prometheus need connection counts from the gateway (`services/metrics.ts:194-195`).

## 9. Load plan

### 9.1 Where we start

Node, 1,000 people, REST and gateway in one process, no Redis (`perf/result-node-now-1000.json`):

| Stage | Server MB | CPU s in the stage | Longest stall ms | Other |
|---|---|---|---|---|
| Nobody online | 245 | 1.6 | 20 | |
| Everyone online | 518 | 6.0 | 39 | All READY in 4.4 s |
| 10 s quiet | 669 | 7.9 | 44 | Presence still going out |
| 600 messages in 60 s | 1,098 | 21.5 | 58 | 600,000 deliveries, p50 25 ms, p99 98 ms, 609 MB sent |
| Everyone gone | 847 | 3.6 | 54 | |

### 9.2 Limits of this Mac

Read with `sysctl` for this spec: 16 GB, 10 cores (4 fast), `kern.maxfiles` 122,880, `kern.maxfilesperproc` 61,440, `kern.ipc.somaxconn` 128, ephemeral ports 49152 to 65535, `net.inet.tcp.msl` 15,000 ms.

- **File descriptors**: client and server ends are both here, so 25,000 connections use 50,000. That fits. 50,000 connections would use 100,000 of 122,880 for the whole system: use two machines.
- **Ports**: 16,384 ephemeral ports are not enough for 25,000 connections to one address. Give each client an explicit source port between 10,000 and 49,151, which also leaves the ephemeral range to everyone else. Not tried yet: prove it with 20 sockets. Other way: spread clients over 127.0.0.1, ::1 and the Mac's own LAN address.
- **Closing**: a closed port rests for 30 s. End clients with a reset (`resetAndDestroy()`), not a normal close.
- **Listen queue**: 128 waiting connects. Open at most 500 per second. A real restart brings everyone back within half a second (5.4), so run the storm test on Linux, or raise `kern.ipc.somaxconn` with the owner's agreement.
- **Noise**: the generator shares the cores. Judge the gateway by its own CPU time, and throw a run away if a generator's event loop lags over 20 ms at p99.

### 9.3 What `load.mjs` needs

1. Several generator processes: 5 with 5,000 clients each. Today one process holds everyone.
2. A client that does not parse JSON. Check the trailing `"s":N}` on every frame ([critic] after a RESUME: 5.1) and time one delivery in a hundred.
3. Its own port and database names as arguments. It now drops and recreates `zk_perf` and uses port 3002.
4. A seed with the number of people as a parameter. Replace the literals 1000 and 100. The current id bases do not collide up to 25,000 people with 2,500 small servers.
5. `NO_PROBE=1` for a Rust server. Without it the script sends SIGUSR2, which kills a process that has no handler.
6. Heartbeats spread over the interval. Now all go out in one tick.
7. A longer wait for READY than 60 s, and the ramp above.
8. Two servers, REST node and gateway, measured separately, plus the Redis stand-in in its own process.
9. A mode that publishes on the bus instead of posting messages, so the REST node is not what is measured.

### 9.4 Runs

| Run | People | Shape | Traffic |
|---|---|---|---|
| L1 | 1,000 | Everyone in one server, two small ones each, 3 DMs, 3 friends | 10 messages per second in the big server: 10,000 deliveries per second |
| L2 | 10,000 | Same | 5 per second: 50,000 |
| L3 | 25,000 | Same | 2 per second: 50,000 |

Each run: start, ramp, 60 s quiet, 60 s of traffic, 5 % idle and active flips, one role change that hides a channel from everyone, 1 % reconnecting per minute, 100 stalled readers, everyone leaves, 70 s wait. Afterwards L3 for an hour.

Measure for the gateway: memory with `footprint`, CPU seconds, open files. For the database: statements and connections at PgProxy. For Redis: commands per second. For clients: HELLO to READY, publish to arrival (p50, p99, max), missing or repeated `s`, closes.

### 9.5 Pass marks

These are proposals from the Node figures and the goal of 10,000 to 50,000 people in little memory. They need agreement.

| | 1,000 | 10,000 | 25,000 |
|---|---|---|---|
| Memory, everyone online and quiet | 60 MB | 300 MB | 650 MB |
| Memory after 60 s of traffic | 100 MB | 600 MB | 1.3 GB |
| HELLO to READY during the ramp, p99 | 250 ms | 500 ms | 500 ms ([critic] only if people connect more slowly than the gateway lets them in, 300 a second by spec 04, 16.4 d. 9.2 ramps at up to 500 a second: raise the rate for this run, or measure the wait in the queue by itself) |
| Publish to arrival, p50 and p99 | 5, 25 ms | 20, 100 ms | 50, 250 ms |
| CPU per delivery | 10 µs | 10 µs | 10 µs |
| Hidden channel applied for everyone | 1 s | 2 s | 5 s |
| Statements before READY | 14 | 14 | 14 |
| Missing or repeated `s`, unexpected closes | 0 | 0 | 0 |
| Memory growth over an hour | none | 2 % | 2 % |

Memory traps: check the WebSocket library's default buffers (128 KiB each for reading and writing would be over 6 GB at 25,000), and share replay bodies.

For 50,000, fit a line through 10,000 and 25,000 and confirm on the real server.

## 10. Order of work

1. Run `presence-cluster` against the stand-in in the normal suite.
2. Build the rig. Compare Node with Node: no differences.
3. Break the Node runner on purpose and see the suite fail each time: deliver without the visibility check, send before READY, restart `s` on RESUME, ignore `force_disconnect`, ignore `guild_remove`, send `chosen_status` to everyone, shuffle bus events. A suite that cannot fail proves nothing.
4. Run 6.H on Node and record which ones really fail.
5. Rust against Node, starred scenarios first.
6. Section 8 on the Node side, then the REST scenarios.
7. Load, then the hour-long run.
8. Side by side in production: both gateways can share the bus, so Caddy can send one test account to the Rust one first.

## Appendix A. Every case

Taken from the files by script: line number and case name. The heading of each group says whether it can run against a separate process.

### Runs against a separate process as it is

**gateway-frame-limits.integration** (5)

- 91: a second IDENTIFY sent right behind the first closes the socket and registers nothing
- 108: a RESUME racing an IDENTIFY is refused the same way
- 120: closes a socket that floods heartbeats with 4008
- 130: counts WebSocket pings against the same budget
- 137: leaves a socket within its budget alone

**gateway-identify.integration** (5)

- 127: IDENTIFY: an EXPIRED timed ban is not a ban (READY)
- 133: IDENTIFY: an ACTIVE timed ban and a permanent ban are rejected (4004)
- 149: RESUME: an expired timed ban falls through to the session lookup; an active one is rejected
- 182: IDENTIFY/RESUME attempts are limited per user with 4008 and no INVALID_SESSION
- 204: upgrades are limited per client IP with HTTP 429; other IPs are unaffected

**multi-device-presence.integration** (26)

- 200: READY advertises features.presence_activity and returns chosenStatus
- 220: scenarios 1-5: the status follows the device in use, then goes offline after the graces
- 268: two devices closing within the short grace still wait for the voice grace
- 281: scenario 6: a chosen dnd survives a full disconnect and reconnect
- 305: scenario 7: a chosen invisible user reads offline to others throughout
- 340: scenario 8: a legacy connection that never reports counts as active
- 351: PATCH status writes the CHOSEN status; the self user carries it as status / chosenStatus and the effective one as effectiveStatus
- 408: a pre-update client's automatic idle (unmarked PATCH) ends when the user's last device disconnects
- 440: a legacy automatic away ends once its old device is gone for good and another is in use, not while it may be reconnecting; a picked Away stays
- 510: while a legacy automatic away stands, the status follows the updated devices alone
- 596: an old app's out-of-date automatic away over a status picked elsewhere is a pick, not an automatic away
- 628: an unmarked idle from a client that never set Away by itself is a pick
- 661: picking Online on an updated device leaves an old app's automatic away standing; the old app's own return ends it
- 687: an old app's new session ends its automatic away; its automatic reconnect (RESUME) does not
- 734: an old app falling back to IDENTIFY after its RESUME is refused (a restarted server) is not a new session
- 766: an old iPhone's automatic away doesn't make an old Android phone or browser tab in use read idle
- 797: an automatic idle PATCHed with no device connected that offlines a stale row ends at once; the old app is told what it sent
- 816: an automatic idle PATCHed while the row already reads offline ends at once; a picked Away stays
- 843: the single-replica boot reset keeps an automatic idle (the old app is only reconnecting); the old app back, it stands
- 901: a manually picked Away survives a full disconnect and reconnect
- 924: an unmarked PATCH of online / dnd / invisible is a plain pick: never flagged, survives a full disconnect
- 947: a status pick reaches the user's other devices (chosen_status on their own frame only)
- 989: the page-hide beacon closes only that browser's sockets, not the user's other devices
- 1006: dropping Invisible while disconnected reads offline and does not stamp "last online"
- 1022: op 3: ignored before IDENTIFY, coalesced at 2 s per connection, never closes the socket
- 1064: RESUME carries the device activity

### Swap the fake socket for a real one

**permission-change-fanout.integration** (4)

- 67: preserves behaviour: hides the channel for all, evicts only the user in voice in it
- 113: evicting a stage-roster member fans out STAGE_PARTICIPANTS_UPDATE without the evicted user
- 187: scale: one batched voice_states read regardless of member count (no per-user query)
- 213: the batched map is equivalent to the per-user lookup it replaces

**dm-channel-update-fanout.integration** (7)

- 97: purge-proof registration on a legacy encrypted DM: each side sees the OTHER as recipient
- 118: enable then disable: each side sees the OTHER as recipient both times
- 146: a supervised pair's encrypted DM is flagged e2eeSuppressed on the list and on CHANNEL_UPDATE
- 187: a supervised pair's DM whose encryption was really turned off is not flagged e2eeSuppressed
- 224: an unsupervised DM carries no e2eeSuppressed flag
- 237: a peer who closed the DM gets no CHANNEL_UPDATE for it
- 256: opening a new DM: the peer CHANNEL_CREATE names the opener, the response names the peer

**channel-overrides-sync.integration** (7)

- 159: removes every override at once, so the moderator is never cut off halfway
- 199: changes nothing when the caller may not remove one of them, answering as that DELETE would
- 238: needs MANAGE_ROLES in the channel, which a moderator kept out of it lacks
- 258: removes the caller's own member override and those of members below them
- 274: clears an override left by someone who is no longer in the server
- 290: is not reached by a single-override DELETE that lost its target id
- 299: lists roles first, @everyone leading, then members, each by id

**pokes-pending.integration** (12)

- 195: migration 0138 is journaled after 0137 and left `resolved` (default false) and its partial index
- 221: a poke is pending for its recipient only, and POKE carries the stored id + created_at
- 255: the poke push says what happened and carries the poke category + routing data on every transport
- 291: GET …/pokes marks it seen but leaves it pending, and tells only the recipient (POKE_STATE)
- 327: poking back answers it — the pending poke moves to the other side
- 348: a failing answer-resolve never costs the poke itself (savepoint)
- 366: a live message answers it; a scheduled message firing does not
- 409: dismiss clears it on the dismisser’s devices only, idempotently; DMs only
- 434: older than the window, a closed DM, or a poker who left: not pending
- 463: a block hides it either way, refuses the poke, and resolves it for good
- 498: a pair supervision now keeps apart: hidden on both sides and in POKE_STATE, not resolved
- 541: an intent token (watch / Siri) reads pendingPoke but cannot dismiss

**disappearing-settings.integration** (13)

- 100: formats durations the way every client does
- 115: GET keeps its keys and advertises maxTtlSeconds
- 124: accepts 1 s .. 4 weeks, legacy values and null; rejects 0, 2419201 and fractions
- 147: a change posts exactly one notice and fans out; repeating the value does nothing
- 212: turning off a DM that never had a timer writes nothing and posts nothing
- 223: two identical concurrent changes post one notice
- 232: refuses a change between blocked users, either direction, and posts nothing
- 243: refuses a change from an instance-muted user, but an unchanged value still answers
- 257: rate-limits changes per user (10 a minute); repeats are not counted
- 272: works in a group DM (no block gate) and every member gets the notice
- 287: the notice cannot be deleted, not even by its author within the minute
- 306: a change is a read for the changer: the notice starts the clocks their marker passes
- 335: the notice cannot be edited and does not count toward message achievements

**disappearing-sweep.integration** (6)

- 76: deletes only rows past expires_at, never a NULL one; one MESSAGE_DELETE per row to every recipient
- 115: rolls the watermark back to the newest surviving message, or NULL when none is left
- 142: zeroes the mention badge of a recipient the rollback leaves at the tail, and tells them
- 204: drains more than one batch per call
- 224: is a soft delete: the supervision reader (includeDeleted) still sees the content
- 238: even before the sweep, the supervision reader still sees an expired row

**disappearing-timer.integration** (19)

- 141: each message keeps the timer it was sent with, across a change and after Off
- 176: a scheduled message takes the timer in force when it FIRES
- 204: system rows never get a timer, and guild messages never do
- 228: a page fetch does not start the clock; the read ack does (1:1), for the reader and — receipts on — the author
- 282: MESSAGE_VIEWED from the ack carries the stored viewed_at
- 294: receipts off: the clock still starts, the reader is told, the author is not
- 309: group DM: the first reader starts one shared clock; only the reader is told
- 339: a send is a read: a quick reply (POST, no ack) starts the clocks its marker passes, gated like the ack
- 387: a quick reply from a receipts-off reader starts the clock but tells only the reader
- 410: a quick reply in a group DM starts the shared clock; only the sender is told
- 428: a forward flagged notARead (web) isn't a read: no clock, the marker held, and the held marker goes back to the forwarder's devices
- 497: an unflagged forward (iOS / Android, installed builds too, which jump into the DM) is a read: it starts the clock and moves the marker
- 533: a send flagged notARead (Siri / Watch) isn't a read either; an unflagged or false one is
- 592: a scheduled fire isn't a read: it leaves the author's marker below unread timed messages
- 696: the streak warning (userA's row, marker untouched) sends userA's held marker back only while a timed message waits for them
- 787: a call record (the initiator's row, marker untouched) sends the initiator's held marker back only while a timed message waits for them
- 870: expiresAt reaches the author in REST only while the 1:1 reader has receipts on
- 907: read paths hide a message past its deadline before the sweep runs
- 985: the embeds pipeline does not re-broadcast a message that expired or was deleted meanwhile

**dm-gating.integration** (14)

- 42: always allows reaching yourself
- 47: allows a friend
- 54: denies when blocked in either direction
- 61: denies strangers with no shared context
- 67: allows a server member when the recipient opted in and they share a guild
- 77: still denies an opted-in recipient with no shared guild
- 85: grants recipients the DM permission set and non-recipients nothing
- 99: resolves for a recipient and rejects a non-recipient
- 110: rejects DMing yourself
- 115: rejects when the gate denies (blocked) without leaking existence
- 122: creates a DM for a reachable pair and is idempotent
- 193: 404s a poke across a block in either direction, and nothing reaches the other side
- 217: 403s a supervision-restricted pair (supervisionRestricted: dm), both ways
- 235: still pokes a reachable pair

**achievements-pet.integration** (7)

- 155: Zekk Keeper: the highest level of any current pet, one rung per stage; invites and bot partners count for nothing
- 185: Zekk Keeper stays earned when the pet runs away, the partner closes the DM, or the partner deletes their account
- 215: a hatch announces pet_keeper_1 to BOTH people at once, while their send throttle is armed
- 243: an activity that neither changes the stage nor finishes the day syncs nobody
- 253: Perfect Day: the day's last task records it for both people, and it stays after midnight and after the pet is gone
- 289: Perfect Day: a day's last task sent just before midnight is recorded by the sync that runs just after it
- 317: a hatch with a bot partner still syncs both people, and records nothing for the human

**zekk-pet.integration** (43)

- 298: migration 0134 is journaled after 0133 and left the enum value, the table and its index
- 372: migration 0135 follows 0134 and gives dm_streaks each side's previous day
- 400: migration 0136 follows 0135: a nullable colour, backfilled with exactly the DM's colour
- 473: the inviter picks the egg: both people get it live and from GET, and the pet and its notices keep it for life
- 528: an invalid colour is a 400 that writes nothing and spends no invites; no body, an empty one or a non-object gets the DM's colour
- 591: a re-invite is a new egg: it takes the new pick, after a decline and after a run-away
- 620: only a live streak of 3+ days is eligible; inviting otherwise is a 409 that writes nothing
- 648: refuses non-recipients (404) and group DMs (400) on every pet route
- 678: invite → accept: an egg with notices and an event to both sides
- 788: accepting on a day both already said hi feeds the egg at once
- 807: decline and cancel remove the invite with no notice; the sweep expires it after 7 days
- 845: daily tasks award their points once per UTC day, with one event per visible change
- 924: the two people's first messages of the day, at once, feed it exactly once
- 936: DM_PET_UPDATEs leave in commit order: a slow recipient lookup never leaves an older pet last
- 974: levels and stages follow the shared curve; only stage changes post a notice
- 1019: mood: asleep, thriving / happy when fed, lonely, grumpy from 18:00 UTC after a fed yesterday, else hungry
- 1056: sleep → wake (level kept) → run away
- 1139: after downtime an active pet unfed for 4+ days runs away directly
- 1148: pushes clock-only changes after 18:00 and midnight UTC
- 1171: rename: validated, normalised, one notice, no-op when unchanged, 10 an hour
- 1214: writes that post a notice face the send gates: blocks either way (404) and instance mute (403)
- 1248: the send and poke routes feed it — voice, photos (encrypted too) and pokes — and never fail a send
- 1310: a sweep notice (user A's row) sends A's held read marker back while a timed message waits for A
- 1352: pet notices can't be edited or deleted and don't count toward message achievements
- 1369: each activity counts on its own UTC day, and a late one never rewinds a newer day
- 1403: a late hi still feeds the day its streak credited when a next-day poke got the pet's lock first
- 1452: a hi from just before midnight still credits its day when a next-day send reaches the streak first
- 1508: a send racing the accept is counted, even when the accept's seed missed it
- 1539: the sweep's clock-driven refresh is built from the row as it is under the lock
- 1563: rename drops invisible and bidi-formatting characters
- 1577: a notice's fallback content can't carry a masked link or a mention token from a name; its metadata keeps the name
- 1606: a name shaped like E2EE ciphertext can't make a notice read as encrypted, and turning E2EE off purges no notice
- 1629: search leaves pet notices out, whoever is their nominal author
- 1645: a rename runs the parental watch-word scan, flagged against its notice
- 1692: a poke across a block is refused, feeds nothing and posts nothing
- 1714: a sweep notice puts its nominal author's marker back whenever the other person's message waits unread
- 1743: deleting an account drops its pets: an event to the other person, and the sweep posts nothing
- 1762: a send from before the adoption counts once, whether or not the accept's seed saw it
- 1789: a notice an action causes puts its author's marker back whenever the other person's message waits unread
- 1825: deleting or expiring the DM's newest message never moves its watermark onto a pet notice
- 1878: closing the DM drops its pet or invite: nobody adopts or raises one in a one-sided DM
- 1915: an invite that passed the route before a close or an account deletion writes nothing
- 1969: builds every notice fallback from the shared names

### Tests internals: Rust unit test or a scenario instead

**gateway-resume** (5)

- 56: buffers gap events (permission-filtered) and replays exactly the missed suffix, in order
- 107: unknown / wrong session is not resumable (client must IDENTIFY)
- 117: full-disconnect hook fires once across multi-device: only when the LAST live socket detaches
- 130: takes over a STILL-LIVE zombie session (silent socket death) without a presence flap
- 174: evicts a detached session after the resume window (full cleanup, no double hook)

**resume-buffer** (5)

- 5: returns frames strictly after a seq, in order
- 16: canResume: caught up, behind-within-buffer, gap-too-large, client-ahead
- 29: empty buffer can only resume a fully-caught-up client
- 35: prunes by size (ring drops oldest)
- 46: prunes by age

**gateway-frame-budget** (16)

- 49: allows a full burst, then refuses until tokens come back
- 58: never banks more than the burst
- 65: charges large frames more
- 73: earns nothing from a clock that steps backwards
- 80: carries the busiest real client with room to spare
- 90: stops a flood within the first seconds
- 103: measures every ws message shape
- 111: lets one IDENTIFY/RESUME run at a time and none after success
- 125: refuses to take a second identity
- 138: sends one ack while it waits to go out, then acks again
- 158: acks again once the write buffer is empty, callback or not
- 167: shares a queued pong between pings the same way
- 181: drops a socket that stopped reading instead of queueing more
- 202: keeps sending while the backlog is under the cap
- 211: allows a big READY on top of the cap while a slow link drains it
- 232: never trips on a socket double without a backlog count

**gateway-limits-env** (3)

- 11: default to generous limits when unset
- 17: '' (compose ${VAR:-}) keeps the default instead of coercing to 0 = disabled
- 27: accept an explicit value, 0 (disabled), and reject negatives

**ip-rate-limit-key** (7)

- 51: maps every spelling of an address in one /64 to the same key
- 64: keeps IPv4, IPv4-mapped IPv6 and a missing address as they were
- 75: is the helper media-proxy has always used
- 83: in memory: rotating addresses inside one /64 shares one budget
- 101: reset through any address in the /64 clears the shared window
- 110: on Redis: IPv6 keys are stored per /64, every other key exactly as given
- 145: counts an IPv6 client per /64

**presence-fanout** (5)

- 65: emits exactly ONE bus publish for a multi-guild presence flip
- 89: delivers one frame per shared guild, each with its own guild_id
- 122: delivers a single guild_id=null frame to DM peers
- 140: a recipient who is both a guild co-member and a DM peer gets both
- 164: does not publish at all when the user has no guilds and no DMs

**user-update-fanout** (6)

- 75: emits exactly ONE bus publish for a multi-guild profile change
- 93: delivers exactly one frame per recipient, deduped across shared guilds
- 116: delivers to an explicit DM-peer target that shares no guild
- 129: delivers to every self tab even when the user has no guilds
- 139: dedupes a recipient who is BOTH a guild co-member and an explicit target
- 154: round-trips the multiUser audience through the redis-bus codec

**redis-bus** (9)

- 51: round-trips every audience kind, preserving bigints
- 75: round-trips the instance id and audience exactly
- 84: serializes bigints in the payload to strings (client wire form)
- 93: delivers locally and publishes to Redis on the configured channel
- 112: publishRemote fans to Redis but SKIPS local delivery (no origin double-run)
- 129: ignores its own echo but delivers other instances' events
- 150: reports malformed messages to onError without throwing or delivering
- 170: skips (does not queue) cross-replica publishes while the publisher is not ready
- 206: reports a rejected publish once per outage

**membership-fanout** (7)

- 133: a kick/ban handled on A stops guild events to the user on B
- 147: a join handled on A starts guild events to the user on B, member-add included
- 166: a guild deleted on A is dropped from every member connection on B
- 177: a DM opened on A routes its messages to the peer on B; closing it on A stops them
- 205: a DM update handled on A gives each recipient on B its own DTO
- 222: a DM update does not reach a recipient socket that no longer holds the DM
- 241: the internal signal is never delivered to a client socket

**presence-cluster.integration** (25)

- 153: scenario 9: A idle on replica 1 + B active on replica 2 → online; replica 2 dies → idle after staleness + sweep
- 180: a legacy automatic away: devices that still count and old clients that could have set it are summed across replicas
- 223: a legacy automatic away: a held device counts as in use only if it was an updated one
- 248: a replica losing its last socket does not offline a user connected to another replica
- 262: concurrent recomputes on two replicas converge (a stale snapshot cannot win for good)
- 296: a device whose replica holds it after its last socket closed stops counting as in use after the close grace
- 328: a settled hold alone keeps its last activity until released (single-device disconnect timing unchanged)
- 341: the heartbeat recomputes a user whose entry had gone missing (another replica computed without it)
- 359: the heartbeat recomputes users whose last recompute ran on this replica's view alone
- 381: boot reset in cluster mode keeps users connected to other replicas
- 396: a gracefully stopping replica withdraws its entries at once
- 414: the heartbeat heals a user it holds whose row reads offline
- 425: a replica cut off from Redis (Postgres still reachable) does not flap its users offline/online every sweep
- 464: Redis unreachable: a replica's own view never ends a legacy automatic away
- 481: a legacy automatic away: an old device reconnecting on another replica (held, resume-window ghost) still counts
- 510: a legacy automatic away: an old app's new session seen while Redis fails ends it once Redis is back
- 526: a new old-app session remembered while Redis fails is dropped once that automatic away is replaced
- 549: a legacy automatic away survives the boot sweep: a server going away isn't the user's devices leaving
- 564: just after a restart, an updated device back first does not end a legacy automatic away
- 590: a gracefully stopping replica leaves its old devices counted as reconnecting, so another replica doesn't end their automatic away
- 616: the sweep doesn't take a stopped replica's entry for old devices reconnecting as a live replica
- 635: an automatic away kept through a server going away is checked again once the reconnect window is over
- 667: a dead replica's old device swept while another device is live: checked again, it ends once the window is over
- 701: a later server loss pushes the re-check out a full window
- 716: Redis unreachable: falls back to this replica's own view (never hangs, never throws)

### Stays on Node (publisher or REST side)

**events-visibility.integration** (3)

- 98: a member does not see, open, or RSVP to an event in a channel hidden from them
- 137: an event manager cannot place an event in, or reach one in, a channel hidden from them
- 174: broadcasts an event in a channel to that channel only, and takes it back when it moves

**guild-visibility-helpers** (10)

- 16: passes a list within the cap through the item schema
- 22: refuses an over-long list without looking at its items
- 42: keeps the inner array rules
- 52: keeps the snapshot for a moderator who can read the channel
- 57: leaves it out for one who cannot
- 66: leaves it out when the channel is unknown, unless the viewer sees everything
- 87: goes to the channel for an event in one, to the guild otherwise
- 99: publishes create, update and delete to the event audience
- 115: takes a moved event away from its old audience before updating the new one
- 126: sends a plain update when the event stays put

**metrics.integration** (5)

- 59: gatherMetrics returns the full shape with real numbers
- 82: toPrometheus renders valid exposition text
- 96: GET /admin/metrics: 403 for a non-admin, 200 + metrics for an admin
- 111: GET /admin/metrics requires authentication
- 116: GET /metrics is disabled (404) when METRICS_TOKEN is unset

**achievements-notify.integration** (3)

- 86: an account from before this catalog gets ONE silent backfill of the new families' backlog; the unlock after it is announced
- 120: an account never synced gets its first-sync backfill, at the current catalog, as before
- 130: a sync that crosses several rungs announces each family once, at its highest new rung, in one push

**message-nonce-idempotency.integration** (38)

- 150: a repeated send is answered with the stored message: one row, one broadcast, one push
- 189: two copies of one send racing each other store one message, and both get it
- 208: a repeat that passes the early check (first attempt still in flight) is caught by the unique index
- 232: createMessage with a stored nonce writes nothing and throws DuplicateSendError
- 266: only the same sender in the same channel: other channels, other senders and no nonce all store
- 309: a repeat into slowmode still gets its message (not a 429); a new send is still limited
- 329: a repeat of a send that was then deleted is refused, and nothing is stored again
- 350: a repeat of a send whose message has disappeared is refused the same way
- 369: a repeated file send stores no second file; one caught at the insert deletes the files it saved
- 411: bots keep echo-only nonces: the same nonce twice is two messages
- 438: a repeat hides the delivered and read times of a recipient who has read receipts off
- 467: a poll is stored with its message or not at all, and a repeat of a poll send gets it back
- 510: only a send that carries a nonce names the nonce index as its ON CONFLICT arbiter
- 533: a repeat refused by slowmode because its first attempt landed meanwhile gets that message
- 554: a repeat refused by the DM throttle gets its stored message; a new send is still throttled
- 576: automod's repeat rule doesn't count a repeat's own first copy: no block, no timeout
- 603: the repeat rule's exception is the send's own channel: the same nonce elsewhere is a new message
- 624: the history the repeat rule reads leaves out only the stored copy of the send being checked
- 647: a send that fails after its message is stored, before anyone was sent it, is withdrawn; the Retry is the only copy
- 690: the Retry of a withdrawn send isn't held back by slowmode or the repeat rule
- 717: an insert that finds the send already stored, and can't look it up, says so (409 already_sent)
- 744: a send whose outcome can't be known keeps its files: a lost commit ack with the lookup failing too
- 780: a commit whose acknowledgement was lost is finished from the stored message: sent once, files and all
- 840: a commit whose acknowledgement was lost and that cannot be read back is withdrawn; the Retry is the only copy sent
- 873: a lost acknowledgement's message, read meanwhile, keeps hidden receipts hidden and isn't pushed to its reader
- 957: a fresh store's broadcast carries the try's attemptId; a repeat's answer is marked repeated and goes out to nobody
- 994: a withdrawal leaves a badge alone once something else has touched it: a later mention stays
- 1031: a lost acknowledgement's message still notifies a reader whose marker passed it unseen
- 1065: an @everyone finished from its stored row doesn't badge whoever read it meanwhile
- 1099: a lost acknowledgement's message answered 'deleted' still starts the clocks its read covered
- 1141: a failure after another attempt stored the message is answered with that one, never withdrawn
- 1171: a withdrawn message's mention comes off the badge, and its Retry counts it once
- 1201: a repeat whose message is withdrawn while its answer is built is stored and sent as the only copy
- 1230: a repeat caught at the insert whose first copy is withdrawn meanwhile gets a 409 its Retry settles
- 1261: a withdrawal whose watermark move fails still sends MESSAGE_DELETE
- 1306: a message that commits after a later one doesn't move the channel's newest back
- 1321: a withdrawal that waits for an earlier send still committing leaves the newest on that send
- 1364: a mention that commits after its reader's later message isn't counted; one above the marker is

### No gateway, but pins rules the gateway applies itself

**session-revocation** (5)

- 29: a valid token authenticates before revocation
- 37: rejects PROMPTLY once its session is blacklisted (not waiting for expiry)
- 50: leaves OTHER sessions unaffected when one is revoked
- 61: a fresh session id (re-login) is never caught by a prior revoke
- 68: the block lifts after the access-token window elapses (clock-driven)

**session-blacklist** (9)

- 11: reports a key present after add, absent before
- 18: expires entries after the TTL (clock-driven, no real wait)
- 29: does not leak one key into another
- 38: add never throws when the redis SET fails
- 53: has() returns false (fail open) when EXISTS throws
- 63: maps EXISTS=1 to true and 0 to false
- 70: passes the TTL to SET with EX
- 89: blacklists a session id and detects it
- 97: entry self-expires after the access-token window

**sessions.integration** (5)

- 40: create → find returns the active session, storing only the token hash
- 52: rotate issues a new token and invalidates the old one
- 66: rotate with a stale current-hash returns null (reuse + concurrency guard)
- 82: revoke makes the session unfindable and unrotatable
- 94: an expired session is not returned by find

**tokens** (7)

- 36: round-trips userId and sessionId through sign + verify
- 43: rejects a structurally invalid token
- 49: rejects a token signed with a different secret
- 56: rejects a token with a stale issuer (legacy brand)
- 63: rejects an expired token with TOKEN_EXPIRED, distinct from invalid
- 72: hashes deterministically and matches the issued hash
- 79: produces a fresh, high-entropy token each call

**timed-ban.integration** (3)

- 19: banExpiryFor maps durations to months; perm → null
- 27: isCurrentlyBanned: not banned / permanent / active-timed / expired-timed
- 49: lifts expired timed bans, leaves active + permanent ones

**ban-predicate.integration** (3)

- 48: bot tokens: expired ban (bot or owner) authenticates; active ban does not
- 71: webhook execute: expired owner ban posts; active owner ban is rejected
- 88: forgot-password: expired ban gets a reset token; active ban does not

**rate-limit** (5)

- 34: allows up to max requests per window, then blocks with a retry-after
- 47: reset clears the counter for a key
- 60: shares a window across instances (the multi-node property) and enforces the limit
- 78: reset deletes the Redis key
- 89: FAILS OPEN when Redis errors — never blocks or throws

**viewable-channels-batch.integration** (3)

- 38: matches the per-guild resolver byte-for-byte across many guilds
- 104: omits guilds the user is not a member of
- 117: returns an empty map for an empty guild list

**permissions** (12)

- 19: hasPermission: exact bit, missing bit, and ADMINISTRATOR override
- 26: hasAnyPermission: any-of semantics + ADMINISTRATOR
- 32: permissionNames / bitfieldFromNames round-trip
- 41: constants: ALL includes admin + a high bit; default @everyone is sane but not privileged
- 53: owner gets ALL regardless of roles
- 59: ORs @everyone with the member roles
- 71: ADMINISTRATOR on any role expands to ALL
- 88: owner and admin short-circuit to ALL, bypassing a deny override
- 107: @everyone override: deny removes a perm, allow adds one
- 121: role override beats @everyone; member override beats role
- 140: folds multiple role overrides — allow wins over deny within the role tier
- 151: channel override beats the parent category override (both directions)

**channel-view-deny** (7)

- 29: a channel @everyone VIEW deny leaves a moderator with nothing in the channel
- 33: so does a VIEW deny inherited from the category, or a role / member deny
- 39: a base without VIEW_CHANNEL and no allow gives nothing either
- 45: a VIEW allow that re-opens the channel keeps every other permission
- 54: judges "can view" the way callers do, so an ADMINISTRATOR allow in an override still counts
- 67: owner and ADMINISTRATOR still bypass a VIEW deny
- 124: matches the previous resolver whenever VIEW_CHANNEL survives, and is 0n otherwise

**channel-view-deny.integration** (36)

- 150: cannot read, grant themselves, or delete the overrides of the channel
- 189: cannot rename, re-parent or delete the channel
- 207: cannot move it through the bulk reorder, which answers as for a missing channel
- 229: cannot type, mint invites or create webhooks in it
- 241: cannot delete a visible category that holds a channel they cannot see
- 262: manage overrides, rename and reorder in channels they can see
- 288: let a role do what @everyone may not, in the channel or through its category
- 327: only grant past a deny they could lift themselves, and only bits they hold
- 374: use a permission an override here gives their role, but not hand it on
- 397: not hand it on by a detour through a category that allows it to everyone
- 428: grant what a category lets everyone in with, and let a role past a deny on one they outrank
- 454: grant in a channel @everyone sees only through an allow on it
- 477: move a channel between categories they manage, with the move in the audit log
- 506: reorder from a phone, which sends the whole visible list, past a category heading they cannot open
- 540: reorder from a phone that numbers a heading they cannot open differently from the server
- 574: save the rest of an order while a channel they cannot manage keeps its place
- 631: cannot give themselves, or a member below them, what the channel denies everyone
- 673: cannot do it through the category either
- 710: cannot keep or spread what the override gives their role
- 726: can still grant what nothing denies everyone, and take bits away
- 776: needs only MANAGE_CHANNELS between categories without overrides, as it changes no one’s permissions
- 808: needs MANAGE_ROLES too once a category has overrides, but only for an actual move
- 835: needs what the @everyone override needs: managing it through overrides alone is not enough
- 875: nor is Manage Channels server-wide with Manage Roles only through the channel
- 911: can’t lift what a category denies the mover’s own role
- 934: can’t bring the mover a moderation permission the joined category gives their role
- 955: can’t be got past with a deny the mover can lift later, or a role they can take later
- 1004: is no different where a Member role stands in for @everyone
- 1027: stays an ordinary moderator’s job, in open servers and in ones that let roles in by category
- 1063: never takes a thread out of its channel
- 1075: a save that only names the current parent can’t undo a move made in the meantime
- 1119: into a category being deleted never leaves a live channel under it
- 1150: two layout changes at the same moment both go through
- 1175: answers only with channels the caller can still see after the move
- 1196: needs READ_MESSAGE_HISTORY like the message list, answering an empty list without it
- 1225: agrees with the per-channel resolver and with the channel list

**newcomer-readstate.integration** (2)

- 38: marks channels with history read up to their latest; skips empty channels
- 59: is idempotent — a re-join keeps the existing marker (no clobber)

**self-user-dto** (6)

- 37: reflects the column when true (so the Settings toggle survives reload)
- 41: reflects the column when false
- 47: carries the chosen status (as `status`, for older native builds, and as chosenStatus) alongside the effective one
- 56: never reports the pick as offline, even with no device connected
- 63: shows the self user their own invisible status unmasked
- 70: a pre-update client's automatic away: the old app keeps reading idle, updated clients see Online as the pick

**chosen-status-migration.integration** (3)

- 27: backfills dnd and invisible, and maps idle / online / offline to online
- 71: is journaled after 0130 with a strictly larger timestamp
- 87: adds the flag false for every existing row and allows it only with a chosen idle

**guild-voice-roster.integration** (3)

- 56: returns everyone in every voice channel the caller can see
- 82: does not reveal who is in a channel the caller can't see
- 102: refuses someone who is not in the server

**voice-leave-scope.integration** (6)

- 95: a leave for a channel the user isn't in leaves their call elsewhere alone
- 131: a hang-up naming the channel a moderator moved the user out of ends the call
- 141: a hang-up naming the channel the AFK sweep took the user out of ends the call
- 159: after repeated moves, the first channel still names the call
- 169: once the user joins a channel themselves, the pre-move channel no longer names the call
- 186: a client that followed the move hangs up the new channel as usual

**dm-call-bookkeeping.integration** (3)

- 35: ringing then MOVING to another DM finalizes the prior call (no stranded columns)
- 82: caller then callee join → answered; last leaver logs the duration record
- 102: a failed call-record write still returns priorState, so the route echoes the leave

**leader-timers** (3)

- 16: leaderTimeout skips the leading boot run on a non-leader replica
- 25: leaderTimeout runs on the leader, checked when the timer fires
- 35: leaderInterval only ticks while leader

436 cases listed.

## Appendix B. The Redis stand-in, as run

```js
// The smallest honest stand-in for Redis: real TCP, real RESP2, one shared
// keyspace with expiry, pub/sub in publish order, MULTI/EXEC, and the exact
// Lua scripts Zekktris sends (matched by text; an unknown script is an ERROR,
// never a guess). An unknown command is an error too, so a new use of Redis in
// the code shows up as a failing test and not as a silent pass.
import net from 'node:net';

const norm = (s) => s.replace(/\s+/g, ' ').trim();
const OK = { simple: 'OK' };
const err = (m) => ({ error: m });

export class FakeRedis {
  constructor() {
    this.data = new Map(); // key -> { type, value, expireAt|null }
    this.subs = new Map(); // channel -> Set<conn>
    this.conns = new Set();
    this.counts = new Map(); // command -> n (what the servers really used)
    this.published = []; // { channel, message, at }
    this.unknown = []; // unknown commands/scripts seen: must end empty
    this.paused = false; // accept bytes, answer nothing (a hung Redis)
    this.dropPublish = null; // (channel, message) => boolean: lose this one
    this.onPublish = null; // (channel, message) => void: observer
    this.held = [];
    this.now = () => Date.now();
  }
  listen(port = 0, host = '127.0.0.1') {
    this.server = net.createServer((s) => this.accept(s));
    this.port = port;
    return new Promise((r) => this.server.listen(port, host, () => { this.port = this.server.address().port; r(this.port); }));
  }
  /** Refuse new connections and cut the open ones (Redis stopped). */
  async stop() { const s = this.server; this.server = null; for (const c of this.conns) c.sock.destroy(); if (s) await new Promise((r) => s.close(() => r())); }
  async start() { await this.listen(this.port); }
  /** Cut every open connection; new ones are accepted at once (a blip). */
  cut() { for (const c of [...this.conns]) c.sock.destroy(); }
  pause() { this.paused = true; }
  resume() { this.paused = false; const h = this.held.splice(0); for (const [c, a] of h) this.run(c, a); }
  flushAll() { this.data.clear(); }
  /** Publish as an outside party (the harness): same path as a client's PUBLISH. */
  publish(channel, message) { return this.doPublish(channel, message); }

  accept(sock) {
    const conn = { sock, buf: Buffer.alloc(0), multi: null, subs: new Set(), id: this.conns.size + 1 };
    sock.setNoDelay(true);
    this.conns.add(conn);
    sock.on('data', (d) => { conn.buf = conn.buf.length ? Buffer.concat([conn.buf, d]) : d; this.drain(conn); });
    const gone = () => { this.conns.delete(conn); for (const ch of conn.subs) this.subs.get(ch)?.delete(conn); };
    sock.on('close', gone); sock.on('error', () => {});
  }
  drain(conn) {
    for (;;) {
      const p = parse(conn.buf, 0);
      if (!p) return;
      conn.buf = conn.buf.subarray(p.next);
      if (this.paused) { this.held.push([conn, p.value]); continue; }
      this.run(conn, p.value);
    }
  }
  run(conn, args) {
    if (conn.sock.destroyed) return;
    const cmd = args[0].toUpperCase();
    const label = cmd === 'CLIENT' ? `CLIENT ${args[1].toUpperCase()}` : cmd;
    this.counts.set(label, (this.counts.get(label) ?? 0) + 1);
    let reply;
    if (conn.multi && cmd !== 'EXEC' && cmd !== 'DISCARD') { conn.multi.push(args); reply = { simple: 'QUEUED' }; }
    else if (cmd === 'MULTI') { conn.multi = []; reply = OK; }
    else if (cmd === 'EXEC') { const q = conn.multi ?? []; conn.multi = null; reply = q.map((a) => this.exec(conn, a)); }
    else reply = this.exec(conn, args);
    if (reply !== undefined) conn.sock.write(encode(reply));
    if (cmd === 'QUIT') conn.sock.end();
  }
  live(key, type) {
    const e = this.data.get(key);
    if (!e) return null;
    if (e.expireAt !== null && e.expireAt <= this.now()) { this.data.delete(key); return null; }
    if (type && e.type !== type) throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
    return e;
  }
  ensure(key, type, make) { let e = this.live(key, type); if (!e) { e = { type, value: make(), expireAt: null }; this.data.set(key, e); } return e; }
  doPublish(channel, message) {
    this.published.push({ channel, message, at: this.now() });
    if (this.onPublish) this.onPublish(channel, message);
    if (this.dropPublish && this.dropPublish(channel, message)) return 0;
    const set = this.subs.get(channel); let n = 0;
    if (set) for (const c of set) { c.sock.write(encode(['message', channel, message])); n++; }
    return n;
  }
  exec(conn, args) {
    try { return this.cmd(conn, args); } catch (e) { return err(e.message.startsWith('WRONGTYPE') ? e.message : 'ERR ' + e.message); }
  }
  cmd(conn, args) {
    const [c, ...a] = args; const C = c.toUpperCase();
    switch (C) {
      case 'PING': return a.length ? a[0] : { simple: 'PONG' };
      case 'INFO': return '# Server\r\nredis_version:7.2.0\r\n# Persistence\r\nloading:0\r\n';
      case 'SELECT': case 'AUTH': case 'QUIT': return OK;
      case 'CLIENT': return OK; // SETINFO / SETNAME
      case 'SUBSCRIBE': { for (const ch of a) { if (!this.subs.has(ch)) this.subs.set(ch, new Set()); this.subs.get(ch).add(conn); conn.subs.add(ch); conn.sock.write(encode(['subscribe', ch, conn.subs.size])); } return undefined; }
      case 'UNSUBSCRIBE': { for (const ch of a.length ? a : [...conn.subs]) { this.subs.get(ch)?.delete(conn); conn.subs.delete(ch); conn.sock.write(encode(['unsubscribe', ch, conn.subs.size])); } return undefined; }
      case 'PUBLISH': return this.doPublish(a[0], a[1]);
      case 'GET': return this.live(a[0], 'string')?.value ?? null;
      case 'GETDEL': { const v = this.live(a[0], 'string')?.value ?? null; this.data.delete(a[0]); return v; }
      case 'SET': {
        let expireAt = null, nx = false;
        for (let i = 2; i < a.length; i++) { const o = a[i].toUpperCase(); if (o === 'NX') nx = true; else if (o === 'EX') expireAt = this.now() + Number(a[++i]) * 1000; else if (o === 'PX') expireAt = this.now() + Number(a[++i]); else throw new Error('syntax error'); }
        if (nx && this.live(a[0])) return null;
        this.data.set(a[0], { type: 'string', value: a[1], expireAt }); return OK;
      }
      case 'DEL': { let n = 0; for (const k of a) if (this.live(k)) { this.data.delete(k); n++; } return n; }
      case 'EXISTS': { let n = 0; for (const k of a) if (this.live(k)) n++; return n; }
      case 'PEXPIRE': case 'EXPIRE': { const e = this.live(a[0]); if (!e) return 0; e.expireAt = this.now() + Number(a[1]) * (C === 'EXPIRE' ? 1000 : 1); return 1; }
      case 'PTTL': case 'TTL': { const e = this.live(a[0]); if (!e) return -2; if (e.expireAt === null) return -1; const ms = e.expireAt - this.now(); return C === 'TTL' ? Math.ceil(ms / 1000) : ms; }
      case 'INCR': { const e = this.ensure(a[0], 'string', () => '0'); e.value = String(BigInt(e.value) + 1n); return Number(e.value); }
      case 'HSET': { const e = this.ensure(a[0], 'hash', () => new Map()); let n = 0; for (let i = 1; i < a.length; i += 2) { if (!e.value.has(a[i])) n++; e.value.set(a[i], a[i + 1]); } return n; }
      case 'HGET': return this.live(a[0], 'hash')?.value.get(a[1]) ?? null;
      case 'HEXISTS': return this.live(a[0], 'hash')?.value.has(a[1]) ? 1 : 0;
      case 'HGETALL': { const e = this.live(a[0], 'hash'); return e ? [...e.value].flat() : []; }
      case 'HDEL': { const e = this.live(a[0], 'hash'); if (!e) return 0; let n = 0; for (const f of a.slice(1)) if (e.value.delete(f)) n++; if (e.value.size === 0) this.data.delete(a[0]); return n; }
      case 'HINCRBY': { const e = this.ensure(a[0], 'hash', () => new Map()); const v = BigInt(e.value.get(a[1]) ?? '0') + BigInt(a[2]); e.value.set(a[1], String(v)); return Number(v); }
      case 'SADD': { const e = this.ensure(a[0], 'set', () => new Set()); let n = 0; for (const m of a.slice(1)) if (!e.value.has(m)) { e.value.add(m); n++; } return n; }
      case 'SCARD': return this.live(a[0], 'set')?.value.size ?? 0;
      case 'EVAL': return this.eval(a[0], Number(a[1]), a.slice(2));
      default: this.unknown.push(args.slice(0, 3).join(' ')); throw new Error(`unknown command '${c}'`);
    }
  }
  /** Atomic by construction: one JS turn, no await. */
  eval(script, nkeys, rest) {
    const K = rest.slice(0, nkeys), V = rest.slice(nkeys); const r = (...x) => this.cmd(null, x.map(String));
    const s = norm(script);
    if (s === SCRIPT.window) { const n = r('INCR', K[0]); if (n === 1) r('PEXPIRE', K[0], V[0]); return [n, r('PTTL', K[0])]; }
    if (s === SCRIPT.leaderRenew) return r('GET', K[0]) === V[0] ? r('PEXPIRE', K[0], V[1]) : 0;
    if (s === SCRIPT.leaderRelease) return r('GET', K[0]) === V[0] ? r('DEL', K[0]) : 0;
    if (s === SCRIPT.replayPut) { r('HSET', K[0], 'v', V[0], 'n', 0); r('EXPIRE', K[0], V[1]); return 1; }
    if (s === SCRIPT.replaySpend) { if (r('EXISTS', K[0]) === 0) return 0; const n = r('HINCRBY', K[0], 'n', 1); if (n >= Number(V[0])) r('DEL', K[0]); return n > Number(V[0]) ? 0 : 1; }
    if (s === SCRIPT.replayNote) { const cap = Number(V[2]); if (r('SCARD', K[0]) >= cap) return cap; r('SADD', K[0], V[0]); if (r('TTL', K[0]) < 0) r('EXPIRE', K[0], V[1]); return r('SCARD', K[0]); }
    this.unknown.push('EVAL ' + s.slice(0, 80)); throw new Error('unknown script');
  }
}

const SCRIPT = {
  window: norm(`local c = redis.call('INCR', KEYS[1]) if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end return {c, redis.call('PTTL', KEYS[1])}`),
  leaderRenew: norm(`if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`),
  leaderRelease: norm(`if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`),
  replayPut: norm(`redis.call('HSET', KEYS[1], 'v', ARGV[1], 'n', 0) redis.call('EXPIRE', KEYS[1], ARGV[2]) return 1`),
  replaySpend: norm(`if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end local n = redis.call('HINCRBY', KEYS[1], 'n', 1) local cap = tonumber(ARGV[1]) if n >= cap then redis.call('DEL', KEYS[1]) end if n > cap then return 0 end return 1`),
  replayNote: norm(`local cap = tonumber(ARGV[3]) if redis.call('SCARD', KEYS[1]) >= cap then return cap end redis.call('SADD', KEYS[1], ARGV[1]) if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end return redis.call('SCARD', KEYS[1])`),
};

/** One RESP array of bulk strings, or null if more bytes are needed. */
function parse(buf, at) {
  const line = (i) => { const j = buf.indexOf('\r\n', i); return j < 0 ? null : [buf.toString('latin1', i, j), j + 2]; };
  const h = line(at); if (!h) return null;
  if (h[0][0] !== '*') throw new Error('inline command not supported: ' + h[0]);
  let i = h[1]; const out = [];
  for (let k = Number(h[0].slice(1)); k > 0; k--) {
    const l = line(i); if (!l) return null; const n = Number(l[0].slice(1));
    if (buf.length < l[1] + n + 2) return null;
    out.push(buf.toString('utf8', l[1], l[1] + n)); i = l[1] + n + 2;
  }
  return { value: out, next: i };
}
function encode(v) {
  if (v === null) return '$-1\r\n';
  if (typeof v === 'number') return `:${v}\r\n`;
  if (Array.isArray(v)) return `*${v.length}\r\n` + v.map(encode).join('');
  if (typeof v === 'object') return v.error ? `-${v.error}\r\n` : `+${v.simple}\r\n`;
  return `$${Buffer.byteLength(v)}\r\n${v}\r\n`;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const r = new FakeRedis(); const port = await r.listen(Number(process.argv[2] ?? 16379));
  console.log('fake redis on', port);
  const report = () => { console.log(JSON.stringify({ counts: Object.fromEntries([...r.counts].sort()), unknown: r.unknown, published: r.published.length })); };
  process.on('SIGUSR2', report); process.on('SIGTERM', () => { report(); process.exit(0); });
}
```

## Appendix C. Probe files

All in `/private/tmp/claude-501/-Users-adamrpowell94-Desktop-zekktris/6d9965d5-62df-45c4-b333-0f925e35d481/scratchpad/rust/probes/06-tests/`.

- `fake-redis.mjs`, `run-cluster-suite.sh`: the stand-in and the run of the 25 cluster cases. Ran.
- `rawws.mjs`, `frames-probe.mts`: the raw client and the tables in 6.A and 6.B. Ran.
- `lib.ts`, `vitest.config.mjs`: a small rig with the table-lock gate. Written, not run.
